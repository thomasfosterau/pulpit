/**
 * **Many sites on one install** — each node belongs to one site, in shared
 * tables, and every read and write stays inside the site a request names.
 *
 * ## The model
 *
 * - **A site is an id** the application owns (`blog`, `shop`). The kernel
 *   stores it once on each node, in a permanent column no version carries, so
 *   a node never moves between sites.
 * - **{@link CurrentSite} names the request's site.** It is required by every
 *   store {@link siteChain}, {@link siteLeaves} and {@link siteLiveView}
 *   wrap, so a program that forgets it doesn't compile.
 * - **Another site's node is missing** (`SITE-001`): a read omits it, and a
 *   write to it fails as one to an id that doesn't exist.
 *
 * An install with one site uses none of this, and nothing changes for it.
 *
 * Wrap a type's stores where you declare it, and pass the wrapped ones to
 * everything that takes them. What reads a node through its own stores then
 * stays inside the site. What keeps rows of its own doesn't yet: the guide
 * lists what is and isn't separated.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { CurrentSite, siteChain, siteLeaves } from "@thomasfosterau/pulpit/Sites";
 * import { makeInMemoryLeafStore, makeInMemoryVersionChain } from "@thomasfosterau/pulpit/testing";
 *
 * const store = makeInMemoryVersionChain("posts");
 * const rows = makeInMemoryLeafStore(store, { columns: ["title", "siteId"] });
 * const chain = siteChain({ type: "posts", chain: store, leaves: rows });
 * const leaves = siteLeaves(rows);
 *
 * const program = Effect.gen(function* () {
 *   const { id } = yield* chain
 *     .create({ id: Option.none(), state: { title: "Hello" }, actorId: Option.none() })
 *     .pipe(Effect.provideService(CurrentSite, "blog"));
 *   const here = yield* leaves.get(id).pipe(Effect.provideService(CurrentSite, "blog"));
 *   const there = yield* leaves.get(id).pipe(Effect.provideService(CurrentSite, "shop"));
 *
 *   return [Option.isSome(here), Option.isSome(there)];
 * });
 * deepStrictEqual(Effect.runSync(program), [true, false]);
 * ```
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/sites.md.
 *
 * @copyright Thomas Foster
 * @module pulpit/Sites
 * @since 0.7.0
 */

import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { and, eq, pageWindow, type ListFilter } from "./Filter.ts";
import type { LeafRow, LeafStore, LiveView } from "./Subtype.ts";
import {
  NodeNotFound,
  VersionNotFound,
  type VersionChain,
  type VersionChange,
  type VersionChangesPage,
  type VersionChangesRequest,
} from "./VersionChain.ts";

/**
 * The id of the site a request is for. Provide it once for each request, from
 * the host name or the path, and refuse a request for a site you don't have.
 *
 * @since 0.7.0
 */
export class CurrentSite extends Context.Service<CurrentSite, string>()(
  "@thomasfosterau/pulpit/Sites/CurrentSite",
) {}

/**
 * Thrown as the module loads, for a type whose view has no site column: its
 * rows would belong to no site.
 *
 * @since 0.7.0
 */
export class SiteDeclarationError extends Schema.TaggedError<
  SiteDeclarationError,
  { readonly brand: unique symbol }
>()("SiteDeclarationError", { message: Schema.String }) {}

/**
 * The column a node's site is kept in, unless a declaration names another.
 *
 * @since 0.7.0
 */
export const SITE_COLUMN = "siteId";

/**
 * Where a type keeps its site.
 *
 * @since 0.7.0
 */
export interface SiteOptions {
  /** The permanent column holding the site's id. Default: {@link SITE_COLUMN}. */
  readonly column?: string;
}

/** The rows of `rows` in `site`; one whose column holds no string is in none. */
const within = <Row extends LeafRow>(rows: ReadonlyArray<Row>, column: string, site: string) =>
  Array.filter(rows, (row) => row[column] === site);

/** The reads by id, inside the current site. */
const byId = <Row extends LeafRow, E, R>(
  store: Pick<LeafStore<Row, E, R>, "get" | "getMany">,
  column: string,
) => ({
  get: Effect.fnUntraced(function* (id: string) {
    const site = yield* CurrentSite;

    return Option.filter(yield* store.get(id), (row) => row[column] === site);
  }),
  getMany: Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
    const site = yield* CurrentSite;

    return within(yield* store.getMany(ids), column, site);
  }),
});

/** `query`, narrowed to the current site. */
const narrowed = <Query extends { readonly where: ListFilter }>(query: Query, column: string) =>
  Effect.map(CurrentSite, (site) => ({ ...query, where: and(eq(column, site), query.where) }));

/**
 * A type's current-version view, inside the current site (`SITE-001`). The
 * site is part of each list's filter, so a page and its total count only the
 * site's rows. Throws a {@link SiteDeclarationError} when the view has no site
 * column.
 *
 * @since 0.7.0
 */
export const siteLeaves = <Row extends LeafRow, E, R>(
  leaves: LeafStore<Row, E, R>,
  { column = SITE_COLUMN }: SiteOptions = {},
): LeafStore<Row, E, R | CurrentSite> => {
  if (!HashSet.has(leaves.columns, column)) {
    throw new SiteDeclarationError({
      message: `the view has no "${column}" column to keep a node's site in`,
    });
  }
  const reads = byId(leaves, column);

  return {
    ...reads,
    columns: leaves.columns,
    list: (query) => Effect.flatMap(narrowed(query, column), leaves.list),
    listLocalised: (query) => Effect.flatMap(narrowed(query, column), leaves.listLocalised),
    distinct: (query) => Effect.flatMap(narrowed(query, column), leaves.distinct),
    ownerOf: (id) =>
      Effect.flatMap(
        reads.get(id),
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: () => leaves.ownerOf(id),
        }),
      ),
    stampOwner: leaves.stampOwner,
  };
};

/**
 * A publish-gated type's live view, inside the current site (`SITE-001`), as
 * {@link siteLeaves} keeps its current-version view.
 *
 * @since 0.7.0
 */
export const siteLiveView = <Row extends LeafRow, E, R>(
  live: LiveView<Row, E, R>,
  { column = SITE_COLUMN }: SiteOptions = {},
): LiveView<Row, E, R | CurrentSite> => ({
  ...byId(live, column),
  list: (query) => Effect.flatMap(narrowed(query, column), live.list),
  listLocalised: (query) => Effect.flatMap(narrowed(query, column), live.listLocalised),
  distinct: (query) => Effect.flatMap(narrowed(query, column), live.distinct),
});

/**
 * What {@link siteChain} wraps: a type's chain, and the unwrapped view that
 * says which site each node is in.
 *
 * @since 0.7.0
 */
export interface SiteChainDefinition<E, R> extends SiteOptions {
  /** The type's name, as its chain's errors carry it. */
  readonly type: string;
  readonly chain: VersionChain<E, R>;
  /** The type's own view, tombstones included: not one {@link siteLeaves} made. */
  readonly leaves: Pick<LeafStore<LeafRow, E, R>, "getMany">;
}

/**
 * A type's version chain, inside the current site (`SITE-001`). A create
 * records the site, whatever the caller sent for its column. Every other
 * operation first reads the node's site, and answers for another site's node
 * as for an id that doesn't exist.
 *
 * `versions` reads past other sites' changes to fill its page, so a quiet
 * site on a busy install costs it more reads.
 *
 * A create with an id that another site's node has fails `NodeAlreadyExists`,
 * which says only that the id is taken.
 *
 * @since 0.7.0
 */
export const siteChain = <E, R>({
  type,
  chain,
  leaves,
  column = SITE_COLUMN,
}: SiteChainDefinition<E, R>): VersionChain<E, R | CurrentSite> => {
  /** The ids among `ids` of the current site's nodes. */
  const local = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
    const site = yield* CurrentSite;
    const rows = within(yield* leaves.getMany(Array.dedupe(ids)), column, site);

    return HashSet.fromIterable(Array.map(rows, (row) => row.id));
  });
  const isLocal = (id: string) => Effect.map(local([id]), HashSet.has(id));
  /** `run` when the node is in the site, and `NodeNotFound` when it isn't. */
  const guarded = <A, E2>(id: string, run: Effect.Effect<A, E2, R>) =>
    Effect.flatMap(isLocal(id), (found): Effect.Effect<A, E2 | NodeNotFound, R> =>
      found ? run : Effect.fail(new NodeNotFound({ type, id })),
    );
  /** As {@link guarded}, for an operation that names a version. */
  const guardedVersion = <A, E2>(id: string, version: bigint, run: Effect.Effect<A, E2, R>) =>
    Effect.flatMap(isLocal(id), (found): Effect.Effect<A, E2 | VersionNotFound, R> =>
      found ? run : Effect.fail(new VersionNotFound({ type, id, version })),
    );

  /** The site's changes after `found`, read until there is one more than the page holds. */
  const collect = (
    request: VersionChangesRequest,
    found: ReadonlyArray<VersionChange>,
  ): Effect.Effect<VersionChangesPage, E, R | CurrentSite> =>
    Effect.gen(function* () {
      const page = yield* chain.versions(request);
      const ids = yield* local(Array.map(page.rows, (row) => row.id));
      const rows = [...found, ...Array.filter(page.rows, (row) => HashSet.has(ids, row.id))];
      const last = Array.last(page.rows);
      if (rows.length > request.limit || !page.more || Option.isNone(last)) {
        return { rows: Array.take(rows, request.limit), more: rows.length > request.limit };
      }
      const { timestamp, id, version } = last.value;

      return yield* collect({ ...request, after: { timestamp, id, version } }, rows);
    });

  return {
    create: (input) =>
      Effect.flatMap(CurrentSite, (site) =>
        chain.create({
          ...input,
          state: Record.remove(input.state, column),
          stable: { ...input.stable, [column]: site },
        }),
      ),
    update: (input) =>
      guarded(input.id, chain.update({ ...input, patch: Record.remove(input.patch, column) })),
    restore: (input) =>
      guarded(input.id, chain.restore({ ...input, patch: Record.remove(input.patch, column) })),
    delete: (id, actorId, precondition) => guarded(id, chain.delete(id, actorId, precondition)),
    restoreVersion: (id, version, actorId, precondition) =>
      guardedVersion(id, version, chain.restoreVersion(id, version, actorId, precondition)),
    getVersion: (id, version) => guardedVersion(id, version, chain.getVersion(id, version)),
    history: (id, limit) => guarded(id, chain.history(id, limit)),
    head: (id) =>
      Effect.flatMap(isLocal(id), (found) => (found ? chain.head(id) : Effect.succeedNone)),
    versions: (request) =>
      collect({ ...request, limit: pageWindow({ limit: request.limit, offset: 0 }).limit }, []),
    purge: (id) => Effect.flatMap(isLocal(id), (found) => (found ? chain.purge(id) : Effect.void)),
  };
};
