/**
 * **Discovery** — what a site's feeds and sitemap list: a
 * bounded, keyset-paged enumeration of a leaf's discoverable nodes, the
 * per-family metadata projection the feed item, the page head and the
 * JSON-LD builders all read, and the purge hint a write emits for the
 * application's Cache-Tag purge.
 *
 * The behavioural spec is website's `packages/database/src/Discovery.ts`
 * (the JSON Feed of the latest public nodes and the sitemap, both
 * enumerated where `visibility = 'public'`) and gardeneria's
 * `apps/web/src/lib/server/discovery.ts`, with their `cache-purge.ts`.
 *
 * ## What is discoverable
 *
 * A node is listed exactly when **all** of these hold:
 *
 * - an **anonymous** reader may list it: the enumeration is the leaf's own
 *   `list` ({@link defineSubtype}) bound to `Option.none()` as the viewer,
 *   so a `private`, `followers`, draft, unapproved or tombstoned row is
 *   never listed, by the same filters every read uses (`SEC-AUTH-ENUM-001`);
 *   on a publish-gated leaf it reads the **live** version, never the head,
 *   and a node with no live version (or only a future stamp) is not listed
 *;
 * - its resource is **publicly serveable** ({@link isPubliclyServeable},
 *   `CACHE-AUTH-005`), a second guard over the same facts: whatever a feed
 *   or a sitemap lists, a public cache may hold;
 * - it has a **canonical path** (`./Paths`' `PathStore.canonicalOf`).
 *
 * A guard that drops a row never shortens the cursor: a page may hold fewer
 * items than its limit, but the next page starts after the last row read,
 * so paging is stable and never skips or repeats a node.
 *
 * ## A localised leaf
 *
 * A localised view lists one row per `(node, locale)` (`./Subtype`'s
 * {@link LOCALE_COLUMN}), so each discoverable pair is an item carrying its
 * `locale`; a node whose version carries no locale is one item with none.
 * Whether a pair is listed is the same three checks, on that locale's row:
 * on a publish-gated leaf, a locale the live version doesn't carry (added
 * only in an unpublished head) is not listed.
 *
 * - **The feed** orders by the feed column, then the locale, then the node
 *   (`id`, the view's closing tiebreak), and its cursor carries the locale,
 *   so a page boundary inside one node's locales neither repeats nor skips
 *   one. `request.locale` narrows it to one locale (`./Filter`'s `locale`
 *   arm): a feed per language.
 * - **The sitemap** orders by node, and **a page never splits a node's
 *   locales**: a page that would end part-way through a node ends before
 *   it instead (a page holding only that node holds all of its locales,
 *   even past the limit), so each item's `alternates`, the node's other
 *   listed locales, is complete: a sitemap's `hreflang` alternates.
 *
 * The canonical path stays per node (the locale is chosen when
 * the node is read, not by the path), read once per node; an alternate's
 * URL is the application's to build from the path and the locale.
 *
 * Serialisation is not the kernel's: JSON Feed, RSS, Atom and the sitemap
 * are built by the application from the items and their
 * {@link DiscoveryMetadata}, for example with effect-ext's
 * `@thomasfosterau/effect-ext/JsonFeed`, `/RssFeed`, `/AtomFeed` and
 * `/Sitemap` subpaths.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/discovery-and-search.md#discovery.
 *
 * @copyright Thomas Foster
 * @module pulpit/discovery
 * @since 0.2.0
 */

import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as P from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { editorialMetadata, type EditorialMetadata } from "./Editorial.ts";
import {
  always,
  and,
  eq,
  gt,
  gte,
  isNull,
  LOCALE_COLUMN,
  locale as localeArm,
  lt,
  lte,
  or,
  type Comparable,
  type ListFilter,
} from "./Filter.ts";
import type { PathStore } from "./Paths.ts";
import { byCodePoint } from "./internal/list-order.ts";
import { serveablePolicy } from "./Publication.ts";
import {
  defineSubtype,
  MAX_PAGE_LIMIT,
  pageWindow,
  type AfterWriteHook,
  type LeafRow,
  type SubtypeDefinition,
} from "./Subtype.ts";
import type {
  ColumnValue,
  VersionAction,
  VersionChange,
  VersionChangesPage,
  VersionChangesRequest,
  VersionCursor,
} from "./VersionChain.ts";

// ── The metadata projection ───────────────────────────────────────────

/**
 * An image a discoverable node is shown with (a feed item's `image`, the
 * head's `og:image`, JSON-LD's `image`).
 *
 * @since 0.2.0
 */
export interface DiscoveryImage {
  readonly url: string;
  readonly alt: Option.Option<string>;
}

/**
 * One node's metadata, projected once per family and read by every
 * builder: the feed item, the page head and its JSON-LD. `schemaType` is
 * the schema.org type (`Article`, `WebPage`); `published` and `modified`
 * are the item's dates, and a sitemap's `lastmod` is `modified`, else
 * `published`.
 *
 * @since 0.2.0
 */
export interface DiscoveryMetadata {
  readonly title: string;
  readonly summary: Option.Option<string>;
  readonly image: Option.Option<DiscoveryImage>;
  readonly schemaType: string;
  readonly published: Option.Option<Date>;
  readonly modified: Option.Option<Date>;
  /** The leaf's optional editorial facet and its chain-derived dates. */
  readonly editorial: Option.Option<EditorialMetadata>;
}

/**
 * The family-supplied part of {@link DiscoveryMetadata}; Discovery attaches `editorial`.
 *
 * @since 0.4.0
 */
export type DiscoveryMetadataProjection = Omit<DiscoveryMetadata, "editorial">;

/**
 * The sitemap's `lastmod` for an item: its `modified` date, else its `published` one.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { lastModified } from "@thomasfosterau/pulpit/Discovery";
 *
 * const published = new Date("2026-01-01T00:00:00.000Z");
 * const lastmod = lastModified({ published: Option.some(published), modified: Option.none() });
 * strictEqual(Option.getOrThrow(lastmod).getTime(), published.getTime());
 * ```
 *
 * @since 0.2.0
 */
export const lastModified = (
  metadata: Pick<DiscoveryMetadata, "published" | "modified">,
): Option.Option<Date> => Option.orElse(metadata.modified, () => metadata.published);

// ── The enumeration ───────────────────────────────────────────────────

/**
 * A discovery declaration the rules refuse, thrown by
 * {@link defineDiscovery} when the family is declared (never an Effect
 * failure), as `./Subtype`'s `SubtypeDeclarationError` is, and raised
 * as a defect when a feed column holds a value that does not order.
 *
 * @since 0.2.0
 */
export class DiscoveryDeclarationError extends Schema.TaggedError<
  DiscoveryDeclarationError,
  { readonly brand: unique symbol }
>()("DiscoveryDeclarationError", { message: Schema.String }) {}

/**
 * Where a page starts: after the node `id` whose order key was `key` (the
 * feed column's value; none for a `NULL`, and always none in the sitemap,
 * which orders by `id` alone) and, in a localised leaf's feed, whose locale
 * was `locale` (absent for a row with no locale; the sitemap's cursor never
 * carries one, since its pages end between nodes). The application encodes
 * it into its own page parameter.
 *
 * @since 0.2.0
 */
export interface DiscoveryCursor {
  readonly id: string;
  readonly key: Option.Option<Comparable>;
  /** The locale of the row the page ended on; absent: none, or a leaf without a locale level. */
  readonly locale?: string;
}

/**
 * A page request: at most `limit` items (clamped to `[1, MAX_PAGE_LIMIT]`,
 * `SEC-INPUT-003`), after `after` when given, and on a localised leaf only
 * the items in `locale` when given (a feed per language; on a leaf without
 * a locale level nothing is in any locale).
 *
 * @since 0.2.0
 */
export interface DiscoveryRequest {
  readonly limit: number;
  readonly after?: DiscoveryCursor;
  /** One locale's items only. */
  readonly locale?: string;
}

/**
 * One discoverable node (on a localised leaf, one node in one locale): its
 * id, its canonical path, its resource as an anonymous reader gets it (the
 * live version on a publish-gated leaf), its projected metadata, its
 * `locale` (none on a leaf without a locale level, or for a node carrying
 * none) and, in the sitemap, `alternates`: the node's other listed locales,
 * by code point (a sitemap's `hreflang` set; always empty in the feed).
 *
 * @since 0.2.0
 */
export interface DiscoveryItem<Resource> {
  readonly type: string;
  readonly id: string;
  readonly path: string;
  readonly resource: Resource;
  readonly metadata: DiscoveryMetadata;
  /** The item's locale. */
  readonly locale: Option.Option<string>;
  /** In the sitemap, the node's other listed locales. */
  readonly alternates: ReadonlyArray<string>;
}

/**
 * One page of items and the cursor of the next page, none on the last.
 *
 * @since 0.2.0
 */
export interface DiscoveryPage<Resource> {
  readonly items: ReadonlyArray<DiscoveryItem<Resource>>;
  readonly next: Option.Option<DiscoveryCursor>;
}

/**
 * One public version in a site changelog, with its feed-ready projection.
 *
 * @since 0.4.0
 */
export interface RecentChange<Resource> extends DiscoveryItem<Resource> {
  readonly version: bigint;
  readonly action: VersionAction;
  readonly timestamp: Date;
  readonly changeNote: Option.Option<string>;
  readonly minor: boolean;
}

/**
 * One family's raw position in a site-wide recent-changes cursor.
 *
 * @since 0.4.0
 */
export interface RecentChangesFamilyCursor {
  readonly type: string;
  readonly after: Option.Option<VersionCursor>;
}

/**
 * The per-family keyset positions that resume a site-wide merge without gaps.
 *
 * @since 0.4.0
 */
export interface RecentChangesCursor {
  readonly families: ReadonlyArray<RecentChangesFamilyCursor>;
}

/**
 * A site changelog request. Keep `excludeMinor` fixed while walking pages.
 *
 * @since 0.4.0
 */
export interface RecentChangesRequest {
  readonly limit: number;
  readonly after?: RecentChangesCursor;
  readonly excludeMinor?: boolean;
}

/**
 * One site changelog page. A version's locales stay together, even past `limit`.
 *
 * @since 0.4.0
 */
export interface RecentChangesPage<Resource> {
  readonly items: ReadonlyArray<RecentChange<Resource>>;
  readonly next: Option.Option<RecentChangesCursor>;
}

/**
 * The raw read and guarded projection one Discovery family contributes to a site changelog.
 *
 * @since 0.4.0
 */
export interface RecentChangesFamily<Resource, E, R> {
  readonly type: string;
  readonly versions: (request: VersionChangesRequest) => Effect.Effect<VersionChangesPage, E, R>;
  readonly read: (
    change: VersionChange,
  ) => Effect.Effect<ReadonlyArray<RecentChange<Resource>>, E, R>;
}

/**
 * A site-wide, newest-first recent-changes enumeration.
 *
 * @since 0.4.0
 */
export interface RecentChangesOps<Resource, E, R> {
  readonly changes: (
    request: RecentChangesRequest,
  ) => Effect.Effect<RecentChangesPage<Resource>, E, R>;
}

/**
 * A discoverable family's declaration.
 *
 * @since 0.2.0
 */
export interface DiscoveryDefinition<Row extends LeafRow, Resource, Following, E, R> {
  /**
   * The leaf, exactly as its own operations declare it. Its `viewer` is
   * ignored: the enumeration always reads as the anonymous do. A localised
   * leaf lists one item per `(node, locale)`.
   */
  readonly leaf: SubtypeDefinition<Row, Resource, Following, E, R>;
  /** The family's path table, for each item's canonical path. */
  readonly paths: Pick<PathStore<E, R>, "canonicalOf" | "canonicalOfMany">;
  /**
   * The feed's order: newest first by this view column (a timestamp, such
   * as a live pointer's `publishedAt`), `NULL`s last, then `id` ascending.
   * It must be a sortable column of the leaf (on a publish-gated leaf,
   * one of `LeafStore.columns` that the live view projects); any other is
   * a defect, since it is a mistake in the declaration, and so is a value
   * in it that is not a timestamp, text or number.
   */
  readonly feedColumn: string;
  /** The family's metadata, from the resource an anonymous reader gets. */
  readonly project: (resource: Resource) => DiscoveryMetadataProjection;
  /**
   * The second guard, the public cache's own gate. Omitted, it is
   * `./Publication`'s {@link serveablePolicy} at the leaf's posture: `owned`
   * for an owned leaf, `publishGated` for a leaf with a live pointer (so its
   * resource must carry `publishedAt`). It reads a JSON:API resource's
   * `attributes`; a resource without them is never listed.
   */
  readonly serveable?: (resource: Resource) => boolean;
}

/**
 * A family's discovery reads. Both fail only with the stores' `E`.
 *
 * @since 0.2.0
 */
export interface DiscoveryOps<Resource, E, R> {
  readonly type: string;
  /** The feed: newest first by the family's `feedColumn`, keyset-paged. */
  readonly feed: (request: DiscoveryRequest) => Effect.Effect<DiscoveryPage<Resource>, E, R>;
  /** The sitemap: by `id`, a stable order, keyset-paged; `lastmod` is {@link lastModified}. */
  readonly sitemap: (request: DiscoveryRequest) => Effect.Effect<DiscoveryPage<Resource>, E, R>;
  /** This family's contribution to {@link defineRecentChanges}. */
  readonly recent: RecentChangesFamily<Resource, E, R>;
}

/** A row read with the resource it maps to, so the cursor can read the row's own key. */
interface Read<Row, Resource> {
  readonly row: Row;
  readonly resource: Resource;
}

/** A view value as an order key; a `NULL` (or absent) key is none. Anything else is a defect. */
const keyOf = (
  type: string,
  column: string,
  cell: Option.Option<ColumnValue>,
): Effect.Effect<Option.Option<Comparable>> => {
  if (Option.isNone(cell) || cell.value === null) return Effect.succeedNone;
  const value = cell.value;
  return value instanceof Date || P.isString(value) || P.isNumber(value)
    ? Effect.succeedSome(value)
    : Effect.die(
        new DiscoveryDeclarationError({
          message: `${type}: the feed column ${column} holds a value that does not order (a timestamp, text or number)`,
        }),
      );
};

/**
 * Within one feed key, the rows after `cursor`: a later node, or on a
 * localised leaf a later locale (`NULL` last) and then a later node.
 */
const afterWithinKey = <Following>(
  localised: boolean,
  cursor: DiscoveryCursor,
): ListFilter<Following> => {
  const laterNode = gt("id", cursor.id);
  if (!localised) return laterNode;
  return cursor.locale === undefined
    ? and<Following>(isNull(LOCALE_COLUMN), laterNode)
    : or<Following>(
        gt(LOCALE_COLUMN, cursor.locale),
        isNull(LOCALE_COLUMN),
        and<Following>(eq(LOCALE_COLUMN, cursor.locale), laterNode),
      );
};

/**
 * The rows after `cursor` in the feed's order (`column` descending,
 * `NULL`s last, then on a localised leaf the locale ascending, `NULL`s
 * last, then `id` ascending).
 */
const afterInFeed = <Following>(
  column: string,
  localised: boolean,
  cursor: DiscoveryCursor,
): ListFilter<Following> =>
  Option.match(cursor.key, {
    onNone: () => and<Following>(isNull(column), afterWithinKey(localised, cursor)),
    onSome: (key) =>
      or<Following>(
        lt(column, key),
        and<Following>(gte(column, key), lte(column, key), afterWithinKey(localised, cursor)),
        isNull(column),
      ),
  });

/** A row's locale: none for a row with none, or on a view without a locale level. */
const localeOf = (row: LeafRow): Option.Option<string> =>
  Option.liftPredicate(row[LOCALE_COLUMN], P.isString);

/**
 * Bind a family's discovery reads. Throws whatever {@link defineSubtype}
 * throws for the leaf itself.
 *
 * @since 0.2.0
 */
export const defineDiscovery = <Row extends LeafRow, Resource, Following, E, R>(
  definition: DiscoveryDefinition<Row, Resource, Following, E, R>,
): DiscoveryOps<Resource, E, R> => {
  const { leaf, paths, feedColumn, project } = definition;
  const type = leaf.type;
  const localised = leaf.locales !== undefined;
  const editorial = Option.fromUndefinedOr(leaf.editorial);
  const serveable =
    definition.serveable ??
    serveablePolicy({
      owned: leaf.access.kind === "owned",
      publishGated: leaf.publication !== undefined,
    });
  // The leaf's own reads, as the anonymous get them, each with the row it maps.
  const { hooks: _hooks, ...unhooked } = leaf;
  const anonymous = defineSubtype<Row, Read<Row, Resource>, Following, E, R>({
    ...unhooked,
    viewer: Effect.succeedNone,
    toResource: (row) => ({ row, resource: leaf.toResource(row) }),
  });

  /** The canonical paths of one page's nodes, in one batch when the store provides it. */
  const canonicalPaths = (ids: ReadonlyArray<string>) => {
    const unique = Arr.dedupe(ids);
    if (!Arr.isReadonlyArrayNonEmpty(unique)) {
      return Effect.succeed(HashMap.empty<string, string>());
    }
    if (paths.canonicalOfMany !== undefined) return paths.canonicalOfMany(unique);
    return Effect.map(
      Effect.forEach(
        unique,
        (id) =>
          Effect.map(paths.canonicalOf(id), (path) =>
            Option.map(path, (canonical) => [id, canonical] as const),
          ),
        { concurrency: 1 },
      ),
      (found) => HashMap.fromIterable(Arr.getSomes(found)),
    );
  };

  const editorialFor = (row: Row): Effect.Effect<Option.Option<EditorialMetadata>, E, R> =>
    Option.match(editorial, {
      onNone: () => Effect.succeedNone,
      onSome: (facet) =>
        Effect.map(leaf.chain.versions({ id: row.id, version: row.version, limit: 1 }), (page) =>
          Option.map(Arr.head(page.rows), (change) => editorialMetadata(facet, change)),
        ),
    });

  /** One node's listed reads as items: every locale's alternates the others'. */
  const itemsOf = (
    reads: Arr.NonEmptyReadonlyArray<Read<Row, Resource>>,
    alternates: boolean,
    path: Option.Option<string>,
  ): Effect.Effect<ReadonlyArray<DiscoveryItem<Resource>>, E, R> => {
    const listed = Arr.filter(reads, (read) => serveable(read.resource));
    if (!Arr.isReadonlyArrayNonEmpty(listed)) {
      return Effect.succeed<ReadonlyArray<DiscoveryItem<Resource>>>([]);
    }
    const id = listed[0].row.id;
    const locales = Arr.sort(
      Arr.getSomes(Arr.map(listed, (read) => localeOf(read.row))),
      byCodePoint,
    );
    return Option.match(path, {
      onNone: () => Effect.succeed<ReadonlyArray<DiscoveryItem<Resource>>>([]),
      onSome: (canonical) =>
        Effect.forEach(
          listed,
          (read) =>
            Effect.map(editorialFor(read.row), (projectedEditorial): DiscoveryItem<Resource> => {
              const locale = localeOf(read.row);
              return {
                type,
                id,
                path: canonical,
                resource: read.resource,
                metadata: { ...project(read.resource), editorial: projectedEditorial },
                locale,
                alternates: alternates
                  ? Arr.filter(locales, (tag) => !Option.contains(locale, tag))
                  : [],
              };
            }),
          { concurrency: 1 },
        ),
    });
  };

  /** The reads grouped into runs of one node each, in page order. */
  const byNode = (
    reads: ReadonlyArray<Read<Row, Resource>>,
  ): ReadonlyArray<Arr.NonEmptyReadonlyArray<Read<Row, Resource>>> =>
    Arr.isReadonlyArrayNonEmpty(reads)
      ? Arr.groupWith(reads, (self, that) => self.row.id === that.row.id)
      : [];

  const page = (
    request: DiscoveryRequest,
    where: ListFilter<Following>,
    orderBy: ReadonlyArray<{ readonly column: string; readonly direction: "asc" | "desc" }>,
    limit: number,
  ) =>
    anonymous
      .list({
        limit,
        offset: 0,
        total: false,
        includeDeleted: false,
        where:
          request.locale === undefined ? where : and<Following>(where, localeArm([request.locale])),
        orderBy,
      })
      .pipe(Effect.catchTag("InvalidListOrder", (error) => Effect.die(error)));

  const feed = Effect.fn(`${type}.discovery.feed`)(function* (request: DiscoveryRequest) {
    const read = yield* page(
      request,
      request.after === undefined ? always : afterInFeed(feedColumn, localised, request.after),
      localised
        ? [
            { column: feedColumn, direction: "desc" },
            { column: LOCALE_COLUMN, direction: "asc" },
          ]
        : [{ column: feedColumn, direction: "desc" }],
      pageWindow({ limit: request.limit, offset: 0 }).limit,
    );
    const canonical = yield* canonicalPaths(Arr.map(read.rows, (entry) => entry.row.id));
    const items = Arr.flatten(
      yield* Effect.forEach(
        read.rows,
        (entry) => itemsOf([entry], false, HashMap.get(canonical, entry.row.id)),
        { concurrency: 1 },
      ),
    );
    const next =
      read.more === true
        ? yield* Effect.transposeOption(
            Option.map(Arr.last(read.rows), ({ row }) =>
              Effect.map(
                keyOf(type, feedColumn, Option.fromUndefinedOr(row[feedColumn])),
                (key): DiscoveryCursor =>
                  Option.match(localeOf(row), {
                    onNone: () => ({ id: row.id, key }),
                    onSome: (locale) => ({ id: row.id, key, locale }),
                  }),
              ),
            ),
          )
        : Option.none<DiscoveryCursor>();
    return { items, next };
  });

  const sitemap = Effect.fn(`${type}.discovery.sitemap`)(function* (request: DiscoveryRequest) {
    const where = request.after === undefined ? always : gt("id", request.after.id);
    const read = yield* page(
      request,
      where,
      [],
      pageWindow({ limit: request.limit, offset: 0 }).limit,
    );
    const more = read.more === true;
    const runs = byNode(read.rows);
    // A localised page that may end part-way through its last node ends
    // before that node; a page holding only that node reads all of it.
    const complete: ReadonlyArray<Arr.NonEmptyReadonlyArray<Read<Row, Resource>>> =
      !localised || !more
        ? runs
        : runs.length > 1
          ? runs.slice(0, -1)
          : yield* Effect.map(
              page(
                request,
                and<Following>(where, eq("id", read.rows[0]?.row.id ?? "")),
                [],
                MAX_PAGE_LIMIT,
              ),
              (whole) => byNode(whole.rows),
            );
    const canonical = yield* canonicalPaths(
      Arr.map(Arr.flatten(complete), (entry) => entry.row.id),
    );
    const items = Arr.flatten(
      yield* Effect.forEach(
        complete,
        (run) => itemsOf(run, localised, HashMap.get(canonical, run[0].row.id)),
        { concurrency: 1 },
      ),
    );
    const last = Arr.last(Arr.flatten(complete));
    const ended = Option.map(last, ({ row }): DiscoveryCursor => ({
      id: row.id,
      key: Option.none(),
    }));
    // More rows remain past the last complete node when the read was cut short.
    const remains = more || complete.length < runs.length;
    return { items, next: remains ? ended : Option.none() };
  });

  const readRecent = Effect.fn(`${type}.discovery.recent`)(function* (change: VersionChange) {
    const visible = yield* anonymous.publicVersion(change);
    if (Option.isNone(visible) || !serveable(visible.value.current.resource)) return [];
    const path = yield* paths.canonicalOf(change.id);
    if (Option.isNone(path)) return [];
    const projectedEditorial = Option.map(editorial, (facet) => editorialMetadata(facet, change));
    return Arr.filterMap(visible.value.changes, (read) =>
      serveable(read.resource.resource)
        ? Result.succeed<RecentChange<Resource>>({
            type,
            id: change.id,
            path: path.value,
            resource: read.resource.resource,
            metadata: { ...project(read.resource.resource), editorial: projectedEditorial },
            locale: read.locale,
            alternates: [],
            version: change.version,
            action: change.action,
            timestamp: change.timestamp,
            changeNote: change.changeNote,
            minor: change.minor,
          })
        : Result.failVoid,
    );
  });

  const recent: RecentChangesFamily<Resource, E, R> = {
    type,
    versions: (request) => leaf.chain.versions(request),
    read: readRecent,
  };

  return { type, feed, sitemap, recent };
};

// ── Site-wide recent changes ──────────────────────────────────────────

/**
 * Merge Discovery families into one newest-first public-version changelog.
 * The cursor carries each family's raw chain position, so rows thinned by the
 * anonymous, serveability or canonical-path guards never cause a skip or
 * repeat. Family types must be unique.
 *
 * @since 0.4.0
 */
export const defineRecentChanges = <Resource, E, R>(
  families: ReadonlyArray<DiscoveryOps<Resource, E, R>>,
): RecentChangesOps<Resource, E, R> => {
  const duplicate = Arr.findFirst(families, (family, index) =>
    Arr.some(families.slice(0, index), (other) => other.type === family.type),
  );
  if (Option.isSome(duplicate)) {
    throw new DiscoveryDeclarationError({
      message: `recent changes: duplicate family type '${duplicate.value.type}'`,
    });
  }

  interface FamilyState {
    readonly family: RecentChangesFamily<Resource, E, R>;
    after: Option.Option<VersionCursor>;
    readonly buffer: Array<VersionChange>;
    exhausted: boolean;
  }

  const compareHeads: Order.Order<FamilyState> = Order.make((left, right) => {
    const leftRow = left.buffer[0];
    const rightRow = right.buffer[0];
    if (leftRow === undefined || rightRow === undefined) return 0;
    const timestamp = Order.Number(rightRow.timestamp.getTime(), leftRow.timestamp.getTime());
    if (timestamp !== 0) return timestamp;
    const type = byCodePoint(left.family.type, right.family.type);
    if (type !== 0) return type;
    const id = byCodePoint(leftRow.id, rightRow.id);
    return id !== 0 ? id : Order.flip(Order.BigInt)(leftRow.version, rightRow.version);
  });

  const fill = Effect.fnUntraced(function* (
    state: FamilyState,
    request: RecentChangesRequest,
    limit: number,
  ) {
    const raw: { -readonly [K in keyof VersionChangesRequest]: VersionChangesRequest[K] } = {
      limit: Math.min(limit + 1, MAX_PAGE_LIMIT),
    };
    if (Option.isSome(state.after)) raw.after = state.after.value;
    if (request.excludeMinor !== undefined) raw.excludeMinor = request.excludeMinor;
    const page = yield* state.family.versions(raw);
    if (Arr.isReadonlyArrayEmpty(page.rows) && page.more) {
      return yield* Effect.die(
        new DiscoveryDeclarationError({
          message: `${state.family.type}: a raw version page reported more rows but returned none`,
        }),
      );
    }
    state.buffer.push(...page.rows);
    state.exhausted = !page.more;
    return yield* Effect.void;
  });

  const nextCursor = (states: ReadonlyArray<FamilyState>): Option.Option<RecentChangesCursor> =>
    Arr.some(states, (state) => Arr.isReadonlyArrayNonEmpty(state.buffer) || !state.exhausted)
      ? Option.some({
          families: Arr.map(states, (state) => ({
            type: state.family.type,
            after: state.after,
          })),
        })
      : Option.none();

  const changes = Effect.fn("discovery.recentChanges")(function* (request: RecentChangesRequest) {
    const limit = pageWindow({ limit: request.limit, offset: 0 }).limit;
    const states: Array<FamilyState> = Arr.map(families, (family) => ({
      family: family.recent,
      after: Option.flatMap(
        Arr.findFirst(request.after?.families ?? [], (cursor) => cursor.type === family.type),
        (cursor) => cursor.after,
      ),
      buffer: [],
      exhausted: false,
    }));
    const items: Array<RecentChange<Resource>> = [];

    const loop: () => Effect.Effect<void, E, R> = Effect.fnUntraced(function* () {
      if (Arr.length(items) >= limit) return;
      const pending = Arr.filter(
        states,
        (state) => Arr.isReadonlyArrayEmpty(state.buffer) && !state.exhausted,
      );
      yield* Effect.forEach(pending, (state) => fill(state, request, limit), { concurrency: 1 });

      const available = Arr.filter(states, (state) => Arr.isReadonlyArrayNonEmpty(state.buffer));
      if (!Arr.isReadonlyArrayNonEmpty(available)) return;
      const chosen = Arr.min(compareHeads)(available);
      const row = chosen.buffer[0];
      if (row === undefined) return;
      const projected = yield* chosen.family.read(row);
      if (Arr.isReadonlyArrayNonEmpty(items) && Arr.length(items) + Arr.length(projected) > limit) {
        return;
      }
      chosen.buffer.shift();
      chosen.after = Option.some({
        timestamp: row.timestamp,
        id: row.id,
        version: row.version,
      });
      items.push(...projected);
      yield* loop();
    });
    yield* loop();

    return { items, next: nextCursor(states) };
  });

  return { changes };
};

// ── Purge hints ───────────────────────────────────────────────────────

/**
 * What a write invalidates, for the application's Cache-Tag purge: the
 * node and its family's feed and sitemap. `tags` are the conventional tag
 * names (`discovery:<type>`, `node:<type>:<id>`); an application with its
 * own scheme maps `type` and `id` itself.
 *
 * @since 0.2.0
 */
export interface PurgeHint {
  readonly type: string;
  readonly id: string;
  readonly tags: ReadonlyArray<string>;
}

/**
 * An after hook ({@link AfterWriteHook}, run once the write has committed)
 * that emits a {@link PurgeHint} for every write that can change what the
 * family's feed and sitemap list:
 *
 * - on a publish-gated leaf, `publish`, `unpublish`, `delete`, `restore`
 *   and `restoreVersion`; a `create` or `update` changes only the head,
 *   which discovery never reads, so it emits nothing;
 * - on any other leaf, every write: an update may have made a public row
 *   private, so it purges whether or not the row is still listed.
 *
 * A scheduled publication whose stamp arrives later writes nothing and
 * fires no hook; drive that purge from the sweep over `./Publication`'s
 * `duePublications`. A failing `emit` is the hooks' `afterFailure` policy's
 * concern, never the write's.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { purgeHintHook, type PurgeHint } from "@thomasfosterau/pulpit/Discovery";
 *
 * const emitted: Array<PurgeHint> = [];
 * const hook = purgeHintHook<unknown>({
 *   publishGated: true,
 *   emit: (hint) => Effect.sync(() => void emitted.push(hint)),
 * });
 * const event = (action: "update" | "publish") => ({
 *   type: "post",
 *   action,
 *   write: { id: "p-1", version: 1n },
 *   resource: Option.none(),
 *   publication: Option.none(),
 * });
 * Effect.runSync(hook.run(event("update")));
 * Effect.runSync(hook.run(event("publish")));
 * deepStrictEqual(emitted, [
 *   { type: "post", id: "p-1", tags: ["discovery:post", "node:post:p-1"] },
 * ]);
 * ```
 *
 * @since 0.2.0
 */
export const purgeHintHook = <Resource, E = never, R = never>(options: {
  /** Whether the family's leaf declares the live pointer (`SubtypeDefinition.publication`). */
  readonly publishGated: boolean;
  readonly emit: (hint: PurgeHint) => Effect.Effect<void, E, R>;
}): AfterWriteHook<Resource, E, R> => ({
  name: "discovery.purgeHint",
  run: (event) =>
    options.publishGated && (event.action === "create" || event.action === "update")
      ? Effect.void
      : options.emit({
          type: event.type,
          id: event.write.id,
          tags: [`discovery:${event.type}`, `node:${event.type}:${event.write.id}`],
        }),
});
