/**
 * **In-memory fakes of the kernel's seams** — a store for each of the
 * version-chain, leaf, document, edge, proposal, path, report, publication, purge, embedding and image embedding seams, an
 * endpoint view, a follower seam, a search branch (with a scope check) and a resource cache, all held in memory with no SQL. They are the reference semantics of
 * each seam's contract in docs/seams.md, and the fakes the
 * kernel's own suites run against; an adapter's or an application's tests can
 * run the kernel's operations over them too.
 *
 * **Not for production.** Every store here keeps its rows in a closure for the
 * life of the value, persists nothing, never opens a transaction and has no
 * concurrency control beyond what a single JavaScript thread gives it. Each
 * store enforces what the real table's schema enforces (a primary or unique
 * key) and nothing the operations are responsible for, so a test of the
 * operations over a fake exercises the operations' policy, not the store's.
 * Each also carries a few test hooks (`rows`, `dropState`, `raceNextAppend`,
 * …) that a real store has no counterpart for: they read what was written,
 * or simulate a state a real database reaches only through a race or a
 * missing row.
 *
 * A `MemberSet` here (a follower seam's, a membership store's, an edge
 * store's) holds the ids themselves, where a SQL store's names a relation, so
 * one of more than `MAX_SET_VALUES` ids fails closed.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { defineVersionChain } from "@thomasfosterau/pulpit/VersionChain";
 * import { makeInMemoryVersionChain } from "@thomasfosterau/pulpit/testing";
 *
 * const store = makeInMemoryVersionChain("notes");
 * const chain = defineVersionChain("notes", store);
 * const { id } = Effect.runSync(
 *   chain.create({ id: Option.none(), state: { title: "Hello" }, actorId: Option.none() }),
 * );
 *
 * // The chain operations appended version 0, and the fake recorded it.
 * deepStrictEqual(
 *   store.rows().map((row) => [row.id, row.version, row.action]),
 *   [[id, 0n, "create"]],
 * );
 * ```
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/seams.md#testing.
 *
 * @copyright Thomas Foster
 * @module pulpit/testing
 * @since 0.1.0
 */

import {
  type Aggregate,
  Errors,
  Outbox,
  type Repository,
  Transaction,
} from "@thomasfosterau/effect-domain";
import * as DomainTesting from "@thomasfosterau/effect-domain/Testing";
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import { format } from "effect/Formatter";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { columnLeaf } from "./internal/column-leaf.ts";
import * as Leaf from "./Leaf.ts";
import {
  ContentHash,
  sha256Hex,
  type BlobHead,
  type BlobStaging,
  type BlobStore,
  type ListableBlobStore,
} from "./Blobs.ts";
import type { Contribution, ContributionReview, ContributionStore } from "./Contributions.ts";
import type { BudgetCounter, BudgetRequest, WriteCountStore } from "./Budgets.ts";
import { canonicalText, type DocumentHash, type DocumentStore } from "./Documents.ts";
import {
  endpointColumn,
  type CloseValidity,
  type EdgeEnd,
  type EdgeRow,
  type EdgeStore,
  type EdgeValues,
  type EndpointView,
} from "./Edges.ts";
import {
  eq,
  evaluate,
  isIn,
  LOCALE_COLUMN,
  membersWhere,
  memberValues,
  type EvaluationContext,
  type FilterRow,
  type ListFilter,
  type Page,
} from "./Filter.ts";
import { byCodePoint, rowOrder } from "./internal/list-order.ts";
import { dateAt, nowDate } from "./internal/plain-rows.ts";
import { mergeAs, recordOf } from "./internal/store-service.ts";
import type { AccountErasureStore } from "./Erasure.ts";
import type { ErasedReferences, PurgeStore } from "./Purge.ts";
import {
  sameEmbeddingModel,
  SearchScopeLeak,
  type EmbeddingModel,
  type EmbeddingStore,
  type RankedHit,
  type SearchBranch,
} from "./Search.ts";
import type { ImageEmbeddingStore, ImageRanking } from "./ImageSearch.ts";
import type { ReactionRow, ReactionStore } from "./Reactions.ts";
import type { ShareLink, ShareLinkStore } from "./ShareLinks.ts";
import * as Stores from "./Stores.ts";
import type { Tag, TagBranch, TagStore } from "./Tags.ts";
import type { KvEntry, ResourceCacheSeam, VersionedKv } from "./Cache.ts";
import type { CollectionEntry, CollectionStore } from "./Collections.ts";
import type { Area, AreaRole, AreaRoleStore } from "./AreaRoles.ts";
import type {
  GroupOwnerStore,
  GroupOwnership,
  Invitation,
  Membership,
  MembershipStore,
} from "./Audience.ts";
import type {
  DeliverySeam,
  DocumentReferences,
  DocumentReferencesExtractor,
  InboxEntry,
  InboxStore,
  KernelNotificationKind,
  MentionExtractor,
  NotificationEvent,
  NotificationPreferences,
  OutboxStore,
  PreferenceStore,
} from "./Notifications.ts";

import type { PendingFiles, ReferencedHashes } from "./BlobMaintenance.ts";
import type { MediaReferences, NodeRef } from "./Media.ts";
import type { ExternalIdLink, ExternalIdStore } from "./ReferenceImport.ts";
import type { Relationship, RelationshipKey, SocialStore } from "./Social.ts";
import { PathTaken, type PathEntry, type PathStore } from "./Paths.ts";
import type { ReportResolution, ReportRow, ReportStore } from "./Moderation.ts";
import type { ProposalListing, ProposalRow, ProposalStore } from "./Proposals.ts";
import type { WorkingCopy, WorkingCopyKey, WorkingCopyStore } from "./WorkingCopy.ts";
import type { PublicationFact, PublicationStore } from "./Publication.ts";
import type {
  DistinctQuery,
  LeafRow,
  LeafStore,
  ListOrder,
  LiveView,
  LocalisedListQuery,
} from "./Subtype.ts";
import type { FollowerSeam } from "./Viewer.ts";
import {
  localesOf,
  MAX_HISTORY_LIMIT,
  type NodeAlreadyExists,
  NodeNotFound,
  StaleVersion,
  VersionConflict,
  VersionNotFound,
  type ChainState,
  type LocaleStates,
  type Precondition,
  type VersionChange,
  type VersionChangesRequest,
  type VersionChain,
  type VersionChainEntry,
  type VersionCursor,
  type VersionRow,
  type VersionSnapshot,
} from "./VersionChain.ts";

// ── The clock and the follower set ────────────────────────────────────

/** The instant a fake's `published` / `notPublished` compare against: the fixed `now`, else the Effect `Clock`'s. */
const instantOf = (now: Option.Option<Date>): Effect.Effect<Date> =>
  Option.match(now, {
    onNone: () => nowDate,
    onSome: Effect.succeed,
  });

/**
 * A node's rows in a localised view: one per locale its version
 * carries, the locale's columns over the shared row and the tag in
 * {@link LOCALE_COLUMN}; a version carrying none is its shared row alone,
 * the `NULL`-locale row a left join gives.
 */
const localeRows = (row: LeafRow, locales: LocaleStates): ReadonlyArray<LeafRow> =>
  Record.isEmptyRecord(locales)
    ? [row]
    : Array.map(Record.toEntries(locales), ([tag, columns]): LeafRow => ({
        ...row,
        ...columns,
        [LOCALE_COLUMN]: tag,
      }));

/**
 * The columns a version's shared row holds: its state and, on a leaf that
 * counts revisions, its base locale's text, which the other locales fall back
 * to. That locale is its first.
 */
const sharedColumns = ({ state, locales = {}, revisions }: VersionRow): ChainState => ({
  ...state,
  ...(revisions !== undefined && Option.getOrElse(Array.head(Record.values(locales)), () => ({}))),
});

/** The locale level of `id` at `version` in an in-memory chain, `{}` for none. */
const localesAt = (
  chain: Pick<InMemoryVersionChain, "rows">,
  id: string,
  version: bigint,
): LocaleStates =>
  Option.match(
    Array.findFirst(chain.rows(), (row) => row.id === id && row.version === version),
    { onNone: () => ({}), onSome: localesOf },
  );

/** An ordered page of matching rows, with its exact total or the next-row flag. */
const pageOf = <A>(
  matching: ReadonlyArray<A>,
  query: { readonly limit: number; readonly offset: number },
  total?: boolean,
): Page<A> => {
  const rows = matching.slice(query.offset, query.offset + query.limit);
  return total === false
    ? { rows, more: matching.length > query.offset + rows.length }
    : { rows, total: matching.length };
};

/**
 * The distinct string values of `column` among the rows matching `where`
 * in `context`, in code-point order, paged: `LeafStore.distinct`'s contract.
 */
const distinctPage = (
  columns: HashSet.HashSet<string>,
  rows: ReadonlyArray<LeafRow>,
  query: DistinctQuery,
  context: EvaluationContext,
): Page<string> => {
  const values = Array.sort(
    Array.dedupe(
      Array.flatMap(rows, (row) => {
        const value = row[query.column];
        return evaluate(query.where, row, { ...context, columns }) && Predicate.isString(value)
          ? [value]
          : [];
      }),
    ),
    byCodePoint,
  );
  return pageOf(values, query, query.total);
};

/** A view page: the rows matching `where` in `context`, in the list order contract's order. */
const viewPage = (
  columns: HashSet.HashSet<string>,
  rows: ReadonlyArray<LeafRow>,
  query: {
    readonly where: ListFilter;
    readonly orderBy: ReadonlyArray<ListOrder>;
    readonly limit: number;
    readonly offset: number;
    readonly total?: boolean;
  },
  context: EvaluationContext,
) => {
  const matching = Array.sort(
    rows.filter((row) => evaluate(query.where, row, { ...context, columns })),
    rowOrder(query.orderBy),
  );
  return pageOf(matching, query, query.total);
};

/**
 * A localised list page: of the rows matching `where` whose
 * locale is one of `locales`, per node the one whose locale comes first in
 * `locales`, then ordered and paged as {@link viewPage} does, `total`
 * counting nodes by default, or `more` with `total: false`.
 * `LeafStore.listLocalised`'s contract.
 */
const fallbackPage = (
  columns: HashSet.HashSet<string>,
  rows: ReadonlyArray<LeafRow>,
  query: LocalisedListQuery,
  context: EvaluationContext,
): Page<LeafRow> => {
  const rank = (row: LeafRow): number => {
    const tag = row[LOCALE_COLUMN];
    return Predicate.isString(tag) ? query.locales.indexOf(tag) : -1;
  };
  const chosen = Array.reduce(
    rows.filter((row) => rank(row) >= 0 && evaluate(query.where, row, { ...context, columns })),
    HashMap.empty<string, LeafRow>(),
    (best, row) =>
      Option.match(HashMap.get(best, row.id), {
        onNone: () => HashMap.set(best, row.id, row),
        onSome: (held) => (rank(row) < rank(held) ? HashMap.set(best, row.id, row) : best),
      }),
  );
  return viewPage(columns, HashMap.toValues(chosen), query, context);
};

/**
 * An in-memory {@link FollowerSeam} over an explicit table of who follows
 * whom: each entry is a follower's id and the ids of the accounts it
 * follows. `isFollower` answers from the table and `following` returns the
 * follower's row as a literal `MemberSet` (empty for an account the
 * table doesn't name), the in-memory reading of effect-auth's `IsFollower`
 * (docs/seams.md → the follower seam). In memory only; not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryFollowers = (
  table: Iterable<readonly [follower: string, followed: ReadonlyArray<string>]>,
): FollowerSeam<never, never> => {
  const follows = HashMap.fromIterable(table);
  const followedBy = (followerId: string): ReadonlyArray<string> =>
    Option.getOrElse(HashMap.get(follows, followerId), Array.empty);
  return {
    isFollower: (followerId, ownerId) => Effect.succeed(followedBy(followerId).includes(ownerId)),
    following: (followerId) => memberValues(followedBy(followerId)),
  };
};

// ── The version chain ─────────────────────────────────────────────────

/**
 * An in-memory {@link VersionChain} for one leaf, plus the hooks a test
 * reads and steers it through. In memory only; not for production.
 *
 * @since 0.2.0
 */
export interface InMemoryVersionChain<out E = never> extends VersionChain<E, never> {
  /** The leaf's wire type, which every error the chain raises names. */
  readonly type: string;
  /** Every row ever appended, in append order — what the append-only assertions read. */
  readonly rows: () => ReadonlyArray<VersionRow>;
  /** Simulate a partial chain: the state at `(id, version)` is no longer reconstructable. */
  readonly dropState: (id: string, version: bigint) => void;
  /** Simulate a concurrent writer: the next append for `id` finds its version taken. */
  readonly raceNextAppend: (id: string) => void;
}

const versionKey = (id: string, version: bigint) => `${id}@${version}`;

const entryOf = (row: VersionRow): VersionChainEntry => ({
  version: row.version,
  action: row.action,
  timestamp: row.timestamp,
  changeNote: row.changeNote,
  minor: row.minor,
});

/** A listed version and the chain dates derived from its node's history. */
const logRowOf = (row: VersionRow, siblings: ReadonlyArray<VersionRow>): Leaf.LogRow => {
  const createdAt = Option.getOrElse(
    Option.map(
      Array.findFirst(siblings, (candidate) => candidate.version === 0n),
      (candidate) => candidate.timestamp,
    ),
    () => row.timestamp,
  );
  const substantive = Array.last(
    Array.filter(siblings, (candidate) => candidate.version <= row.version && !candidate.minor),
  );
  return {
    ...entryOf(row),
    id: row.id,
    type: row.type,
    createdAt,
    modifiedAt: Option.getOrElse(
      Option.map(substantive, (candidate) => candidate.timestamp),
      () => row.timestamp,
    ),
  };
};

/** The raw cross-node order and its strict `after` arm. */
const compareVersions: Order.Order<VersionRow> = Order.make((left, right) => {
  const timestamp = Order.Number(right.timestamp.getTime(), left.timestamp.getTime());
  if (timestamp !== 0) return timestamp;
  const id = byCodePoint(left.id, right.id);
  return id !== 0 ? id : Order.flip(Order.BigInt)(left.version, right.version);
});

const afterVersion = (row: VersionRow, cursor: VersionCursor): boolean => {
  const time = row.timestamp.getTime() - cursor.timestamp.getTime();
  if (time !== 0) return time < 0;
  const id = byCodePoint(row.id, cursor.id);
  return id > 0 || (id === 0 && row.version < cursor.version);
};

/**
 * An in-memory {@link VersionChain} for leaf `type`: `./Leaf`'s chain over an
 * effect-domain aggregate whose state is any set of columns, on
 * effect-domain's own in-memory backend, holding every invariant
 * `./VersionChain`'s module doc states, as `versionChainConformance` checks.
 * An id it is not given is minted sequentially, UUID-shaped.
 *
 * `dropState` simulates a partial chain (a level with no row at a version),
 * which a real database reaches through a missing leaf row, and
 * `raceNextAppend` a writer that takes the next version first. In memory
 * only; not for production.
 *
 * @since 0.2.0
 */
export const makeInMemoryVersionChain = (type: string): InMemoryVersionChain => {
  const chain = makeInMemoryLeafChain(columnLeaf(type));
  return {
    ...chain,
    create: (input) => refusing(chain.create(input)),
    update: (input) => refusing(chain.update(input)),
    restore: (input) => refusing(chain.restore(input)),
    delete: (id, actorId, precondition) => refusing(chain.delete(id, actorId, precondition)),
    restoreVersion: (id, version, actorId, precondition) =>
      refusing(chain.restoreVersion(id, version, actorId, precondition)),
    getVersion: (id, version) => refusing(chain.getVersion(id, version)),
    history: (id, limit) => refusing(chain.history(id, limit)),
    head: (id) => refusing(chain.head(id)),
    versions: (request) => refusing(chain.versions(request)),
    purge: (id) => refusing(chain.purge(id)),
  };
};

/** A leaf of any columns rejects none, so its `InvalidContent` is a defect. */
const refusing = <A, E>(effect: Effect.Effect<A, E | Leaf.InvalidContent>) =>
  Effect.catchIf(effect, Schema.is(Leaf.InvalidContent), Effect.die);

/**
 * An in-memory chain of a leaf the application declared with `Leaf.make`,
 * as {@link makeInMemoryVersionChain} is of one it has not: the same backend
 * and simulations, with the type's own rules enforced.
 *
 * @since 0.5.0
 */
export const makeInMemoryLeafChain = <
  Name extends string,
  State,
  Event extends Aggregate.Tagged,
  C extends Aggregate.Tagged,
  E,
>(
  leaf: Leaf.Leaf<Name, State, Event, C, E>,
): InMemoryVersionChain<Exclude<Leaf.ChainFailure<E>, Errors.TransientFailure>> => {
  const { aggregate, type } = leaf;
  let log: ReadonlyArray<VersionRow> = [];
  let dropped = HashSet.empty<string>();
  let raced = HashSet.empty<string>();
  let purged = HashMap.empty<string, string>();
  let minted = 0;
  let purgeCount = 0;
  const rowsOf = (id: string) => log.filter((row) => row.id === id);

  /** Whether the next append for `id` is raced, consuming the race. */
  const takeRace = (id: string): boolean => {
    const wasRaced = HashSet.has(raced, id);
    raced = HashSet.remove(raced, id);
    return wasRaced;
  };

  /** The backend never deletes, so an id used again after a purge is stored under a new key. */
  const keyOf = (id: string) => Option.getOrElse(HashMap.get(purged, id), () => id);

  const unreadable = (id: string, version: bigint) =>
    HashSet.has(dropped, versionKey(id, version))
      ? Effect.fail(
          new Errors.StoredStateInvalid({
            aggregate: type,
            id,
            message: "The state was dropped",
            cause: undefined,
          }),
        )
      : Effect.void;

  const rowOf = (
    { id, change }: Repository.Save<string, State>,
    { state, locales, stable, revisions }: Leaf.Content,
    version: bigint,
  ): VersionRow => ({
    id,
    type,
    version,
    ...Leaf.changeOf(change),
    state,
    ...(!Record.isEmptyRecord(locales) && { locales }),
    ...(revisions !== undefined && { revisions }),
    ...(version === 0n && !Record.isEmptyRecord(stable) && { stable }),
    actorId: change.actor,
    proposedBy: change.details.proposedBy,
  });

  // oxlint-disable-next-line effect/effect-run-in-body -- the fake is built synchronously, as a test makes one at module scope, and its backend's layers do no I/O
  const services = Effect.runSync(
    Effect.gen(function* () {
      const backend = yield* DomainTesting.MemoryBackend;
      const repository = yield* aggregate.Repository;
      const history = yield* aggregate.History;
      yield* backend.register(
        Effect.sync(() => {
          const saved = log;
          return Effect.sync(() => {
            log = saved;
          });
        }),
      );

      return Context.empty().pipe(
        Context.add(Transaction.Transaction, yield* Transaction.Transaction),
        Context.add(Outbox.Outbox, yield* Outbox.Outbox),
        Context.add(aggregate.Repository, {
          load: (id) =>
            Effect.tap(
              repository.load(keyOf(id)),
              Option.match({
                onNone: () => Effect.void,
                onSome: ({ version }) => unreadable(id, version),
              }),
            ),
          save: (write) =>
            takeRace(write.id)
              ? Effect.fail(new Errors.VersionConflict({ aggregate: type, id: write.id }))
              : Effect.tap(repository.save({ ...write, id: keyOf(write.id) }), (version) =>
                  Effect.sync(() => {
                    log = [
                      ...log,
                      ...Array.map(Array.fromOption(leaf.contentOf(write.state)), (content) =>
                        rowOf(write, content, version),
                      ),
                    ];
                  }),
                ),
        }),
        Context.add(aggregate.History, {
          entries: (id, window) => history.entries(keyOf(id), window),
          at: (id, version) =>
            Effect.andThen(unreadable(id, version), history.at(keyOf(id), version)),
        }),
      );
    }).pipe(
      Effect.provide(
        DomainTesting.repository(aggregate).pipe(Layer.provideMerge(DomainTesting.layer)),
      ),
    ),
  );

  const versions = (request: VersionChangesRequest) =>
    Effect.sync(() => {
      const limit = Number.isFinite(request.limit)
        ? Math.max(1, Math.min(Math.trunc(request.limit), MAX_HISTORY_LIMIT))
        : MAX_HISTORY_LIMIT;
      const matching = Array.sort(
        Array.filter(
          log,
          (row) =>
            (request.id === undefined || row.id === request.id) &&
            (request.version === undefined || row.version === request.version) &&
            (request.excludeMinor !== true || !row.minor) &&
            (request.after === undefined || afterVersion(row, request.after)),
        ),
        compareVersions,
      );
      const page = matching.slice(0, limit + 1);
      return {
        rows: page.slice(0, limit).map((row) => logRowOf(row, rowsOf(row.id))),
        more: Array.length(page) > limit,
      };
    });

  const purge = (id: string) =>
    Effect.sync(() => {
      if (Array.isReadonlyArrayEmpty(rowsOf(id))) return;
      log = log.filter((row) => row.id !== id);
      purged = HashMap.set(
        purged,
        id,
        `ffffffff-ffff-4fff-8fff-${String((purgeCount += 1)).padStart(12, "0")}`,
      );
    });

  const chain = Leaf.chain(leaf, {
    log: { versions, purge },
    mint: Effect.sync(() => {
      minted += 1;
      return `00000000-0000-4000-8000-${String(minted).padStart(12, "0")}`;
    }),
  });

  /** An operation over this chain's own backend, which is never transiently unavailable. */
  const run = <A, E2>(
    effect: Effect.Effect<A, E2 | Errors.TransientFailure, Leaf.ChainServices<Name>>,
  ) =>
    effect.pipe(
      Effect.catchIf(Schema.is(Errors.TransientFailure), Effect.die),
      Effect.provideContext(services),
    );

  return {
    type,
    create: (input) => run(chain.create(input)),
    update: (input) => run(chain.update(input)),
    restore: (input) => run(chain.restore(input)),
    delete: (id, actorId, precondition) => run(chain.delete(id, actorId, precondition)),
    restoreVersion: (id, version, actorId, precondition) =>
      run(chain.restoreVersion(id, version, actorId, precondition)),
    getVersion: (id, version) => run(chain.getVersion(id, version)),
    history: (id, limit) => run(chain.history(id, limit)),
    head: (id) => run(chain.head(id)),
    versions: (request) => run(chain.versions(request)),
    purge,
    rows: () => log,
    dropState: (id, version) => {
      dropped = HashSet.add(dropped, versionKey(id, version));
    },
    raceNextAppend: (id) => {
      raced = HashSet.add(raced, id);
    },
  };
};

// ── The version chain's conformance suite ─────────────────────────────

/**
 * How a {@link versionChainConformance} case fails when the chain answers
 * other than the case expects; its message holds both values. A `cause` is
 * the chain's own failure, where the case expected none.
 *
 * @since 0.5.0
 */
export class ConformanceFailure extends Schema.TaggedError<
  ConformanceFailure,
  { readonly brand: unique symbol }
>()("ConformanceFailure", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/**
 * The slice of a test runner {@link versionChainConformance} registers its
 * cases through, passed in rather than imported so `./testing` needs no
 * test-runner dependency. vitest's (and vite-plus/test's) `describe` fits as
 * it is, as does `@effect/vitest`'s `it.effect`, its `it.live` for a chain
 * that needs real time, or the `it.effect` its `layer(…)` hands a suite, for
 * a harness that needs that layer's services (`R`).
 *
 * @since 0.2.0
 */
export interface ConformanceRunner<R = never> {
  readonly describe: (name: string, body: () => void) => void;
  readonly it: (name: string, body: () => Effect.Effect<void, ConformanceFailure, R>) => void;
}

/**
 * One fresh {@link VersionChain} for a conformance case, and the faults the
 * harness can inject into it. Each simulation is optional: a case that needs
 * one the harness lacks passes without checking anything (a real database
 * reaches a partial chain only through a broken table, and a lost race
 * through a second connection, which its own integration suite drives).
 *
 * @since 0.2.0
 */
export interface ConformanceChain<E, R, RHarness = never> {
  readonly chain: VersionChain<E, R>;
  /** Make the state at `(id, version)` unreconstructable (a level with no row there). */
  readonly dropState?: (id: string, version: bigint) => Effect.Effect<void, never, RHarness>;
  /** Make the next append for `id` find its version taken by a concurrent writer. */
  readonly raceNextAppend?: (id: string) => Effect.Effect<void, never, RHarness>;
}

/**
 * An operation of the version-chain port, as `ConformanceHarness.unsupported`
 * lists it.
 *
 * @since 0.7.0
 */
export type ChainOperation = keyof VersionChain<never, never>;

/** Ends a conformance case at an operation the harness says the backend lacks. */
class LeftOut extends Schema.TaggedError<LeftOut, { readonly brand: unique symbol }>()(
  "LeftOut",
  {},
) {}

/**
 * How {@link versionChainConformance} reaches the implementation under test.
 * `R` is what the chain's operations need, and `RHarness` what is left for
 * the {@link ConformanceRunner} to provide.
 *
 * @since 0.2.0
 */
export interface ConformanceHarness<E, R, RHarness = never> {
  /** The leaf's wire type: every error the chain raises must name it. */
  readonly type: string;
  /** `false` for a leaf with no locale level, whose chain refuses `locales`. Default: `true`. */
  readonly localised?: boolean;
  /**
   * The operations the backend can't do. Each must fail with `./Stores`'
   * `Unsupported`, naming itself, and change nothing. A case that reaches one
   * stops there and passes on what it checked before it, so a chain that
   * lists `history` is checked for less. Default: none, the full suite.
   *
   * @since 0.7.0
   */
  readonly unsupported?: ReadonlyArray<ChainOperation>;
  /**
   * `false` for a backend where the last of two saves at once wins, which
   * leaves out the case that only one of them may land. An `expectedVersion`
   * that is already stale must still be refused. Default: `true`.
   *
   * @since 0.7.0
   */
  readonly raceSafe?: boolean;
  /** A fresh, empty chain for one case (a new in-memory chain; a truncated table). */
  readonly make: Effect.Effect<ConformanceChain<E, R, RHarness>, never, RHarness>;
  /**
   * Provide one of the chain's operations with what it needs: a database's
   * commits each in a transaction of its own; an in-memory chain's is `identity`.
   */
  readonly run: <A, E2>(effect: Effect.Effect<A, E2, R>) => Effect.Effect<A, E2, RHarness>;
}

/**
 * The version chain's conformance suite: every invariant
 * `./VersionChain`'s module doc states, as cases registered through
 * `runner`, against whatever `harness` makes. Each case is an Effect that
 * fails with a {@link ConformanceFailure}. The kernel's unit suite runs
 * it against {@link makeInMemoryVersionChain}, and pulpit-pg's database
 * suite against its effect-orm chain, so the two cannot drift.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import { identity } from "effect/Function";
 * import {
 *   type ConformanceFailure,
 *   makeInMemoryVersionChain,
 *   versionChainConformance,
 * } from "@thomasfosterau/pulpit/testing";
 *
 * // A runner that collects the cases, where a test file passes vitest's
 * // `describe` and `@effect/vitest`'s `it.effect`.
 * const cases: Array<Effect.Effect<void, ConformanceFailure>> = [];
 * versionChainConformance(
 *   {
 *     type: "posts",
 *     make: Effect.sync(() => ({ chain: makeInMemoryVersionChain("posts") })),
 *     run: identity,
 *   },
 *   {
 *     describe: (_name, body) => body(),
 *     it: (_name, body) => {
 *       cases.push(body());
 *     },
 *   },
 * );
 * strictEqual(cases.length > 30, true);
 * await Effect.runPromise(Effect.all(cases, { concurrency: 1, discard: true }));
 * ```
 *
 * @since 0.2.0
 */
export const versionChainConformance = <E, R, RHarness = never>(
  harness: ConformanceHarness<E, R, RHarness>,
  runner: ConformanceRunner<RHarness>,
): void => {
  const { type, run } = harness;
  const { describe } = runner;
  const leftOut = harness.unsupported ?? [];
  /** Register a case, which passes where it reaches an operation the harness leaves out. */
  const it = (
    name: string,
    body: () => Effect.Effect<void, ConformanceFailure | LeftOut, RHarness>,
  ) => runner.it(name, () => Effect.catchTag(body(), "LeftOut", () => Effect.void));
  const ACTOR = Option.some("u-author");
  const ID = "00000000-0000-4000-8000-00000000abcd";
  const OTHER = "00000000-0000-4000-8000-00000000beef";
  const initial: ChainState = { title: "First", body: "Hello", summary: "s" };

  /** Fail the case unless `actual` is structurally `expected`. */
  const expectEqual = <A>(actual: A, expected: NoInfer<A>) =>
    Equal.equals(actual, expected)
      ? Effect.void
      : Effect.fail(
          new ConformanceFailure({
            message: `${type} conformance: expected ${format(expected)}, got ${format(actual)}`,
          }),
        );
  /** Fail the case unless `actual` has every field of `expected`, structurally equal. */
  const expectFields = (
    actual:
      | E
      | VersionSnapshot
      | NodeAlreadyExists
      | NodeNotFound
      | StaleVersion
      | VersionConflict
      | VersionNotFound,
    expected: Readonly<Record<string, ChainState | bigint | string>>,
  ) =>
    expectEqual(
      Record.map(expected, (_, key) =>
        Predicate.hasProperty(actual, key) ? actual[key] : undefined,
      ),
      expected,
    );

  /** Run an operation to its exit, ending the case when the harness leaves it out. */
  const attempt = Effect.fnUntraced(function* <A, E2>(effect: Effect.Effect<A, E2, R>) {
    const exit = yield* Effect.exit(run(effect));
    const missing = Option.flatMap(Exit.findErrorOption(exit), Stores.unsupportedOf);
    if (Option.exists(missing, ({ operation }) => Array.contains(leftOut, operation))) {
      return yield* new LeftOut();
    }

    return exit;
  });
  /** Run to the value, failing the case on a typed failure. */
  const value = <A, E2>(effect: Effect.Effect<A, E2, R>) =>
    Effect.flatMap(
      attempt(effect),
      Effect.mapError(
        (cause) =>
          new ConformanceFailure({
            message: `${type} conformance: unexpected failure ${format(cause)}`,
            cause,
          }),
      ),
    );
  /** The failure's `_tag`, `"success"`, or `"defect"` for a die. */
  const outcome = <A, E2>(effect: Effect.Effect<A, E2, R>) =>
    Effect.map(attempt(effect), (exit) => {
      if (Exit.isSuccess(exit)) return "success";
      return Option.match(Exit.findErrorOption(exit), {
        onNone: () => "defect",
        onSome: (error) =>
          Predicate.hasProperty(error, "_tag") && Predicate.isString(error._tag)
            ? error._tag
            : "error",
      });
    });
  /** The typed failure itself, failing the case when there is none. */
  const failure = <A, E2>(effect: Effect.Effect<A, E2, R>) =>
    Effect.flatMap(
      attempt(effect),
      Effect.matchEffect({
        onFailure: Effect.succeed,
        onSuccess: (success) =>
          Effect.fail(
            new ConformanceFailure({
              message: `${type} conformance: expected a typed failure, got ${format(success)}`,
            }),
          ),
      }),
    );

  /** A fresh chain holding node `ID` at version 0 with `initial`. */
  const created = Effect.fnUntraced(function* () {
    const context = yield* harness.make;
    yield* value(context.chain.create({ id: Option.some(ID), state: initial, actorId: ACTOR }));

    return context;
  });
  /** A fresh chain holding `ID` and `OTHER`, each at version 0 with `initial`. */
  const createdWithOther = Effect.fnUntraced(function* () {
    const context = yield* created();
    yield* value(context.chain.create({ id: Option.some(OTHER), state: initial, actorId: ACTOR }));

    return context;
  });
  /** The chain's versions and actions, oldest first. */
  const actions = (chain: VersionChain<E, R>, id: string = ID) =>
    Effect.map(
      value(chain.history(id)),
      Array.map((entry) => [entry.version, entry.action] as const),
    );
  const stateAt = (chain: VersionChain<E, R>, version: bigint, id: string = ID) =>
    Effect.map(value(chain.getVersion(id, version)), (snapshot) => snapshot.state);

  /** Each write that extends an existing chain, under a precondition. */
  const extending: ReadonlyArray<
    readonly [
      string,
      (
        chain: VersionChain<E, R>,
        precondition: Precondition,
      ) => Effect.Effect<
        unknown,
        E | NodeNotFound | StaleVersion | VersionConflict | VersionNotFound,
        R
      >,
    ]
  > = [
    [
      "update",
      (chain, precondition) =>
        chain.update({ id: ID, patch: { title: "Next" }, actorId: ACTOR, ...precondition }),
    ],
    [
      "restore",
      (chain, precondition) =>
        chain.restore({ id: ID, patch: { title: "Next" }, actorId: ACTOR, ...precondition }),
    ],
    ["delete", (chain, precondition) => chain.delete(ID, ACTOR, precondition)],
    ["restoreVersion", (chain, precondition) => chain.restoreVersion(ID, 0n, ACTOR, precondition)],
  ];

  const raceCases = () => {
    it("is race-safe: two writers expecting the same head cannot both write", () =>
      Effect.gen(function* () {
        const { chain } = yield* created();
        const results = yield* Effect.all(
          [
            outcome(
              chain.update({
                id: ID,
                patch: { title: "A" },
                actorId: ACTOR,
                expectedVersion: 0n,
              }),
            ),
            outcome(
              chain.update({
                id: ID,
                patch: { title: "B" },
                actorId: ACTOR,
                expectedVersion: 0n,
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );
        yield* expectEqual(Array.filter(results, (result) => result === "success").length, 1);
        yield* expectEqual(
          Array.filter(
            results,
            (result) => result === "StaleVersion" || result === "VersionConflict",
          ).length,
          1,
        );
        yield* expectEqual((yield* value(chain.history(ID))).length, 2);
      }));
  };

  describe(`VersionChain conformance: ${type}`, () => {
    describe("create — never an upsert", () => {
      it("inserts the node at version 0, minting an id when none is given", () =>
        Effect.gen(function* () {
          const { chain } = yield* harness.make;
          const written = yield* value(
            chain.create({ id: Option.none(), state: initial, actorId: ACTOR }),
          );
          yield* expectEqual(written.version, 0n);
          yield* expectEqual(yield* actions(chain, written.id), [[0n, "create"]]);
          yield* expectEqual(yield* stateAt(chain, 0n, written.id), initial);
        }));
      it("uses a caller's id, and fails NodeAlreadyExists on a taken one, writing nothing", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* expectFields(
            yield* failure(chain.create({ id: Option.some(ID), state: {}, actorId: ACTOR })),
            {
              _tag: "NodeAlreadyExists",
              type,
              id: ID,
            },
          );
          yield* expectEqual(yield* actions(chain), [[0n, "create"]]);
        }));
    });

    describe("update — append-only, tri-state (VERSION-CHAIN-001/002)", () => {
      it("appends at N_max + 1: a value sets, null clears, an absent or undefined key carries forward", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          const written = yield* value(
            chain.update({
              id: ID,
              patch: { title: "Second", summary: null, body: undefined },
              actorId: ACTOR,
            }),
          );
          yield* expectEqual(written, { id: ID, version: 1n });
          yield* expectEqual(yield* stateAt(chain, 1n), {
            title: "Second",
            body: "Hello",
            summary: null,
          });
        }));
      it("never rewrites an existing version", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          const before = yield* value(chain.history(ID));
          yield* value(chain.update({ id: ID, patch: { title: "Second" }, actorId: ACTOR }));
          yield* value(chain.update({ id: ID, patch: { title: "Third" }, actorId: ACTOR }));
          yield* expectEqual(yield* stateAt(chain, 0n), initial);
          yield* expectEqual(Array.take(yield* value(chain.history(ID)), 1), [...before]);
          yield* expectEqual(yield* actions(chain), [
            [0n, "create"],
            [1n, "update"],
            [2n, "update"],
          ]);
        }));
      it("fails NodeNotFound for an unknown id", () =>
        Effect.gen(function* () {
          const { chain } = yield* harness.make;
          yield* expectFields(
            yield* failure(chain.update({ id: OTHER, patch: {}, actorId: ACTOR })),
            {
              _tag: "NodeNotFound",
              type,
              id: OTHER,
            },
          );
        }));
      it("never resurrects a tombstone (VERSION-CHAIN-006)", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* value(chain.delete(ID, ACTOR));
          yield* expectEqual(
            yield* outcome(chain.update({ id: ID, patch: { title: "Back" }, actorId: ACTOR })),
            "NodeNotFound",
          );
          yield* expectEqual(yield* actions(chain), [
            [0n, "create"],
            [1n, "delete"],
          ]);
        }));
    });

    describe("restore — the explicit resurrection surface", () => {
      it("writes over a tombstone as an update, carrying the tombstone's state forward", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* value(chain.delete(ID, ACTOR));
          yield* expectEqual(
            yield* value(chain.restore({ id: ID, patch: { title: "Back" }, actorId: ACTOR })),
            {
              id: ID,
              version: 2n,
            },
          );
          yield* expectEqual(yield* actions(chain), [
            [0n, "create"],
            [1n, "delete"],
            [2n, "update"],
          ]);
          yield* expectEqual(yield* stateAt(chain, 2n), { ...initial, title: "Back" });
        }));
      it("fails NodeNotFound for an unknown id", () =>
        Effect.gen(function* () {
          const { chain } = yield* harness.make;
          yield* expectEqual(
            yield* outcome(chain.restore({ id: OTHER, patch: {}, actorId: ACTOR })),
            "NodeNotFound",
          );
        }));
    });

    describe("delete — the tombstone", () => {
      it("appends a delete version that carries the full state forward", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* expectEqual(yield* value(chain.delete(ID, ACTOR)), {
            id: ID,
            version: 1n,
            alreadyDeleted: false,
          });
          yield* expectEqual(yield* stateAt(chain, 1n), initial);
        }));
      it("is idempotent: on a tombstone it returns it and writes nothing, whatever the precondition", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* value(chain.delete(ID, ACTOR));
          yield* expectEqual(yield* value(chain.delete(ID, ACTOR, { expectedVersion: 99n })), {
            id: ID,
            version: 1n,
            alreadyDeleted: true,
          });
          yield* expectEqual(yield* actions(chain), [
            [0n, "create"],
            [1n, "delete"],
          ]);
        }));
      it("fails NodeNotFound for an unknown id", () =>
        Effect.gen(function* () {
          const { chain } = yield* harness.make;
          yield* expectEqual(yield* outcome(chain.delete(OTHER, ACTOR)), "NodeNotFound");
        }));
    });

    describe("getVersion / restoreVersion — history as data", () => {
      it("getVersion reconstructs any version, and fails VersionNotFound for an unknown one", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* value(chain.update({ id: ID, patch: { title: "Second" }, actorId: ACTOR }));
          const first = yield* value(chain.getVersion(ID, 0n));
          yield* expectFields(first, { version: 0n, action: "create", state: initial });
          yield* expectEqual(first.timestamp instanceof Date, true);
          yield* expectFields(yield* failure(chain.getVersion(ID, 7n)), {
            _tag: "VersionNotFound",
            type,
            id: ID,
            version: 7n,
          });
          yield* expectEqual(yield* outcome(chain.getVersion(OTHER, 0n)), "VersionNotFound");
        }));
      it("restoreVersion re-applies a version as a NEW update version", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* value(
            chain.update({ id: ID, patch: { title: "Second", summary: null }, actorId: ACTOR }),
          );
          yield* expectEqual(yield* value(chain.restoreVersion(ID, 0n, ACTOR)), {
            id: ID,
            version: 2n,
          });
          yield* expectEqual(yield* stateAt(chain, 2n), initial);
          yield* expectEqual(yield* actions(chain), [
            [0n, "create"],
            [1n, "update"],
            [2n, "update"],
          ]);
        }));
      it("restoreVersion restores over a tombstone, and from one", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* value(chain.delete(ID, ACTOR));
          yield* value(chain.restoreVersion(ID, 1n, ACTOR));
          yield* expectEqual(yield* actions(chain), [
            [0n, "create"],
            [1n, "delete"],
            [2n, "update"],
          ]);
          yield* expectEqual(yield* stateAt(chain, 2n), initial);
        }));
      it("restoreVersion fails VersionNotFound for an unknown version, writing nothing", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* expectFields(yield* failure(chain.restoreVersion(ID, 5n, ACTOR)), {
            _tag: "VersionNotFound",
            type,
            version: 5n,
          });
          yield* expectEqual(
            yield* outcome(chain.restoreVersion(OTHER, 0n, ACTOR)),
            "VersionNotFound",
          );
          yield* expectEqual(yield* actions(chain), [[0n, "create"]]);
        }));
    });

    describe("history — bounded (PERF-DB-001)", () => {
      it("lists the chain oldest first, every entry with its timestamp", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* value(chain.update({ id: ID, patch: {}, actorId: ACTOR }));
          yield* value(chain.delete(ID, ACTOR));
          const entries = yield* value(chain.history(ID));
          yield* expectEqual(
            Array.map(entries, (entry) => [entry.version, entry.action]),
            [
              [0n, "create"],
              [1n, "update"],
              [2n, "delete"],
            ],
          );
          yield* expectEqual(
            entries.every((entry) => entry.timestamp instanceof Date),
            true,
          );
        }));
      it("applies the limit, clamping a non-positive one to 1 and an oversized one to the cap", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* value(chain.update({ id: ID, patch: {}, actorId: ACTOR }));
          yield* value(chain.update({ id: ID, patch: {}, actorId: ACTOR }));
          yield* expectEqual((yield* value(chain.history(ID, 2))).length, 2);
          yield* expectEqual((yield* value(chain.history(ID, 0))).length, 1);
          yield* expectEqual((yield* value(chain.history(ID, 1_000_000))).length, 3);
          yield* expectEqual((yield* value(chain.history(ID))).length, 3);
        }));
      it("fails NodeNotFound for an id with no versions", () =>
        Effect.gen(function* () {
          const { chain } = yield* harness.make;
          yield* expectFields(yield* failure(chain.history(OTHER)), {
            _tag: "NodeNotFound",
            type,
            id: OTHER,
          });
        }));
    });

    describe("head", () => {
      it("is none for an unknown id, and the latest entry once written", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* expectEqual(yield* value(chain.head(OTHER)), Option.none());
          yield* value(chain.delete(ID, ACTOR));
          yield* expectEqual(
            Option.map(
              yield* value(chain.head(ID)),
              (entry) => [entry.version, entry.action] as const,
            ),
            Option.some([1n, "delete"] as const),
          );
        }));
    });

    describe("change metadata and cross-node versions", () => {
      it("records a note and minor flag on every write and reads them back", () =>
        Effect.gen(function* () {
          const { chain } = yield* harness.make;
          yield* value(
            chain.create({
              id: Option.some(ID),
              state: initial,
              actorId: ACTOR,
              changeNote: "Created",
              minor: false,
            }),
          );
          yield* value(
            chain.update({
              id: ID,
              patch: { title: "Second" },
              actorId: ACTOR,
              changeNote: "Typo",
              minor: true,
            }),
          );
          yield* value(
            chain.restore({
              id: ID,
              patch: { title: "Third" },
              actorId: ACTOR,
              changeNote: "Edited",
              minor: false,
            }),
          );
          yield* value(chain.delete(ID, ACTOR, { changeNote: "Deleted", minor: false }));
          yield* value(
            chain.restoreVersion(ID, 0n, ACTOR, { changeNote: "Restored", minor: true }),
          );
          const entries = yield* value(chain.history(ID));
          yield* expectEqual(
            Array.map(entries, (entry) => [entry.changeNote, entry.minor]),
            [
              [Option.some("Created"), false],
              [Option.some("Typo"), true],
              [Option.some("Edited"), false],
              [Option.some("Deleted"), false],
              [Option.some("Restored"), true],
            ],
          );
          yield* expectEqual(
            Option.map(yield* value(chain.head(ID)), (entry) => [entry.changeNote, entry.minor]),
            Option.some([Option.some("Restored"), true]),
          );
          yield* expectEqual(
            (yield* value(chain.getVersion(ID, 1n))).changeNote,
            Option.some("Typo"),
          );
        }));

      it("walks every raw version newest first without gaps or repeats, and derives chain dates", () =>
        Effect.gen(function* () {
          const { chain } = yield* createdWithOther();
          yield* value(
            chain.update({
              id: ID,
              patch: { title: "Second" },
              actorId: ACTOR,
              changeNote: "Typo",
              minor: true,
            }),
          );
          yield* value(
            chain.update({
              id: OTHER,
              patch: { title: "Other" },
              actorId: ACTOR,
              changeNote: "Other edit",
            }),
          );
          yield* value(chain.update({ id: ID, patch: { title: "Third" }, actorId: ACTOR }));

          const first = yield* value(chain.versions({ limit: 2 }));
          yield* expectEqual(first.rows.length, 2);
          yield* expectEqual(first.more, true);
          const walk = Effect.fnUntraced(function* (
            page: typeof first,
          ): Effect.fn.Return<
            ReadonlyArray<VersionChange>,
            ConformanceFailure | LeftOut,
            RHarness
          > {
            if (!page.more) return page.rows;
            const last = Array.last(page.rows);
            if (Option.isNone(last)) {
              return yield* new ConformanceFailure({
                message: `${type} conformance: a page with more had no last row`,
              });
            }
            const next = yield* value(
              chain.versions({
                limit: 2,
                after: {
                  timestamp: last.value.timestamp,
                  id: last.value.id,
                  version: last.value.version,
                },
              }),
            );

            return [...page.rows, ...(yield* walk(next))];
          });
          const all = yield* walk(first);
          yield* expectEqual(all.length, 5);
          yield* expectEqual(
            HashSet.size(
              HashSet.fromIterable(Array.map(all, (row) => versionKey(row.id, row.version))),
            ),
            5,
          );
          yield* expectEqual(
            all.every((row, index) => {
              const previous = all[index - 1];
              if (previous === undefined) return true;
              const timestamp = Order.Number(previous.timestamp.getTime(), row.timestamp.getTime());
              if (timestamp !== 0) return timestamp > 0;
              const id = byCodePoint(previous.id, row.id);
              return id !== 0 ? id < 0 : previous.version >= row.version;
            }),
            true,
          );

          const exact = yield* value(chain.versions({ id: ID, version: 1n, limit: 10 }));
          const minor = Array.head(exact.rows);
          const createdPage = yield* value(chain.versions({ id: ID, version: 0n, limit: 1 }));
          const creation = Array.head(createdPage.rows);
          yield* expectEqual(
            Option.map(minor, (row) => row.changeNote),
            Option.some(Option.some("Typo")),
          );
          yield* expectEqual(
            Option.map(minor, (row) => row.minor),
            Option.some(true),
          );
          yield* expectEqual(
            Option.map(minor, (row) => row.createdAt),
            Option.map(creation, (row) => row.timestamp),
          );
          yield* expectEqual(
            Option.map(minor, (row) => row.modifiedAt),
            Option.map(creation, (row) => row.timestamp),
          );
          const latestPage = yield* value(chain.versions({ id: ID, version: 2n, limit: 1 }));
          const latest = Array.head(latestPage.rows);
          yield* expectEqual(
            Option.map(latest, (row) => row.modifiedAt),
            Option.map(latest, (row) => row.timestamp),
          );
          const substantive = yield* value(chain.versions({ limit: 100, excludeMinor: true }));
          yield* expectEqual(substantive.rows.length, 4);
          yield* expectEqual(
            substantive.rows.every((row) => !row.minor),
            true,
          );
          yield* expectEqual((yield* value(chain.versions({ limit: 0 }))).rows.length, 1);
        }));
    });

    describe("expectedVersion — a precondition on the append", () => {
      Array.forEach(extending, ([name, write]) => {
        it(`${name}: writes when the expected version is the head`, () =>
          Effect.gen(function* () {
            const { chain } = yield* created();
            yield* expectEqual(yield* outcome(write(chain, { expectedVersion: 0n })), "success");
            yield* expectEqual((yield* value(chain.history(ID))).length, 2);
          }));
        it(`${name}: a stale or ahead expected version is StaleVersion, carrying the head, and writes nothing`, () =>
          Effect.gen(function* () {
            const { chain } = yield* created();
            yield* value(chain.update({ id: ID, patch: {}, actorId: ACTOR }));
            yield* expectFields(yield* failure(write(chain, { expectedVersion: 0n })), {
              _tag: "StaleVersion",
              type,
              id: ID,
              expected: 0n,
              current: 1n,
            });
            yield* expectEqual(
              yield* outcome(write(chain, { expectedVersion: 9n })),
              "StaleVersion",
            );
            yield* expectEqual((yield* value(chain.history(ID))).length, 2);
          }));
        it(`${name}: without one it extends whatever the head is`, () =>
          Effect.gen(function* () {
            const { chain } = yield* created();
            yield* value(chain.update({ id: ID, patch: {}, actorId: ACTOR }));
            yield* expectEqual(yield* outcome(write(chain, {})), "success");
          }));
      });
      it("restore over a tombstone checks the tombstone's version; update still refuses it", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* value(chain.delete(ID, ACTOR));
          yield* expectEqual(
            yield* outcome(
              chain.restore({ id: ID, patch: {}, actorId: ACTOR, expectedVersion: 0n }),
            ),
            "StaleVersion",
          );
          yield* expectEqual(
            yield* outcome(
              chain.update({ id: ID, patch: {}, actorId: ACTOR, expectedVersion: 1n }),
            ),
            "NodeNotFound",
          );
          yield* expectEqual(
            yield* outcome(
              chain.restore({ id: ID, patch: {}, actorId: ACTOR, expectedVersion: 1n }),
            ),
            "success",
          );
        }));
      it("an unknown id is NodeNotFound, and an unknown restore target VersionNotFound, before the precondition", () =>
        Effect.gen(function* () {
          const { chain } = yield* created();
          yield* expectEqual(
            yield* outcome(
              chain.update({ id: OTHER, patch: {}, actorId: ACTOR, expectedVersion: 3n }),
            ),
            "NodeNotFound",
          );
          yield* expectEqual(
            yield* outcome(chain.delete(OTHER, ACTOR, { expectedVersion: 3n })),
            "NodeNotFound",
          );
          yield* expectEqual(
            yield* outcome(chain.restoreVersion(ID, 8n, ACTOR, { expectedVersion: 3n })),
            "VersionNotFound",
          );
        }));
      if (harness.raceSafe ?? true) raceCases();
    });

    const localeCases = () => {
      // A translated column is never a shared one (a tree rejects a key both
      // levels of one path declare), so the locale level writes `heading`.
      it("a version carries its locale level: set, drop (null) and carry forward, restored together", () =>
        Effect.gen(function* () {
          const { chain } = yield* harness.make;
          yield* value(
            chain.create({
              id: Option.some(ID),
              state: { title: "a" },
              locales: { en: { heading: "Hello" }, fr: { heading: "Salut" } },
              actorId: ACTOR,
            }),
          );
          yield* value(
            chain.update({
              id: ID,
              patch: {},
              locales: { en: { heading: "Hi" }, fr: null },
              actorId: ACTOR,
            }),
          );
          yield* expectEqual(localesOf(yield* value(chain.getVersion(ID, 1n))), {
            en: { heading: "Hi" },
          });
          yield* value(chain.restoreVersion(ID, 0n, ACTOR));
          yield* expectEqual(localesOf(yield* value(chain.getVersion(ID, 2n))), {
            en: { heading: "Hello" },
            fr: { heading: "Salut" },
          });
        }));
    };
    if (harness.localised ?? true) describe("locales — the keyed level", localeCases);

    describe("purge — the erasure's whole-chain delete", () => {
      it("deletes the node's whole chain and nothing else; an unknown id is a no-op", () =>
        Effect.gen(function* () {
          const { chain } = yield* createdWithOther();
          yield* value(chain.update({ id: ID, patch: {}, actorId: ACTOR }));
          yield* value(chain.purge(ID));
          yield* expectEqual(yield* value(chain.head(ID)), Option.none());
          yield* expectEqual(yield* outcome(chain.history(ID)), "NodeNotFound");
          yield* expectEqual(yield* outcome(chain.getVersion(ID, 0n)), "VersionNotFound");
          yield* expectEqual(yield* actions(chain, OTHER), [[0n, "create"]]);
          yield* expectEqual(
            yield* outcome(chain.purge("00000000-0000-4000-8000-0000000000ff")),
            "success",
          );
        }));
    });

    const calls: Readonly<
      Record<
        ChainOperation,
        (
          chain: VersionChain<E, R>,
        ) => Effect.Effect<
          unknown,
          E | NodeAlreadyExists | NodeNotFound | StaleVersion | VersionConflict | VersionNotFound,
          R
        >
      >
    > = {
      create: (chain) => chain.create({ id: Option.some(OTHER), state: initial, actorId: ACTOR }),
      update: (chain) => chain.update({ id: ID, patch: { title: "Next" }, actorId: ACTOR }),
      restore: (chain) => chain.restore({ id: ID, patch: { title: "Next" }, actorId: ACTOR }),
      delete: (chain) => chain.delete(ID, ACTOR),
      restoreVersion: (chain) => chain.restoreVersion(ID, 0n, ACTOR),
      getVersion: (chain) => chain.getVersion(ID, 0n),
      history: (chain) => chain.history(ID),
      head: (chain) => chain.head(ID),
      versions: (chain) => chain.versions({ limit: 10 }),
      purge: (chain) => chain.purge(ID),
    };
    const leftOutCases = () => {
      Array.forEach(leftOut, (operation) => {
        it(`${operation} fails Unsupported, and changes nothing`, () =>
          Effect.gen(function* () {
            const { chain } = yield* harness.make;
            // A backend that can't create still answers for an id it never saw.
            if (!Array.contains(leftOut, "create")) {
              yield* value(chain.create({ id: Option.some(ID), state: initial, actorId: ACTOR }));
            }
            const before = yield* Effect.exit(run(chain.head(ID)));
            yield* Effect.matchEffect(run(calls[operation](chain)), {
              onFailure: (error) =>
                expectEqual(
                  Option.map(Stores.unsupportedOf(error), (unsupported) => unsupported.operation),
                  Option.some(operation),
                ),
              onSuccess: (success) =>
                Effect.fail(
                  new ConformanceFailure({
                    message: `${type} conformance: expected ${operation} to fail Unsupported, got ${format(success)}`,
                  }),
                ),
            });
            yield* expectEqual(yield* Effect.exit(run(chain.head(ID))), before);
          }));
      });
    };
    if (Array.isReadonlyArrayNonEmpty(leftOut)) {
      describe("the operations the backend can't do", leftOutCases);
    }

    describe("faults the harness can inject", () => {
      Array.forEach(extending, ([name, write]) => {
        it(`${name}: a lost race at the append is VersionConflict, never retried over`, () =>
          Effect.gen(function* () {
            const context = yield* created();
            if (context.raceNextAppend === undefined) return;
            yield* context.raceNextAppend(ID);
            yield* expectFields(yield* failure(write(context.chain, { expectedVersion: 0n })), {
              _tag: "VersionConflict",
              id: ID,
              version: 1n,
            });
            yield* expectEqual(yield* actions(context.chain), [[0n, "create"]]);
          }));
      });
      it("a create that loses the race for its id is NodeAlreadyExists", () =>
        Effect.gen(function* () {
          const context = yield* harness.make;
          if (context.raceNextAppend === undefined) return;
          yield* context.raceNextAppend(ID);
          yield* expectEqual(
            yield* outcome(
              context.chain.create({ id: Option.some(ID), state: {}, actorId: ACTOR }),
            ),
            "NodeAlreadyExists",
          );
        }));
      it("no partial restore: a version some level cannot rebuild is VersionNotFound, before anything is written", () =>
        Effect.gen(function* () {
          const context = yield* created();
          if (context.dropState === undefined) return;
          yield* value(
            context.chain.update({ id: ID, patch: { title: "Second" }, actorId: ACTOR }),
          );
          yield* context.dropState(ID, 0n);
          yield* expectEqual(yield* outcome(context.chain.getVersion(ID, 0n)), "VersionNotFound");
          yield* expectEqual(
            yield* outcome(context.chain.restoreVersion(ID, 0n, ACTOR)),
            "VersionNotFound",
          );
          yield* expectEqual(yield* actions(context.chain), [
            [0n, "create"],
            [1n, "update"],
          ]);
        }));
      it("a head with no reconstructable state is a defect, not a typed miss", () =>
        Effect.gen(function* () {
          const context = yield* created();
          if (context.dropState === undefined) return;
          yield* context.dropState(ID, 0n);
          yield* expectEqual(
            yield* outcome(context.chain.update({ id: ID, patch: {}, actorId: ACTOR })),
            "defect",
          );
        }));
    });
  });
};

// ── The leaf view ─────────────────────────────────────────────────────

/**
 * An in-memory {@link LeafStore} over an {@link InMemoryVersionChain}, plus the
 * hooks a test reads and steers its owner stamps through. In memory only; not
 * for production.
 *
 * @since 0.1.0
 */
export interface InMemoryLeafStore extends LeafStore<LeafRow, never, never> {
  /** Every owner stamp, node id → owner id — what the owner-stamp assertions read. */
  readonly owners: () => HashMap.HashMap<string, string>;
  /** Simulate an ownerless owned node: drop `id`'s owner stamp (the apps' `core.node_owner` row). */
  readonly dropOwner: (id: string) => void;
  /**
   * The relations its filters read, as {@link InMemoryLeafStoreOptions.relations}
   * gave them; {@link makeInMemoryPublication}'s live view reads the same.
   *
   * @since 0.5.0
   */
  readonly relations: NonNullable<EvaluationContext["relations"]>;
}

/**
 * Options for {@link makeInMemoryLeafStore}.
 *
 * @since 0.1.0
 */
export interface InMemoryLeafStoreOptions {
  /** The view's leaf columns; `id`, `action` and `ownerId` are always in its `columns`. */
  readonly columns: ReadonlyArray<string>;
  /**
   * A localised leaf's view: its `columns` gain
   * {@link LOCALE_COLUMN}, and `list` reads one row per `(id, locale)`.
   * `get` / `getMany` read the shared row either way.
   */
  readonly localised?: boolean;
  /** The instant `published` / `notPublished` compare against; the Effect `Clock`'s at each `list` when absent. */
  readonly now?: Date;
  /**
   * The relations a filter's `membersWhere` sets are read over, by name; one
   * absent admits no row.
   *
   * @since 0.5.0
   */
  readonly relations?: EvaluationContext["relations"];
}

/**
 * An in-memory {@link LeafStore}: the seam's contract (docs/seams.md →
 * `LeafStore`) as a current-version view over an {@link InMemoryVersionChain}.
 * Each node's row is its head version's state and its create's permanent
 * columns (`stable`), with its head `version` and `action`, and
 * `ownerId` merged in from the owner stamps (the apps' `core.node_owner`
 * join); `list` evaluates its {@link ListFilter} in memory, orders by its
 * `orderBy` keys then `id` ascending as the seam's contract renders it
 * (`NULLS LAST` in both directions, a string by code point as `COLLATE "C"`
 * sorts it, a `Date` by its instant), and returns the unpaged total by
 * default, or `more` with `total: false`. Like a SQL store, it takes
 * `orderBy` as already checked against `columns`. It
 * applies no visibility policy, as a real view applies none. In memory only;
 * not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryLeafStore = (
  chain: Pick<InMemoryVersionChain, "rows">,
  options: InMemoryLeafStoreOptions,
): InMemoryLeafStore => {
  const fixedNow = Option.fromNullishOr(options.now);
  const { relations = {} } = options;
  let owners = HashMap.empty<string, string>();
  /** The permanent columns a node's create wrote, which its later rows do not repeat. */
  const stableOf = (id: string): ChainState =>
    Option.getOrElse(
      Option.flatMapNullishOr(
        Array.findFirst(chain.rows(), (row) => row.id === id && row.version === 0n),
        (row) => row.stable,
      ),
      () => ({}),
    );
  const headOf = (row: VersionRow): LeafRow => {
    const base: LeafRow = {
      ...stableOf(row.id),
      ...sharedColumns(row),
      id: row.id,
      version: row.version,
      action: row.action,
    };
    return Option.match(HashMap.get(owners, row.id), {
      onNone: () => base,
      onSome: (ownerId): LeafRow => ({ ...base, ownerId }),
    });
  };
  /** The rows `list` reads: one per `(id, locale)` on a localised view. */
  const listed = (): ReadonlyArray<LeafRow> =>
    options.localised === true
      ? Array.flatMap(view(), (row) => localeRows(row, localesAt(chain, row.id, row.version)))
      : view();
  const view = (): ReadonlyArray<LeafRow> =>
    Array.sort(
      HashMap.toValues(
        Array.reduce(chain.rows(), HashMap.empty<string, LeafRow>(), (heads, row) =>
          HashMap.set(heads, row.id, headOf(row)),
        ),
      ),
      rowOrder([]),
    );
  const columns = HashSet.make(
    "id",
    "version",
    "action",
    "ownerId",
    ...options.columns,
    ...(options.localised === true ? [LOCALE_COLUMN] : []),
  );
  return {
    columns,
    get: (id) => Effect.sync(() => Array.findFirst(view(), (row) => row.id === id)),
    getMany: (ids) => Effect.sync(() => view().filter((row) => ids.includes(row.id))),
    list: (query) =>
      Effect.map(instantOf(fixedNow), (now) =>
        viewPage(columns, listed(), query, { now, relations }),
      ),
    listLocalised: (query) =>
      Effect.map(instantOf(fixedNow), (now) =>
        fallbackPage(columns, listed(), query, { now, relations }),
      ),
    distinct: (query) =>
      Effect.map(instantOf(fixedNow), (now) =>
        distinctPage(columns, listed(), query, { now, relations }),
      ),
    ownerOf: (id) => Effect.sync(() => HashMap.get(owners, id)),
    stampOwner: (id, ownerId) =>
      Effect.sync(() => {
        owners = HashMap.set(owners, id, ownerId);
      }),
    owners: () => owners,
    relations,
    dropOwner: (id) => {
      owners = HashMap.remove(owners, id);
    },
  };
};

// ── Paths ─────────────────────────────────────────────────────────────

/**
 * An in-memory {@link PathStore}, plus the read a test checks it through. In
 * memory only; not for production.
 *
 * @since 0.1.0
 */
export interface InMemoryPathStore extends PathStore<never, never> {
  readonly canonicalOfMany: (
    nodeIds: ReadonlyArray<string>,
  ) => Effect.Effect<HashMap.HashMap<string, string>>;
  /** Every stored path and its entry, aliases included. */
  readonly entries: () => HashMap.HashMap<string, PathEntry>;
}

/**
 * An in-memory {@link PathStore}: the seam's contract (docs/seams.md →
 * `PathStore`) as one map from path to entry, its key the path table's
 * primary key, so each path is stored once. `claim` fails {@link PathTaken}
 * for another node's canonical path, replaces an alias at the path, and
 * demotes the node's previous canonical path to its alias, in one step;
 * `release` drops the node's canonical path and keeps its aliases. In memory
 * only; not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryPathStore = (): InMemoryPathStore => {
  let entries = HashMap.empty<string, PathEntry>();
  const canonicalOf = (nodeId: string) =>
    Option.map(
      Array.findFirst(
        HashMap.toEntries(entries),
        ([, entry]) => entry.canonical && entry.nodeId === nodeId,
      ),
      ([path]) => path,
    );
  return {
    lookup: (path) => Effect.sync(() => HashMap.get(entries, path)),
    canonicalOf: (nodeId) => Effect.sync(() => canonicalOf(nodeId)),
    canonicalOfMany: (nodeIds) =>
      Effect.sync(() =>
        HashMap.fromIterable(
          Array.getSomes(
            Array.map(Array.dedupe(nodeIds), (nodeId) =>
              Option.map(canonicalOf(nodeId), (path) => [nodeId, path] as const),
            ),
          ),
        ),
      ),
    claim: (nodeId, path) =>
      Effect.suspend(() => {
        const held = HashMap.get(entries, path);
        if (Option.exists(held, (entry) => entry.canonical && entry.nodeId !== nodeId)) {
          return Effect.fail(new PathTaken({ path }));
        }
        entries = Option.match(canonicalOf(nodeId), {
          onNone: () => entries,
          onSome: (previous) => HashMap.set(entries, previous, { nodeId, canonical: false }),
        });
        entries = HashMap.set(entries, path, { nodeId, canonical: true });
        return Effect.void;
      }),
    release: (nodeId) =>
      Effect.sync(() => {
        entries = Option.match(canonicalOf(nodeId), {
          onNone: () => entries,
          onSome: (path) => HashMap.remove(entries, path),
        });
      }),
    entries: () => entries,
  };
};

// ── The resource cache ────────────────────────────────────────────────

/**
 * An in-memory {@link ResourceCacheSeam}, plus the reads a test checks it
 * through. In memory only; not for production.
 *
 * @since 0.1.0
 */
export interface InMemoryResourceCache<Resource> extends ResourceCacheSeam<Resource, never> {
  /**
   * The resource the cache would serve for `id` (in `locale`, on a
   * localised leaf): none when evicted, refused or never set.
   */
  readonly get: (id: string, locale?: string) => Option.Option<Resource>;
  /** The highest version the cache holds for `id`, set or evicted, or none. */
  readonly versionOf: (id: string) => Option.Option<bigint>;
}

/** The key of an unlocalised entry: no locale tag is empty (`defineLocaleLevel`'s writes refuse one). */
const NO_LOCALE = "";

/**
 * An in-memory {@link ResourceCacheSeam}: the seam's compare-on-set contract
 * (docs/seams.md → the resource cache). It keeps, per id, the
 * highest version either call has given it: a `set` below it is a no-op, a
 * `set` at or above it stores the resource when `serveable` admits it and
 * evicts it otherwise, and a `delete` evicts and raises the version. Each
 * call compares and writes in one step, as the real cache's conditional write
 * must. A localised leaf's entries are keyed by locale under the one
 * per-id version: a `set` above the held version drops the id's
 * other locales, and a `delete` evicts them all. In memory only; not for
 * production.
 *
 * @since 0.1.0
 */
export const makeInMemoryResourceCache = <Resource>(
  serveable: (resource: Resource) => boolean,
): InMemoryResourceCache<Resource> => {
  let entries = HashMap.empty<
    string,
    { readonly version: bigint; readonly resources: HashMap.HashMap<string, Resource> }
  >();
  const versionOf = (id: string) => Option.map(HashMap.get(entries, id), (entry) => entry.version);
  const behind = (id: string, version: bigint) =>
    Option.exists(versionOf(id), (held) => version < held);
  return {
    set: (id, resource, version, locale) =>
      Effect.sync(() => {
        if (behind(id, version)) return;
        // The same version keeps the id's other locales; a newer one drops them.
        const kept = Option.match(HashMap.get(entries, id), {
          onNone: () => HashMap.empty<string, Resource>(),
          onSome: (entry) =>
            entry.version === version ? entry.resources : HashMap.empty<string, Resource>(),
        });
        const key = locale ?? NO_LOCALE;
        entries = HashMap.set(entries, id, {
          version,
          resources: serveable(resource)
            ? HashMap.set(kept, key, resource)
            : HashMap.remove(kept, key),
        });
      }),
    delete: (id, version) =>
      Effect.sync(() => {
        if (behind(id, version)) return;
        entries = HashMap.set(entries, id, { version, resources: HashMap.empty() });
      }),
    get: (id, locale) =>
      Option.flatMap(HashMap.get(entries, id), (entry) =>
        HashMap.get(entry.resources, locale ?? NO_LOCALE),
      ),
    versionOf,
  };
};

// ── Documents ─────────────────────────────────────────────────────────

const utf8 = new TextEncoder();

/** SHA-256 over the canonical text's UTF-8 bytes, as 64 lowercase hex characters. */
const hashOf = (document: Schema.Json): Effect.Effect<DocumentHash> =>
  sha256Hex(utf8.encode(canonicalText(document)));

/**
 * An in-memory {@link DocumentStore}, plus the hooks a test reads it through.
 * In memory only; not for production.
 *
 * @since 0.1.0
 */
export interface InMemoryDocumentStore<Document extends Schema.Json> extends DocumentStore<
  Document,
  never,
  never
> {
  /** Every stored document by hash — what the never-rewritten assertions read. */
  readonly stored: () => HashMap.HashMap<DocumentHash, Document>;
  /**
   * How many times `put` wrote a row: a real insert counts, a no-op `put` of a
   * stored hash does not. The never-rewritten assertions read it, because
   * `HashMap.set` with a structurally equal value is indistinguishable from no
   * write in {@link InMemoryDocumentStore.stored}.
   */
  readonly writes: () => number;
  /**
   * Delete the documents at `hashes`: what {@link makeInMemoryPurgeStore}
   * deletes an unreferenced document through, and nothing else may call
   * (`DOC-001`).
   */
  readonly remove: (hashes: ReadonlyArray<DocumentHash>) => void;
}

/**
 * An in-memory {@link DocumentStore}: the seam's contract (docs/seams.md →
 * `DocumentStore`), hash contract included. It hashes exactly as a Postgres
 * store does, SHA-256 over the UTF-8 bytes of the document's
 * {@link canonicalText}, so its hashes are the ones the database generates
 * (the kernel's suite pins it to hashes taken from Postgres). Like a store's
 * primary key on the hash with `ON CONFLICT DO NOTHING`, it keeps the first
 * document stored at a hash and never replaces it (`DOC-001`). It hashes with
 * Web Crypto (`crypto.subtle`), which Node.js 22 and every browser provide.
 * In memory only; not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryDocumentStore = <
  Document extends Schema.Json,
>(): InMemoryDocumentStore<Document> => {
  let documents = HashMap.empty<DocumentHash, Document>();
  let writes = 0;
  return {
    put: (document) =>
      Effect.map(hashOf(document), (hash) => {
        // `ON CONFLICT DO NOTHING`: the first document at a hash is kept.
        const inserted = !HashMap.has(documents, hash);
        if (inserted) {
          documents = HashMap.set(documents, hash, document);
          writes += 1;
        }
        return { hash, inserted };
      }),
    get: (hash) => Effect.sync(() => HashMap.get(documents, hash)),
    getMany: (hashes) =>
      Effect.sync(() => HashMap.filter(documents, (_document, hash) => hashes.includes(hash))),
    stored: () => documents,
    writes: () => writes,
    remove: (hashes) => {
      documents = HashMap.filter(documents, (_document, hash) => !hashes.includes(hash));
    },
  };
};

// ── Edges ─────────────────────────────────────────────────────────────

/**
 * An in-memory {@link EndpointView} whose nodes a test writes directly. In
 * memory only; not for production.
 *
 * @since 0.1.0
 */
export interface InMemoryNodes extends EndpointView<never, never> {
  /** Store (or replace) a node's current-version row. */
  readonly put: (row: LeafRow) => void;
}

/**
 * An in-memory {@link EndpointView}: an edge end's current-version view
 * (docs/seams.md → `EdgeStore`) as rows a test puts by hand, for an edge
 * suite that doesn't need the endpoint leaf's version chain. Its `columns`
 * are `id`, `version`, `action` and `columns`. An {@link InMemoryLeafStore} is an
 * endpoint view too. In memory only; not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryNodes = (columns: ReadonlyArray<string>): InMemoryNodes => {
  let nodes = HashMap.empty<string, LeafRow>();
  return {
    columns: HashSet.make("id", "version", "action", ...columns),
    get: (id) => Effect.sync(() => HashMap.get(nodes, id)),
    put: (row) => {
      nodes = HashMap.set(nodes, row.id, row);
    },
  };
};

/**
 * An in-memory {@link EdgeStore}, plus the hooks a test reads and steers it
 * through. In memory only; not for production.
 *
 * @since 0.1.0
 */
export interface InMemoryEdgeStore extends EdgeStore<EdgeRow, never, never> {
  readonly closeValidity: CloseValidity<never, never>;
  /** Every stored edge, hidden ones included, in insertion order. */
  readonly rows: () => ReadonlyArray<EdgeRow>;
  /**
   * Simulate a concurrent writer: the next insert finds its unique key just
   * taken by `winner`, which is stored in its place (the racing writer's
   * values, which share the key and may differ elsewhere).
   */
  readonly raceNextInsert: (winner: EdgeValues) => void;
  /** Run `effect`; when it fails, every edge it wrote is gone (a rolled-back transaction), as the caller's transaction does in SQL. */
  readonly transact: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/**
 * Options for {@link makeInMemoryEdgeStore}.
 *
 * @since 0.1.0
 */
export interface InMemoryEdgeStoreOptions {
  /** The ends the list joins, by alias (the family declaration's `ends`). */
  readonly ends: {
    readonly [alias: string]: Pick<EdgeEnd<never, never>, "column" | "nodes"> &
      Partial<EdgeEnd<never, never>>;
  };
  /** The unique key's columns; empty for a family with none. */
  readonly uniqueKey: ReadonlyArray<string>;
  /**
   * The instant `published` / `notPublished` compare against, and the base of
   * the minted `createdAt`s; the Effect `Clock`'s at each call when absent.
   */
  readonly now?: Date;
}

/** Two column values the unique key treats as equal: `NULLS NOT DISTINCT`, an absent key read as `NULL`. */
const sameKey = (row: EdgeRow, values: EdgeValues, column: string): boolean =>
  (row[column] ?? null) === (values[column] ?? null);

/** The edge list's total order: `createdAt`, then `id`. */
const byCreation = Order.combine(
  Order.mapInput(Order.Date, (row: EdgeRow) => row.createdAt),
  Order.mapInput(Order.String, (row: EdgeRow) => row.id),
);

/**
 * An in-memory {@link EdgeStore}: the seam's contract (docs/seams.md →
 * `EdgeStore`) over one edge family's rows. It enforces what an edge table's
 * schema enforces, the family's unique key (with `NULLS NOT DISTINCT`, as
 * gardeneria's `page_slugs_unique_variant`), and nothing the operations are
 * responsible for. `list`, `countAt`, `members` and `countBy` join each end's view the way the SQL
 * store's INNER JOIN does: under the end's alias, dropping an edge whose end
 * has no row. `list` orders by `createdAt` then `id` and reports the unpaged
 * total as the SQL store's window column does (`0` for an empty page).
 *
 * Ids are minted `edge-0001`, `edge-0002`, …; the n-th insert is stamped
 * `now + n` milliseconds, except that every third shares its predecessor's
 * instant, so the `id` tie-break of the list order is exercised. In memory
 * only; not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryEdgeStore = (options: InMemoryEdgeStoreOptions): InMemoryEdgeStore => {
  const fixedNow = Option.fromNullishOr(options.now);
  let stored: ReadonlyArray<EdgeRow> = [];
  let minted = 0;
  let race = Option.none<EdgeValues>();

  const collides = (values: EdgeValues) =>
    Array.findFirst(
      stored,
      (row) =>
        Array.isReadonlyArrayNonEmpty(options.uniqueKey) &&
        options.uniqueKey.every((column) => sameKey(row, values, column)),
    );

  const write = (values: EdgeValues, now: Date): string => {
    minted += 1;
    const id = `edge-${String(minted).padStart(4, "0")}`;
    const createdAt = dateAt(now.getTime() + minted - (minted % 3 === 0 ? 1 : 0));
    stored = [...stored, { ...values, id, createdAt }];
    return id;
  };

  /** The edge joined with each end's node under its alias, or none when an end has no row (INNER JOIN). */
  const joined = (row: EdgeRow): Effect.Effect<Option.Option<FilterRow>> =>
    Effect.map(
      Effect.forEach(
        Record.toEntries(options.ends),
        ([alias, end]) => {
          const nodeId = row[end.column];
          return Predicate.isString(nodeId)
            ? Effect.map(
                end.nodes.get(nodeId),
                Option.map((node) =>
                  Record.mapKeys(node, (column): string => endpointColumn(alias, column)),
                ),
              )
            : Effect.succeedNone;
        },
        { concurrency: 1 },
      ),
      (nodes) => Option.map(Option.all(nodes), (all): FilterRow => Object.assign({}, row, ...all)),
    );

  /** The stored edges whose join satisfies `where`, in the list's total order. */
  const matching = (where: ListFilter) =>
    Effect.flatMap(instantOf(fixedNow), (now) =>
      Effect.filter(Array.sort(stored, byCreation), (row) =>
        Effect.map(
          joined(row),
          Option.exists((present) => evaluate(where, present, { now })),
        ),
      ),
    );

  return {
    get: (id) => Effect.sync(() => Array.findFirst(stored, (row) => row.id === id)),
    // The total as the SQL store's window column reads it: every matching
    // row when the page has one, and 0 for an empty page (past the end too).
    list: ({ where, limit, offset, total }) =>
      Effect.map(matching(where), (rows) => {
        if (total === false) return pageOf(rows, { limit, offset }, total);
        const page = rows.slice(offset, offset + limit);
        return { rows: page, total: Array.isReadonlyArrayNonEmpty(page) ? rows.length : 0 };
      }),
    // The count over the list's joins, as the SQL store's `count(*)` reads
    // them: the edges at the node that satisfy `where`.
    countAt: ({ column, nodeId, where }) =>
      Effect.map(matching(where), (rows) => rows.filter((row) => row[column] === nodeId).length),
    existing: (values) => Effect.sync(() => Option.map(collides(values), (row) => row.id)),
    insert: (values) =>
      Effect.map(instantOf(fixedNow), (now) => {
        if (Option.isSome(race)) {
          write(race.value, now);
          race = Option.none();
          return Option.none();
        }
        return Option.isSome(collides(values)) ? Option.none() : Option.some(write(values, now));
      }),
    delete: (id) =>
      Effect.sync(() => {
        const before = stored.length;
        stored = stored.filter((row) => row.id !== id);
        return stored.length < before;
      }),
    closeValidity: (id, column, to) =>
      Effect.sync(() => {
        const found = stored.some((row) => row.id === id);
        stored = stored.map((row) => (row.id === id ? { ...row, [column]: to } : row));
        return found;
      }),
    // The SQL store's subquery, computed eagerly over the list's joins: the
    // member end's ids of the edges whose other end is named and that
    // satisfy `where`. A non-string member id is never in the set.
    members: ({ column, otherColumn, ids, where }) =>
      Effect.map(matching(where), (rows) =>
        memberValues(
          Array.flatMap(rows, (row) => {
            const member = row[column];
            const other = row[otherColumn];
            return Predicate.isString(member) && Predicate.isString(other) && ids.includes(other)
              ? [member]
              : [];
          }),
        ),
      ),
    // The SQL store's grouped count over the list's joins: per requested
    // node, the edges at it that satisfy `where`; a node with none, no key.
    countBy: ({ column, ids, where }) =>
      Effect.map(matching(where), (rows) =>
        Array.reduce(rows, HashMap.empty<string, number>(), (counts, row) => {
          const node = row[column];
          return Predicate.isString(node) && ids.includes(node)
            ? HashMap.set(counts, node, Option.getOrElse(HashMap.get(counts, node), () => 0) + 1)
            : counts;
        }),
      ),
    rows: () => stored,
    raceNextInsert: (winner) => {
      race = Option.some(winner);
    },
    transact: (effect) =>
      Effect.suspend(() => {
        const before = stored;
        const mintedBefore = minted;
        return Effect.tapError(effect, () =>
          Effect.sync(() => {
            stored = before;
            minted = mintedBefore;
          }),
        );
      }),
  };
};

/** One plain row (a proposal, a report): an id, a status, a filing instant. */
interface PlainRow {
  readonly id: string;
  readonly status: string;
}

/**
 * The table both plain-row fakes keep: insert order, sequential UUID-shaped
 * ids under `prefix`, `close` on an `open`-status row only, and a page
 * newest first by `at`, `id` descending on a tie, evaluated in memory.
 */
const plainRowTable = <Row extends PlainRow>(options: {
  readonly prefix: string;
  readonly open: Row["status"];
  readonly at: (row: Row) => Date;
  readonly relations?: EvaluationContext["relations"];
  readonly filterRow: (row: Row) => FilterRow;
}) => {
  let rows: ReadonlyArray<Row> = [];
  let minted = 0;
  const newestFirst = Order.combine(
    Order.flip(Order.mapInput(Order.Date, options.at)),
    Order.flip(Order.mapInput(Order.String, (row: Row) => row.id)),
  );
  // No plain-row column is a publication stamp, so `now` is never read.
  const { relations = {} } = options;
  const context: EvaluationContext = { now: dateAt(0), relations };
  const find = (id: string) => Array.findFirst(rows, (row) => row.id === id);
  return {
    rows: () => rows,
    find,
    mintId: Effect.sync(() => {
      minted += 1;
      return `00000000-0000-4000-${options.prefix}-${String(minted).padStart(12, "0")}`;
    }),
    insert: (row: Row) =>
      Effect.sync(() => {
        rows = [...rows, row];
      }),
    lock: (id: string) => Effect.sync(() => find(id)),
    close: (id: string, closed: (row: Row) => Row) =>
      Effect.sync(() => {
        rows = Array.map(rows, (row) =>
          row.id === id && row.status === options.open ? closed(row) : row,
        );
      }),
    /** Close every open row `which` picks; how many it closed. */
    closeWhere: (which: (row: Row) => boolean, closed: (row: Row) => Row) => {
      const picked = (row: Row) => row.status === options.open && which(row);
      return Effect.sync(() => {
        const count = Array.filter(rows, picked).length;
        rows = Array.map(rows, (row) => (picked(row) ? closed(row) : row));
        return count;
      });
    },
    /**
     * Account erasure: apply `erase` to at most `limit` rows it touches (a
     * row it answers `"delete"` for goes, one it returns a new row for is
     * replaced, one it answers `"keep"` for is untouched); how many changed.
     */
    erase: (limit: number, erase: (row: Row) => Row | "delete" | "keep") =>
      Effect.sync(() => {
        const touched = Array.take(
          Array.filter(rows, (row) => erase(row) !== "keep"),
          limit,
        );
        rows = Array.filterMap(rows, (row) => {
          if (!touched.includes(row)) return Result.succeed(row);
          const next = erase(row);
          return next === "delete" ? Result.failVoid : Result.succeed(next === "keep" ? row : next);
        });
        return touched.length;
      }),
    matching: (where: ListFilter) =>
      Array.sort(
        Array.filter(rows, (row) => evaluate(where, options.filterRow(row), context)),
        newestFirst,
      ),
  };
};

// ── Proposals ─────────────────────────────────────────────────────────

/**
 * An in-memory {@link ProposalStore}, plus the hook a test reads it through.
 * In memory only; not for production.
 *
 * @since 0.1.0
 */
export interface InMemoryProposalStore extends ProposalStore<never, never> {
  /** Every row, in insert order, as it now stands. */
  readonly rows: () => ReadonlyArray<ProposalRow>;
}

/**
 * An in-memory {@link ProposalStore}: the seam's contract (docs/seams.md →
 * `ProposalStore`). A listing's `targetVersion` is the `chain`'s head for
 * the target, and the `targetOwnerId` its `list` filters on is `leaves`'
 * owner stamp (or `null`), as the SQL store's joins read them. `lock`
 * locks nothing (one JavaScript thread has no concurrent decision to
 * serialise). `mintId` mints sequential UUID-shaped ids. In memory only;
 * not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryProposalStore = (options: {
  readonly chain: Pick<InMemoryVersionChain, "head">;
  readonly leaves: Pick<InMemoryLeafStore, "owners">;
}): InMemoryProposalStore => {
  const table = plainRowTable<ProposalRow>({
    prefix: "9000",
    open: "pending",
    at: (row) => row.submittedAt,
    filterRow: (row) => ({
      id: row.id,
      authorId: row.authorId,
      targetId: row.targetId,
      targetType: row.targetType,
      status: row.status,
      submittedAt: row.submittedAt,
      targetOwnerId: Option.getOrElse(
        HashMap.get(options.leaves.owners(), row.targetId),
        () => null,
      ),
    }),
  });
  const listingOf = (row: ProposalRow): Effect.Effect<ProposalListing> =>
    Effect.map(options.chain.head(row.targetId), (head) => ({
      row,
      targetVersion: Option.map(head, (entry) => entry.version),
    }));
  return {
    mintId: table.mintId,
    insert: table.insert,
    get: (id) =>
      Effect.suspend(() =>
        Option.match(table.find(id), {
          onNone: () => Effect.succeedNone,
          onSome: (row) => Effect.asSome(listingOf(row)),
        }),
      ),
    lock: table.lock,
    close: (id, decision) =>
      table.close(id, (row) => ({
        ...row,
        status: decision.status,
        decidedAt: Option.some(decision.decidedAt),
        decidedBy: Option.some(decision.decidedBy),
        decisionNote: decision.decisionNote,
        appliedVersion: decision.appliedVersion,
      })),
    eraseAuthor: ({ accountId, replacement, limit }) =>
      table.erase(limit, (row) => {
        if (row.authorId === accountId && row.status !== "accepted") return "delete";
        const author = row.authorId === accountId;
        const decider = Option.contains(row.decidedBy, accountId);
        if (!author && !decider) return "keep";
        return {
          ...row,
          authorId: author ? replacement : row.authorId,
          decidedBy: decider ? Option.some(replacement) : row.decidedBy,
        };
      }),
    list: ({ where, limit, offset, total }) =>
      Effect.suspend(() => {
        const page = pageOf(table.matching(where), { limit, offset }, total);
        return Effect.map(Effect.forEach(page.rows, listingOf, { concurrency: 1 }), (rows) => ({
          ...page,
          rows,
        }));
      }),
    rows: table.rows,
  };
};

// ── Member reports ────────────────────────────────────────────────────

/**
 * An in-memory {@link ReportStore}, plus the hook a test reads it through.
 * In memory only; not for production.
 *
 * @since 0.1.0
 */
export interface InMemoryReportStore extends ReportStore<never, never> {
  /** Every report, in filing order, as it now stands. */
  readonly rows: () => ReadonlyArray<ReportRow>;
}

/** A report row closed by `resolution`. */
const resolved =
  (resolution: ReportResolution) =>
  (row: ReportRow): ReportRow => ({
    ...row,
    status: resolution.status,
    resolvedAt: Option.some(resolution.resolvedAt),
    resolvedBy: Option.some(resolution.resolvedBy),
    resolutionNote: resolution.resolutionNote,
  });

/**
 * An in-memory {@link ReportStore}: the seam's contract (docs/seams.md →
 * `ReportStore`). `list` evaluates the filter in memory, newest first with
 * `id` descending on a tie; `lock` locks nothing (one JavaScript thread has
 * no concurrent resolution to serialise); `mintId` mints sequential
 * UUID-shaped ids. `relations` are what its filter's `membersWhere` sets are
 * read over, by name. In memory only; not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryReportStore = (
  options: { readonly relations?: EvaluationContext["relations"] } = {},
): InMemoryReportStore => {
  const table = plainRowTable<ReportRow>({
    ...options,
    prefix: "a000",
    open: "open",
    at: (row) => row.filedAt,
    filterRow: (row) => ({
      id: row.id,
      reporterId: row.reporterId,
      targetId: row.targetId,
      targetType: row.targetType,
      status: row.status,
    }),
  });
  return {
    mintId: table.mintId,
    insert: table.insert,
    get: (id) => Effect.sync(() => table.find(id)),
    lock: table.lock,
    close: (id, resolution) => table.close(id, resolved(resolution)),
    closeOpen: (targetId, resolution) =>
      table.closeWhere((row) => row.targetId === targetId, resolved(resolution)),
    eraseReporter: ({ accountId, replacement, limit }) =>
      table.erase(limit, (row) => {
        if (row.reporterId === accountId) return "delete";
        return Option.contains(row.resolvedBy, accountId)
          ? { ...row, resolvedBy: Option.some(replacement) }
          : "keep";
      }),
    list: ({ where, limit, offset, total }) =>
      Effect.sync(() => pageOf(table.matching(where), { limit, offset }, total)),
    rows: table.rows,
  };
};

// ── Blobs ─────────────────────────────────────────────────────────────

/**
 * The in-memory blob store's one failure: a simulated outage.
 *
 * @since 0.1.0
 */
export class InMemoryBlobFailure extends Schema.TaggedError<
  InMemoryBlobFailure,
  { readonly brand: unique symbol }
>()("InMemoryBlobFailure", { key: Schema.String }) {}

/**
 * One object in an {@link InMemoryBlobStore}.
 *
 * @since 0.1.0
 */
export interface InMemoryBlob {
  readonly bytes: Uint8Array;
  readonly head: BlobHead;
}

/**
 * An in-memory {@link BlobStore}, plus the hooks a test reads and steers it
 * through. In memory only; not for production.
 *
 * @since 0.1.0
 */
export interface InMemoryBlobStore extends ListableBlobStore<InMemoryBlobFailure, never> {
  /** Every stored object by key. */
  readonly objects: () => HashMap.HashMap<string, InMemoryBlob>;
  /** Simulate an outage: the next `put` fails with {@link InMemoryBlobFailure}. */
  readonly failNextPut: () => void;
}

/**
 * An in-memory {@link BlobStore}: the seam's contract (docs/seams.md →
 * `BlobStore`). `publicUrl` is `memory://<key>`; `head` reports no checksum.
 * `failNextPut` simulates the byte write failing after the commit. In
 * memory only; not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryBlobStore = (): InMemoryBlobStore => {
  let objects = HashMap.empty<string, InMemoryBlob>();
  let failing = false;
  return {
    put: (key, bytes, head) =>
      Effect.suspend(() => {
        if (failing) {
          failing = false;
          return Effect.fail(new InMemoryBlobFailure({ key }));
        }
        objects = HashMap.set(objects, key, { bytes: Uint8Array.from(bytes), head });
        return Effect.void;
      }),
    get: (key) =>
      Effect.sync(() => Option.map(HashMap.get(objects, key), (object) => object.bytes)),
    head: (key) =>
      Effect.sync(() =>
        Option.map(HashMap.get(objects, key), (object) => ({
          ...object.head,
          contentHash: Option.none(),
        })),
      ),
    delete: (key) =>
      Effect.sync(() => {
        objects = HashMap.remove(objects, key);
      }),
    publicUrl: (key) => Option.some(`memory://${key}`),
    list: (prefix, { after, limit }) =>
      Effect.sync(() => {
        const keys = Array.filter(
          Array.sort(HashMap.keys(objects), Order.String),
          (key) => key.startsWith(prefix) && Option.getOrElse(after, () => "") < key,
        );
        return Array.take(keys, Math.max(0, limit));
      }),
    objects: () => objects,
    failNextPut: () => {
      failing = true;
    },
  };
};

/**
 * An in-memory {@link BlobStaging}, plus the client's side of an upload. In
 * memory only; not for production.
 *
 * @since 0.5.0
 */
export interface InMemoryBlobStaging extends BlobStaging<InMemoryBlobFailure, never> {
  /** The client sends `bytes` to the address `begin` signed; again to overwrite them. */
  readonly receive: (uploadId: string, bytes: Uint8Array) => void;
}

/**
 * An in-memory {@link BlobStaging} over `blobs` (docs/seams.md →
 * `BlobStaging`). With `checksums` it reports the SHA-256 of what it holds,
 * as S3 can; omitted, it reports none. Ids are sequential, so never use it
 * where they must be unguessable. In memory only; not for production.
 *
 * @since 0.5.0
 */
export const makeInMemoryBlobStaging = (
  blobs: BlobStore<InMemoryBlobFailure, never>,
  options?: { readonly checksums?: true },
): InMemoryBlobStaging => {
  let staged = HashMap.empty<string, { readonly bytes: Uint8Array; readonly revision: string }>();
  let minted = 0;
  let received = 0;
  const checksum = (bytes: Uint8Array): Effect.Effect<Option.Option<ContentHash>> =>
    options?.checksums === true ? Effect.asSome(sha256Hex(bytes)) : Effect.succeedNone;
  return {
    begin: () =>
      Effect.sync(() => {
        minted += 1;
        const uploadId = `upload-${minted}`;
        return { uploadId, url: `memory://staging/${uploadId}` };
      }),
    head: (uploadId) =>
      Option.match(HashMap.get(staged, uploadId), {
        onNone: () => Effect.succeedNone,
        onSome: ({ bytes, revision }) =>
          Effect.map(checksum(bytes), (contentHash) =>
            Option.some({ byteSize: bytes.byteLength, contentHash, revision }),
          ),
      }),
    get: (uploadId, maxBytes) =>
      Effect.sync(() =>
        Option.map(HashMap.get(staged, uploadId), ({ bytes }) => bytes.slice(0, maxBytes)),
      ),
    promote: ({ uploadId, revision }, key, head) =>
      Option.match(
        Option.filter(HashMap.get(staged, uploadId), (object) => object.revision === revision),
        {
          onNone: () => Effect.succeed(false),
          onSome: ({ bytes }) => Effect.as(blobs.put(key, bytes, head), true),
        },
      ),
    receive: (uploadId, bytes) => {
      received += 1;
      staged = HashMap.set(staged, uploadId, {
        bytes: Uint8Array.from(bytes),
        revision: `r${received}`,
      });
    },
  };
};

/** A chain's file columns, for a row that has them. */
const fileOfRow = (row: VersionRow) =>
  Option.map(
    Option.filter(Option.some(row.state["contentHash"]), Predicate.isString),
    (contentHash) => ({
      id: row.id,
      version: row.version,
      contentHash,
      bytesPending: row.state["bytesPending"] !== false,
    }),
  );

/**
 * In-memory `PendingFiles` and `ReferencedHashes` (docs/seams.md) over file
 * leaves' chains. In memory only; not for production.
 *
 * @since 0.5.0
 */
export const makeInMemoryFileIndex = (
  chains: ReadonlyArray<InMemoryVersionChain>,
): PendingFiles<never, never> & ReferencedHashes<never, never> => {
  const rows = () => Array.flatMap(chains, (chain) => chain.rows());
  return {
    pending: ({ before, after, limit }) =>
      Effect.sync(() => {
        const all = rows();
        const heads = Array.filter(
          all,
          (row) =>
            row.action !== "delete" &&
            row.timestamp < before &&
            !Array.some(all, (other) => other.id === row.id && other.version > row.version),
        );
        const pending = Array.filter(
          Array.getSomes(Array.map(heads, fileOfRow)),
          (file) => file.bytesPending && Option.getOrElse(after, () => "") < file.id,
        );
        return Array.map(
          Array.take(
            Array.sortWith(pending, ({ id }) => id, Order.String),
            limit,
          ),
          ({ id, version, contentHash }) => ({ id, version, contentHash }),
        );
      }),
    referenced: ({ after, limit }) =>
      Effect.sync(() => {
        const confirmed = Array.filter(
          Array.getSomes(Array.map(rows(), fileOfRow)),
          (file) => !file.bytesPending,
        );
        const hashes = Array.sort(
          Array.dedupe(Array.map(confirmed, ({ contentHash }) => contentHash)),
          Order.String,
        );
        return Array.take(
          Array.filter(hashes, (hash) => Option.getOrElse(after, () => "") < hash),
          limit,
        );
      }),
  };
};

// ── Media ─────────────────────────────────────────────────────────────

/**
 * {@link makeInMemoryMediaReferences}' fake: the seam plus the test hooks
 * that record and drop a node's reference to a content hash.
 *
 * @since 0.2.0
 */
export interface InMemoryMediaReferences extends MediaReferences<never, never> {
  /** Record that `ref`'s versions reference `contentHash`. */
  readonly add: (contentHash: string, ref: NodeRef) => void;
  /** Drop every reference `ref` holds (a purge). */
  readonly removeNode: (ref: NodeRef) => void;
}

const sameNode = (left: NodeRef, right: NodeRef) =>
  left.type === right.type && left.id === right.id;

/**
 * An in-memory `MediaReferences` (docs/seams.md → `MediaReferences`): the
 * distinct nodes recorded against each content hash, a page at a time, in
 * insertion order. In memory only; not for production.
 *
 * @since 0.2.0
 */
export const makeInMemoryMediaReferences = (): InMemoryMediaReferences => {
  let refs: ReadonlyArray<{ readonly contentHash: string; readonly ref: NodeRef }> = [];
  return {
    referencing: (contentHash, { after, limit }) =>
      Effect.sync(() => {
        const nodes = Array.dedupeWith(
          Array.map(
            Array.filter(refs, (entry) => entry.contentHash === contentHash),
            (entry) => entry.ref,
          ),
          sameNode,
        );
        const start = Option.match(after, {
          onNone: () => 0,
          onSome: (last) => nodes.findIndex((ref) => sameNode(ref, last)) + 1,
        });
        return Array.take(Array.drop(nodes, start), Math.max(0, limit));
      }),
    add: (contentHash, ref) => {
      refs = [...refs, { contentHash, ref }];
    },
    removeNode: (ref) => {
      refs = Array.filter(refs, (entry) => !sameNode(entry.ref, ref));
    },
  };
};

// ── Publication ───────────────────────────────────────────────────────

/**
 * A publish-gated leaf's in-memory seams, over an in-memory chain and leaf
 * store, plus the hook a test reads the log through. In memory only; not
 * for production.
 *
 * @since 0.1.0
 */
export interface InMemoryPublication {
  /** The publication log. */
  readonly facts: PublicationStore<never, never>;
  /** The live-version view. */
  readonly live: LiveView<LeafRow, never, never>;
  /** The leaf's current-version view, with `draft` computed from the log. */
  readonly leaves: LeafStore<LeafRow, never, never>;
  /** Every fact, in record order. */
  readonly recorded: () => ReadonlyArray<PublicationFact>;
}

/**
 * The in-memory seams of a publish-gated leaf: the seam contracts (docs/seams.md → `PublicationStore`, `LiveView`). The effective fact is the last
 * recorded one whose `at` has arrived at `now` (the Effect `Clock`'s when
 * absent, so `TestClock` steers a schedule). A live row is the state at the
 * effective fact's version, with that version as its `version`, the
 * head's `action` and owner, `draft: false` and the fact's `at` as
 * `publishedAt`; a head row's `draft`
 * is whether the node has no live version. In memory only; not for
 * production.
 *
 * @since 0.1.0
 */
export const makeInMemoryPublication = (options: {
  readonly chain: Pick<InMemoryVersionChain, "rows">;
  readonly leaves: InMemoryLeafStore;
  readonly now?: Date;
}): InMemoryPublication => {
  const fixedNow = Option.fromNullishOr(options.now);
  const localised = HashSet.has(options.leaves.columns, LOCALE_COLUMN);
  /** A row as a localised view lists it: one per locale its version carries. */
  const listed = (row: LeafRow): ReadonlyArray<LeafRow> =>
    localised ? localeRows(row, localesAt(options.chain, row.id, row.version)) : [row];
  const { relations } = options.leaves;
  let log: ReadonlyArray<PublicationFact> = [];
  const effectiveAt = (id: string, now: Date) =>
    Array.findLast(log, (fact) => fact.id === id && fact.at.getTime() <= now.getTime());
  const liveVersion = (id: string, now: Date) =>
    Option.flatMap(effectiveAt(id, now), (fact) =>
      Option.map(fact.version, (version) => ({ version, at: fact.at })),
    );
  const liveOf = (head: LeafRow, now: Date): Option.Option<LeafRow> =>
    Option.flatMap(liveVersion(head.id, now), ({ version, at }) =>
      Option.map(
        Array.findFirst(
          options.chain.rows(),
          (row) => row.id === head.id && row.version === version,
        ),
        (row): LeafRow => {
          const base: LeafRow = {
            ...sharedColumns(row),
            id: head.id,
            version,
            action: head.action,
            draft: false,
            publishedAt: at,
          };
          return Option.match(Option.fromUndefinedOr(head["ownerId"]), {
            onNone: () => base,
            onSome: (ownerId): LeafRow => ({ ...base, ownerId }),
          });
        },
      ),
    );
  const headOf = (head: LeafRow, now: Date): LeafRow => ({
    ...head,
    draft: Option.isNone(liveVersion(head.id, now)),
  });
  const atNow = <A>(read: (now: Date) => Effect.Effect<A>) =>
    Effect.flatMap(instantOf(fixedNow), read);
  const heads = () =>
    options.leaves.getMany(Array.dedupe(Array.map(options.chain.rows(), (row) => row.id)));
  /** The rows a live list reads: per node, its head for `headFor`, else its live row, else none. */
  const chosen = (headFor: ListFilter, now: Date) =>
    Effect.map(heads(), (rows) =>
      Array.flatMap(
        Array.getSomes(
          Array.map(rows, (head) =>
            evaluate(headFor, head, { now, relations })
              ? Option.some(headOf(head, now))
              : liveOf(head, now),
          ),
        ),
        listed,
      ),
    );
  const facts: PublicationStore<never, never> = {
    record: (fact) =>
      Effect.sync(() => {
        log = [...log, fact];
      }),
    effective: (id) => Effect.map(instantOf(fixedNow), (now) => effectiveAt(id, now)),
    facts: (id, limit) => Effect.sync(() => log.filter((fact) => fact.id === id).slice(0, limit)),
    scheduled: (ids) =>
      Effect.map(instantOf(fixedNow), (now) =>
        Array.flatMap(Array.dedupe(ids), (id) => {
          const own = Array.filter(log, (fact) => fact.id === id);
          // The latest record naming a version, still ahead, that no later record overtakes.
          return Option.toArray(
            Array.findLast(
              own,
              (fact, index) =>
                Option.isSome(fact.version) &&
                fact.at.getTime() > now.getTime() &&
                !Array.some(
                  Array.drop(own, index + 1),
                  (later) => later.at.getTime() <= fact.at.getTime(),
                ),
            ),
          );
        }),
      ),
  };
  const live: LiveView<LeafRow, never, never> = {
    get: (id) =>
      atNow((now) =>
        Effect.map(options.leaves.get(id), (head) =>
          Option.flatMap(head, (row) => liveOf(row, now)),
        ),
      ),
    getMany: (ids) =>
      atNow((now) =>
        Effect.map(options.leaves.getMany(ids), (rows) =>
          Array.getSomes(Array.map(rows, (row) => liveOf(row, now))),
        ),
      ),
    list: (query) =>
      atNow((now) =>
        Effect.map(chosen(query.headFor, now), (rows) =>
          viewPage(options.leaves.columns, rows, query, { now, relations }),
        ),
      ),
    listLocalised: (query) =>
      atNow((now) =>
        Effect.map(chosen(query.headFor, now), (rows) =>
          fallbackPage(options.leaves.columns, rows, query, { now, relations }),
        ),
      ),
    distinct: (query) =>
      atNow((now) =>
        Effect.map(chosen(query.headFor, now), (rows) =>
          distinctPage(options.leaves.columns, rows, query, { now, relations }),
        ),
      ),
  };
  const leaves: LeafStore<LeafRow, never, never> = {
    ...options.leaves,
    get: (id) =>
      atNow((now) =>
        Effect.map(options.leaves.get(id), (head) => Option.map(head, (row) => headOf(row, now))),
      ),
    getMany: (ids) =>
      atNow((now) =>
        Effect.map(options.leaves.getMany(ids), (rows) =>
          Array.map(rows, (row) => headOf(row, now)),
        ),
      ),
    list: (query) =>
      atNow((now) =>
        Effect.map(heads(), (rows) =>
          viewPage(
            options.leaves.columns,
            Array.flatMap(rows, (row) => listed(headOf(row, now))),
            query,
            { now, relations },
          ),
        ),
      ),
    listLocalised: (query) =>
      atNow((now) =>
        Effect.map(heads(), (rows) =>
          fallbackPage(
            options.leaves.columns,
            Array.flatMap(rows, (row) => listed(headOf(row, now))),
            query,
            { now, relations },
          ),
        ),
      ),
    distinct: (query) =>
      atNow((now) =>
        Effect.map(heads(), (rows) =>
          distinctPage(
            options.leaves.columns,
            Array.flatMap(rows, (row) => listed(headOf(row, now))),
            query,
            { now, relations },
          ),
        ),
      ),
  };
  return { facts, live, leaves, recorded: () => log };
};

// ── Working copies ────────────────────────────────────────────────────

/**
 * An in-memory {@link WorkingCopyStore}, plus the hook a test reads it
 * through. In memory only; not for production.
 *
 * @since 0.1.0
 */
export interface InMemoryWorkingCopyStore extends WorkingCopyStore<never, never> {
  /** Every copy, keyed `id:userId`. */
  readonly copies: () => HashMap.HashMap<string, WorkingCopy>;
}

const keyOf = (key: WorkingCopyKey) => `${key.id}:${key.userId}`;

/**
 * An in-memory {@link WorkingCopyStore}: the seam's contract (docs/seams.md → `WorkingCopyStore`), one copy per `(id, userId)`. In memory only;
 * not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryWorkingCopyStore = (): InMemoryWorkingCopyStore => {
  let copies = HashMap.empty<string, WorkingCopy>();
  return {
    put: (key, copy) =>
      Effect.sync(() => {
        copies = HashMap.set(copies, keyOf(key), copy);
      }),
    get: (key) => Effect.sync(() => HashMap.get(copies, keyOf(key))),
    discard: (key) =>
      Effect.sync(() => {
        copies = HashMap.remove(copies, keyOf(key));
      }),
    eraseAccount: (userId, limit) =>
      Effect.sync(() => {
        const erased = Array.take(
          Array.filter(HashMap.keys(copies), (key) => key.endsWith(`:${userId}`)),
          limit,
        );
        copies = HashMap.removeMany(copies, erased);
        return erased.length;
      }),
    copies: () => copies,
  };
};

// ── Purge ─────────────────────────────────────────────────────────────

/**
 * Options for {@link makeInMemoryPurgeStore}.
 *
 * @since 0.1.0
 */
export interface InMemoryPurgeStoreOptions {
  /**
   * Every chain whose version rows may reference a document or bytes: the
   * purged node's rows are erased from each, and a hash is unreferenced when
   * no row left in any of them carries it.
   */
  readonly chains: ReadonlyArray<Pick<InMemoryVersionChain, "rows">>;
  /** The documents an unreferenced hash is deleted from; omitted, none is deleted (or reported). */
  readonly documents?: Pick<InMemoryDocumentStore<Schema.Json>, "remove">;
  /** The state columns that carry a `DocumentHash`; omitted, none do. */
  readonly documentColumns?: ReadonlyArray<string>;
  /** The state columns that carry a `ContentHash` (a file leaf's `contentHash`); omitted, none do. */
  readonly blobColumns?: ReadonlyArray<string>;
  /**
   * What else `eraseNode` deletes for the node: the rows other fakes keep
   * for it (an owner stamp through `InMemoryLeafStore.dropOwner`, working
   * copies, edges, …), as a real store's `ON DELETE CASCADE` would. Each
   * runs in order, after the chains' rows are read.
   */
  readonly dependents?: ReadonlyArray<(id: string) => Effect.Effect<void>>;
}

/** The string values `columns` hold across `rows`, each once. */
const hashesIn = (
  rows: ReadonlyArray<VersionRow>,
  columns: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  Array.dedupe(
    Array.flatMap(rows, (row) =>
      Array.flatMap(columns, (column) => {
        const value = row.state[column];
        return Predicate.isString(value) ? [value] : [];
      }),
    ),
  );

/**
 * An in-memory {@link PurgeStore} over in-memory chains and a document
 * store: the seam's contract (docs/seams.md → `PurgeStore`). `eraseNode`
 * reads the node's rows from every chain (`definePurge` then deletes them
 * through the leaf's chain's `purge`) and runs the `dependents`;
 * a hash is referenced while any row left in any chain carries it in a
 * declared column. In memory only; not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryPurgeStore = (
  options: InMemoryPurgeStoreOptions,
): PurgeStore<never, never> => {
  const documentColumns = options.documentColumns ?? [];
  const blobColumns = options.blobColumns ?? [];
  const remaining = () => Array.flatMap(options.chains, (chain) => chain.rows());
  const unreferenced = <A extends string>(
    hashes: ReadonlyArray<A>,
    columns: ReadonlyArray<string>,
  ) => {
    const referenced = hashesIn(remaining(), columns);
    return hashes.filter((hash) => !referenced.includes(hash));
  };
  return {
    eraseNode: (id) =>
      Effect.sync((): ErasedReferences => {
        const erased = Array.flatMap(options.chains, (chain) =>
          chain.rows().filter((row) => row.id === id),
        );
        return {
          documents: hashesIn(erased, documentColumns),
          blobs: hashesIn(erased, blobColumns),
        };
      }).pipe(
        Effect.tap(() =>
          Effect.forEach(options.dependents ?? [], (dependent) => dependent(id), {
            concurrency: 1,
            discard: true,
          }),
        ),
      ),
    deleteUnreferencedDocuments: (hashes) =>
      Effect.sync(() => {
        if (options.documents === undefined) return [];
        const deleted = unreferenced(hashes, documentColumns);
        options.documents.remove(deleted);
        return deleted;
      }),
    unreferencedBlobs: (hashes) => Effect.sync(() => unreferenced(hashes, blobColumns)),
  };
};

// ── Account erasure ──────────────────────────────────────

/**
 * One leaf an {@link makeInMemoryAccountErasureStore} reads: its wire
 * type, its chain and its owner stamps.
 *
 * @since 0.2.0
 */
export interface InMemoryErasureLeaf {
  readonly type: string;
  readonly chain: Pick<InMemoryVersionChain, "rows">;
  readonly leaves: InMemoryLeafStore;
}

/**
 * An in-memory {@link AccountErasureStore} over in-memory leaves: the
 * seam's contract (docs/seams.md → `AccountErasureStore`). `ownedNodes`
 * reads a leaf's owner stamps in id order, `setOwner` restamps or drops
 * one, and `unredactedNodes` reads the leaf's chain rows for the nodes
 * still to redact, in id order; it writes no version row. In memory only;
 * not for production.
 *
 * @since 0.2.0
 */
export const makeInMemoryAccountErasureStore = (
  leaves: ReadonlyArray<InMemoryErasureLeaf>,
): AccountErasureStore<never, never> => {
  const leafOf = (type: string) => Array.findFirst(leaves, (leaf) => leaf.type === type);
  return {
    ownedNodes: ({ accountId, type, limit }) =>
      Effect.sync(() =>
        Option.match(leafOf(type), {
          onNone: () => [],
          onSome: (leaf) =>
            Array.take(
              Array.sort(
                Array.filterMap(HashMap.toEntries(leaf.leaves.owners()), ([id, owner]) =>
                  owner === accountId ? Result.succeed(id) : Result.failVoid,
                ),
                byCodePoint,
              ),
              limit,
            ),
        }),
      ),
    setOwner: ({ type, id, ownerId }) =>
      Effect.suspend(() =>
        Option.match(leafOf(type), {
          onNone: () => Effect.void,
          onSome: (leaf) =>
            Option.match(ownerId, {
              onNone: () => Effect.sync(() => leaf.leaves.dropOwner(id)),
              onSome: (owner) => leaf.leaves.stampOwner(id, owner),
            }),
        }),
      ),
    unredactedNodes: ({ accountId, type, redactedAs, limit }) =>
      Effect.sync(() =>
        Option.match(leafOf(type), {
          onNone: () => [],
          onSome: (leaf) => {
            const rows = leaf.chain.rows();
            const ids = Array.sort(Array.dedupe(Array.map(rows, (row) => row.id)), byCodePoint);
            return Array.take(
              Array.filter(ids, (id) =>
                needsRedaction(
                  Array.filter(rows, (row) => row.id === id),
                  accountId,
                  redactedAs,
                ),
              ),
              limit,
            );
          },
        }),
      ),
  };
};

/**
 * `AccountErasureStore.unredactedNodes`' marker over one node's rows,
 * oldest first: the head is live, a version names the account (actor or
 * `proposedBy`), and no later version has actor `redactedAs` and no
 * `proposedBy`.
 */
const needsRedaction = (
  chain: ReadonlyArray<VersionRow>,
  accountId: string,
  redactedAs: Option.Option<string>,
): boolean => {
  const live = Option.exists(Array.last(chain), (head) => head.action !== "delete");
  const named = Array.findLastIndex(
    chain,
    (row) => Option.contains(row.actorId, accountId) || Option.contains(row.proposedBy, accountId),
  );
  return (
    live &&
    Option.exists(
      named,
      (index) =>
        !chain
          .slice(index + 1)
          .some((row) => Equal.equals(row.actorId, redactedAs) && Option.isNone(row.proposedBy)),
    )
  );
};

// ── Search ───────────────────────────────────────────────

/** A scored row, as the in-memory branch ranks it. */
interface ScoredRow {
  readonly row: { readonly id: string };
  readonly score: number;
}

/** Best score first, ties by id in code-point order. */
const scoredOrder: Order.Order<ScoredRow> = Order.combine(
  Order.mapInput(Order.flip(Order.Number), (hit: ScoredRow) => hit.score),
  Order.mapInput(byCodePoint, (hit: ScoredRow) => hit.row.id),
);

/**
 * An in-memory {@link SearchBranch} over `rows`: each row the scope admits
 * (evaluated at `now`) and `score` gives a
 * score for the query is a hit, best score first, ties by id, at most
 * `request.limit`. The reference semantics of the branch contract: it
 * applies the scope it is handed in the same pass that ranks.
 *
 * @since 0.1.0
 */
export const makeInMemorySearchBranch = (options: {
  readonly name: string;
  readonly weight?: number;
  readonly rows: () => ReadonlyArray<FilterRow & { readonly id: string }>;
  /** The row's score for `query`, or none when it doesn't match. */
  readonly score: (row: FilterRow, query: string) => Option.Option<number>;
  readonly now: Date;
}): SearchBranch<never, never> => {
  const branch: SearchBranch<never, never> = {
    name: options.name,
    search: (request) =>
      Effect.sync(() =>
        Array.take(
          Array.sort(
            Array.getSomes(
              Array.map(
                Array.filter(options.rows(), (row) =>
                  evaluate(request.scope, row, { now: options.now }),
                ),
                (row) => Option.map(options.score(row, request.query), (score) => ({ row, score })),
              ),
            ),
            scoredOrder,
          ).map(({ row }): RankedHit => ({ id: row.id })),
          Math.max(0, request.limit),
        ),
      ),
  };
  return options.weight === undefined ? branch : { ...branch, weight: options.weight };
};

/**
 * Wrap a {@link SearchBranch} so it fails {@link SearchScopeLeak} when it
 * returns a hit whose row (looked up in `rows` by id) the scope it was
 * handed does not admit, or that `rows` lacks: the test seam an
 * application wraps around its own SQL branches to prove each applies the
 * scope (`SEC-AUTH-ENUM-001`).
 *
 * @since 0.1.0
 */
export const scopeCheckedBranch = <E, R>(
  branch: SearchBranch<E, R>,
  options: {
    readonly rows: () => ReadonlyArray<FilterRow & { readonly id: string }>;
    readonly now: Date;
  },
): SearchBranch<E | SearchScopeLeak, R> => ({
  ...branch,
  search: (request) =>
    Effect.flatMap(branch.search(request), (hits) => {
      const byId = HashMap.fromIterable(Array.map(options.rows(), (row) => [row.id, row] as const));
      const leak = Array.findFirst(
        hits,
        (hit) =>
          !Option.exists(HashMap.get(byId, hit.id), (row) =>
            evaluate(request.scope, row, { now: options.now }),
          ),
      );
      return Option.match(leak, {
        onNone: () => Effect.succeed(hits),
        onSome: (hit) => Effect.fail(new SearchScopeLeak({ branch: branch.name, id: hit.id })),
      });
    }),
});

/**
 * {@link makeInMemoryEmbeddingStore}'s fake: the seam plus test hooks.
 *
 * @since 0.1.0
 */
export interface InMemoryEmbeddingStore extends EmbeddingStore<never, never> {
  /** The queued hashes, in queue order. */
  readonly queued: () => ReadonlyArray<DocumentHash>;
  /** The written vectors, by hash. */
  readonly vectors: () => HashMap.HashMap<DocumentHash, ReadonlyArray<number>>;
  /** The model each written vector came from, by hash. */
  readonly models: () => HashMap.HashMap<DocumentHash, EmbeddingModel>;
  /** Store a vector as `model`'s, as a write with another model would (a corpus embedded before a model change). */
  readonly seed: (hash: DocumentHash, vector: ReadonlyArray<number>, model: EmbeddingModel) => void;
}

/**
 * An in-memory {@link EmbeddingStore}: a queue in insertion order
 * (`enqueue` is idempotent, and a hash with a vector is never queued again),
 * `pending` the oldest `limit` queued and then the hashes whose vector
 * came from another model, `write` storing each vector with its model and
 * dequeuing it, and `discard` dequeuing.
 *
 * @since 0.1.0
 */
export const makeInMemoryEmbeddingStore = (): InMemoryEmbeddingStore => {
  let queue: ReadonlyArray<DocumentHash> = [];
  let vectors = HashMap.empty<DocumentHash, ReadonlyArray<number>>();
  let models = HashMap.empty<DocumentHash, EmbeddingModel>();
  const dequeue = (hashes: ReadonlyArray<DocumentHash>) => {
    queue = Array.filter(queue, (hash) => !Array.contains(hashes, hash));
  };
  const store = (hash: DocumentHash, vector: ReadonlyArray<number>, model: EmbeddingModel) => {
    vectors = HashMap.set(vectors, hash, vector);
    models = HashMap.set(models, hash, model);
  };
  return {
    enqueue: (hash) =>
      Effect.sync(() => {
        if (!Array.contains(queue, hash) && !HashMap.has(vectors, hash)) queue = [...queue, hash];
      }),
    pending: (limit, model) =>
      Effect.sync(() => {
        const stale = Array.sort(
          Array.map(
            Array.filter(
              Array.fromIterable(models),
              ([hash, made]) => !sameEmbeddingModel(made, model) && !Array.contains(queue, hash),
            ),
            ([hash]) => hash,
          ),
          byCodePoint,
        );
        return Array.take([...queue, ...stale], Math.max(0, limit));
      }),
    write: (written, model) =>
      Effect.sync(() => {
        Array.forEach(written, ({ hash, vector }) => store(hash, vector, model));
        dequeue(Array.map(written, ({ hash }) => hash));
      }),
    discard: (hashes) => Effect.sync(() => dequeue(hashes)),
    queued: () => queue,
    vectors: () => vectors,
    models: () => models,
    seed: store,
  };
};

/**
 * {@link makeInMemoryImageEmbeddingStore}'s fake: the seam plus test hooks.
 *
 * @since 0.7.0
 */
export interface InMemoryImageEmbeddingStore extends ImageEmbeddingStore<never, never> {
  /** What is stored for each hash: its model, and its vector, or none for a discarded one. */
  readonly stored: () => HashMap.HashMap<
    ContentHash,
    { readonly model: EmbeddingModel; readonly vector: Option.Option<ReadonlyArray<number>> }
  >;
}

/**
 * An in-memory {@link ImageEmbeddingStore}. `images` is every content hash
 * a file version carries with its bytes confirmed, read on each call.
 *
 * @since 0.7.0
 */
export const makeInMemoryImageEmbeddingStore = (options: {
  readonly images: () => ReadonlyArray<ContentHash>;
}): InMemoryImageEmbeddingStore => {
  type Stored = ReturnType<InMemoryImageEmbeddingStore["stored"]>;
  let stored: Stored = HashMap.empty();
  const put = (
    entries: ReadonlyArray<readonly [ContentHash, Option.Option<ReadonlyArray<number>>]>,
    model: EmbeddingModel,
  ) =>
    Effect.sync(() => {
      const referenced = options.images();
      Array.forEach(entries, ([hash, vector]) => {
        if (Array.contains(referenced, hash)) stored = HashMap.set(stored, hash, { model, vector });
      });
    });
  return {
    pending: (limit, model) =>
      Effect.sync(() =>
        Array.take(
          Array.sort(
            Array.filter(
              Array.dedupe(options.images()),
              (hash) =>
                !Option.exists(HashMap.get(stored, hash), (entry) =>
                  sameEmbeddingModel(entry.model, model),
                ),
            ),
            byCodePoint,
          ),
          Math.max(0, limit),
        ),
      ),
    write: (vectors, model) =>
      put(
        Array.map(vectors, ({ hash, vector }) => [hash, Option.some(vector)] as const),
        model,
      ),
    discard: (hashes, model) =>
      put(
        Array.map(hashes, (hash) => [hash, Option.none()] as const),
        model,
      ),
    erase: (hashes) =>
      Effect.sync(() => {
        stored = HashMap.removeMany(stored, hashes);
      }),
    stored: () => stored,
  };
};

const dot = (left: ReadonlyArray<number>, right: ReadonlyArray<number>) =>
  Array.reduce(
    Array.zipWith(left, right, (xValue, yValue) => xValue * yValue),
    0,
    (sum, product) => sum + product,
  );

/** Two vectors' cosine similarity, or none when either has no direction. */
const cosineSimilarity = (left: ReadonlyArray<number>, right: ReadonlyArray<number>) =>
  Option.liftPredicate(
    dot(left, right) / Math.sqrt(dot(left, left) * dot(right, right)),
    Number.isFinite,
  );

/**
 * An in-memory {@link ImageRanking} over `rows`, each naming its image in
 * `contentHash`, and the vectors `store` holds: the reference semantics of
 * the seam. `rows` are those the search reads, so `headFor` is ignored.
 *
 * @since 0.7.0
 */
export const makeInMemoryImageRanking = (options: {
  readonly store: Pick<InMemoryImageEmbeddingStore, "stored">;
  readonly rows: () => ReadonlyArray<FilterRow & { readonly id: string }>;
  readonly now: Date;
}): ImageRanking<never, never> => ({
  nearest: ({ vector, model, minSimilarity, ...request }) =>
    makeInMemorySearchBranch({
      name: "image",
      rows: options.rows,
      now: options.now,
      score: (row) =>
        Option.liftPredicate(row["contentHash"], Predicate.isString).pipe(
          Option.flatMap((hash) => HashMap.get(options.store.stored(), hash)),
          Option.filter((entry) => sameEmbeddingModel(entry.model, model)),
          Option.flatMap((entry) => entry.vector),
          Option.flatMap((stored) => cosineSimilarity(stored, vector)),
          Option.filter((similarity) => similarity >= minSimilarity),
        ),
    }).search({ ...request, query: "" }),
});

// ── Write budgets ─────────────────────────────────────────────────────

/**
 * One write {@link makeInMemoryWriteCountStore} has recorded.
 *
 * @since 0.1.0
 */
export interface RecordedWrite {
  readonly type: string;
  readonly action: string;
  readonly accountId: string;
  readonly at: Date;
}

type BudgetKey = Pick<RecordedWrite, "type" | "action" | "accountId">;
const sameBudgetKey = (left: BudgetKey, right: BudgetKey) =>
  left.type === right.type && left.action === right.action && left.accountId === right.accountId;

/**
 * An in-memory atomic {@link BudgetCounter}, plus the hook a test reads it
 * through. In memory only; not for production.
 *
 * @since 0.1.0
 */
export interface InMemoryBudgetCounter extends BudgetCounter<never, never> {
  /** Every spend it admitted, in order. */
  readonly spends: () => ReadonlyArray<BudgetRequest>;
}

/**
 * An in-memory atomic {@link BudgetCounter} (docs/seams.md →
 * `BudgetCounter`): it counts the spends it admitted at or after the
 * request's `since`, and records a spend only when it answers `true`. One
 * JavaScript thread makes its check-and-record atomic. In memory only; not
 * for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryBudgetCounter = (): InMemoryBudgetCounter => {
  let spends: ReadonlyArray<BudgetRequest> = [];
  return {
    take: (request) =>
      Effect.sync(() => {
        const used = Array.filter(
          spends,
          (spend) =>
            sameBudgetKey(spend, request) && spend.now.getTime() >= request.since.getTime(),
        ).length;
        if (used >= request.limit) return false;
        spends = [...spends, request];
        return true;
      }),
    spends: () => spends,
  };
};

/**
 * An in-memory {@link WriteCountStore}, plus `record`, the row a write
 * inserts. In memory only; not for production.
 *
 * @since 0.1.0
 */
export interface InMemoryWriteCountStore extends WriteCountStore<never, never> {
  /** Record one write, as the family's own row would. */
  readonly record: (write: RecordedWrite) => void;
}

/**
 * An in-memory {@link WriteCountStore} (docs/seams.md →
 * `WriteCountStore`): `countSince` counts the recorded writes of the key at
 * or after `since`; `lock` is a no-op. In memory only; not for production or
 * a concurrency guard.
 *
 * @since 0.1.0
 */
export const makeInMemoryWriteCountStore = (): InMemoryWriteCountStore => {
  let writes: ReadonlyArray<RecordedWrite> = [];
  return {
    lock: () => Effect.void,
    countSince: (query) =>
      Effect.sync(
        () =>
          Array.filter(
            writes,
            (write) => sameBudgetKey(write, query) && write.at.getTime() >= query.since.getTime(),
          ).length,
      ),
    record: (write) => {
      writes = [...writes, write];
    },
  };
};

// ── Reactions ────────────────────────────────────────────

/**
 * {@link makeInMemoryReactionStore}'s fake: the seam plus a test hook.
 *
 * @since 0.1.0
 */
export interface InMemoryReactionStore extends ReactionStore<never, never> {
  /** Every stored reaction. */
  readonly rows: () => ReadonlyArray<ReactionRow>;
}

const same = (nodeId: string, accountId: string) => (row: ReactionRow) =>
  row.nodeId === nodeId && row.accountId === accountId;

/**
 * An in-memory {@link ReactionStore}, keyed `(nodeId, accountId)` as the
 * real table is: `upsert` replaces, `tally` groups by node and kind,
 * `byAccount` is newest first (`nodeId` breaking a tie).
 *
 * @since 0.1.0
 */
export const makeInMemoryReactionStore = (): InMemoryReactionStore => {
  let rows: ReadonlyArray<ReactionRow> = [];
  const newestFirst = Order.combine(
    Order.mapInput(Order.flip(Order.Number), (row: ReactionRow) => row.reactedAt.getTime()),
    Order.mapInput(byCodePoint, (row: ReactionRow) => row.nodeId),
  );
  return {
    upsert: (row) =>
      Effect.sync(() => {
        const before = Array.findFirst(rows, same(row.nodeId, row.accountId));
        rows = [...Array.filter(rows, (held) => !same(row.nodeId, row.accountId)(held)), row];
        return Option.map(before, (held) => held.kind);
      }),
    delete: (nodeId, accountId) =>
      Effect.sync(() => {
        const before = rows.length;
        rows = Array.filter(rows, (held) => !same(nodeId, accountId)(held));
        return rows.length < before;
      }),
    tally: (nodeIds) =>
      Effect.sync(() =>
        Array.reduce(
          Array.filter(rows, (row) => Array.contains(nodeIds, row.nodeId)),
          HashMap.empty<string, { readonly [kind: string]: number }>(),
          (acc, row) => {
            const counts = Option.getOrElse(HashMap.get(acc, row.nodeId), () => ({}));
            return HashMap.set(acc, row.nodeId, {
              ...counts,
              [row.kind]: Option.getOrElse(Record.get(counts, row.kind), () => 0) + 1,
            });
          },
        ),
      ),
    byAccount: ({ accountId, limit, offset }) =>
      Effect.sync(() =>
        Array.sort(
          Array.filter(rows, (row) => row.accountId === accountId),
          newestFirst,
        ).slice(offset, offset + limit),
      ),
    eraseAccount: (accountId, limit) =>
      Effect.sync(() => {
        const erased = Array.take(
          Array.filter(rows, (row) => row.accountId === accountId),
          limit,
        );
        rows = Array.filter(rows, (row) => !erased.includes(row));
        return erased.length;
      }),
    rows: () => rows,
  };
};

// ── Share links ──────────────────────────────────────────

/**
 * An in-memory {@link ShareLinkStore}, plus the hooks a test drives it with.
 *
 * @since 0.6.0
 */
export interface InMemoryShareLinkStore extends ShareLinkStore<never, never> {
  /** Every link with the hash it is stored under, in insert order. */
  readonly stored: () => ReadonlyArray<{ readonly link: ShareLink; readonly tokenHash: string }>;
  /** Drop every link to a node, as the real table's cascade does when it is purged. */
  readonly dropTarget: (nodeId: string) => void;
}

/**
 * An in-memory {@link ShareLinkStore}: the seam's contract (docs/seams.md →
 * `ShareLinkStore`). In memory only; not for production.
 *
 * @since 0.6.0
 */
export const makeInMemoryShareLinkStore = (): InMemoryShareLinkStore => {
  let stored: ReadonlyArray<{ readonly link: ShareLink; readonly tokenHash: string }> = [];
  const newestFirst = Order.combine(
    Order.flip(Order.mapInput(Order.Date, (link: ShareLink) => link.createdAt)),
    Order.mapInput(byCodePoint, (link: ShareLink) => link.id),
  );
  const find = (which: (row: (typeof stored)[number]) => boolean) =>
    Effect.sync(() => Option.map(Array.findFirst(stored, which), ({ link }) => link));
  const keep = (which: (link: ShareLink) => boolean): number => {
    const before = stored.length;
    stored = Array.filter(stored, ({ link }) => which(link));
    return before - stored.length;
  };
  return {
    insert: (link, tokenHash) =>
      Effect.sync(() => {
        stored = [...stored, { link, tokenHash }];
      }),
    byToken: (tokenHash) => find((row) => row.tokenHash === tokenHash),
    byId: (id) => find(({ link }) => link.id === id),
    list: ({ by, limit, offset }) =>
      Effect.sync(() => {
        const found = Array.filter(
          Array.map(stored, ({ link }) => link),
          (link) =>
            "sharerId" in by
              ? link.sharerId === by.sharerId
              : link.targetType === by.targetType && link.targetId === by.targetId,
        );
        return pageOf(Array.sort(found, newestFirst), { limit, offset });
      }),
    setExpiry: (id, expiresAt) =>
      Effect.sync(() => {
        stored = Array.map(stored, (row) =>
          row.link.id === id ? { ...row, link: { ...row.link, expiresAt } } : row,
        );
      }),
    delete: (id) => Effect.sync(() => keep((link) => link.id !== id) > 0),
    eraseAccount: (accountId, limit) =>
      Effect.sync(() => {
        const erased = Array.take(
          Array.filter(stored, ({ link }) => link.sharerId === accountId),
          limit,
        );
        stored = Array.filter(stored, (row) => !erased.includes(row));
        return erased.length;
      }),
    stored: () => stored,
    dropTarget: (nodeId) => {
      keep((link) => link.targetId !== nodeId);
    },
  };
};

// ── Tags ─────────────────────────────────────────────────

/**
 * {@link makeInMemoryTagStore}'s fake: the seam, the relation its `tagged`
 * filter reads and a test hook.
 *
 * @since 0.6.0
 */
export interface InMemoryTagStore extends TagStore<never, never> {
  /** What {@link makeInMemoryLeafStore} takes as `relations` to answer `tagged`. */
  readonly relations: NonNullable<EvaluationContext["relations"]>;
  /** Every stored tagging. */
  readonly taggings: () => ReadonlyArray<{ readonly nodeId: string; readonly tag: Tag }>;
}

const tagsByKey = (tags: ReadonlyArray<Tag>): ReadonlyArray<Tag> =>
  Array.sort(
    tags,
    Order.mapInput(byCodePoint, (tag: Tag) => tag.key),
  );

/**
 * An in-memory {@link TagStore}: tags by id, aliases by key and taggings
 * unique per node and tag, as the real tables are. Tag ids are UUIDs counted
 * from one.
 *
 * @since 0.6.0
 */
export const makeInMemoryTagStore = (): InMemoryTagStore => {
  let minted = 0;
  let tags: ReadonlyArray<Tag> = [];
  let aliases = HashMap.empty<string, string>();
  let taggings: ReadonlyArray<{ readonly nodeId: string; readonly tagId: string }> = [];
  const find = (id: string) => Array.findFirst(tags, (tag) => tag.id === id);
  const resolve = (key: string): Option.Option<Tag> =>
    Option.orElse(
      Array.findFirst(tags, (tag) => tag.key === key),
      () => Option.flatMap(HashMap.get(aliases, key), find),
    );
  const create = ({ key, name }: Pick<Tag, "key" | "name">): Tag => {
    minted += 1;
    const tag = { id: `00000000-0000-4000-a000-${String(minted).padStart(12, "0")}`, key, name };
    tags = [...tags, tag];
    return tag;
  };
  const drop = (id: string) => {
    tags = Array.filter(tags, (tag) => tag.id !== id);
    taggings = Array.filter(taggings, (tagging) => tagging.tagId !== id);
    aliases = HashMap.filter(aliases, (tagId) => tagId !== id);
  };
  const joined = () =>
    Array.flatMap(tagsByKey(tags), (tag) =>
      Array.map(
        Array.filter(taggings, ({ tagId }) => tagId === tag.id),
        ({ nodeId }) => ({ nodeId, tag }),
      ),
    );
  return {
    byKey: (key) => Effect.sync(() => resolve(key)),
    byId: (id) => Effect.sync(() => find(id)),
    ensure: (names) =>
      Effect.sync(() =>
        Array.map(names, (name) => Option.getOrElse(resolve(name.key), () => create(name))),
      ),
    replace: (nodeId, tagIds) =>
      Effect.sync(() => {
        taggings = [
          ...Array.filter(taggings, (tagging) => tagging.nodeId !== nodeId),
          ...Array.map(
            Array.filter(Array.dedupe(tagIds), (id) => Option.isSome(find(id))),
            (tagId) => ({ nodeId, tagId }),
          ),
        ];
      }),
    ofNodes: (nodeIds) =>
      Effect.sync(() => Array.filter(joined(), ({ nodeId }) => Array.contains(nodeIds, nodeId))),
    list: ({ prefix, limit, offset }) =>
      Effect.sync(() =>
        tagsByKey(Array.filter(tags, (tag) => tag.key.startsWith(prefix))).slice(
          offset,
          offset + limit,
        ),
      ),
    rename: (next) =>
      Effect.sync(() => {
        const held = find(next.id);
        if (Option.isNone(held)) return "missing" as const;
        if (Option.exists(resolve(next.key), (tag) => tag.id !== next.id)) return "taken" as const;
        tags = Array.map(tags, (tag) => (tag.id === next.id ? next : tag));
        aliases = HashMap.remove(HashMap.set(aliases, held.value.key, next.id), next.key);
        return "renamed" as const;
      }),
    merge: (from, into) =>
      Effect.sync(() => {
        const source = find(from);
        if (from === into || Option.isNone(source) || Option.isNone(find(into))) return false;
        const carrying = Array.filter(taggings, ({ tagId }) => tagId === into);
        const moved = Array.filter(
          taggings,
          ({ nodeId, tagId }) =>
            tagId === from && !Array.some(carrying, (tagging) => tagging.nodeId === nodeId),
        );
        taggings = [...taggings, ...Array.map(moved, ({ nodeId }) => ({ nodeId, tagId: into }))];
        aliases = HashMap.map(aliases, (tagId) => (tagId === from ? into : tagId));
        drop(from);
        aliases = HashMap.set(aliases, source.value.key, into);
        return true;
      }),
    delete: (id) =>
      Effect.sync(() => {
        const existed = Option.isSome(find(id));
        drop(id);
        return existed;
      }),
    tagged: (tagId) => isIn("id", membersWhere("tagging", eq("tagId", tagId))),
    relations: { tagging: { key: "nodeId", rows: () => taggings } },
    taggings: joined,
  };
};

/**
 * An in-memory {@link TagBranch} over `rows`, the rows a leaf's list would
 * read for the request's `headFor` (which an ungated leaf ignores): each
 * tag's nodes among the rows the scope admits.
 *
 * @since 0.6.0
 */
export const makeInMemoryTagBranch = (options: {
  readonly tags: Pick<InMemoryTagStore, "taggings">;
  readonly rows: (headFor: ListFilter) => ReadonlyArray<FilterRow & { readonly id: string }>;
  readonly now: Date;
  readonly relations?: NonNullable<EvaluationContext["relations"]>;
}): TagBranch<never, never> => ({
  count: ({ scope, headFor, tagId, prefix }) =>
    Effect.sync(() => {
      const { now, relations = {} } = options;
      const shown = HashSet.fromIterable(
        Array.map(
          Array.filter(options.rows(headFor), (row) => evaluate(scope, row, { now, relations })),
          (row) => row.id,
        ),
      );
      const counted = Array.filter(
        options.tags.taggings(),
        ({ nodeId, tag }) =>
          HashSet.has(shown, nodeId) &&
          tag.key.startsWith(prefix) &&
          Option.getOrElse(tagId, () => tag.id) === tag.id,
      );
      return Array.map(Record.values(Array.groupBy(counted, ({ tag }) => tag.id)), (group) => ({
        tag: Array.headNonEmpty(group).tag,
        count: group.length,
      }));
    }),
});

// ── The versioned KV ─────────────────────────────────────

/**
 * {@link makeInMemoryVersionedKv}'s fake: the seam plus test hooks.
 *
 * @since 0.1.0
 */
export interface InMemoryVersionedKv extends VersionedKv<never, never> {
  /** The stored entry at `key` with its expiry instant (ms), expired or not. */
  readonly peek: (key: string) => Option.Option<KvEntry & { readonly expiresAt: number }>;
  /** Overwrite `key` unconditionally (a corrupt or foreign value, for a decode test). */
  readonly poke: (key: string, entry: KvEntry) => void;
}

/**
 * An in-memory {@link VersionedKv}: `putIfNotBehind` compares and writes in
 * one step, and an entry past its TTL reads as absent (the Effect `Clock`,
 * so `TestClock` steers expiry). In memory only; not for production.
 *
 * @since 0.1.0
 */
export const makeInMemoryVersionedKv = (): InMemoryVersionedKv => {
  let entries = HashMap.empty<string, KvEntry & { readonly expiresAt: number }>();
  const live = (key: string, now: number) =>
    Option.filter(HashMap.get(entries, key), (entry) => entry.expiresAt > now);
  return {
    get: (key) =>
      Effect.map(Clock.currentTimeMillis, (now) =>
        Option.map(live(key, now), ({ version, value }) => ({ version, value })),
      ),
    putIfNotBehind: (key, entry, ttlSeconds) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        if (Option.exists(live(key, now), (held) => held.version > entry.version)) return false;
        entries = HashMap.set(entries, key, { ...entry, expiresAt: now + ttlSeconds * 1000 });
        return true;
      }),
    peek: (key) => HashMap.get(entries, key),
    poke: (key, entry) => {
      entries = HashMap.set(entries, key, { ...entry, expiresAt: Number.POSITIVE_INFINITY });
    },
  };
};

// ── Ordered collections ─────────────────────────────────

/**
 * {@link makeInMemoryCollectionStore}'s fake: the seam plus a test hook.
 *
 * @since 0.1.0
 */
export interface InMemoryCollectionStore extends CollectionStore<never, never> {
  /** Every parent's entries, as stored. */
  readonly rows: () => HashMap.HashMap<string, ReadonlyArray<CollectionEntry>>;
}

/**
 * An in-memory {@link CollectionStore}: each parent's entries, replaced
 * whole, read back by position then member id. In memory only; not for
 * production.
 *
 * @since 0.1.0
 */
export const makeInMemoryCollectionStore = (): InMemoryCollectionStore => {
  let byParent = HashMap.empty<string, ReadonlyArray<CollectionEntry>>();
  const entryOrder = Order.combine(
    Order.mapInput(Order.Number, (entry: CollectionEntry) => entry.position),
    Order.mapInput(byCodePoint, (entry: CollectionEntry) => entry.memberId),
  );
  return {
    entries: (parentId, limit) =>
      Effect.sync(() =>
        Array.take(
          Array.sort(Option.getOrElse(HashMap.get(byParent, parentId), Array.empty), entryOrder),
          Math.max(0, limit),
        ),
      ),
    replace: (parentId, entries) =>
      Effect.sync(() => {
        byParent = HashMap.set(byParent, parentId, [...entries]);
      }),
    rows: () => byParent,
  };
};

// ── The social graph ─────────────────────────────────────

/**
 * {@link makeInMemorySocialStore}'s fake: the seam plus a test hook.
 *
 * @since 0.1.0
 */
export interface InMemorySocialStore extends SocialStore<never, never> {
  readonly anyOf: (relationships: ReadonlyArray<RelationshipKey>) => Effect.Effect<boolean>;
  /** Every stored relationship. */
  readonly rows: () => ReadonlyArray<Relationship>;
}

const relationshipIs = (kind: string, from: string, to: string) => (row: Relationship) =>
  row.kind === kind && row.from === from && row.to === to;

/**
 * An in-memory {@link SocialStore}, keyed `(kind, from, to)` as the real
 * table is; `followingOf` reads approved follows only and, with `silencedBy`,
 * returns literal `MemberSet`s, where SQL's name a relation.
 * `addFollow`, `approveFollow` and `addBlock` each run as one synchronous
 * step, so they are atomic against each other as the seam requires. Pending
 * `follow_request` rows grant no follower access. In memory only; not for
 * production.
 *
 * @since 0.1.0
 */
export const makeInMemorySocialStore = (): InMemorySocialStore => {
  let rows: ReadonlyArray<Relationship> = [];
  const toIds = (from: string, kinds: ReadonlyArray<string>) =>
    memberValues(
      Array.map(
        Array.filter(rows, (row) => row.from === from && kinds.includes(row.kind)),
        (row) => row.to,
      ),
    );
  type Related = { readonly accountId: string; readonly at: Date };
  const newestFirst = Order.combine(
    Order.mapInput(Order.flip(Order.Number), (row: Related) => row.at.getTime()),
    Order.mapInput(byCodePoint, (row: Related) => row.accountId),
  );
  return {
    add: (relationship) =>
      Effect.sync(() => {
        if (rows.some(relationshipIs(relationship.kind, relationship.from, relationship.to)))
          return false;
        rows = [...rows, relationship];
        return true;
      }),
    addFollow: (relationship) =>
      Effect.sync(() => {
        const { from, to, kind } = relationship;
        if (
          rows.some(relationshipIs("block", from, to)) ||
          rows.some(relationshipIs("block", to, from))
        ) {
          return "blocked" as const;
        }
        if (kind === "follow_request" && rows.some(relationshipIs("follow", from, to))) {
          return "present" as const;
        }
        if (rows.some(relationshipIs(kind, from, to))) {
          if (kind === "follow") {
            rows = Array.filter(rows, (row) => !relationshipIs("follow_request", from, to)(row));
          }
          return "present" as const;
        }
        rows = [
          ...Array.filter(
            rows,
            (row) => !(kind === "follow" && relationshipIs("follow_request", from, to)(row)),
          ),
          relationship,
        ];
        return "added" as const;
      }),
    approveFollow: (relationship) =>
      Effect.sync(() => {
        const { from, to } = relationship;
        if (
          rows.some(relationshipIs("block", from, to)) ||
          rows.some(relationshipIs("block", to, from))
        ) {
          return "blocked" as const;
        }
        if (!rows.some(relationshipIs("follow_request", from, to))) return "missing" as const;
        const present = rows.some(relationshipIs("follow", from, to));
        rows = [
          ...Array.filter(rows, (row) => !relationshipIs("follow_request", from, to)(row)),
          ...(present ? [] : [relationship]),
        ];
        return present ? ("present" as const) : ("approved" as const);
      }),
    addBlock: (relationship) =>
      Effect.sync(() => {
        const { from, to } = relationship;
        const written = !rows.some(relationshipIs("block", from, to));
        rows = [
          ...Array.filter(
            rows,
            (row) =>
              !["follow", "follow_request"].some(
                (kind) =>
                  relationshipIs(kind, from, to)(row) || relationshipIs(kind, to, from)(row),
              ),
          ),
          ...(written ? [relationship] : []),
        ];
        return written;
      }),
    remove: (kind, from, to) =>
      Effect.sync(() => {
        const before = rows.length;
        rows = Array.filter(rows, (row) => !relationshipIs(kind, from, to)(row));
        return rows.length < before;
      }),
    has: (kind, from, to) => Effect.sync(() => rows.some(relationshipIs(kind, from, to))),
    anyOf: (relationships) =>
      Effect.sync(() =>
        rows.some((row) =>
          relationships.some((key) => relationshipIs(key.kind, key.from, key.to)(row)),
        ),
      ),
    list: ({ kind, side, accountId, limit, offset, total }) =>
      Effect.sync(() => {
        const related = Array.sort(
          Array.map(
            Array.filter(rows, (row) => row.kind === kind && row[side] === accountId),
            (row) => ({ accountId: side === "from" ? row.to : row.from, at: row.at }),
          ),
          newestFirst,
        );
        return pageOf(related, { limit, offset }, total);
      }),
    isFollowing: (follower, followed) =>
      Effect.sync(() => rows.some(relationshipIs("follow", follower, followed))),
    followingOf: (follower) => toIds(follower, ["follow"]),
    silencedBy: (viewer) => toIds(viewer, ["mute", "block"]),
    eraseAccount: (accountId, limit) =>
      Effect.sync(() => {
        const erased = Array.take(
          Array.filter(rows, (row) => row.from === accountId || row.to === accountId),
          limit,
        );
        rows = Array.filter(rows, (row) => !erased.includes(row));
        return erased.length;
      }),
    rows: () => rows,
  };
};

// ── Audiences ─────────────────────────────────────────────────────────

/**
 * An in-memory {@link MembershipStore}, plus the rows a test reads. In
 * memory only; not for production.
 *
 * @since 0.2.0
 */
export interface InMemoryMembershipStore extends MembershipStore<never, never> {
  /** Every stored active membership, in insertion order. */
  readonly rows: () => ReadonlyArray<Membership>;
  /** Every pending invitation, in insertion order. */
  readonly pending: () => ReadonlyArray<Invitation>;
}

const oldestFirstBy = <A extends { readonly at: Date }>(key: (row: A) => string) =>
  Order.combine(
    Order.mapInput(Order.Number, (row: A) => row.at.getTime()),
    Order.mapInput(byCodePoint, key),
  );

const matches =
  (groupId: string, accountId: string) =>
  (row: { readonly groupId: string; readonly accountId: string }) =>
    row.groupId === groupId && row.accountId === accountId;

/**
 * An in-memory {@link MembershipStore}: the seam's contract (docs/seams.md
 * → the membership store) over an array of active memberships and one of
 * pending invitations, sharing the key `(groupId, accountId)`:
 * every membership read sees the active rows alone. `groupsOf` returns
 * the ids as a literal `MemberSet`. In memory only; not for
 * production.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import { memberValues } from "@thomasfosterau/pulpit/Filter";
 * import { makeInMemoryMembershipStore } from "@thomasfosterau/pulpit/testing";
 *
 * const store = makeInMemoryMembershipStore();
 * Effect.runSync(store.add({ groupId: "g-1", accountId: "u-1", role: "admin", at: new Date(0) }));
 * deepStrictEqual(store.groupsOf("u-1"), memberValues(["g-1"]));
 * ```
 *
 * @since 0.2.0
 */
export const makeInMemoryMembershipStore = (): InMemoryMembershipStore => {
  let rows: ReadonlyArray<Membership> = [];
  let pending: ReadonlyArray<Invitation> = [];
  /** Drop the matching rows of both statuses; how many went. */
  const removeWhere = (
    dropActive: (row: Membership) => boolean,
    dropPending: (row: Invitation) => boolean = () => false,
  ) =>
    Effect.sync(() => {
      const before = rows.length + pending.length;
      rows = Array.filter(rows, (row) => !dropActive(row));
      pending = Array.filter(pending, (row) => !dropPending(row));
      return before - rows.length - pending.length;
    });
  const takenKey = (groupId: string, accountId: string) =>
    rows.some(matches(groupId, accountId)) || pending.some(matches(groupId, accountId));
  return {
    add: (membership) =>
      Effect.sync(() => {
        if (rows.some(matches(membership.groupId, membership.accountId))) return false;
        // A direct add supersedes a pending invitation at the same key.
        pending = Array.filter(
          pending,
          (row) => !matches(membership.groupId, membership.accountId)(row),
        );
        rows = [...rows, membership];
        return true;
      }),
    setRole: (groupId, accountId, role) =>
      Effect.sync(() => {
        const changed = rows.some((row) => matches(groupId, accountId)(row) && row.role !== role);
        rows = Array.map(rows, (row) =>
          matches(groupId, accountId)(row) ? { ...row, role } : row,
        );
        return changed;
      }),
    remove: (groupId, accountId) =>
      Effect.map(removeWhere(matches(groupId, accountId)), (count) => count > 0),
    roleOf: (groupId, accountId) =>
      Effect.sync(() =>
        Option.map(Array.findFirst(rows, matches(groupId, accountId)), (row) => row.role),
      ),
    list: ({ groupId, limit, offset, total }) =>
      Effect.sync(() => {
        const members = Array.map(
          Array.sort(
            Array.filter(rows, (row) => row.groupId === groupId),
            oldestFirstBy((row: Membership) => row.accountId),
          ),
          ({ accountId, role, at }) => ({ accountId, role, at }),
        );
        return pageOf(members, { limit, offset }, total);
      }),
    removeGroup: (groupId) =>
      removeWhere(
        (row) => row.groupId === groupId,
        (row) => row.groupId === groupId,
      ),
    isMember: (accountId, groupId) => Effect.sync(() => rows.some(matches(groupId, accountId))),
    groupsOf: (accountId) =>
      memberValues(
        Array.map(
          Array.filter(rows, (row) => row.accountId === accountId),
          (row) => row.groupId,
        ),
      ),
    eraseAccount: (accountId, limit) =>
      Effect.sync(() => {
        // One `limit` across both statuses: the active rows first, then the
        // pending invitations to or from the account.
        const active = Array.take(
          Array.filter(rows, (row) => row.accountId === accountId),
          limit,
        );
        const invitations = Array.take(
          Array.filter(
            pending,
            (row) => row.accountId === accountId || row.invitedBy === accountId,
          ),
          Math.max(0, limit - active.length),
        );
        rows = Array.filter(rows, (row) => !active.includes(row));
        pending = Array.filter(pending, (row) => !invitations.includes(row));
        return active.length + invitations.length;
      }),
    invite: (invitation) =>
      Effect.sync(() => {
        if (takenKey(invitation.groupId, invitation.accountId)) return false;
        pending = [...pending, invitation];
        return true;
      }),
    invitationOf: (groupId, accountId) =>
      Effect.sync(() => Array.findFirst(pending, matches(groupId, accountId))),
    accept: (groupId, accountId, at) =>
      Effect.sync(() =>
        Option.match(Array.findFirst(pending, matches(groupId, accountId)), {
          onNone: () => false,
          onSome: (invitation) => {
            pending = Array.filter(pending, (row) => !matches(groupId, accountId)(row));
            rows = [...rows, { groupId, accountId, role: invitation.role, at }];
            return true;
          },
        }),
      ),
    removeInvitation: (groupId, accountId) =>
      Effect.map(
        removeWhere(() => false, matches(groupId, accountId)),
        (count) => count > 0,
      ),
    invitations: (query) =>
      Effect.sync(() => {
        const selected = Array.sort(
          Array.filter(pending, (row) =>
            query.by === "group"
              ? row.groupId === query.groupId
              : row.accountId === query.accountId,
          ),
          oldestFirstBy((row: Invitation) => (query.by === "group" ? row.accountId : row.groupId)),
        );
        return pageOf(selected, query, query.total);
      }),
    rows: () => rows,
    pending: () => pending,
  };
};

/**
 * In-memory groups: a {@link GroupOwnership} and a {@link GroupOwnerStore}
 * over one map of group id to owner, plus the test hooks. In memory only;
 * not for production.
 *
 * @since 0.2.0
 */
export interface InMemoryGroupOwners
  extends GroupOwnership<never, never>, GroupOwnerStore<never, never> {
  /** Every group's owner, by group id. */
  readonly owners: () => HashMap.HashMap<string, string>;
  /** Record a group and its owner (the application creating one), or replace its owner. */
  readonly put: (groupId: string, ownerId: string) => Effect.Effect<void>;
  /** Delete a group's record; whether it existed. `ownerOf` then answers none. */
  readonly remove: (groupId: string) => Effect.Effect<boolean>;
}

/**
 * In-memory groups seeded with `owners` (`[groupId, ownerId]` pairs): the
 * group-owner store's contract (docs/seams.md → the group-owner store).
 * `reassignOwner` takes the account's groups in group-id order, so a
 * bounded batch is deterministic, and `ownerOf` reads the same map, so a
 * reassigned group answers its new owner. In memory only; not for
 * production.
 *
 * @example
 * ```ts
 * import { deepStrictEqual, strictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { makeInMemoryGroupOwners } from "@thomasfosterau/pulpit/testing";
 *
 * const groups = makeInMemoryGroupOwners([
 *   ["g-1", "u-1"],
 *   ["g-2", "u-1"],
 * ]);
 * strictEqual(Effect.runSync(groups.reassignOwner("u-1", "u-deleted", 1)), 1);
 * deepStrictEqual(Effect.runSync(groups.ownerOf("g-1")), Option.some("u-deleted"));
 * deepStrictEqual(Effect.runSync(groups.ownerOf("g-2")), Option.some("u-1"));
 * ```
 *
 * @since 0.2.0
 */
export const makeInMemoryGroupOwners = (
  owners: Iterable<readonly [groupId: string, ownerId: string]> = [],
): InMemoryGroupOwners => {
  let groups = HashMap.fromIterable(owners);
  return {
    ownerOf: (groupId) => Effect.sync(() => HashMap.get(groups, groupId)),
    reassignOwner: (accountId, to, limit) =>
      Effect.sync(() => {
        const owned = Array.take(
          Array.sort(
            Array.filterMap(HashMap.toEntries(groups), ([groupId, ownerId]) =>
              ownerId === accountId ? Result.succeed(groupId) : Result.failVoid,
            ),
            byCodePoint,
          ),
          limit,
        );
        groups = Array.reduce(owned, groups, (map, groupId) => HashMap.set(map, groupId, to));
        return owned.length;
      }),
    owners: () => groups,
    put: (groupId, ownerId) =>
      Effect.sync(() => {
        groups = HashMap.set(groups, groupId, ownerId);
      }),
    remove: (groupId) =>
      Effect.sync(() => {
        const existed = HashMap.has(groups, groupId);
        groups = HashMap.remove(groups, groupId);
        return existed;
      }),
  };
};

// ── Area roles ────────────────────────────────────────────────────────

/**
 * An in-memory {@link AreaRoleStore}, plus the rows a test reads. In memory
 * only; not for production.
 *
 * @since 0.7.0
 */
export interface InMemoryAreaRoleStore extends AreaRoleStore<never, never> {
  /** Every stored assignment, in insertion order. */
  readonly rows: () => ReadonlyArray<AreaRole>;
}

const inArea = (area: Area) => (row: AreaRole) =>
  row.area.type === area.type && row.area.id === area.id;

const holding = (area: Area, accountId: string) => (row: AreaRole) =>
  row.accountId === accountId && inArea(area)(row);

/**
 * An in-memory {@link AreaRoleStore}: the seam's contract (docs/seams.md →
 * the area role table) over an array. `areasOf` returns the ids as a literal
 * `MemberSet`. In memory only; not for production.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { memberValues } from "@thomasfosterau/pulpit/Filter";
 * import { makeInMemoryAreaRoleStore } from "@thomasfosterau/pulpit/testing";
 *
 * const store = makeInMemoryAreaRoleStore();
 * const area = { type: "category", id: "general" };
 * Effect.runSync(
 *   store.assign({ area, accountId: "u-1", role: "moderator", at: new Date(0) }, Option.none()),
 * );
 * deepStrictEqual(store.areasOf("u-1", "category", ["moderator"]), memberValues(["general"]));
 * ```
 *
 * @since 0.7.0
 */
export const makeInMemoryAreaRoleStore = (): InMemoryAreaRoleStore => {
  let rows: ReadonlyArray<AreaRole> = [];
  const held = (area: Area, accountId: string) =>
    Option.map(Array.findFirst(rows, holding(area, accountId)), (row) => row.role);
  /** Keep the rows `drop` refuses; how many went. */
  const dropWhere = (drop: (row: AreaRole) => boolean) => {
    const before = rows.length;
    rows = Array.filter(rows, (row) => !drop(row));
    return before - rows.length;
  };
  return {
    roleOf: (area, accountId) => Effect.sync(() => held(area, accountId)),
    assign: (assignment, from) =>
      Effect.sync(() => {
        const { area, accountId } = assignment;
        if (Option.getOrUndefined(held(area, accountId)) !== Option.getOrUndefined(from)) {
          return false;
        }
        dropWhere(holding(area, accountId));
        rows = [...rows, assignment];
        return true;
      }),
    remove: (area, accountId, role) =>
      Effect.sync(() => dropWhere((row) => holding(area, accountId)(row) && row.role === role) > 0),
    list: (query) =>
      Effect.sync(() => {
        const selected = Array.filter(
          rows,
          query.by === "area" ? inArea(query.area) : (row) => row.accountId === query.accountId,
        );
        const other =
          query.by === "area"
            ? oldestFirstBy((row: AreaRole) => row.accountId)
            : Order.combine(
                oldestFirstBy((row: AreaRole) => row.area.type),
                Order.mapInput(byCodePoint, (row: AreaRole) => row.area.id),
              );
        return pageOf(Array.sort(selected, other), query, query.total);
      }),
    removeArea: (area) => Effect.sync(() => dropWhere(inArea(area))),
    areasOf: (accountId, areaType, roles) =>
      memberValues(
        Array.map(
          Array.filter(
            rows,
            (row) =>
              row.accountId === accountId && row.area.type === areaType && roles.includes(row.role),
          ),
          (row) => row.area.id,
        ),
      ),
    eraseAccount: (accountId, limit) =>
      Effect.sync(() => {
        const erased = Array.take(
          Array.filter(rows, (row) => row.accountId === accountId),
          limit,
        );
        return dropWhere((row) => erased.includes(row));
      }),
    rows: () => rows,
  };
};

// ── Notifications ─────────────────────────────────────────────────────

/**
 * An in-memory {@link OutboxStore}, plus the reads a test checks it by and a
 * `transact` that rolls the outbox back when the wrapped effect fails, as
 * the caller's transaction does in SQL. In memory only; not for production.
 *
 * @since 0.2.0
 */
export interface InMemoryOutbox<Kind extends string> extends OutboxStore<Kind, never, never> {
  /** Every stored event, oldest first, processed or not. */
  readonly events: () => ReadonlyArray<NotificationEvent<Kind>>;
  /** The ids marked processed. */
  readonly processed: () => HashSet.HashSet<string>;
  /** Run `effect`; when it fails, every event it enqueued is gone (a rolled-back transaction). */
  readonly transact: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/**
 * An in-memory {@link OutboxStore}: the seam's contract (docs/seams.md →
 * `OutboxStore`). Ids are sequential (`n-000001`, …), so `pending`'s order
 * is insertion order on equal instants. In memory only; not for production.
 *
 * @since 0.2.0
 */
export const makeInMemoryOutbox = <Kind extends string>(): InMemoryOutbox<Kind> => {
  const events: Array<NotificationEvent<Kind>> = [];
  let processed = HashSet.empty<string>();
  const oldestFirst = Order.combine(
    Order.mapInput(Order.Date, (event: NotificationEvent<Kind>) => event.at),
    Order.mapInput(Order.String, (event: NotificationEvent<Kind>) => event.id),
  );
  return {
    enqueue: (drafts, at) =>
      Effect.sync(() => {
        events.push(
          ...Array.map(drafts, (draft, index) => ({
            ...draft,
            id: `n-${String(events.length + index + 1).padStart(6, "0")}`,
            at,
          })),
        );
      }),
    pending: (limit) =>
      Effect.sync(() =>
        Array.take(
          Array.sort(
            Array.filter(events, (event) => !HashSet.has(processed, event.id)),
            oldestFirst,
          ),
          limit,
        ),
      ),
    markProcessed: (ids) =>
      Effect.sync(() => {
        processed = HashSet.union(processed, HashSet.fromIterable(ids));
      }),
    events: () => events,
    processed: () => processed,
    transact: (effect) =>
      Effect.suspend(() => {
        const before = events.length;
        return Effect.tapError(effect, () =>
          Effect.sync(() => {
            events.splice(before);
          }),
        );
      }),
  };
};

/**
 * An in-memory {@link InboxStore}: the seam's contract (docs/seams.md →
 * `InboxStore`), newest first with `id` descending on a tie. In memory
 * only; not for production.
 *
 * @since 0.2.0
 */
export const makeInMemoryInbox = <Kind extends string>(): InboxStore<Kind, never, never> & {
  /** Every entry, in the order it was added. */
  readonly entries: () => ReadonlyArray<InboxEntry<Kind>>;
} => {
  const entries: Array<InboxEntry<Kind>> = [];
  const newestFirst = Order.flip(
    Order.combine(
      Order.mapInput(Order.Date, (entry: InboxEntry<Kind>) => entry.event.at),
      Order.mapInput(Order.String, (entry: InboxEntry<Kind>) => entry.event.id),
    ),
  );
  const mine = (recipientId: string, unreadOnly: boolean) =>
    Array.filter(
      entries,
      (entry) =>
        entry.event.recipientId === recipientId && (!unreadOnly || Option.isNone(entry.readAt)),
    );
  return {
    add: (event) =>
      Effect.sync(() => {
        if (entries.some((entry) => entry.event.id === event.id)) return false;
        entries.push({ event, readAt: Option.none() });
        return true;
      }),
    list: ({ recipientId, unreadOnly, limit, offset }) =>
      Effect.sync(() => {
        const rows = Array.sort(mine(recipientId, unreadOnly), newestFirst);
        return { rows: rows.slice(offset, offset + limit), total: rows.length };
      }),
    markRead: (recipientId, ids, at) =>
      Effect.sync(() => {
        const wanted = HashSet.fromIterable(ids);
        const unread = Array.filter(mine(recipientId, true), (entry) =>
          HashSet.has(wanted, entry.event.id),
        );
        Array.forEach(unread, (entry) => {
          entries[entries.indexOf(entry)] = { ...entry, readAt: Option.some(at) };
        });
        return unread.length;
      }),
    unreadCount: (recipientId) => Effect.sync(() => mine(recipientId, true).length),
    entries: () => entries,
  };
};

/**
 * An in-memory {@link PreferenceStore}. In memory only; not for production.
 *
 * @since 0.2.0
 */
export const makeInMemoryPreferenceStore = (): PreferenceStore<never, never> => {
  let stored = HashMap.empty<string, NotificationPreferences>();
  return {
    get: (accountId) => Effect.sync(() => HashMap.get(stored, accountId)),
    set: (accountId, preferences) =>
      Effect.sync(() => {
        stored = HashMap.set(stored, accountId, preferences);
      }),
  };
};

/**
 * One delivery an {@link InMemoryDelivery} recorded.
 *
 * @since 0.2.0
 */
export interface RecordedDelivery<Kind extends string> {
  readonly channel: string;
  readonly event: NotificationEvent<Kind>;
}

/**
 * A {@link DeliverySeam} that records each delivery instead of sending it.
 *
 * @since 0.2.0
 */
export interface InMemoryDelivery<Kind extends string> extends DeliverySeam<Kind, never, never> {
  readonly deliveries: () => ReadonlyArray<RecordedDelivery<Kind>>;
}

/**
 * An in-memory {@link DeliverySeam}: records `(channel, event)` in order.
 * In memory only; not for production.
 *
 * @since 0.2.0
 */
export const makeInMemoryDelivery = <Kind extends string>(): InMemoryDelivery<Kind> => {
  const deliveries: Array<RecordedDelivery<Kind>> = [];
  return {
    deliver: (channel, event) =>
      Effect.sync(() => {
        deliveries.push({ channel, event });
      }),
    deliveries: () => deliveries,
  };
};

/** A JSON value's members, when it is an object (not an array). */
const jsonMembers = (value: Schema.Json): Option.Option<{ readonly [key: string]: Schema.Json }> =>
  value === null ||
  Predicate.isBoolean(value) ||
  Predicate.isNumber(value) ||
  Predicate.isString(value) ||
  Array.isArray<Schema.Json>(value)
    ? Option.none()
    : Option.some(value);

/** The `attrs.id` string of a mention node's members, if any. */
const mentionId = (members: { readonly [key: string]: Schema.Json }): ReadonlyArray<string> =>
  Option.toArray(
    Option.flatMap(Option.flatMap(Record.get(members, "attrs"), jsonMembers), (attrs) =>
      Option.filter(Record.get(attrs, "id"), Predicate.isString),
    ),
  );

/**
 * The reference {@link MentionExtractor} over a JSON document tree: the
 * `attrs.id` string of every object whose `type` is `"mention"`, at any
 * depth, in document order (the shape of an editor's inline mention atom,
 * `{ type: "mention", attrs: { id, label } }`). A mention without a string
 * id mentions nobody. In memory only; an application fills the seam with
 * its own grammar's extractor.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { jsonMentionExtractor } from "@thomasfosterau/pulpit/testing";
 *
 * deepStrictEqual(
 *   jsonMentionExtractor({
 *     type: "doc",
 *     content: [
 *       { type: "paragraph", content: [{ type: "mention", attrs: { id: "u-1", label: "Ada" } }] },
 *       { type: "mention", attrs: { label: "no id" } },
 *     ],
 *   }),
 *   ["u-1"],
 * );
 * ```
 *
 * @since 0.2.0
 */
export const jsonMentionExtractor: MentionExtractor<Schema.Json> = (document) =>
  Array.isArray<Schema.Json>(document)
    ? Array.flatMap(document, jsonMentionExtractor)
    : Option.match(jsonMembers(document), {
        onNone: () => [],
        onSome: (members) =>
          Array.appendAll(
            members["type"] === "mention" ? mentionId(members) : [],
            Array.flatMap(Record.values(members), jsonMentionExtractor),
          ),
      });

const emptyReferences: DocumentReferences = { accounts: [], nodes: [] };

const mergeReferences = (
  into: DocumentReferences,
  refs: DocumentReferences,
): DocumentReferences => ({
  accounts: Array.appendAll(into.accounts, refs.accounts),
  nodes: Array.appendAll(into.nodes, refs.nodes),
});

/** The references of a JSON tree, walked once: mention atoms' string `attrs.id` to `accounts`, `node-ref` atoms' to `nodes`, each in document order at any depth. */
const jsonReferences = (document: Schema.Json): DocumentReferences =>
  Array.isArray<Schema.Json>(document)
    ? Array.reduce(document, emptyReferences, (acc, child) =>
        mergeReferences(acc, jsonReferences(child)),
      )
    : Option.match(jsonMembers(document), {
        onNone: () => emptyReferences,
        onSome: (members) => {
          const self: DocumentReferences =
            members["type"] === "mention"
              ? { accounts: mentionId(members), nodes: [] }
              : members["type"] === "node-ref"
                ? { accounts: [], nodes: mentionId(members) }
                : emptyReferences;
          return Array.reduce(Record.values(members), self, (acc, value) =>
            mergeReferences(acc, jsonReferences(value)),
          );
        },
      });

/**
 * The reference {@link DocumentReferencesExtractor} over a JSON document
 * tree: every object whose `type` is `"mention"` contributes its string
 * `attrs.id` to `accounts` (the shape of an editor's inline mention atom,
 * `{ type: "mention", attrs: { id, label } }`), and every object whose
 * `type` is `"node-ref"` contributes its string `attrs.id` to `nodes` (a
 * backlink to another node), each at any depth, in document order. An atom
 * without a string id references nobody. In memory only; an application
 * fills the seam with its own grammar's extractor.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { jsonDocumentReferencesExtractor } from "@thomasfosterau/pulpit/testing";
 *
 * deepStrictEqual(
 *   jsonDocumentReferencesExtractor({
 *     type: "doc",
 *     content: [
 *       { type: "paragraph", content: [{ type: "mention", attrs: { id: "u-1", label: "Ada" } }] },
 *       { type: "node-ref", attrs: { id: "p-9" } },
 *       { type: "node-ref", attrs: { label: "no id" } },
 *     ],
 *   }),
 *   { accounts: ["u-1"], nodes: ["p-9"] },
 * );
 * ```
 *
 * @since 0.7.0
 */
export const jsonDocumentReferencesExtractor: DocumentReferencesExtractor<Schema.Json> =
  jsonReferences;

/**
 * An in-memory {@link ExternalIdStore}, plus the hook a test reads it
 * through. In memory only; not for production.
 *
 * @since 0.2.0
 */
export interface InMemoryExternalIdStore extends ExternalIdStore<never, never> {
  /** Every stored link, in insertion order. */
  readonly links: () => ReadonlyArray<ExternalIdLink>;
}

const named = (authority: string, externalId: string) => (link: ExternalIdLink) =>
  link.authority === authority && link.externalId === externalId;

/**
 * An in-memory {@link ExternalIdStore}: the seam's contract (docs/seams.md
 * → `ExternalIdStore`) over a list of links. It enforces what the table's
 * schema does, the two unique keys `(authority, externalId)` and
 * `(authority, nodeId)`, and nothing the import is responsible for. In
 * memory only; not for production.
 *
 * @since 0.2.0
 */
export const makeInMemoryExternalIdStore = (): InMemoryExternalIdStore => {
  let links: ReadonlyArray<ExternalIdLink> = [];
  return {
    lookup: (authority, externalIds) =>
      Effect.sync(() =>
        HashMap.fromIterable(
          Array.flatMap(externalIds, (externalId) =>
            Option.toArray(
              Option.map(
                Array.findFirst(links, named(authority, externalId)),
                (link) => [externalId, link] as const,
              ),
            ),
          ),
        ),
      ),
    link: (authority, externalId, nodeId) =>
      Effect.sync(() => {
        const byId = Array.findFirst(links, named(authority, externalId));
        if (Option.isSome(byId)) return byId.value.nodeId === nodeId ? "present" : "taken";
        if (links.some((link) => link.authority === authority && link.nodeId === nodeId)) {
          return "taken";
        }
        links = [...links, { authority, externalId, nodeId, baseline: Option.none() }];
        return "linked";
      }),
    recordBaseline: (authority, externalId, baseline) =>
      Effect.sync(() => {
        links = Array.map(links, (link) =>
          named(authority, externalId)(link) ? { ...link, baseline: Option.some(baseline) } : link,
        );
      }),
    links: () => links,
  };
};

// ── Contributions ────────────────────────────────────────

/**
 * {@link makeInMemoryContributionStore}'s fake: the seam plus test hooks.
 *
 * @since 0.4.0
 */
export interface InMemoryContributionStore extends ContributionStore<never, never> {
  /** Every stored record. */
  readonly contributions: () => ReadonlyArray<Contribution>;
  /** Every stored review. */
  readonly reviews: () => ReadonlyArray<ContributionReview>;
}

/**
 * An in-memory {@link ContributionStore}: both tables append-only, ids
 * minted `c1`, `c2`, …, and `forNode` returning a node's records at or
 * below `upTo` with every review of them.
 *
 * @since 0.4.0
 */
export const makeInMemoryContributionStore = (): InMemoryContributionStore => {
  let contributions: ReadonlyArray<Contribution> = [];
  let reviews: ReadonlyArray<ContributionReview> = [];
  let minted = 0;
  return {
    mintId: Effect.sync(() => {
      minted += 1;
      return `c${minted}`;
    }),
    insert: (contribution) =>
      Effect.sync(() => {
        contributions = [...contributions, contribution];
      }),
    review: (review) =>
      Effect.sync(() => {
        reviews = [...reviews, review];
      }),
    forNode: (nodeId, upTo) =>
      Effect.sync(() => {
        const held = Array.filter(
          contributions,
          (contribution) => contribution.nodeId === nodeId && contribution.version <= upTo,
        );
        const ids = HashSet.fromIterable(Array.map(held, (current) => current.id));
        return {
          contributions: held,
          reviews: Array.filter(reviews, (review) => HashSet.has(ids, review.contributionId)),
        };
      }),
    contributions: () => contributions,
    reviews: () => reviews,
  };
};

// ── The stores as one layer ───────────────────────────────────────────

/** What a leaf's own chain refuses a write with: any tagged error. */
interface LeafRefusal {
  readonly _tag: string;
}

/**
 * One content type of {@link makeInMemoryStores}.
 *
 * @since 0.7.0
 */
export interface InMemoryStoredType extends Pick<
  InMemoryLeafStoreOptions,
  "columns" | "localised"
> {
  /** Whether the type is publish-gated: its view then computes `draft` from the publication log. */
  readonly publishGated?: boolean;
  /**
   * The chain, for a leaf declared with `./Leaf` ({@link makeInMemoryLeafChain});
   * {@link makeInMemoryVersionChain}'s when absent. The set's layer knows no
   * `refuses`, so also merge the type's own `Stores.chain` layer over it.
   */
  readonly chain?: InMemoryVersionChain<LeafRefusal>;
}

/**
 * Options for {@link makeInMemoryStores}: what the application declares, by
 * the names it gives `./Stores`.
 *
 * @since 0.7.0
 */
export interface InMemoryStoresOptions<
  Type extends string,
  Namespace extends string,
  Family extends string,
  Collection extends string,
  Name extends string,
  Document extends Schema.Json,
  Kind extends string,
> {
  readonly types: { readonly [T in Type]: InMemoryStoredType };
  /** The routable namespaces. */
  readonly paths?: ReadonlyArray<Namespace>;
  /** The edge families: each end's column and content type, and the unique key. */
  readonly edges?: {
    readonly [F in Family]: {
      readonly ends: {
        readonly [alias: string]: { readonly column: string; readonly type: NoInfer<Type> };
      };
      readonly uniqueKey: ReadonlyArray<string>;
    };
  };
  /** The collection families. */
  readonly collections?: ReadonlyArray<Collection>;
  /** The document family. Merge a layer for each further one. */
  readonly documents?: Stores.DocumentsService<Name, Document>;
  /** The notification kinds; the kernel's own when absent. */
  readonly kinds?: ReadonlyArray<Kind>;
  /** The state columns that carry a `DocumentHash`, for a purge. */
  readonly documentColumns?: ReadonlyArray<string>;
  /** The state columns that carry a `ContentHash`, for a purge and the image embeddings. */
  readonly blobColumns?: ReadonlyArray<string>;
}

/** The seams with one store per name, in `./Stores`' {@link Stores.Seams}. */
type PerName =
  | "Leaves"
  | "LiveView"
  | "Publication"
  | "Paths"
  | "Edges"
  | "EdgeValidity"
  | "Collection";

/** The service of each seam, for each name. */
type Named<Seam extends string, Name extends string> = Seam extends string
  ? Name extends string
    ? Stores.Store<Seam, Name>
    : never
  : never;

/** The service of each seam with one store, over `Of`. */
type Single<Seam extends string, Of = never> = Seam extends string
  ? Stores.Store<Seam, never, Of>
  : never;

/**
 * Every service {@link makeInMemoryStores}' layer provides.
 *
 * @since 0.7.0
 */
export type InMemoryServices<
  Type extends string,
  Namespace extends string,
  Family extends string,
  Collection extends string,
  Name extends string,
  Document,
  Kind extends string,
> =
  | Named<"VersionChain" | "Leaves" | "LiveView" | "Publication", Type>
  | Named<"Paths", Namespace>
  | Named<"Edges" | "EdgeValidity", Family>
  | Named<"Collection", Collection>
  | Stores.Store<"Documents", Name, Document>
  | Single<"Outbox" | "Inbox", Kind>
  | Single<Exclude<keyof Stores.Seams<never, never>, PerName>>;

/** One of `./Stores`' relations over its rows. */
const relationOver = (
  { key, columns }: { readonly key: string; readonly columns: ReadonlyArray<string> },
  rows: () => ReadonlyArray<FilterRow>,
) => ({ key, columns: HashSet.make(key, ...columns), rows });

/** The stored rows each of `./Stores`' relations reads, for the leaf views' filters. */
const relationsOver = (stores: {
  readonly social: InMemorySocialStore;
  readonly memberships: InMemoryMembershipStore;
  readonly areaRoles: InMemoryAreaRoleStore;
  readonly tags: InMemoryTagStore;
}): NonNullable<EvaluationContext["relations"]> => {
  const { relationships, memberships, areaRoles, taggings } = Stores.relations;

  return {
    // What the stores' own `tagged` names, for a family given the fake itself.
    ...stores.tags.relations,
    [relationships.name]: relationOver(relationships, () =>
      Array.map(stores.social.rows(), ({ kind, from, to }) => ({ kind, fromId: from, toId: to })),
    ),
    [memberships.name]: relationOver(memberships, () => [
      ...Array.map(stores.memberships.rows(), ({ groupId, accountId }) => ({
        groupId,
        accountId,
        status: "active",
      })),
      ...Array.map(stores.memberships.pending(), ({ groupId, accountId }) => ({
        groupId,
        accountId,
        status: "pending",
      })),
    ]),
    [areaRoles.name]: relationOver(areaRoles, () =>
      Array.map(stores.areaRoles.rows(), ({ area, accountId, role }) => ({
        accountId,
        areaType: area.type,
        areaId: area.id,
        role,
      })),
    ),
    [taggings.name]: relationOver(taggings, () =>
      Array.map(stores.tags.taggings(), ({ nodeId, tag }) => ({ nodeId, tagId: tag.id })),
    ),
  };
};

/**
 * In-memory stores for a whole application, and the one layer that provides
 * them to every ready-made store in `./Stores`. The stores share their
 * rows, as one database would: a leaf's list reads the follows, memberships,
 * area roles and tags written to the others, an edge joins its ends' views,
 * and a purge and an account erasure read every type.
 *
 * Each call makes empty stores. The layer provides those same stores however
 * often it is built, so make one set per test. In memory only; not for
 * production.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import * as Stores from "@thomasfosterau/pulpit/Stores";
 * import { defineVersionChain } from "@thomasfosterau/pulpit/VersionChain";
 * import { makeInMemoryStores } from "@thomasfosterau/pulpit/testing";
 *
 * const notes = defineVersionChain("notes", Stores.chain("notes").store);
 * const stores = makeInMemoryStores({ types: { notes: { columns: ["title"] } } });
 *
 * const program = notes.create({
 *   id: Option.none(),
 *   state: { title: "Hello" },
 *   actorId: Option.none(),
 * });
 * const { id } = Effect.runSync(program.pipe(Effect.provide(stores.layer)));
 * deepStrictEqual(
 *   stores.types.notes.chain.rows().map((row) => [row.id, row.version]),
 *   [[id, 0n]],
 * );
 * ```
 *
 * @since 0.7.0
 */
export const makeInMemoryStores = <
  const Type extends string,
  const Namespace extends string = never,
  const Family extends string = never,
  const Collection extends string = never,
  Name extends string = never,
  Document extends Schema.Json = never,
  const Kind extends string = KernelNotificationKind,
>(
  options: InMemoryStoresOptions<Type, Namespace, Family, Collection, Name, Document, Kind>,
) => {
  const single = {
    reports: makeInMemoryReportStore(),
    reactions: makeInMemoryReactionStore(),
    tags: makeInMemoryTagStore(),
    shareLinks: makeInMemoryShareLinkStore(),
    writeCounts: makeInMemoryWriteCountStore(),
    workingCopies: makeInMemoryWorkingCopyStore(),
    social: makeInMemorySocialStore(),
    memberships: makeInMemoryMembershipStore(),
    groupOwners: makeInMemoryGroupOwners(),
    areaRoles: makeInMemoryAreaRoleStore(),
    preferences: makeInMemoryPreferenceStore(),
    externalIds: makeInMemoryExternalIdStore(),
    embeddings: makeInMemoryEmbeddingStore(),
    contributions: makeInMemoryContributionStore(),
    blobs: makeInMemoryBlobStore(),
    outbox: makeInMemoryOutbox<Kind>(),
    inbox: makeInMemoryInbox<Kind>(),
    documents: makeInMemoryDocumentStore<Document>(),
  };
  const relations = relationsOver(single);

  const types = Record.map(options.types, (declared: InMemoryStoredType, type) => {
    const chain: InMemoryVersionChain<LeafRefusal> =
      declared.chain ?? makeInMemoryVersionChain(type);
    const leaves = makeInMemoryLeafStore(chain, { ...declared, relations });

    const publication = makeInMemoryPublication({ chain, leaves });
    /** The view the type's operations read. */
    const view = declared.publishGated === true ? publication.leaves : leaves;

    return { type, chain, leaves, view, publication };
  });
  const all = Record.values(types);
  const chains = Array.map(all, ({ chain }) => chain);
  const owners = () =>
    Array.reduce(all, HashMap.empty<string, string>(), (merged, { leaves }) =>
      HashMap.union(merged, leaves.owners()),
    );
  /** The head of the one type that has the node. */
  const head = (id: string) =>
    Option.match(
      Array.findFirst(chains, (chain) => Array.some(chain.rows(), (row) => row.id === id)),
      { onNone: () => Effect.succeedNone, onSome: (chain) => Effect.orDie(chain.head(id)) },
    );
  const { blobColumns = [], documentColumns = [] } = options;

  const perName = {
    paths: recordOf(options.paths ?? [], makeInMemoryPathStore),
    collections: recordOf(options.collections ?? [], makeInMemoryCollectionStore),
    edges:
      options.edges === undefined
        ? recordOf<Family, InMemoryEdgeStore>([], () =>
            makeInMemoryEdgeStore({ uniqueKey: [], ends: {} }),
          )
        : Record.map(options.edges, ({ ends, uniqueKey }) =>
            makeInMemoryEdgeStore({
              uniqueKey,
              ends: Record.map(ends, ({ column, type }) => ({ column, nodes: types[type].leaves })),
            }),
          ),
  };
  const derived = {
    proposals: makeInMemoryProposalStore({ chain: { head }, leaves: { owners } }),
    accountErasure: makeInMemoryAccountErasureStore(all),
    purge: makeInMemoryPurgeStore({
      chains,
      documents: single.documents,
      documentColumns,
      blobColumns,
      dependents: [
        (id) => Effect.sync(() => Array.forEach(all, ({ leaves }) => leaves.dropOwner(id))),
      ],
    }),
    imageEmbeddings: makeInMemoryImageEmbeddingStore({
      images: () =>
        Array.filter(
          hashesIn(
            Array.flatMap(chains, (chain) => chain.rows()),
            blobColumns,
          ),
          Schema.is(ContentHash),
        ),
    }),
  };

  const layers: Array.NonEmptyReadonlyArray<Layer.Layer<never>> = [
    Stores.Reports.layer(single.reports),
    Stores.Reactions.layer(single.reactions),
    Stores.Tags.layer(single.tags),
    Stores.ShareLinks.layer(single.shareLinks),
    Stores.WriteCounts.layer(single.writeCounts),
    Stores.WorkingCopies.layer(single.workingCopies),
    Stores.Social.layer(single.social),
    Stores.Memberships.layer(single.memberships),
    Stores.GroupOwners.layer(single.groupOwners),
    Stores.AreaRoles.layer(single.areaRoles),
    Stores.Preferences.layer(single.preferences),
    Stores.ExternalIds.layer(single.externalIds),
    Stores.Embeddings.layer(single.embeddings),
    Stores.Contributions.layer(single.contributions),
    Stores.blobs(single.blobs.publicUrl).layer(single.blobs),
    Stores.BlobListing.layer(single.blobs),
    Stores.outbox<Kind>().layer(single.outbox),
    Stores.inbox<Kind>().layer(single.inbox),
    Stores.Proposals.layer(derived.proposals),
    Stores.AccountErasure.layer(derived.accountErasure),
    Stores.Purge.layer(derived.purge),
    Stores.ImageEmbeddings.layer(derived.imageEmbeddings),
    ...(options.documents === undefined ? [] : [options.documents.layer(single.documents)]),
    ...Array.flatMap(all, ({ type, chain, view, publication }) => [
      Stores.chain(type).layer(chain),
      Stores.leaves(type, []).layer(view),
      Stores.liveView(type).layer(publication.live),
      Stores.publication(type).layer(publication.facts),
    ]),
    ...Array.map(Record.toEntries(perName.paths), ([name, store]) =>
      Stores.paths(name).layer(store),
    ),
    ...Array.map(Record.toEntries(perName.collections), ([name, store]) =>
      Stores.collection(name).layer(store),
    ),
    ...Array.flatMap(Record.toEntries(perName.edges), ([name, store]) => [
      Stores.edges(name).layer(store),
      Stores.edgeValidity(name).layer(store),
    ]),
  ];

  return {
    ...single,
    ...derived,
    ...perName,
    /** Each content type's chain, current-version view and publication log. */
    types,
    /** Every service, over these stores: one layer above for each `InMemoryServices` names. */
    layer:
      mergeAs<InMemoryServices<Type, Namespace, Family, Collection, Name, Document, Kind>>(layers),
  };
};
