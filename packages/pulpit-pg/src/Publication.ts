/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#publication.
 *
 * @copyright Thomas Foster
 *
 * The kernel's live pointer (docs/seams.md → `PublicationStore` and
 * `LiveView`) over a tree's pointer level:
 * effect-orm-domain's append-only `${pointer}_pointer` log and the leaf views
 * `VersionTree.views` resolves at its effective fact. One publish-gated
 * leaf gets three seams, the kernel's `PublicationDeclaration` and its
 * gated `store`:
 *
 * - `facts`, the `PublicationStore` over the log: `record`, `effective` (the
 *   latest-recorded fact whose `at` has arrived, at `now()`), `facts` and
 *   `scheduled`;
 * - `live`, the `LiveView`: the row at the effective fact's version, with
 *   that version, the head's `action`, `draft = false` and the fact's `at`
 *   as `publishedAt`; `list` / `distinct` read the head row for a node
 *   matching `headFor` and the live row for every other;
 * - `leaves`, the gated current-version `LeafStore`: the head rows with
 *   `draft` computed as "no live row", a stored draft column ignored.
 *
 * The rows are read through the same row sources, filter and order as
 * `./LeafStore`, in the caller's transaction.
 *
 * @since 0.0.0
 */

import {
  and,
  asc,
  desc,
  exists,
  notExists,
  nullable,
  sql,
  type AnyExpr,
} from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import { columnOf, VersionTreeError } from "@thomasfosterau/effect-orm-domain/VersionTree";
import type { ListFilter } from "@thomasfosterau/pulpit/Filter";
import type { TagBranch } from "@thomasfosterau/pulpit/Tags";
import { countsOver, type TagTables } from "./internal/tags.ts";
import type { SearchBranch } from "@thomasfosterau/pulpit/Search";
import type { PublicationFact, PublicationStore } from "@thomasfosterau/pulpit/Publication";
import type { LeafRow, LeafStore, LiveView } from "@thomasfosterau/pulpit/Subtype";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { renderWhere, type FilterColumns, type FilterRelations } from "./Filter.ts";
import type { SearchBranchOptions } from "./Search.ts";
import {
  loose,
  type ClientKey,
  type RowOf,
  type StoreClient,
  type StoreError,
} from "./internal/client.ts";
import { isNodeId } from "./internal/node-id.ts";
import type { NodeOwnerTable } from "./internal/owners.ts";
import {
  equal,
  localisedPage,
  localisedStoreOver,
  ownedKeys,
  ownedRows,
  ownedSelection,
  readsOver,
  relating,
  searchOver,
  sourceOf,
  storeOver,
  viewId,
  type Source,
} from "./internal/rows.ts";

/**
 * One publish-gated leaf's seams: the publication log, the live view and
 * the gated current-version store (`defineSubtype`'s `store`, beside
 * `publication: { live, facts }`).
 *
 * @since 0.0.0
 */
export interface PublishGated<E, I> {
  readonly facts: PublicationStore<E, I>;
  readonly live: LiveView<LeafRow, E, I>;
  readonly leaves: LeafStore<LeafRow, E, I>;
  /**
   * The leaf's `SearchBranch`, one value for every viewer: each request
   * ranks the rows `live.list` reads for its `headFor` (per
   * node, its head when it matches `headFor`, else its live row), in the
   * same statement as its scope (`./Search`'s `makeSearchBranch`
   * contract). The caller passes the kernel's `searchHeadFor(leaf,
   * viewer)` as `headFor`, so a reader's search never scores a head's
   * unpublished text and an owner's finds their own.
   */
  readonly searchBranch: (options: SearchBranchOptions) => SearchBranch<E, I>;
  /**
   * The leaf's `TagBranch` over the tag tables, counting the rows `live.list`
   * reads for a request's `headFor`, so a reader's count never covers an
   * unpublished node.
   *
   * @since 0.6.0
   */
  readonly tagBranch: (tables: TagTables) => TagBranch<E, I>;
}

/**
 * Every publish-gated leaf's seams, keyed by leaf name.
 *
 * @since 0.0.0
 */
export type Publications<Leaf extends string, E, I> = {
  readonly [K in Leaf]: PublishGated<E, I>;
};

/** The key a live row's publication stamp takes (the kernel's `publishedAt`). */
const PUBLISHED_AT = "publishedAt";

/**
 * Bind the kernel's live pointer to every leaf of one pointer (`pointer`, a
 * name in `makeTreeTables`' `root.pointers`): `log` is
 * `tables.pointers[pointer]`, `live` the pointer's leaf views
 * (`views.pointers[pointer].leaves`), `views` the tree's views (its leaf
 * views are the heads), `owners` the owner table.
 *
 * - `facts.record` appends a fact (`version` `NULL` for an unpublish);
 *   `effective` is the latest by `seq` whose `at <= now()`; `facts` is the
 *   node's facts in record order; `scheduled` the pending schedules, one
 *   read.
 * - `live.get` / `getMany` read the live row; `list` / `distinct` read
 *   the `UNION ALL` of the head rows matching `headFor` and the live rows of
 *   every other node, under the filter, order and page `./LeafStore` reads
 *   with.
 * - `leaves` is the current-version store with `draft = NOT EXISTS (a live
 *   row)`, the stored draft column ignored.
 * - A leaf in `keyed` (its keyed head view and the pointer's keyed view)
 * reads one row per locale: `live.list` / `distinct` the
 *   locale rows of the version each node is read at (its head when its
 *   shared head matches `headFor`, else its live version), and
 *   `live.listLocalised` each node's most preferred carried locale of them;
 *   `leaves` is the localised store over the keyed heads. `live.get` /
 *   `getMany` read the shared live row.
 *
 * Every id that is no canonical UUID names no node. Throws
 * effect-orm-domain's `VersionTreeError` at module load for a view without
 * an `id` column, and for a leaf keyed on one side only.
 *
 * @example
 * ```ts
 * // A tree wired end to end, as an application does it: tables and views
 * // from effect-orm-pg and effect-orm-domain, the ports from this package, the leaf's operations
 * // from the kernel's `defineSubtype`.
 * import { deepStrictEqual } from "node:assert";
 * import { Client, Database } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { tableRelation } from "@thomasfosterau/pulpit-pg/Filter";
 * import { makeLeafStores, makeNodeOwnerTable } from "@thomasfosterau/pulpit-pg/LeafStore";
 * import { makePublications } from "@thomasfosterau/pulpit-pg/Publication";
 * import { makeVersionChains } from "@thomasfosterau/pulpit-pg/VersionChain";
 * import { eq, membersWhere } from "@thomasfosterau/pulpit/Filter";
 * import { ownedAccess } from "@thomasfosterau/pulpit/Access";
 * import { defineSubtype, type LeafRow } from "@thomasfosterau/pulpit/Subtype";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 *
 * // 1. The tree, its tables (with a `live` pointer) and its views.
 * const tree = VersionTree.define({
 *   post: {
 *     leaf: {
 *       title: Column.text().nullable(),
 *       visibility: Column.text().nullable(),
 *       draft: Column.boolean().nullable(),
 *     },
 *   },
 * });
 * const core = PgSchema.make("core");
 * const tables = VersionTree.tables(tree, { schema: core, root: { pointers: ["live"] } });
 * const views = VersionTree.views(tree, tables, { schema: core, pointers: { live: ["post"] } });
 * const owners = makeNodeOwnerTable({ schema: core, identity: tables.root.identity });
 * const follows = core.table("follows", {
 *   followerId: Column.text().named("follower_id"),
 *   ownerId: Column.text().named("owner_id"),
 * });
 * const app = Database.make("app", core, VersionTree.group(tables, views), owners, follows);
 * class Db extends Client.Service<Db>()("app/Db", [app]) {}
 *
 * // The sets a list's filter may read by name.
 * const relations = { follows: tableRelation(follows, "ownerId") };
 *
 * // 2. The ports: the chain, the stores, and the gated leaf's publication.
 * const chains = makeVersionChains({ tree, tables, client: Db });
 * const stores = makeLeafStores({ tree, tables, views, owners: owners.table, relations, client: Db });
 * const gated = makePublications({
 *   views,
 *   pointer: "live",
 *   log: tables.pointers.live,
 *   live: views.pointers.live.leaves,
 *   owners: owners.table,
 *   relations,
 *   client: Db,
 * });
 *
 * // 3. The kernel's leaf operations over them.
 * const posts = defineSubtype({
 *   type: "post",
 *   access: ownedAccess({ draft: true }),
 *   chain: chains.post,
 *   leaves: gated.post.leaves,
 *   publication: { live: gated.post.live, facts: gated.post.facts },
 *   viewer: Effect.succeed(Option.none()),
 *   policy: {
 *     canViewPrivate: () => false,
 *     canViewDeleted: () => false,
 *     canModerate: () => false,
 *     canWriteCorpus: () => false,
 *   },
 *   followers: {
 *     isFollower: () => Effect.succeed(false),
 *     following: (id: string) => membersWhere("follows", eq("followerId", id)),
 *   },
 *   toResource: (row: LeafRow) => ({ id: row.id, title: row["title"] }),
 * });
 *
 * // Effects needing the application's `Db`; run them with its layer.
 * deepStrictEqual(typeof posts.list, "function");
 * deepStrictEqual(Object.keys(stores), ["post"]);
 * ```
 *
 * @since 0.0.0
 */
export const makePublications = <Leaf extends string, I>(config: {
  readonly views: { readonly leaves: { readonly [leaf: string]: Table.AnyTable } };
  readonly pointer: string;
  readonly log: Table.AnyTable;
  readonly live: { readonly [K in Leaf]: Table.AnyTable };
  /**
   * A localised leaf's keyed views: `views` its keyed head views
   * (`views.keyed`) and `live` the pointer's (`views.pointers[pointer].keyed`).
   * A leaf in both reads one row per locale.
   */
  readonly keyed?: {
    readonly views: { readonly [leaf: string]: Table.AnyTable };
    readonly live: { readonly [leaf: string]: Table.AnyTable };
  };
  readonly owners: NodeOwnerTable;
  readonly relations?: FilterRelations;
  readonly client: ClientKey<I>;
}): Publications<Leaf, StoreError, I> => {
  const { log, owners, relations, client } = config;

  const gatedOf = (leaf: string, liveView: Table.AnyTable): PublishGated<StoreError, I> => {
    const headView = Option.getOrElse(Record.get(config.views.leaves, leaf), () => {
      throw new VersionTreeError({ message: `makePublications: "${leaf}" has no leaf view` });
    });
    const liveId = viewId(leaf, liveView);
    const pointerAt = `${config.pointer}At`;

    /** The gated head selection over `view`: the owner, `draft` as "no live row". */
    const headSelection = (db: StoreClient, view: Table.AnyTable): FilterColumns => {
      const live = loose(db)
        .select({ one: sql`1`.as(Schema.Int) })
        .from(liveView)
        .where(equal(liveId, viewId(leaf, view)));
      const own = ownedSelection(view, owners, { draft: notExists(live) });
      return Record.has(own, PUBLISHED_AT)
        ? own
        : { ...own, [PUBLISHED_AT]: sql`NULL::timestamptz`.as(nullable(Schema.Date)) };
    };

    /**
     * A head view and the pointer view resolved at the same leaf (the shared
     * pair, or the keyed pair of a localised leaf), as gated head rows and
     * live rows whose keys line up for a union.
     */
    const sourcesOver = (head: Table.AnyTable, pointed: Table.AnyTable) => {
      const pointedFields = ownedSelection(pointed, owners);
      const pointerAtField = Option.getOrElse(Record.get(pointedFields, pointerAt), () => {
        throw new VersionTreeError({
          message: `makePublications: leaf "${leaf}"'s pointer view has no ${pointerAt} column; is "${config.pointer}" its pointer?`,
        });
      });
      const heads = (name: string): Source =>
        relating(
          (db) => ownedRows(db, leaf, head, owners, headSelection(db, head), name),
          relations,
        );
      /** The live rows: the pointed row, `draft = false`, the fact's `at` as `publishedAt`. */
      const lives =
        (name: string): Source =>
        (db) => {
          const keys = Record.keys(headSelection(db, head));
          const fields: FilterColumns = {
            ...Record.remove(pointedFields, pointerAt),
            draft: sql`false`.as(Schema.Boolean),
            [PUBLISHED_AT]: pointerAtField,
          };
          // The same keys in the same order as the heads, so the two arms of a union line up.
          const ordered = Record.fromEntries(
            Array.flatMap(keys, (key) =>
              Option.toArray(
                Option.map(Record.get(fields, key), (anyExpr) => [key, anyExpr] as const),
              ),
            ),
          );
          return ownedRows(db, leaf, pointed, owners, ordered, name);
        };
      return { heads, lives };
    };

    const shared = sourcesOver(headView, liveView);

    /**
     * Per node, the rows of `over` (the shared pair, or the keyed pair: one
     * row per locale) at its head when its shared head matches `headFor`,
     * else at its live version, else none. `headFor` is always read off the
     * shared head, as the kernel's `LiveView` reads it.
     */
    const chosenOver =
      (over: ReturnType<typeof sourcesOver>, name: string) =>
      (headFor: ListFilter): Source =>
        relating((db) => {
          const head = over.heads(`${name}_head`)(db);
          const live = over.lives(`${name}_live`)(db);
          const match = shared.heads(`${name}_match`)(db);
          const matching = (id: AnyExpr) =>
            loose(db)
              .select({ one: sql`1`.as(Schema.Int) })
              .from(match.relation)
              .where(
                sql`${match.id} = ${id} AND ${renderWhere(headFor, match.columns, match.relations)}`.as(
                  Schema.Boolean,
                ),
              );
          const relation = loose(db)
            .select(head.columns)
            .from(head.relation)
            .where(exists(matching(head.id)))
            .unionAll(
              loose(db)
                .select(live.columns)
                .from(live.relation)
                .where(notExists(matching(live.id))),
            )
            .as(name);
          return sourceOf(relation, Record.keys(head.columns), leaf);
        }, relations);
    const chosen = chosenOver(shared, `${leaf}_chosen`);

    const reads = readsOver(leaf, client);
    const liveRows = shared.lives(`${leaf}_live`);
    const sharedHeads = shared.heads(`${leaf}_rows`);
    const headKeys = ownedKeys(headView, ["draft", PUBLISHED_AT]);

    /** A localised leaf's keyed pair: its keyed head view and the pointer's keyed view. */
    const keyedHead = Record.get(config.keyed?.views ?? {}, leaf);
    const keyedLive = Record.get(config.keyed?.live ?? {}, leaf);
    if (Option.isSome(keyedHead) !== Option.isSome(keyedLive)) {
      throw new VersionTreeError({
        message: `makePublications: leaf "${leaf}" has a keyed view on one side only; pass both \`views.keyed\` and the pointer's \`keyed\` views`,
      });
    }
    const keyed = Option.zipWith(keyedHead, keyedLive, (head, pointed) => ({
      pair: sourcesOver(head, pointed),
      keys: ownedKeys(head, ["draft", PUBLISHED_AT]),
    }));

    const facts = factsStore(log, client);
    // A search ranks nodes, so it reads the shared rows a live list would.
    const searchBranch = (options: SearchBranchOptions) =>
      searchOver((request) => chosen(request.headFor), options, client);
    const tagBranch = (tagTables: TagTables) =>
      countsOver((request) => chosen(request.headFor), tagTables, client);

    return Option.match(keyed, {
      onNone: () => ({
        facts,
        live: {
          ...reads.byId(liveRows),
          list: (query) => reads.page(chosen(query.headFor), query),
          distinct: (query) => reads.distinct(chosen(query.headFor), query),
          // An unkeyed leaf has no locale rows to choose among.
          listLocalised: (query) =>
            Effect.succeed(
              query.total === false ? { rows: [], more: false } : { rows: [], total: 0 },
            ),
        },
        leaves: storeOver(leaf, sharedHeads, headKeys, owners, client),
        searchBranch,
        tagBranch,
      }),
      onSome: ({ pair, keys }) => {
        const chosenKeyed = chosenOver(pair, `${leaf}_chosen_keyed`);
        return {
          facts,
          // `get` / `getMany` read the shared live row; the lists read one row per locale.
          live: {
            ...reads.byId(liveRows),
            list: (query) => reads.page(chosenKeyed(query.headFor), query),
            distinct: (query) => reads.distinct(chosenKeyed(query.headFor), query),
            listLocalised: (query) =>
              localisedPage(leaf, chosenKeyed(query.headFor), query, client),
          },
          leaves: localisedStoreOver(
            leaf,
            sharedHeads,
            pair.heads(`${leaf}_locale_rows`),
            keys,
            owners,
            client,
          ),
          searchBranch,
          tagBranch,
        };
      },
    });
  };

  return Record.map(config.live, (view, leaf) => gatedOf(leaf, view));
};

/**
 * The columns a log read selects, each decoded as the kernel reads it: the
 * version through its text (a driver may hand an `int8` as a string or a
 * number), the timestamps as `Date`s.
 */
const factColumns = (log: Table.AnyTable) => {
  const column = (key: string) => columnOf(log, key);
  return {
    seq: column("seq"),
    id: column("id"),
    at: column("at"),
    selection: {
      id: sql`${column("id")}`.as(Schema.String),
      version: sql`${column("version")}::text`.as(nullable(Schema.BigIntFromString)),
      at: sql`${column("at")}`.as(Schema.Date),
      actor: sql`${column("actor")}`.as(nullable(Schema.String)),
      recordedAt: sql`${column("recordedAt")}`.as(Schema.Date),
    },
  };
};

/** A log row as the kernel's `PublicationFact`. */
const toFact = (row: RowOf<ReturnType<typeof factColumns>["selection"]>): PublicationFact => ({
  id: row.id,
  version: row.version,
  at: row.at,
  actorId: row.actor,
  recordedAt: row.recordedAt,
});

/** The publication log over one pointer table, in the caller's transaction. */
const factsStore = <I>(
  log: Table.AnyTable,
  client: ClientKey<I>,
): PublicationStore<StoreError, I> => {
  const { seq, id, at, selection } = factColumns(log);
  return {
    record: (fact) =>
      Effect.gen(function* () {
        const db = yield* client;
        yield* db.insert(log).values({
          id: fact.id,
          version: fact.version,
          at: DateTime.fromDateUnsafe(fact.at),
          actor: fact.actorId,
          recordedAt: DateTime.fromDateUnsafe(fact.recordedAt),
        });
      }),
    effective: (nodeId) =>
      isNodeId(nodeId)
        ? Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* loose(db)
              .select(selection)
              .from(log)
              .where(sql`${id} = ${nodeId} AND ${at} <= now()`.as(Schema.Boolean))
              .orderBy(desc(seq))
              .limit(1);

            return Option.map(Array.head(rows), toFact);
          })
        : Effect.succeedNone,
    facts: (nodeId, limit) =>
      isNodeId(nodeId)
        ? Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* loose(db)
              .select(selection)
              .from(log)
              .where(equal(id, sql`${nodeId}`.as(Schema.String)))
              .orderBy(asc(seq))
              .limit(limit);

            return Array.map(rows, toFact);
          })
        : Effect.succeed([]),
    scheduled: (ids) => {
      const valid = Array.dedupe(Array.filter(ids, isNodeId));
      if (!Array.isReadonlyArrayNonEmpty(valid)) return Effect.succeed([]);
      return Effect.gen(function* () {
        const db = yield* client;
        const later = Table.alias(log, "later_fact");
        const laterFact = loose(db)
          .select({ one: sql`1`.as(Schema.Int) })
          .from(later)
          .where(
            sql`${columnOf(later, "id")} = ${id} AND ${columnOf(later, "seq")} > ${seq} AND ${columnOf(later, "at")} <= ${at}`.as(
              Schema.Boolean,
            ),
          );
        const rows = yield* loose(db)
          .selectDistinctOn([id], selection)
          .from(log)
          .where(
            and(
              sql`${id} IN (${sql.join(valid, ", ")})`.as(Schema.Boolean),
              sql`${columnOf(log, "version")} IS NOT NULL AND ${at} > now()`.as(Schema.Boolean),
              notExists(laterFact),
            ),
          )
          .orderBy(asc(id), desc(seq));

        return Array.map(rows, toFact);
      });
    },
  };
};
