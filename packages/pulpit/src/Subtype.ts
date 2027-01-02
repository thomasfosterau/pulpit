/**
 * **The subtype operation factory** — a leaf's CRUD, version history and
 * list, gated by its access kind, over the version chain and a
 * current-version view.
 *
 * The behavioural spec is gardeneria's `apps/api/src/operations/subtype.ts`
 * (`defineNodeSubtypeE`, `LeafAccess`, the gates `requireWriterE` /
 * `requireCreatorE` / `stampOwnerE` / `ownedListFilterE`), its
 * `packages/database/src/guards.ts` (`canViewOwnedE`, `ownedReadScopeE`) and
 * website's `apps/api/src/operations/to-resource.ts`
 * (`loadListVisibilityFilters`, the two-state list predicate). A `#NNN` here
 * names a gardeneria issue.
 *
 * ## Access kinds
 *
 * - `reference` — corpus material. Create / update / delete / restore gate on
 *   the corpus-write rung; when the view has a `visibility` column, reads
 *   show only `public` rows below the view-private rung, apart from the
 *   soft-delete axis, and the `followers` rows whose declared
 *   `followersOfColumn` names the viewer or an account they follow
 *. A
 *   write or history read to an existing row also needs the row to be one
 *   `get` would serve the caller.
 * - `owned` — a member's own row. Create gates on any signed-in account and
 *   stamps the owner; every other write loads the owner and gates on
 *   owner-or-moderator (a missing owner is `NotFound`, never an open gate);
 *   `get` applies `canViewOwned` to the row; `list` applies the same
 *   facts as a {@link ListFilter} (`ownedListFilter`), so the two can
 *   never disagree.
 *
 * ## Invariants
 *
 * - A read (`get` / `getMany` / `list`) answers a hidden row as
 *   {@link NodeNotFound} or omits it, never {@link Forbidden}
 *   (`SEC-AUTH-ENUM-001`): a 403 would confirm the row exists. The write and
 *   history gate ({@link requireWriter}) does answer `Forbidden` for an
 *   existing owned row the caller doesn't own, whatever its visibility, so
 *   it deliberately confirms existence to a signed-in caller (docs/SECURITY.md → "Existence disclosure by the write gates"). On a reference
 *   leaf, a corpus writer's write or history read to a row `get` hides from
 *   them fails `NodeNotFound`, as `get` does, before the chain is reached
 *   (`PUB-009`).
 * - A list's order ({@link ListOrder}) only places the rows its filters
 *   chose: it never changes membership or the total, and a column that is
 *   not sortable (outside the leaf's `sortable` allow-list or, without one,
 *   the view's declared `columns`) fails {@link InvalidListOrder} before
 *   anything is read, never reaching the store.
 * - Soft-deleted rows are visible only to the view-deleted rung, and a list
 *   includes them only when the caller also asked (`includeDeleted`).
 * - A declaration naming columns the view lacks fails closed — nothing lists,
 *   and `get` / `getMany` show nothing.
 * - The follower seam, when a runtime does not provide one, answers "nobody
 *   follows anybody" — a `followers` row is then its owner's and the rung's
 *   alone. Fail closed.
 *
 * ## Lifecycle hooks (`./Hooks`)
 *
 * A leaf's write side effects compose as {@link LifecycleHooks}:
 * before hooks run inside each write, after its gate and before the append,
 * and may transform the patch or refuse the write ({@link WriteRejected});
 * after hooks run in `./SubtypeHandlers` once the write's transaction
 * has returned, and never fail it. The cache write-through is the first
 * after hook (`cacheWriteThrough`). Events fire on explicit writes
 * only: a future `publishedAt` arriving emits nothing (`./Publication`'s
 * `duePublications` drives an application's sweep instead).
 *
 * ## Seams
 *
 * Three things the kernel does not own, each an explicit parameter rather
 * than an import (see docs/seams.md for each one's expected
 * shape and which package, if any, fills it):
 *
 * - the **viewer** and the **role axes** ({@link Viewer}, {@link AccessPolicy})
 *   and the **follower** answer — effect-auth's session context, role ladder
 *   and `IsFollower` / `IsMember`. The row predicates and the read scope's
 *   kind are decided by effect-auth's `OwnedAccess` / `ReferenceAccess`
 *, through an internal bridge that keeps these seams as the
 *   kernel's signatures;
 * - the **current-version view** ({@link LeafStore}) — a SQL store over
 *   the tree's current-version views (pulpit-pg's `makeLeafStores`);
 * - the **handlers config** the factory's operations plug into
 *   (`./SubtypeHandlers`' `subtypeHandlers`) — the record a JSON:API server's resource
 *   handlers are expected to accept (effect-jsonapi's `ResourceHandlers`,
 *   wired by `subtypeResourceHandlers`), with the write-through to
 *   the resource cache the application fills.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#subtype.
 *
 * @copyright Thomas Foster
 * @module pulpit/subtype
 * @since 0.1.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Declaration from "./internal/declaration-error.ts";
import {
  requireCreator,
  requireWriter,
  type AreaModerators,
  type LeafAccess,
  type ReadableRule,
} from "./Access.ts";
import { EDITORIAL_COLUMNS, editorialViolation, type EditorialFacet } from "./Editorial.ts";
import {
  always,
  and,
  anyOf,
  eq,
  isAlways,
  locale as localeIn,
  LOCALE_COLUMN,
  MAX_PAGE_LIMIT,
  MAX_SET_VALUES,
  never,
  or,
  pageWindow,
  type ListFilter,
  type Page,
} from "./Filter.ts";
import { noHooks, WriteRejected, type LifecycleHooks } from "./Hooks.ts";
import type { LocaleLevel, LocalisedResource } from "./Localisation.ts";
import type { PublicationFact, PublicationStore } from "./Publication.ts";
import type { SearchProjection } from "./Search.ts";
import {
  defineVersionChain,
  MAX_HISTORY_LIMIT,
  NodeNotFound,
  VersionNotFound as VersionNotFoundError,
  type ChainAppendEvent,
  type ChainPatch,
  type ChainState,
  type ChainWrite,
  type ColumnValue,
  type LocalePatch,
  type LocaleStates,
  type NodeAlreadyExists,
  type Precondition,
  type StaleVersion,
  type VersionAction,
  type VersionChain,
  type VersionChange,
  type VersionComparison,
  type VersionConflict,
  type VersionNotFound,
  type VersionSnapshot,
  type VersionWriteMetadata,
  type WriteAction,
} from "./VersionChain.ts";
import type {
  AccessPolicy,
  FollowerSeam,
  Forbidden,
  Unauthorized,
  Viewer,
  ViewerAccount,
} from "./Viewer.ts";
import { snapshotOf } from "./internal/chain-reads.ts";
import { knownViewer, knownViewerOf } from "./internal/delegated-access.ts";
import { byCodePoint } from "./internal/list-order.ts";
import {
  accessColumns,
  checkLocaleLevel,
  localeViolation,
  PUBLICATION_COLUMNS,
} from "./internal/locale-level.ts";
import { canViewOwnedRow, declaresColumns, ownedFacts } from "./internal/owned-columns.ts";
import { asReader, nowDate } from "./internal/plain-rows.ts";
import { listScope, ownHeadsOf, readableFilter, readsEveryHead } from "./internal/read-scope.ts";
import { canViewReferenceRow } from "./internal/reference-columns.ts";
import { runBefore, runBeforeLocales } from "./internal/run-hooks.ts";

const memoizedFollowers = <E, R>(seam: FollowerSeam<E, R>): FollowerSeam<E, R> => {
  const answers = MutableHashMap.empty<string, MutableHashMap.MutableHashMap<string, boolean>>();
  return {
    ...seam,
    isFollower: (followerId, ownerId) =>
      Effect.suspend(() => {
        const held = Option.flatMap(MutableHashMap.get(answers, followerId), (owners) =>
          MutableHashMap.get(owners, ownerId),
        );
        if (Option.isSome(held)) return Effect.succeed(held.value);
        return Effect.map(seam.isFollower(followerId, ownerId), (answer) => {
          const owners = Option.getOrElse(MutableHashMap.get(answers, followerId), () =>
            MutableHashMap.empty<string, boolean>(),
          );
          void MutableHashMap.set(owners, ownerId, answer);
          void MutableHashMap.set(answers, followerId, owners);
          return answer;
        });
      }),
  };
};

// ── Errors ────────────────────────────────────────────────────────────

/**
 * A list order the leaf does not sort by: a key whose column is not sortable
 * (outside the leaf's `sortable` allow-list or, without one, outside the
 * view's declared `LeafStore.columns`), a direction other than `asc` /
 * `desc`, or input not shaped as an order at all (an `orderBy` that is not
 * an array, a key that is not an object, a `column` that is not a string).
 * The wire's 400. The order is checked before the viewer or anything else is
 * read, so it says nothing about any row, but **it does say which columns
 * are sortable**: without a `sortable` allow-list, that a name is (or is
 * not) one of the view's columns. `column` is the caller's own key, never
 * passed to the store, or `""` when the key carries no string column
 *.
 *
 * @since 0.1.0
 */
export class InvalidListOrder extends Schema.TaggedError<
  InvalidListOrder,
  { readonly brand: unique symbol }
>()("InvalidListOrder", {
  type: Schema.String,
  column: Schema.String,
}) {}

/**
 * A leaf declared against the rules: a `sortable`, `search` or `locales`
 * entry that is not one of its view's `LeafStore.columns`, or a translated
 * column the read gate reads. Thrown by {@link defineSubtype} when the leaf
 * is declared, and by `./Search`'s `defineSearchProjection` and
 * `./Localisation`'s `defineLocaleLevel` for a malformed declaration; never an
 * Effect failure, like `./Edges`' `EdgeDeclarationError`: a misspelt allow-list
 * entry must stop its module loading rather than silently leave a column
 * unsortable.
 *
 * @since 0.1.0
 */
export const SubtypeDeclarationError = Declaration.SubtypeDeclarationError;
/** @since 0.1.0 */
export type SubtypeDeclarationError = Declaration.SubtypeDeclarationError;

// ── The current-version view seam ─────────────────────────────────────

/**
 * A current-version view row: its node id, its head `version` and `action`,
 * and the leaf's columns. The view projects `version` from the head row
 *, so a read carries the version an `If-Match` must name: a
 * mapper stamps it on the wire with {@link versionMeta}, and a
 * single-resource response's `ETag` is {@link versionEtag}. `id`, `version`
 * and `action` are the view's own, so no leaf column may take those names.
 *
 * @since 0.1.0
 */
export interface LeafRow {
  readonly id: string;
  /** The head version, the one an update's `expectedVersion` names. */
  readonly version: bigint;
  readonly action: VersionAction;
  readonly [column: string]: ColumnValue;
}

/**
 * The resource-object `meta` a {@link SubtypeDefinition.toResource} mapper
 * stamps: the row's head version as a decimal string (`bigint` has no JSON
 * form). It reaches only a resource the read already serves the viewer, so it
 * discloses nothing about a hidden row (`SEC-AUTH-ENUM-001`); what it does
 * disclose about a shown one is how many versions its chain holds.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { versionMeta } from "@thomasfosterau/pulpit/Subtype";
 *
 * const row = { id: "post-1", version: 3n, action: "update" as const, title: "Hello" };
 * const resource = { type: "posts", id: row.id, meta: versionMeta(row) };
 * strictEqual(resource.meta.version, "3");
 * ```
 *
 * @since 0.1.0
 */
export const versionMeta = (row: Pick<LeafRow, "version">): VersionMeta => ({
  version: String(row.version),
});

/**
 * The resource-object `meta` {@link versionMeta} stamps: the head version as
 * a decimal string.
 *
 * @since 0.1.0
 */
export interface VersionMeta {
  readonly version: string;
}

/**
 * What {@link versionEtag} reads: a resource object, by its optional `meta`.
 *
 * @since 0.1.0
 */
export interface VersionedResource {
  // oxlint-disable-next-line effect/prefer-option-over-null -- a wire contract: a JSON:API resource object's optional `meta`, read structurally off effect-jsonapi's resource objects, which spell it `?: T | undefined`, so a bare `?: object` would refuse them
  readonly meta?: object | undefined;
}

/**
 * One publicly readable historical resource, in its locale when it has one.
 *
 * @since 0.4.0
 */
export interface VersionResource<Resource> {
  readonly resource: Resource;
  readonly locale: Option.Option<string>;
}

/**
 * A node's current public resource and its publicly readable resources at one historical version.
 *
 * @since 0.4.0
 */
export interface PublicVersion<Resource> {
  readonly current: Resource;
  readonly changes: ReadonlyArray<VersionResource<Resource>>;
}

// A version is a non-negative integer with no leading zero: anything else in
// `meta.version` is not one this kernel stamped.
const StampedVersion = Schema.Struct({
  meta: Schema.Struct({
    version: Schema.String.check(
      Schema.isPattern(/^(?:0|[1-9][0-9]*)$/, { description: "a head version in decimal" }),
    ),
  }),
});

/**
 * A single-resource response's `ETag` header value, read from the
 * resource's `meta.version` ({@link versionMeta}): a strong tag (`"3"`)
 * whose value is the head version, so the `If-Match` a client echoes names
 * the version its write expects ({@link UpdateRequest.expectedVersion}; the
 * header's mapping onto it is effect-jsonapi's, which 0.17.0 lacks). None when the value carries no
 * decimal `meta.version`; a collection response takes none, having no single
 * version to tag. Never fails.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Option } from "effect";
 * import { versionEtag } from "@thomasfosterau/pulpit/Subtype";
 *
 * const read = { type: "posts", id: "post-1", meta: { version: "3" } };
 * strictEqual(Option.getOrElse(versionEtag(read), () => "none"), '"3"');
 * const unstamped = { type: "posts", id: "post-1", meta: {} };
 * strictEqual(Option.isNone(versionEtag(unstamped)), true);
 * ```
 *
 * @since 0.1.0
 */
export const versionEtag = (resource: VersionedResource): Option.Option<string> =>
  Option.map(
    Schema.decodeUnknownOption(StampedVersion)(resource),
    ({ meta }) => `"${meta.version}"`,
  );

const emptyPage = <A>(request: { readonly total?: boolean }): Page<A> =>
  request.total === false ? { rows: [], more: false } : { rows: [], total: 0 };

/**
 * One key of a list's order: a column of the leaf's current-version view and
 * its direction. A list sorts by its keys in turn with a `NULL` (or absent)
 * column after every value in **both** directions (`NULLS LAST`, which
 * PostgreSQL's `DESC` does not default to), then by `id` ascending, so the
 * order is total and an offset page never skips or repeats a row. A string
 * sorts by code point (SQL's `COLLATE "C"`), a number or `bigint` by value, a
 * boolean `false` first and a `Date` by its instant; `id` closes in byte
 * order too.
 *
 * **Only scalar orderable columns.** A sort key's column must hold one
 * scalar orderable type: text, numeric, boolean, timestamp or bigint. A
 * `json` / `jsonb` or array column is outside the contract (PostgreSQL
 * refuses to order `json` and orders `jsonb` by its own rules, which no
 * fake reproduces), so neither an adapter nor a leaf's `sortable` list may
 * offer one.
 *
 * **What an order discloses.** The column need not be one the resource
 * exposes: without a `sortable` allow-list on the leaf
 * ({@link SubtypeDefinition.sortable}), **every** declared view column is
 * sortable, so a caller can rank the rows it may already see by a column the
 * API never shows it, and an {@link InvalidListOrder} tells it which names
 * are view columns. No hidden row, nor any total, is revealed.
 *
 * @since 0.1.0
 */
export interface ListOrder {
  /** A sortable column of the view; any other fails the list with {@link InvalidListOrder}. */
  readonly column: string;
  readonly direction: "asc" | "desc";
}

/**
 * What `LeafStore.distinct` reads: the column, the rows' filter and the page
 * window over the distinct values.
 *
 * @since 0.1.0
 */
export interface DistinctQuery {
  readonly column: string;
  readonly where: ListFilter;
  readonly limit: number;
  readonly offset: number;
  /** Omit the exact distinct total and report `more` instead. */
  readonly total?: boolean;
}

/**
 * What a localised list reads: a `LeafStore.list` query plus
 * the negotiated locale preferences, most preferred first. Over a
 * localised view's `(id, locale)` rows it is **one row per node**: of the
 * node's rows matching `where` whose locale is one of `locales`, the one
 * whose locale comes first in `locales`. A node carrying none of them is
 * absent. The chosen rows are then ordered and paged as `LeafStore.list`
 * orders them, and `total` counts nodes, not locale rows, by default. With
 * `total: false`, `more` reports whether another node exists instead. In SQL:
 *
 * ```sql
 * SELECT * FROM (
 *   SELECT DISTINCT ON (id) * FROM view
 *   WHERE <where> AND locale = ANY($locales)
 *   ORDER BY id, array_position($locales, locale)
 * ) chosen
 * ORDER BY <orderBy>, id LIMIT $limit OFFSET $offset
 * ```
 *
 * @since 0.2.0
 */
export interface LocalisedListQuery {
  readonly where: ListFilter;
  readonly orderBy: ReadonlyArray<ListOrder>;
  readonly limit: number;
  readonly offset: number;
  /** The locale tags to choose among, most preferred first; empty chooses none. */
  readonly locales: ReadonlyArray<string>;
  /** Omit the exact node total and report `more` instead. */
  readonly total?: boolean;
}

/**
 * The read seam over a leaf's fail-closed current-version view, plus the
 * owner stamp. `columns` is the view's column set — what the owned filter
 * checks its declaration against.
 *
 * @since 0.1.0
 */
export interface LeafStore<Row extends LeafRow, E, R> {
  /** The view's column names; an owned declaration naming a column outside this set reads nothing (`get`, `getMany` or `list`). */
  readonly columns: HashSet.HashSet<string>;
  /** One row of the current-version view by id, or none. Applies no visibility policy. */
  readonly get: (id: string) => Effect.Effect<Option.Option<Row>, E, R>;
  /** One `id = ANY($ids)` read, never `ids.length` sequential gets. */
  readonly getMany: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<Row>, E, R>;
  /**
   * The page under `where`, ordered totally by `orderBy` and then `id`:
   * `ORDER BY <column> ASC|DESC NULLS LAST, …, id ASC`, every string key
   * under `COLLATE "C"` (see {@link ListOrder}). By default the page carries
   * the unpaged total; with `total: false`, it carries `more` instead.
   * `orderBy` arrives checked: each column is in `columns`, each direction
   * `asc` or `desc`, no column twice; empty is `id` ascending alone. The
   * order never changes which rows match `where`, nor the default `total`.
   */
  readonly list: (query: {
    readonly where: ListFilter;
    readonly orderBy: ReadonlyArray<ListOrder>;
    readonly limit: number;
    readonly offset: number;
    /** Omit the exact total and report `more` instead. */
    readonly total?: boolean;
  }) => Effect.Effect<Page<Row>, E, R>;
  /**
   * The localised list read: one row per node, in the node's
   * most preferred locale it carries (see {@link LocalisedListQuery} for
   * the contract and its SQL shape). Applies no visibility policy. A view
   * without a locale level has no locale rows, so it reads none.
   *
   * @since 0.2.0
   */
  readonly listLocalised: (query: LocalisedListQuery) => Effect.Effect<Page<Row>, E, R>;
  /**
   * The distinct values of `column` among the view rows matching `where`
   *: `SELECT DISTINCT <column> … WHERE <where> AND <column> IS
   * NOT NULL ORDER BY <column> COLLATE "C" LIMIT … OFFSET …`, with the
   * unpaged distinct count as `total` by default, or `more` with
   * `total: false`. Only string values are distinct values; a `NULL` or
   * non-string one is none. Applies no visibility policy.
   */
  readonly distinct: (query: DistinctQuery) => Effect.Effect<Page<string>, E, R>;
  /** The owner of an owned node (`core.node_owner`), or none. */
  readonly ownerOf: (id: string) => Effect.Effect<Option.Option<string>, E, R>;
  /** Record a freshly created owned node's owner. */
  readonly stampOwner: (id: string, ownerId: string) => Effect.Effect<void, E, R>;
}

// ── The publication lifecycle seam ────────────────────────────────────

/**
 * A publish-gated leaf's live-version view, beside its current-version
 * `LeafStore`: per node, the row at the version its effective publication
 * fact names, carrying that version as its `version` (the representation
 * it serves, so its `meta.version` and ETag change only when what readers
 * see does, and never disclose an unpublished edit), the node's head
 * `action` (so a tombstone hides it too), `draft: false`, and that fact's
 * `at` as the row's publication stamp.
 * A node with no live version (never published, or unpublished) has no
 * row: `get` answers none and `getMany` omits it. Applies no visibility
 * policy.
 *
 * @since 0.1.0
 */
export interface LiveView<Row extends LeafRow, E, R> extends Pick<
  LeafStore<Row, E, R>,
  "get" | "getMany"
> {
  /**
   * `LeafStore.distinct` over the rows {@link LiveView.list} chooses for
   * the same `headFor`: a node counts with the row the viewer
   * reads, its head or its live version, or not at all.
   */
  readonly distinct: (
    query: DistinctQuery & { readonly headFor: ListFilter },
  ) => Effect.Effect<Page<string>, E, R>;
  /**
   * The page under `where`, ordered as `LeafStore.list` orders, over one
   * row per node chosen per viewer: the **head** row (as the current-version
   * view has it, with `draft` = no live version) for a node whose head
   * matches `headFor` (the viewer's own rows), else the live row, else
   * none.
   */
  readonly list: (
    query: Parameters<LeafStore<Row, E, R>["list"]>[0] & {
      readonly headFor: ListFilter;
    },
  ) => Effect.Effect<Page<Row>, E, R>;
  /**
   * `LeafStore.listLocalised` over the rows {@link LiveView.list} chooses
   * for the same `headFor`: per node its head (for `headFor`)
   * or its live version, then that version's most preferred locale row.
   *
   * @since 0.2.0
   */
  readonly listLocalised: (
    query: LocalisedListQuery & { readonly headFor: ListFilter },
  ) => Effect.Effect<Page<Row>, E, R>;
}

/**
 * A leaf's opt-in to the live pointer (`publishGated`): its live view, its publication log, and the request's
 * preview grant. Without it, head and live are one.
 *
 * @since 0.1.0
 */
export interface PublicationDeclaration<Row extends LeafRow, E, R> {
  readonly live: LiveView<Row, E, R>;
  readonly facts: PublicationStore<E, R>;
  /**
   * The node id this request holds a preview grant for (a signed, expiring
   * token the application or effect-web verified): `get` of exactly that
   * node serves its head, whoever asks, unless it is tombstoned. Signing
   * and verifying the token is the application's. Absent, no request
   * previews.
   */
  readonly preview?: Effect.Effect<Option.Option<string>, never, R>;
}

/**
 * What `publish` / `unpublish` report: the fact recorded, and the node's
 * head version when it was.
 *
 * @since 0.1.0
 */
export interface PublicationWrite {
  readonly fact: PublicationFact;
  readonly head: bigint;
}

/**
 * A publication operation on a node with no live version (`discardDraft`
 * with nothing published): the wire's 409.
 *
 * @since 0.1.0
 */
export class NotPublished extends Schema.TaggedError<
  NotPublished,
  { readonly brand: unique symbol }
>()("NotPublished", {
  type: Schema.String,
  id: Schema.String,
}) {}

/**
 * What `publish` makes live, and when.
 *
 * @since 0.1.0
 */
export interface PublishOptions {
  /** The version to make live; the head when omitted. */
  readonly version?: bigint;
  /** When it takes effect; now when omitted, and a future instant schedules it. */
  readonly at?: Date;
}

/**
 * A publish-gated leaf's publication operations. Each runs the leaf's write
 * gate first, and its before hooks (with action `publish` / `unpublish`,
 * an empty patch whose return is ignored: a publication writes no
 * version) before recording; a refusing hook records nothing.
 *
 * @since 0.1.0
 */
export interface PublicationOps<E, R> {
  /**
   * Make `version` (the head when omitted) live at `at` (now when
   * omitted; a future instant schedules it, and readers see it once it
   * arrives). Fails as `update` does at the gate, `NodeNotFound` for a
   * missing or tombstoned node, and `VersionNotFound` for a version that
   * has no row or is a tombstone. Its lifecycle event fires now, not when
   * `at` arrives.
   */
  readonly publish: (
    id: string,
    options?: PublishOptions,
  ) => Effect.Effect<
    PublicationWrite,
    Gate | WriteRejected | NodeNotFound | VersionNotFound | E,
    R
  >;
  /**
   * Take the node's live version down, now. Fails as `update` does at the
   * gate, and `NodeNotFound` for a node with no versions.
   */
  readonly unpublish: (
    id: string,
  ) => Effect.Effect<PublicationWrite, Gate | WriteRejected | NodeNotFound | E, R>;
  /**
   * Throw the unpublished head away: append the live version's state as a
   * new version (`restoreVersion`, never a rewrite). A head that already is
   * the live version writes nothing. Fails `NotPublished` without a live
   * version, and as `restoreVersion` does.
   */
  readonly discardDraft: (
    id: string,
    precondition?: Precondition,
  ) => Effect.Effect<
    ChainWrite,
    | Gate
    | WriteRejected
    | NodeNotFound
    | NotPublished
    | VersionNotFound
    | StaleVersion
    | VersionConflict
    | E,
    R
  >;
  /** The node's publication facts, oldest first; gated like `getVersion` (`READ-009`). */
  readonly facts: (
    id: string,
  ) => Effect.Effect<ReadonlyArray<PublicationFact>, Gate | NodeNotFound | E, R>;
  /**
   * The pending scheduled publication of each of `ids`: per
   * node, the most recently recorded `publish` whose `at` is still ahead of
   * the `Clock`, which no later record overtakes (see
   * {@link PublicationStore.scheduled}), in one batched read
   * (`PERF-DB-001`). Only nodes the viewer reads the **head** of appear (the
   * view-private rung, a reference leaf's corpus writers, a row's own
   * owner), and only those that are visible and not tombstoned, so a reader
   * below them learns nothing of an unpublished schedule and a hidden or
   * missing id is simply absent (`SEC-AUTH-ENUM-001`). A node already live
   * with a newer version scheduled appears too: its pending fact is the
   * schedule. Fails only with the store's `E`.
   *
   * @since 0.2.0
   */
  readonly scheduled: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<HashMap.HashMap<string, PublicationFact>, E, R>;
}

// ── The factory ───────────────────────────────────────────────────────

/**
 * A key's column when it is an object with a string `column`, else `""`.
 * Typed as the request types it, but read as a caller may really send it.
 */
const columnOf = (key: ListOrder | ReadonlyArray<ListOrder>): string =>
  Predicate.isObject(key) && Predicate.isString(key.column) ? key.column : "";

/**
 * A list request's order as the store receives it: an array whose every key
 * is an object with a sortable string `column` and a direction `asc` or
 * `desc`, or {@link InvalidListOrder} for the first key that isn't (or for an
 * `orderBy` that is no array), so no unsortable name reaches SQL and no
 * out-of-type input dies. A repeated column is dropped (its first key
 * already ordered every tie it could), which bounds the keys by the view's
 * columns; each key is rebuilt, so nothing but `column` and `direction`
 * reaches the store.
 */
const checkedOrder = (
  type: string,
  isSortable: (column: string) => boolean,
  keys: ReadonlyArray<ListOrder>,
): Effect.Effect<ReadonlyArray<ListOrder>, InvalidListOrder> => {
  // The request's types are not checked at runtime: a decoded query or an
  // untyped caller can send any value here, so every guard reads it as such.
  const isKey = (key: ListOrder): boolean =>
    Predicate.isObject(key) &&
    Predicate.isString(key.column) &&
    isSortable(key.column) &&
    (key.direction === "asc" || key.direction === "desc");
  // A boolean, not a guard: narrowing a typed array to `Array<unknown>` would lose its keys' type.
  const isList = (value: ReadonlyArray<ListOrder>): boolean => Array.isArray(value);
  if (!isList(keys)) return Effect.fail(new InvalidListOrder({ type, column: columnOf(keys) }));
  return Option.match(
    Array.findFirst(keys, (key) => !isKey(key)),
    {
      onNone: () =>
        Effect.succeed(
          Array.map(
            Array.dedupeWith(keys, (self, that) => self.column === that.column),
            ({ column, direction }): ListOrder => ({ column, direction }),
          ),
        ),
      onSome: (key) => Effect.fail(new InvalidListOrder({ type, column: columnOf(key) })),
    },
  );
};

/**
 * The leaf's sortable-column test, its `sortable` allow-list checked against
 * the view's columns once, when the leaf is declared: an entry outside them
 * throws {@link SubtypeDeclarationError}. Without an allow-list, every
 * declared view column is sortable.
 */
const sortableColumns = (
  type: string,
  columns: HashSet.HashSet<string>,
  sortable?: ReadonlyArray<string>,
): ((column: string) => boolean) => {
  if (sortable === undefined) return (column) => HashSet.has(columns, column);
  const undeclared = Array.findFirst(sortable, (column) => !HashSet.has(columns, column));
  if (Option.isSome(undeclared)) {
    throw new SubtypeDeclarationError({
      message: `${type}: sortable names '${undeclared.value}', which is not a column of the view`,
    });
  }
  return (column) => Array.contains(sortable, column);
};

/**
 * A version a write has just appended, as {@link SubtypeDefinition.appended}
 * is given it.
 *
 * @since 0.5.0
 */
export interface AppendedVersion extends ChainWrite {
  /** What the write did; a discarded draft is a `restoreVersion`. */
  readonly action: WriteAction;
}

/**
 * A leaf's declaration: its type and access, its seams, and its row → resource mapper.
 *
 * @since 0.1.0
 */
export interface SubtypeDefinition<Row extends LeafRow, Resource, E, R> {
  /** The leaf's JSON:API wire type — names spans and tags `NodeNotFound`. */
  readonly type: string;
  /** How the leaf is gated: `reference` corpus material or `owned` per-member rows. */
  readonly access: LeafAccess;
  /** The leaf's version chain, which every write appends through and every history read reads. */
  readonly chain: VersionChain<E, R>;
  /** The current-version view the reads and lists go through, plus the owner stamp. */
  readonly leaves: LeafStore<Row, E, R>;
  /** The request's viewer (effect-auth's session context). */
  readonly viewer: Effect.Effect<Viewer, never, R>;
  /** The application's role axes. */
  readonly policy: AccessPolicy;
  /** The follower seam; `nobodyFollows` when the runtime provides none. */
  readonly followers: FollowerSeam<E, R>;
  /**
   * Shape a view row into the resource for the viewer reading it (sync;
   * links resolved by the caller's mapper). The viewer decides only what the
   * resource shows of a row they may already read, a private link left out
   * for instance. What a public cache holds is always shaped for the
   * anonymous viewer (`CACHE-AUTH-005`).
   */
  readonly toResource: (row: Row, viewer: Viewer) => Resource;
  /**
   * The leaf's own read rule beyond its access kind: a filter every read is
   * narrowed by, so a row it refuses is missing to `get`, `getMany`, `list`,
   * their localised forms, `owners`, a search scope and the public reads
   * alike (`SEC-AUTH-ENUM-001`). It narrows and never widens. Omitted, the
   * access kind alone decides. A predicate that should hide a row from lists
   * and still serve it by id is a {@link ListRequest.where} instead.
   *
   * The store answers it, so it may test a relation (`membersWhere`): a row
   * whose parent is deleted or private, for instance. `includeDeleted` is
   * whether this read shows the viewer deleted rows: what a list asked for,
   * and always true by id, for a viewer on the view-deleted rung; false for
   * anyone else. Return {@link always} for a viewer it doesn't narrow, and a
   * read by id costs nothing more.
   *
   * On a localised leaf it may name shared columns only, and a node with no
   * locale matches nothing but `always`. A preview grant bypasses it. An edge
   * end reads its node by access alone, so a family over this leaf adds the
   * rule to its own `where`. A rule over another node goes stale in a cache
   * when that node changes: evict this one's entry then.
   *
   * @since 0.5.0
   */
  readonly readable?: ReadableRule;
  /**
   * Who moderates a row through its area (`./AreaRoles`' `areaModerators`):
   * an account that is a moderator of one forum category, say. In their
   * area they read unapproved rows as if approved, and pass the write gate,
   * so they may decide on, edit, delete and read the history of any row
   * there whose visibility shows it to them. A private row or a draft stays
   * closed to them, and so does a head that is not live on a publish-gated
   * leaf. Owned leaves only.
   *
   * Give the same moderators to the leaf's `moderationHook` and
   * `defineModeration`, or they can read an unapproved row and not decide.
   *
   * @since 0.7.0
   */
  readonly areaModerators?: AreaModerators<E, R>;
  /**
   * Run in the caller's transaction once a write to an existing node has
   * passed its gate, before its head is read: a row lock, so two writers
   * queue instead of one failing `VersionConflict`. `update`, `restore`,
   * `delete`, `restoreVersion` and the publication operations run it;
   * `create` has no node to lock. Its failure stops the write.
   *
   * @since 0.5.0
   */
  readonly lock?: (id: string) => Effect.Effect<void, E, R>;
  /**
   * Run in the caller's transaction after a write appended its version, for
   * rows of the application's that follow the version (a snapshot table's).
   * Its failure fails the write, so the version and those rows commit
   * together or not at all. A write that appended nothing (deleting a
   * deleted node, publishing) doesn't run it. For effects outside the
   * transaction, use an after hook ({@link SubtypeDefinition.hooks}).
   *
   * @since 0.5.0
   */
  readonly appended?: (write: AppendedVersion) => Effect.Effect<void, E, R>;
  /**
   * The columns a list may sort by ({@link ListRequest.orderBy}); each must
   * be one of the view's `LeafStore.columns`, holding a scalar orderable
   * type (text, numeric, boolean, timestamp or bigint, never `json` /
   * `jsonb` or an array), or {@link defineSubtype} throws
   * {@link SubtypeDeclarationError}. An order key on any other column fails
   * {@link InvalidListOrder}. With a list, `id` sorts only if listed; `[]`
   * admits only the default `id`-ascending order, so any non-empty
   * {@link ListRequest.orderBy} fails {@link InvalidListOrder}.
   *
   * **Omitted, every declared view column is sortable**, the columns the
   * resource never shows included. That default discloses two things to any
   * caller: the ranking, among the rows it may already see, by any view
   * column (a `rank` or a moderation score it can't read), and, through
   * {@link InvalidListOrder}'s 400, which names are view columns. It never
   * reveals a hidden row nor changes a total (`SEC-AUTH-ENUM-001`). Declare
   * the list to sort only by what the resource exposes.
   */
  readonly sortable?: ReadonlyArray<string>;
  /**
   * The leaf's lifecycle hooks, read per write: an Effect, so the
   * application can hold them in a `Context` service and provide it with a
   * `Layer`. The before hooks run inside every write; the after hooks run in
   * `subtypeHandlers` once its transaction has committed. Omitted, the
   * leaf has none ({@link noHooks}), and a write reads nothing extra.
   */
  readonly hooks?: Effect.Effect<LifecycleHooks<Resource, E, R>, never, R>;
  /**
   * The leaf's searchable projection (`defineSearchProjection`), the
   * same declaration the application's search-view generator reads. Each
   * field and the language column must be a column of the view, or
   * {@link defineSubtype} throws {@link SubtypeDeclarationError}. Omitted,
   * the leaf is not searched.
   */
  readonly search?: SearchProjection;
  /**
   * The leaf's locale level (`defineLocaleLevel`): which of
   * its columns are translated, written and read per locale, while the rest
   * are shared by every locale of the node. Each column, and
   * {@link LOCALE_COLUMN}, must be a column of the view, or
   * {@link defineSubtype} throws {@link SubtypeDeclarationError}. Omitted,
   * the leaf is not localised and a write carrying a locale is refused.
   */
  readonly locales?: LocaleLevel;
  /**
   * The optional editorial facet ({@link EditorialFacet}). Its three columns
   * must be shared columns of the view, not translated columns, or
   * {@link defineSubtype} throws {@link SubtypeDeclarationError}. Every write
   * is checked against these vocabularies after the leaf's before hooks.
   */
  readonly editorial?: EditorialFacet;
  /**
   * The live pointer, opt-in. With it, the view-private rung,
   * the corpus-write rung on a reference leaf and a row's own owner read
   * the head; everyone else reads the live version (a node with none is
   * hidden from them, which is what `draft` means on such a leaf).
   * Without it, head and live are one.
   */
  readonly publication?: PublicationDeclaration<Row, E, R>;
}

/**
 * A list request, as the decoded query hands it over.
 *
 * @since 0.1.0
 */
export interface ListRequest {
  readonly limit: number;
  readonly offset: number;
  /** Omit the exact total and report `more` instead; omitted reads the total. */
  readonly total?: boolean;
  readonly includeDeleted: boolean;
  /**
   * The family's own extra predicate (a `?filter[published]=`), or `always`.
   * It may test a `MemberSet`, as an edge family's `memberFilter` does, when
   * the leaf's store is given the relation the set names.
   */
  readonly where: ListFilter;
  /**
   * The order, its keys in turn, closed by `id` ascending with `NULL`s last
   * in both directions (see {@link ListOrder}); absent, empty or `null` (as
   * an unchecked caller may send it, the same as absent) is `id` ascending
   * alone. A column that is not sortable (outside the leaf's
   * `sortable` allow-list or, **when the leaf declares none, any view column
   * at all, the ones the resource never shows included**), a direction other
   * than `asc` / `desc`, or input not shaped as an order (no array, a key
   * that is no object, a `column` that is no string) fails the list with
   * {@link InvalidListOrder}, before the viewer is read; a repeated column
   * adds nothing and is dropped. The order discloses the visible rows'
   * ranking by any sortable column, and the 400 which names are sortable;
   * never a hidden row or a total (see {@link SubtypeDefinition.sortable}).
   */
  readonly orderBy?: ReadonlyArray<ListOrder>;
}

type Gate = Unauthorized | Forbidden;

/**
 * What {@link SubtypeOps.owners} reads: the page window, the soft-delete
 * axis as {@link ListRequest.includeDeleted}, and an optional set of
 * account ids to narrow to.
 *
 * @since 0.1.0
 */
export interface OwnersRequest {
  readonly limit: number;
  readonly offset: number;
  /** Omit the exact distinct-owner total and report `more` instead. */
  readonly total?: boolean;
  readonly includeDeleted: boolean;
  readonly among?: ReadonlyArray<string>;
}

/**
 * An update's input: the node, the tri-state patch, an optional expected
 * version and, for an edit that applies an accepted proposal, the
 * contributor the version records as `proposedBy` (`./Proposals`).
 *
 * @since 0.1.0
 */
export interface UpdateRequest extends RestoreRequest {
  readonly proposedBy?: Option.Option<string>;
}

/**
 * A restore's input: the node, the tri-state patch, a localised leaf's
 * per-locale patch and an optional expected version.
 *
 * @since 0.1.0
 */
export interface RestoreRequest extends Precondition {
  readonly id: string;
  readonly patch: ChainPatch;
  /** A localised leaf's per-locale patch; absent, every locale carries forward. */
  readonly locales?: LocalePatch;
}

/**
 * A create's input: a caller-supplied id (minted when none), the initial
 * state and a localised leaf's locale level at version 0.
 *
 * @since 0.1.0
 */
export interface CreateRequest extends VersionWriteMetadata {
  readonly id: Option.Option<string>;
  readonly state: ChainState;
  /** A localised leaf's locale level at version 0; absent, none. */
  readonly locales?: LocaleStates;
  /** The leaf's permanent columns, written once and never versioned; absent, none. */
  readonly stable?: ChainState;
}

/**
 * The operations {@link defineSubtype} produces for one leaf. Every write
 * also fails {@link WriteRejected} when one of the leaf's before hooks
 * refuses it, after the gate and with nothing appended.
 *
 * @since 0.1.0
 */
export interface SubtypeOps<Resource, E, R> {
  /** The leaf's wire type, as declared. */
  readonly type: string;
  /** The access declaration the operations gate by. */
  readonly access: LeafAccess;
  /**
   * The leaf's lifecycle hooks, as {@link SubtypeDefinition.hooks} provides
   * them; `subtypeHandlers` runs their after hooks.
   */
  readonly hooks: Effect.Effect<LifecycleHooks<Resource, E, R>, never, R>;
  /** The publication operations, on a leaf that declares the live pointer. */
  readonly publication: Option.Option<PublicationOps<E, R>>;
  /**
   * The resource as an anonymous reader gets it (the live version on a
   * publish-gated leaf), or none when they can't read it. What a public
   * cache may hold.
   */
  readonly publicResource: (id: string) => Effect.Effect<Option.Option<Resource>, E, R>;
  /**
   * The current anonymous resource and the resources at `change` that the
   * same anonymous reader may see. The node must be publicly readable now;
   * each historical row must pass its own read gate too. On a publish-gated
   * leaf only the currently live version is admitted. A different leaf type,
   * a hidden current node, or a hidden historical version answers none / an
   * empty `changes` list rather than disclosing it (`SEC-AUTH-ENUM-001`).
   */
  readonly publicVersion: (
    change: VersionChange,
  ) => Effect.Effect<Option.Option<PublicVersion<Resource>>, E, R>;
  /**
   * The leaf's write gate on `id`, as `update` runs it: the acting account,
   * or the gate's failure. For a surface outside the chain (a working copy)
   * that must gate like a write. `reading` is for a surface that only reads
   * behind that gate, as the version history does: a suspended account
   * passes it where a write refuses it (`SUSPEND-001`).
   */
  readonly authorize: (
    id: string,
    options?: { readonly reading?: boolean },
  ) => Effect.Effect<ViewerAccount, Gate | NodeNotFound | E, R>;
  /**
   * Create the node at version 0, stamping the viewer as owner on an owned
   * leaf. Fails `Unauthorized` when anonymous, `Forbidden` below the
   * corpus-write rung on a reference leaf, `NodeAlreadyExists` when a
   * caller-supplied id is taken, and `WriteRejected` when the write breaks
   * the leaf's locale level (see {@link SubtypeOps.update}).
   */
  readonly create: (
    input: CreateRequest,
  ) => Effect.Effect<ChainWrite, Gate | WriteRejected | NodeAlreadyExists | VersionConflict | E, R>;
  /**
   * Append a tri-state patch. Fails `Unauthorized` when anonymous,
   * `Forbidden` below the write rung (the corpus-write rung for reference
   * data, owner-or-moderator for an owned row), `NodeNotFound` when an
   * owned row has no owner, when a reference row is one `get` hides from the
   * caller (`PUB-009`), or when the node is unknown or
   * tombstoned, and `StaleVersion` when `input.expectedVersion` is not the
   * head (checked after the gate, so only a writer learns the head).
   *
   * On a localised leaf `input.locales` patches the locale
   * level; the write appends one version of the whole node, however few
   * locales it touches. Fails `WriteRejected`, after the gate and with
   * nothing appended, when the shared patch names a translated column, a
   * locale's patch names a shared one, a locale tag is empty, or a leaf with
   * no locale level is sent a locale.
   */
  readonly update: (
    input: UpdateRequest,
  ) => Effect.Effect<
    ChainWrite,
    Gate | WriteRejected | NodeNotFound | StaleVersion | VersionConflict | E,
    R
  >;
  /**
   * {@link SubtypeOps.update}, except a tombstone does not fail: the node
   * comes back live (`VERSION-CHAIN-006`). Fails as `update` does, apart from
   * the tombstone. On a reference leaf only the view-deleted rung can see a
   * tombstone, so only it can restore one; anyone else gets `NodeNotFound`.
   */
  readonly restore: (
    input: RestoreRequest,
  ) => Effect.Effect<
    ChainWrite,
    Gate | WriteRejected | NodeNotFound | StaleVersion | VersionConflict | E,
    R
  >;
  /**
   * Tombstone the node (idempotent: an already tombstoned node reports
   * `alreadyDeleted: true` and writes nothing, whatever the precondition).
   * Fails `Unauthorized` when anonymous, `Forbidden` below the write rung,
   * `NodeNotFound` when an owned row has no owner, when a reference row
   * (an already tombstoned one included) is one `get` hides from the caller
   * (`PUB-009`), or when the node is unknown, and
   * `StaleVersion` when a live node's head is not
   * `precondition.expectedVersion`.
   */
  readonly delete: (
    id: string,
    precondition?: Precondition,
  ) => Effect.Effect<
    ChainWrite & { readonly alreadyDeleted: boolean },
    Gate | WriteRejected | NodeNotFound | StaleVersion | VersionConflict | E,
    R
  >;
  /**
   * The row as a resource. Fails `NodeNotFound` when it is missing OR hidden
   * from the viewer (`SEC-AUTH-ENUM-001`).
   */
  readonly get: (id: string) => Effect.Effect<Resource, NodeNotFound | E, R>;
  /**
   * The locale-fallback read: the node's row in the first of
   * `locales`, in the caller's order, that the version the viewer reads
   * carries (the head, or on a publish-gated leaf the live version for a
   * viewer who doesn't read the head), with the shared columns joined in.
   * Gated by the node's own read gate alone, exactly as `get` is: draft,
   * visibility and publication are the node's, shared by its locales, so no
   * locale is ever hidden on its own. Fails `NodeNotFound` when the node is
   * missing or hidden from the viewer (`SEC-AUTH-ENUM-001`) and when it
   * carries none of `locales` (or the leaf has no locale level), in one
   * read of the locale rows after the gate.
   */
  /**
   * The accounts that own at least one row the viewer may list
   *: the distinct owner column values of exactly the rows
   * {@link SubtypeOps.list} would show for `request` (the same scope, and on
   * a publish-gated leaf the same head-or-live choice), in code-point order,
   * with the distinct total by default, or `more` with `total: false`.
   * `among`, when given, narrows to those account
   * ids (more than `MAX_SET_VALUES` reads none, `SEC-INPUT-003`). A hidden
   * row never contributes its owner (`SEC-AUTH-ENUM-001`). A reference leaf
   * has no owner, so its page is empty. The limit is clamped to
   * {@link MAX_PAGE_LIMIT}. Fails only with the store's `E`.
   */
  readonly owners: (request: OwnersRequest) => Effect.Effect<Page<string>, E, R>;
  readonly getLocalised: (
    id: string,
    locales: ReadonlyArray<string>,
  ) => Effect.Effect<LocalisedResource<Resource>, NodeNotFound | E, R>;
  /**
   * Visible rows by id in their first carried locale, in one localised read;
   * a missing, hidden or untranslated id is simply absent. Preview grants
   * and the head-or-live choice are the same as {@link SubtypeOps.getLocalised}.
   *
   * @since 0.4.0
   */
  readonly getManyLocalised: (
    ids: ReadonlyArray<string>,
    locales: ReadonlyArray<string>,
  ) => Effect.Effect<HashMap.HashMap<string, LocalisedResource<Resource>>, E, R>;
  /** Visible rows by id, in one read; a missing or hidden id is simply absent. */
  readonly getMany: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<HashMap.HashMap<string, Resource>, E, R>;
  /**
   * One page of the rows the viewer may see, in `request.orderBy` closed by
   * `id` (`NULL`s last; see {@link ListOrder}). The page carries the unpaged
   * total by default, or `more` with `total: false`. The limit is clamped to
   * {@link MAX_PAGE_LIMIT}. Fails
   * {@link InvalidListOrder}, before the viewer or the store is read, when
   * an order key names a column that is not sortable (see
   * {@link SubtypeDefinition.sortable}) or is not shaped as an order. The
   * order never changes which rows are listed, nor the total
   * (`SEC-AUTH-ENUM-001`).
   */
  readonly list: (request: ListRequest) => Effect.Effect<Page<Resource>, InvalidListOrder | E, R>;
  /**
   * {@link SubtypeOps.list} for a localised leaf, falling back per node
   *: one item per node the viewer may list, in the first of
   * `locales` the node carries, each with the locale it was served in. A
   * node carrying none of them is omitted, and `total` counts nodes by
   * default; `total: false` returns `more` instead. It reads under exactly
   * `list`'s scope (the same filter, the same
   * `includeDeleted` rung and, on a publish-gated leaf, the same
   * head-or-live choice), so a hidden row is never served in any locale
   * (`SEC-AUTH-ENUM-001`). Pass the negotiated preferences
   * (`localePreferences`). A leaf without a locale level lists
   * nothing, as {@link SubtypeOps.getLocalised} finds nothing. Fails as
   * `list` does.
   *
   * @since 0.2.0
   */
  readonly listLocalised: (
    request: ListRequest & { readonly locales: ReadonlyArray<string> },
  ) => Effect.Effect<Page<LocalisedResource<Resource>>, InvalidListOrder | E, R>;
  /**
   * Gated like a write (`READ-009`): the history exposes every state,
   * private and deleted included. Fails as `update` does at the gate (on a
   * reference leaf, `NodeNotFound` for a row `get` hides from the caller),
   * then `VersionNotFound` when the version has no row.
   */
  readonly getVersion: (
    id: string,
    version: bigint,
  ) => Effect.Effect<VersionSnapshot, Gate | NodeNotFound | VersionNotFound | E, R>;
  /**
   * The field-level change set from version `from` to version `to`: the
   * chain's `compare` (two version reads and `diffStates`, see
   * {@link VersionComparison}) behind exactly {@link SubtypeOps.getVersion}'s
   * gate (`READ-009`), which both run through, so nothing is read before it
   * passes. Fails as `getVersion` does: `Unauthorized` when anonymous;
   * `Forbidden` below the write rung (owner-or-moderator on an owned row,
   * whatever its visibility; the corpus-write rung on a reference
   * leaf); `NodeNotFound` when an owned row has no owner or a reference row
   * is missing or one `get` hides from the caller, whichever
   * version is asked for; then `VersionNotFound` for whichever version
   * (`from` first) has no row.
   */
  readonly compare: (
    id: string,
    from: bigint,
    to: bigint,
  ) => Effect.Effect<VersionComparison, Gate | NodeNotFound | VersionNotFound | E, R>;
  /**
   * Re-apply the state at `version` as a new version, gated like a write
   * (on a reference leaf, `NodeNotFound` for a row `get` hides from the
   * caller). Fails `VersionNotFound`, before writing anything,
   * when that version
   * cannot be fully reconstructed, and `StaleVersion` when the head is not
   * `precondition.expectedVersion`.
   */
  readonly restoreVersion: (
    id: string,
    version: bigint,
    precondition?: Precondition,
  ) => Effect.Effect<
    ChainWrite,
    Gate | WriteRejected | NodeNotFound | VersionNotFound | StaleVersion | VersionConflict | E,
    R
  >;
}

const actor = (account: ViewerAccount) => Option.some(account.id);

/**
 * The chain the writes go through: the leaf's before hooks and its editorial
 * rules run inside each append.
 */
const boundWriteChain = <Row extends LeafRow, Resource, E, R>(
  definition: SubtypeDefinition<Row, Resource, E, R>,
  hooks: Effect.Effect<LifecycleHooks<Resource, E, R>, never, R>,
  editorial: Option.Option<EditorialFacet>,
) => {
  const { type } = definition;
  const checkedEditorial = (event: ChainAppendEvent, patch: ChainPatch) =>
    Option.match(
      Option.flatMap(editorial, (facet) => editorialViolation(facet, patch)),
      {
        onNone: () => Effect.succeed(patch),
        onSome: (reason) =>
          Effect.fail(new WriteRejected({ type, id: event.id, action: event.action, reason })),
      },
    );
  // Bound only for a leaf that declares hooks or editorial metadata.
  return defineVersionChain<E | WriteRejected, R>(
    type,
    definition.chain,
    definition.hooks === undefined && Option.isNone(editorial)
      ? {}
      : {
          beforeAppend: (event) =>
            Effect.flatMap(
              Effect.flatMap(hooks, ({ before }) =>
                Array.isReadonlyArrayNonEmpty(before)
                  ? Effect.flatMap(knownViewerOf(definition.viewer), (viewer) =>
                      runBefore(before, { ...event, type, viewer }),
                    )
                  : Effect.succeed(event.patch),
              ),
              (patch) => checkedEditorial(event, patch),
            ),
          beforeAppendLocales: (event: ChainAppendEvent) =>
            definition.hooks === undefined
              ? Effect.succeed(event.locales ?? {})
              : Effect.flatMap(hooks, ({ before }) =>
                  Array.isReadonlyArrayNonEmpty(before)
                    ? Effect.flatMap(knownViewerOf(definition.viewer), (viewer) =>
                        runBeforeLocales(before, { ...event, type, viewer }),
                      )
                    : Effect.succeed(event.locales ?? {}),
                ),
        },
  );
};

/** An editorial leaf's view carries every editorial column, none of them translated. */
const checkEditorialColumns = (
  type: string,
  columns: HashSet.HashSet<string>,
  localeLevel: Option.Option<LocaleLevel>,
) => {
  const missing = Array.findFirst(EDITORIAL_COLUMNS, (column) => !HashSet.has(columns, column));
  if (Option.isSome(missing)) {
    throw new SubtypeDeclarationError({
      message: `${type}: editorial column '${missing.value}' is not a column of the view`,
    });
  }
  const translated = Option.flatMap(localeLevel, (level) =>
    Array.findFirst(EDITORIAL_COLUMNS, (column) => Array.contains(level.columns, column)),
  );
  if (Option.isSome(translated)) {
    throw new SubtypeDeclarationError({
      message: `${type}: editorial column '${translated.value}' must be shared, not translated`,
    });
  }
};

/**
 * Which rows of a leaf a viewer reads: the visibility rules, the head or the
 * live version, and the leaf's own read rule. Every operation reads through
 * these, so no two can disagree.
 */
const boundReads = <Row extends LeafRow, Resource, E, R>(
  definition: SubtypeDefinition<Row, Resource, E, R>,
) => {
  const { type, access, leaves, policy, followers } = definition;
  // The view's column set is fixed at bind time, so the owned leaf's
  // declared-column check is answered once, not per row.
  const ownedColumnsDeclared = access.kind === "owned" && declaresColumns(access, leaves.columns);
  /**
   * The row's own visibility, by access kind; the soft-delete axis is checked
   * by the caller. It fails closed exactly where the list filter does, so
   * `get` / `getMany` never serve a row `list` hides (SEC-AUTH-ENUM-001): an
   * owned leaf whose view lacks a declared column shows no row, as
   * `ownedListFilter` lists none; a reference row shows only when the view
   * has no `visibility` column, the viewer holds the view-private rung, its
   * visibility is exactly `public`, or it is exactly `followers` and the
   * viewer is, or follows, the account its declared `followersOfColumn` names, as
   * `referencePrivacyFilter` lists. The reference arm is one
   * shared predicate with `./Edges`' `canViewEndpoint`.
   */
  const rowVisible = (
    viewer: Viewer,
    row: Row,
    audience: FollowerSeam<E, R> = followers,
  ): Effect.Effect<boolean, E, R> => {
    if (access.kind === "reference") {
      return canViewReferenceRow(access, leaves.columns, viewer, policy, audience, row);
    }
    if (!ownedColumnsDeclared) return Effect.succeed(false);
    const facts = ownedFacts(access, row);
    const moderators = definition.areaModerators;
    const shown = canViewOwnedRow(viewer, policy, audience, facts);
    if (!facts.unapproved || moderators === undefined) return shown;
    // An unapproved row reads as an approved one to its area's moderators.
    return Effect.flatMap(shown, (already) =>
      already
        ? Effect.succeed(true)
        : Effect.flatMap(
            canViewOwnedRow(viewer, policy, audience, { ...facts, unapproved: false }),
            (otherwise) => (otherwise ? moderators.admits(viewer, row) : Effect.succeed(false)),
          ),
    );
  };

  const visible = (
    viewer: Viewer,
    row: Row,
    audience: FollowerSeam<E, R> = followers,
  ): Effect.Effect<boolean, E, R> =>
    row.action === "delete" && !Option.exists(knownViewer(viewer), policy.canViewDeleted)
      ? Effect.succeed(false)
      : rowVisible(viewer, row, audience);

  const publication = Option.fromUndefinedOr(definition.publication);

  /** Whether the viewer's rung reads every head (see {@link readsEveryHead}). */
  const readsHeadByRung = (viewer: Viewer): boolean => readsEveryHead(access, policy, viewer);

  /** Whether the viewer reads this node's head: by rung, or as its owner. */
  const readsHeadOf = (viewer: Viewer, head: Row): boolean =>
    readsHeadByRung(viewer) ||
    (access.kind === "owned" &&
      Option.exists(knownViewer(viewer), (account) =>
        Option.contains(ownedFacts(access, head).ownerId, account.id),
      ));

  /**
   * The row the viewer reads for a node whose head is `head`: the head
   * itself, or on a publish-gated leaf, for a viewer who doesn't read it,
   * the live row (none without one).
   */
  const chosenRow = (viewer: Viewer, head: Row): Effect.Effect<Option.Option<Row>, E, R> =>
    Option.match(publication, {
      onNone: () => Effect.succeedSome(head),
      onSome: ({ live }) =>
        readsHeadOf(viewer, head) ? Effect.succeedSome(head) : live.get(head.id),
    });

  /** The heads a viewer below the head-reading rungs reads (see {@link ownHeadsOf}). */
  const ownHeads = (viewer: Viewer): ListFilter => ownHeadsOf(access, viewer);

  /** The leaf's own read rule as a read by id applies it. */
  const ownRule = (viewer: Viewer): ListFilter =>
    readableFilter(Option.fromUndefinedOr(definition.readable), policy, viewer, true);

  /** Distinct values over the rows `list` reads for the viewer: heads, or live rows and their own heads. */
  const distinctFor = (viewer: Viewer, query: DistinctQuery) =>
    Option.match(publication, {
      onNone: () => leaves.distinct(query),
      onSome: ({ live }) =>
        readsHeadByRung(viewer)
          ? leaves.distinct(query)
          : live.distinct({ ...query, headFor: ownHeads(viewer) }),
    });

  /**
   * The rows the leaf's own read rule admits, asked of the store over the
   * rows `list` would read, so a read by id and a list never disagree.
   */
  const admitted = Effect.fnUntraced(function* (viewer: Viewer, rows: ReadonlyArray<Row>) {
    const rule = ownRule(viewer);
    if (isAlways(rule) || !Array.isReadonlyArrayNonEmpty(rows)) return rows;
    const ids = Array.dedupe(Array.map(rows, (row) => row.id));
    const pages = yield* Effect.forEach(
      Array.chunksOf(ids, Math.min(MAX_SET_VALUES, MAX_PAGE_LIMIT)),
      (chunk) =>
        distinctFor(viewer, {
          column: "id",
          where: and(anyOf("id", chunk), rule),
          limit: chunk.length,
          offset: 0,
          total: false,
        }),
      { concurrency: 1 },
    );

    const found = HashSet.fromIterable(Array.flatMap(pages, (page) => page.rows));
    return Array.filter(rows, (row) => HashSet.has(found, row.id));
  });

  /** The rows the viewer may see: by access, then by the leaf's own read rule. */
  const visibleRows = (
    viewer: Viewer,
    rows: ReadonlyArray<Row>,
    audience: FollowerSeam<E, R> = followers,
  ) =>
    Effect.flatMap(
      Effect.filter(rows, (row) => visible(viewer, row, audience)),
      (shown) => admitted(viewer, shown),
    );

  /**
   * The row `get` serves the viewer: a missing or hidden row is the same
   * {@link NodeNotFound} (SEC-AUTH-ENUM-001). `get` and the reference write
   * gate both read through it, so they can never disagree.
   */
  const visibleRow = Effect.fnUntraced(function* (
    viewer: Viewer,
    id: string,
    audience: FollowerSeam<E, R> = followers,
  ) {
    const head = yield* leaves.get(id);
    const row = Option.isSome(head) ? yield* chosenRow(viewer, head.value) : Option.none<Row>();
    const shown = Array.head(yield* visibleRows(viewer, Option.toArray(row), audience));

    return Option.isSome(shown) ? shown.value : yield* new NodeNotFound({ type, id });
  });

  /**
   * Whether the viewer moderates the node's area and may read it there: the
   * area its head is in, and the row they would read, deleted or not.
   */
  const moderatesArea = Effect.fnUntraced(function* (viewer: Viewer, id: string) {
    const moderators = definition.areaModerators;
    if (moderators === undefined) return false;
    const head = yield* leaves.get(id);
    if (Option.isNone(head) || !(yield* moderators.admits(viewer, head.value))) return false;
    const row = yield* chosenRow(viewer, head.value);
    const shown = yield* Effect.filter(Option.toArray(row), (found) => rowVisible(viewer, found));

    return Array.isReadonlyArrayNonEmpty(yield* admitted(viewer, shown));
  });

  /** Whether this request holds a preview grant for `id` (a publish-gated leaf's alone). */
  const previewing = (id: string): Effect.Effect<boolean, never, R> =>
    Option.match(
      Option.flatMapNullishOr(publication, (declared) => declared.preview),
      {
        onNone: () => Effect.succeed(false),
        onSome: (grant) => Effect.map(grant, (granted) => Option.contains(granted, id)),
      },
    );

  /** The rows a viewer reads for these heads: the heads they read, and one live read for the rest. */
  const chosenRows = (viewer: Viewer, heads: ReadonlyArray<Row>) =>
    Option.match(publication, {
      onNone: () => Effect.succeed(heads),
      onSome: ({ live }) => {
        const own = Array.filter(heads, (head) => readsHeadOf(viewer, head));
        const others = Array.filter(heads, (head) => !readsHeadOf(viewer, head));
        return Array.isReadonlyArrayNonEmpty(others)
          ? Effect.map(
              live.getMany(Array.map(others, (head) => head.id)),
              (lives): ReadonlyArray<Row> => [...own, ...lives],
            )
          : Effect.succeed(own);
      },
    });

  const readLocalised = Effect.fnUntraced(function* (
    viewer: Viewer,
    query: LocalisedListQuery,
    headFor: ListFilter,
  ) {
    return yield* Option.match(publication, {
      onNone: () => leaves.listLocalised(query),
      onSome: ({ live }) =>
        readsHeadByRung(viewer)
          ? leaves.listLocalised(query)
          : live.listLocalised({ ...query, headFor }),
    });
  });

  return {
    chosenRows,
    distinctFor,
    moderatesArea,
    ownHeads,
    ownRule,
    previewing,
    readLocalised,
    readsHeadByRung,
    readsHeadOf,
    visible,
    visibleRow,
    visibleRows,
  };
};

/** The gates a write or history read of an existing node passes, and the leaf's `appended` seam. */
const boundGates = <Row extends LeafRow, Resource, E, R>(
  definition: SubtypeDefinition<Row, Resource, E, R>,
  {
    moderatesArea,
    visibleRow,
  }: Pick<ReturnType<typeof boundReads<Row, Resource, E, R>>, "moderatesArea" | "visibleRow">,
) => {
  const { type, access, leaves, policy } = definition;
  /**
   * The gate for a write or history read to an existing row. On a reference
   * leaf, the corpus-write rung and then the read rung the row demands: a
   * corpus writer who can't `get` the row learns `NodeNotFound`, exactly as
   * from `get`, before any content is read or written (`PUB-009`). The rung check runs first and reads no row, so a caller below
   * it gets `Unauthorized` / `Forbidden` for every id alike. An owned leaf's
   * gate also admits the moderators of the row's area.
   */
  const writer = (viewer: Viewer, id: string) =>
    Effect.tap(
      requireWriter(
        access,
        viewer,
        policy,
        { type, id },
        leaves.ownerOf(id),
        moderatesArea(viewer, id),
      ),
      () => (access.kind === "reference" ? Effect.asVoid(visibleRow(viewer, id)) : Effect.void),
    );

  /** {@link writer} for a write to an existing node: the gate, then the leaf's lock on it. */
  const lockedWriter = (viewer: Viewer, id: string) =>
    Effect.tap(writer(viewer, id), () => definition.lock?.(id) ?? Effect.void);

  /** Hands the version a write appended to the leaf's `appended` seam. */
  const recorded = ({ id, version }: ChainWrite, action: WriteAction) =>
    definition.appended?.({ id, version, action }) ?? Effect.void;

  /**
   * A history read (`READ-009`): the viewer's {@link writer} gate on `id`,
   * then `read`. `getVersion` and `compare` both run through it, so their
   * gate is one code path and `read` never runs for a caller it refuses. A
   * suspended account still reads history (`SUSPEND-001`).
   */
  const historyRead = <A, E2>(id: string, read: Effect.Effect<A, E2, R>) =>
    Effect.andThen(
      Effect.flatMap(knownViewerOf(definition.viewer), (viewer) => writer(asReader(viewer), id)),
      read,
    );

  return { historyRead, lockedWriter, recorded, writer };
};

/** A publish-gated leaf's operations on its live version. */
const boundPublicationOps = <Row extends LeafRow, Resource, E, R>(
  definition: SubtypeDefinition<Row, Resource, E, R>,
  { facts }: PublicationDeclaration<Row, E, R>,
  {
    chain,
    gates,
    hooks,
    reads,
  }: {
    readonly chain: ReturnType<typeof boundWriteChain<Row, Resource, E, R>>;
    readonly gates: ReturnType<typeof boundGates<Row, Resource, E, R>>;
    readonly hooks: Effect.Effect<LifecycleHooks<Resource, E, R>, never, R>;
    readonly reads: ReturnType<typeof boundReads<Row, Resource, E, R>>;
  },
): PublicationOps<E, R> => {
  const { type, leaves } = definition;
  const { historyRead, lockedWriter, recorded } = gates;
  const { readsHeadOf, visibleRows } = reads;

  /** A publication's before hooks: shown the head, an empty patch; the returned patch is ignored. */
  const beforePublication = (
    action: "publish" | "unpublish",
    id: string,
    viewer: Viewer,
    account: ViewerAccount,
  ) =>
    definition.hooks === undefined
      ? Effect.void
      : Effect.gen(function* () {
          const { before } = yield* hooks;
          if (!Array.isReadonlyArrayNonEmpty(before)) return;
          const head = yield* definition.chain.head(id);
          const prior = Option.isSome(head)
            ? yield* snapshotOf(definition.chain, id, head.value.version)
            : Option.none();
          yield* runBefore(before, {
            action,
            id,
            prior,
            patch: {},
            actorId: actor(account),
            type,
            viewer,
          });
        });

  return {
    publish: Effect.fn(`${type}.publish`)(function* (id: string, options: PublishOptions = {}) {
      const viewer = yield* knownViewerOf(definition.viewer);
      const account = yield* lockedWriter(viewer, id);
      const head = yield* definition.chain.head(id);
      if (Option.isNone(head) || head.value.action === "delete") {
        return yield* new NodeNotFound({ type, id });
      }
      const version = options.version ?? head.value.version;
      const snapshot = yield* snapshotOf(definition.chain, id, version);
      if (Option.isNone(snapshot) || snapshot.value.action === "delete") {
        return yield* new VersionNotFoundError({ type, id, version });
      }
      yield* beforePublication("publish", id, viewer, account);
      const now = yield* nowDate;
      const fact: PublicationFact = {
        id,
        version: Option.some(version),
        at: options.at ?? now,
        actorId: actor(account),
        recordedAt: now,
      };
      yield* facts.record(fact);

      return { fact, head: head.value.version };
    }),
    unpublish: Effect.fn(`${type}.unpublish`)(function* (id: string) {
      const viewer = yield* knownViewerOf(definition.viewer);
      const account = yield* lockedWriter(viewer, id);
      const head = yield* definition.chain.head(id);
      if (Option.isNone(head)) return yield* new NodeNotFound({ type, id });
      yield* beforePublication("unpublish", id, viewer, account);
      const now = yield* nowDate;
      const fact: PublicationFact = {
        id,
        version: Option.none(),
        at: now,
        actorId: actor(account),
        recordedAt: now,
      };
      yield* facts.record(fact);

      return { fact, head: head.value.version };
    }),
    discardDraft: Effect.fn(`${type}.discardDraft`)(function* (
      id: string,
      precondition: Precondition = {},
    ) {
      const account = yield* lockedWriter(yield* knownViewerOf(definition.viewer), id);
      const live = Option.flatMap(yield* facts.effective(id), (fact) => fact.version);
      if (Option.isNone(live)) return yield* new NotPublished({ type, id });
      const head = yield* definition.chain.head(id);
      if (Option.exists(head, (entry) => entry.version === live.value)) {
        return { id, version: live.value };
      }
      const written = yield* chain.restoreVersion(id, live.value, actor(account), precondition);
      yield* recorded(written, "restoreVersion");

      return written;
    }),
    facts: Effect.fn(`${type}.publicationFacts`)(function* (id: string) {
      return yield* historyRead(id, facts.facts(id, MAX_HISTORY_LIMIT));
    }),
    scheduled: Effect.fn(`${type}.scheduledPublications`)(function* (ids: ReadonlyArray<string>) {
      if (!Array.isReadonlyArrayNonEmpty(ids)) return HashMap.empty<string, PublicationFact>();
      const viewer = yield* knownViewerOf(definition.viewer);
      // The heads this viewer reads and may see: the rows whose draft state they are shown.
      const heads = Array.filter(
        yield* leaves.getMany(Array.dedupe(ids)),
        (head) => head.action !== "delete" && readsHeadOf(viewer, head),
      );
      const shown = yield* visibleRows(viewer, heads);
      if (!Array.isReadonlyArrayNonEmpty(shown)) return HashMap.empty<string, PublicationFact>();
      const pending = yield* facts.scheduled(Array.map(shown, (head) => head.id));

      return HashMap.fromIterable(Array.map(pending, (fact) => [fact.id, fact] as const));
    }),
  };
};

/**
 * The rows a historical version shows, one per locale: its own columns over
 * the current row, or on a publish-gated leaf the live row's over them.
 */
const rowsAtVersion = <Row extends LeafRow>(
  current: Row,
  change: VersionChange,
  gated: boolean,
): ReadonlyArray<Row> => {
  const stamped = {
    id: change.id,
    version: change.version,
    action: change.action,
    timestamp: change.timestamp,
    createdAt: change.createdAt,
    updatedAt: change.timestamp,
    modifiedAt: change.modifiedAt,
  };
  const shared: Row = gated
    ? { ...change.state, ...current, ...stamped }
    : { ...current, ...change.state, ...stamped };
  const locales = change.locales ?? {};
  return Record.isEmptyRecord(locales)
    ? [shared]
    : Array.map(Record.toEntries(locales), ([locale, state]): Row => ({
        ...shared,
        ...state,
        [LOCALE_COLUMN]: locale,
      }));
};

/**
 * Bind a leaf's operations. Every produced operation is traced as
 * `${type}.<operation>`; the write operations run in the caller's
 * transaction (the boundary is the handler seam's).
 *
 * Throws {@link SubtypeDeclarationError}, when the leaf is declared, for a
 * `sortable` entry that is not a column of the view.
 *
 * @since 0.1.0
 */
export const defineSubtype = <Row extends LeafRow, Resource, E, R>(
  definition: SubtypeDefinition<Row, Resource, E, R>,
): SubtypeOps<Resource, E, R> => {
  const { type, access, leaves, policy, followers, toResource } = definition;
  /** What every list's scope is read from (`searchScopeFilter`). */
  const scoped = {
    access,
    columns: leaves.columns,
    policy,
    followers,
    ...(definition.readable !== undefined && { readable: definition.readable }),
    ...(definition.areaModerators !== undefined && { areaModerators: definition.areaModerators }),
  };
  const hooks = definition.hooks ?? Effect.succeed(noHooks<Resource, E, R>());
  const editorial = Option.fromUndefinedOr(definition.editorial);
  // The history reads run no hook, so they read through a chain bound without one.
  const history = defineVersionChain(type, definition.chain);
  const chain = boundWriteChain(definition, hooks, editorial);

  const publication = Option.fromUndefinedOr(definition.publication);
  const reads = boundReads(definition);
  const { ownHeads, previewing, readLocalised, readsHeadByRung, readsHeadOf } = reads;
  const { visible, visibleRow, visibleRows } = reads;
  // Checked here, so a misspelt `sortable` entry throws when the leaf is declared.
  const isSortable = sortableColumns(type, leaves.columns, definition.sortable);
  // Checked here too, so a projection naming a column the view lacks throws when the leaf is declared.
  if (definition.search !== undefined) checkSearchProjection(definition.search, leaves.columns);
  // And the locale level, so a translated column the view lacks throws at declaration.
  const localeLevel = Option.fromUndefinedOr(definition.locales);
  if (Option.isSome(localeLevel)) {
    checkLocaleLevel(localeLevel.value, leaves.columns, [
      ...accessColumns(access),
      ...(definition.publication === undefined ? [] : PUBLICATION_COLUMNS),
    ]);
  }
  if (Option.isSome(editorial)) checkEditorialColumns(type, leaves.columns, localeLevel);

  /**
   * The write's locale level checked against the declaration:
   * shared columns in `state`, translated ones per locale, every locale tag
   * canonical BCP 47; a leaf with none takes no locale. Runs after the gate.
   */
  const lockedLocales = (
    id: string,
    action: WriteAction,
    state: ChainPatch,
    locales: LocalePatch,
  ): Effect.Effect<void, WriteRejected> =>
    Option.match(
      localeViolation(
        Option.map(localeLevel, (level) => level.columns),
        state,
        locales,
      ),
      {
        onNone: () => Effect.void,
        onSome: (reason) => Effect.fail(new WriteRejected({ type, id, action, reason })),
      },
    );

  const gates = boundGates(definition, reads);
  const { historyRead, lockedWriter, recorded, writer } = gates;

  const create = Effect.fn(`${type}.create`)(function* (input: CreateRequest) {
    const account = yield* requireCreator(access, yield* knownViewerOf(definition.viewer), policy);
    yield* lockedLocales(
      Option.getOrElse(input.id, () => ""),
      "create",
      input.state,
      input.locales ?? {},
    );
    const written = yield* chain.create({ ...input, actorId: actor(account) });
    if (access.kind === "owned") yield* leaves.stampOwner(written.id, account.id);
    yield* recorded(written, "create");

    return written;
  });

  const update = Effect.fn(`${type}.update`)(function* (input: UpdateRequest) {
    const account = yield* lockedWriter(yield* knownViewerOf(definition.viewer), input.id);
    yield* lockedLocales(input.id, "update", input.patch, input.locales ?? {});
    const written = yield* chain.update({ ...input, actorId: actor(account) });
    yield* recorded(written, "update");

    return written;
  });

  const restore = Effect.fn(`${type}.restore`)(function* (input: RestoreRequest) {
    const account = yield* lockedWriter(yield* knownViewerOf(definition.viewer), input.id);
    yield* lockedLocales(input.id, "restore", input.patch, input.locales ?? {});
    const written = yield* chain.restore({ ...input, actorId: actor(account) });
    yield* recorded(written, "restore");

    return written;
  });

  const softDelete = Effect.fn(`${type}.delete`)(function* (
    id: string,
    precondition: Precondition = {},
  ) {
    const account = yield* lockedWriter(yield* knownViewerOf(definition.viewer), id);
    const written = yield* chain.delete(id, actor(account), precondition);
    if (!written.alreadyDeleted) yield* recorded(written, "delete");

    return written;
  });

  const get = Effect.fn(`${type}.get`)(function* (id: string) {
    const viewer = yield* knownViewerOf(definition.viewer);
    // A preview grant serves exactly its node's head, unless tombstoned.
    if (yield* previewing(id)) {
      const head = yield* leaves.get(id);
      if (Option.isSome(head) && head.value.action !== "delete") {
        return toResource(head.value, viewer);
      }
    }

    // Hidden and missing are the same answer (SEC-AUTH-ENUM-001).
    return toResource(yield* visibleRow(viewer, id), viewer);
  });

  const owners = Effect.fn(`${type}.owners`)(function* (request: OwnersRequest) {
    if (access.kind !== "owned") return emptyPage<string>(request);
    const viewer = yield* knownViewerOf(definition.viewer);
    const among = request.among === undefined ? always : anyOf(access.ownerColumn, request.among);
    const query: DistinctQuery = {
      column: access.ownerColumn,
      where: listScope(scoped, viewer, {
        includeDeleted: request.includeDeleted,
        where: among,
      }),
      ...pageWindow(request),
    };
    return yield* reads.distinctFor(viewer, query);
  });

  const getLocalised = Effect.fn(`${type}.getLocalised`)(function* (
    id: string,
    locales: ReadonlyArray<string>,
  ) {
    const viewer = yield* knownViewerOf(definition.viewer);
    const audience = memoizedFollowers(followers);
    // The node's own gate, exactly as `get` runs it: a preview grant reads
    // its node's head unless tombstoned, anyone else the row `get` serves.
    const preview = (yield* previewing(id))
      ? Option.filter(yield* leaves.get(id), (head) => head.action !== "delete")
      : Option.none<Row>();
    const shown = Option.isSome(preview) ? preview.value : yield* visibleRow(viewer, id, audience);
    if (Option.isNone(localeLevel)) return yield* new NodeNotFound({ type, id });
    // One read of the requested locales' rows, from the version the gate chose.
    const wanted = Array.dedupe(locales);
    const query = {
      where: and(eq("id", id), localeIn(wanted)),
      orderBy: [],
      limit: Math.max(1, Math.min(wanted.length, MAX_PAGE_LIMIT)),
      offset: 0,
      total: false,
    };
    const page = yield* Option.match(publication, {
      onNone: () => leaves.list(query),
      onSome: ({ live }) =>
        Option.isSome(preview) || readsHeadOf(viewer, shown)
          ? leaves.list(query)
          : live.list({ ...query, headFor: never }),
    });
    // Defence in depth: each locale row passes the node's read gate itself,
    // so a store that joined a locale row onto other access facts serves none.
    const readable = Option.isSome(preview)
      ? page.rows
      : yield* Effect.filter(page.rows, (row) => visible(viewer, row, audience));
    const found = Array.findFirst(wanted, (tag) =>
      Array.findFirst(readable, (row) => row[LOCALE_COLUMN] === tag).pipe(
        Option.map((row): LocalisedResource<Resource> => ({
          locale: tag,
          resource: toResource(row, viewer),
        })),
      ),
    );
    if (Option.isNone(found)) return yield* new NodeNotFound({ type, id });

    return found.value;
  });

  const getMany = Effect.fn(`${type}.getMany`)(function* (ids: ReadonlyArray<string>) {
    if (!Array.isReadonlyArrayNonEmpty(ids)) return HashMap.empty<string, Resource>();
    const viewer = yield* knownViewerOf(definition.viewer);
    const rows = yield* reads.chosenRows(viewer, yield* leaves.getMany(Array.dedupe(ids)));
    const audience = memoizedFollowers(followers);
    const shown = yield* visibleRows(viewer, rows, audience);

    return HashMap.fromIterable(
      Array.map(shown, (row) => [row.id, toResource(row, viewer)] as const),
    );
  });

  const getManyLocalised = Effect.fn(`${type}.getManyLocalised`)(function* (
    ids: ReadonlyArray<string>,
    locales: ReadonlyArray<string>,
  ) {
    const unique = Array.dedupe(ids);
    const wanted = Array.dedupe(locales);
    if (
      !Array.isReadonlyArrayNonEmpty(unique) ||
      !Array.isReadonlyArrayNonEmpty(wanted) ||
      Option.isNone(localeLevel)
    ) {
      return HashMap.empty<string, LocalisedResource<Resource>>();
    }
    const viewer = yield* knownViewerOf(definition.viewer);
    const previewIds = yield* Effect.filter(unique, (id) => previewing(id));
    const audience = memoizedFollowers(followers);
    const query: LocalisedListQuery = {
      where: and(anyOf("id", unique), or(anyOf("id", previewIds), reads.ownRule(viewer))),
      orderBy: [],
      limit: Math.min(unique.length, MAX_PAGE_LIMIT),
      offset: 0,
      total: false,
      locales: wanted,
    };
    const page = yield* readLocalised(viewer, query, or(ownHeads(viewer), anyOf("id", previewIds)));
    const shown = yield* Effect.filter(page.rows, (row) =>
      Array.contains(previewIds, row.id)
        ? Effect.succeed(row.action !== "delete")
        : visible(viewer, row, audience),
    );

    const found = Array.filterMap(shown, (row) => {
      const tag = row[LOCALE_COLUMN];
      return Predicate.isString(tag) && Array.contains(wanted, tag)
        ? Result.succeed([row.id, { locale: tag, resource: toResource(row, viewer) }] as const)
        : Result.failVoid;
    });
    return HashMap.fromIterable(found);
  });

  const list = Effect.fn(`${type}.list`)(function* (request: ListRequest) {
    const orderBy = yield* checkedOrder(type, isSortable, request.orderBy ?? []);
    const viewer = yield* knownViewerOf(definition.viewer);
    const where = listScope(scoped, viewer, request);
    const query: Parameters<typeof leaves.list>[0] = {
      where,
      orderBy,
      ...pageWindow(request),
    };
    // On a publish-gated leaf, a viewer below the head-reading rungs lists
    // live rows, and their own rows at the head, as `get` reads them.
    const page = yield* Option.match(publication, {
      onNone: () => leaves.list(query),
      onSome: ({ live }) =>
        readsHeadByRung(viewer)
          ? leaves.list(query)
          : live.list({ ...query, headFor: ownHeads(viewer) }),
    });

    return { ...page, rows: Array.map(page.rows, (row) => toResource(row, viewer)) };
  });

  const listLocalised = Effect.fn(`${type}.listLocalised`)(function* (
    request: ListRequest & { readonly locales: ReadonlyArray<string> },
  ) {
    const orderBy = yield* checkedOrder(type, isSortable, request.orderBy ?? []);
    if (Option.isNone(localeLevel)) return emptyPage<LocalisedResource<Resource>>(request);
    const viewer = yield* knownViewerOf(definition.viewer);
    const locales = Array.dedupe(request.locales);
    const query: LocalisedListQuery = {
      // `list`'s own scope, narrowed to the requested locales' rows.
      where: and(listScope(scoped, viewer, request), localeIn(locales)),
      orderBy,
      ...pageWindow(request),
      locales,
    };
    // The same head-or-live choice `list` makes.
    const page = yield* readLocalised(viewer, query, ownHeads(viewer));

    // A row without one of the requested tags is a store that broke the
    // contract: serve nothing for it rather than a locale nobody asked for.
    const rows = Array.filterMap(page.rows, (row) => {
      const tag = row[LOCALE_COLUMN];
      return Predicate.isString(tag) && locales.includes(tag)
        ? Result.succeed<LocalisedResource<Resource>>({
            locale: tag,
            resource: toResource(row, viewer),
          })
        : Result.failVoid;
    });
    return { ...page, rows };
  });

  const getVersion = Effect.fn(`${type}.getVersion`)(function* (id: string, version: bigint) {
    return yield* historyRead(id, history.getVersion(id, version));
  });

  const compare = Effect.fn(`${type}.compare`)(function* (id: string, from: bigint, to: bigint) {
    return yield* historyRead(id, history.compare(id, from, to));
  });

  const restoreVersion = Effect.fn(`${type}.restoreVersion`)(function* (
    id: string,
    version: bigint,
    precondition: Precondition = {},
  ) {
    const account = yield* lockedWriter(yield* knownViewerOf(definition.viewer), id);
    const written = yield* chain.restoreVersion(id, version, actor(account), precondition);
    yield* recorded(written, "restoreVersion");

    return written;
  });

  const publicResource = Effect.fn(`${type}.publicResource`)(function* (id: string) {
    return yield* visibleRow(Option.none(), id).pipe(
      Effect.map((row) => Option.some(toResource(row, Option.none()))),
      Effect.catchTag("NodeNotFound", () => Effect.succeed(Option.none<Resource>())),
    );
  });

  const publicVersion = Effect.fn(`${type}.publicVersion`)(function* (change: VersionChange) {
    if (change.type !== type) return Option.none<PublicVersion<Resource>>();
    const current = yield* visibleRow(Option.none(), change.id).pipe(
      Effect.asSome,
      Effect.catchTag("NodeNotFound", () => Effect.succeedNone),
    );
    if (Option.isNone(current)) return Option.none<PublicVersion<Resource>>();
    if (Option.isSome(publication) && current.value.version !== change.version) {
      return Option.none<PublicVersion<Resource>>();
    }
    const rows = rowsAtVersion(current.value, change, Option.isSome(publication));
    const shown = yield* Effect.filter(rows, (row) => visible(Option.none(), row));

    return Option.some({
      current: toResource(current.value, Option.none()),
      changes: Array.map(shown, (row) => ({
        resource: toResource(row, Option.none()),
        locale: Option.liftPredicate(row[LOCALE_COLUMN], Predicate.isString),
      })),
    });
  });

  const authorize = Effect.fn(`${type}.authorize`)(function* (
    id: string,
    options: { readonly reading?: boolean } = {},
  ) {
    const viewer = yield* knownViewerOf(definition.viewer);

    return yield* writer(options.reading === true ? asReader(viewer) : viewer, id);
  });

  const publicationOps = Option.map(publication, (declared) =>
    boundPublicationOps(definition, declared, { chain, gates, hooks, reads }),
  );

  return {
    type,
    access,
    hooks,
    publication: publicationOps,
    publicResource,
    publicVersion,
    authorize,
    create,
    update,
    restore,
    delete: softDelete,
    get,
    getLocalised,
    getManyLocalised,
    listLocalised,
    owners,
    getMany,
    list,
    getVersion,
    compare,
    restoreVersion,
  };
};

const checkSearchProjection = (projection: SearchProjection, columns: HashSet.HashSet<string>) => {
  const named = [
    ...Array.map(projection.fields, (field) => field.column),
    ...Option.toArray(projection.languageColumn),
  ];
  const undeclared = Array.findFirst(named, (column) => !HashSet.has(columns, column));
  if (Option.isSome(undeclared)) {
    throw new SubtypeDeclarationError({
      message: `search names '${undeclared.value}', which is not a column of the view`,
    });
  }
};

// ── Owners across leaves ──────────────────────────────────────────────

/**
 * {@link readableOwners} refused a union it could not make exact: a leaf
 * has more readable owners than one read returns ({@link MAX_PAGE_LIMIT}),
 * so the union would be short (`SEC-INPUT-003`).
 *
 * @since 0.1.0
 */
export class OwnerSetTooLarge extends Schema.TaggedError<
  OwnerSetTooLarge,
  { readonly brand: unique symbol }
>()("OwnerSetTooLarge", {
  type: Schema.String,
}) {}

/**
 * The accounts that own at least one row the viewer may list in any of
 * `leaves`: the union of each leaf's
 * {@link SubtypeOps.owners}, deduplicated in code-point order, paged by
 * `request`, with the exact union size as `total` by default, or `more`
 * with `total: false`. One read per leaf, each for every owner it has (up
 * to {@link MAX_PAGE_LIMIT}) without its total: a leaf with more fails
 * {@link OwnerSetTooLarge} rather than answer a short union. With
 * `among` (at most `MAX_SET_VALUES` ids) no leaf can exceed it. A hidden row
 * never contributes its owner (`SEC-AUTH-ENUM-001`). Fails otherwise only
 * with the stores' `E`.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import { readableOwners } from "@thomasfosterau/pulpit/Subtype";
 *
 * const leaf = (type: string, owners: ReadonlyArray<string>) => ({
 *   type,
 *   owners: () => Effect.succeed({ rows: owners, total: owners.length }),
 * });
 * const page = Effect.runSync(
 *   readableOwners([leaf("posts", ["ana", "bo"]), leaf("pages", ["bo", "cy"])], {
 *     limit: 10,
 *     offset: 0,
 *     includeDeleted: false,
 *   }),
 * );
 * deepStrictEqual(page, { rows: ["ana", "bo", "cy"], total: 3 });
 * ```
 *
 * @since 0.1.0
 */
export const readableOwners = <E, R>(
  leaves: ReadonlyArray<{
    readonly type: string;
    readonly owners: (request: OwnersRequest) => Effect.Effect<Page<string>, E, R>;
  }>,
  request: OwnersRequest,
): Effect.Effect<Page<string>, OwnerSetTooLarge | E, R> =>
  Effect.gen(function* () {
    const every: OwnersRequest = {
      ...request,
      limit: MAX_PAGE_LIMIT,
      offset: 0,
      total: false,
    };
    const pages = yield* Effect.forEach(
      leaves,
      (leaf) =>
        Effect.flatMap(leaf.owners(every), (page) =>
          page.more === true
            ? Effect.fail(new OwnerSetTooLarge({ type: leaf.type }))
            : Effect.succeed(page.rows),
        ),
      { concurrency: 1 },
    );

    const union = Array.sort(Array.dedupe(Array.flatten(pages)), byCodePoint);
    const { limit, offset } = pageWindow(request);
    const rows = union.slice(offset, offset + limit);
    return request.total === false
      ? { rows, more: union.length > offset + rows.length }
      : { rows, total: union.length };
  });
