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
 *   `get` applies {@link canViewOwned} to the row; `list` applies the same
 *   facts as a {@link ListFilter} ({@link ownedListFilter}), so the two can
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
 * ## Lifecycle hooks
 *
 * A leaf's write side effects compose as {@link LifecycleHooks}:
 * before hooks run inside each write, after its gate and before the append,
 * and may transform the patch or refuse the write ({@link WriteRejected});
 * after hooks run in {@link subtypeHandlers} once the write's transaction
 * has returned, and never fail it. The cache write-through is the first
 * after hook ({@link cacheWriteThrough}). Events fire on explicit writes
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
 *   ({@link subtypeHandlers}) — the record a JSON:API server's resource
 *   handlers are expected to accept (effect-jsonapi's `ResourceHandlers`,
 *   wired by {@link subtypeResourceHandlers}), with the write-through to
 *   the resource cache the application fills.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#subtype.
 *
 * @copyright Thomas Foster
 * @module pulpit/subtype
 * @since 0.1.0
 */

import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import * as Schema from "effect/Schema";
import { Guard, type Ladder } from "@thomasfosterau/effect-auth";
import { ResourceHandlers, type Assemble, type Handlers } from "@thomasfosterau/effect-jsonapi";
import type { CacheEvictionFailed } from "./Cache.ts";
import type { Visibility } from "./Content.ts";
import { EDITORIAL_COLUMNS, editorialViolation, type EditorialFacet } from "./Editorial.ts";
import {
  always,
  isAlways,
  MAX_SET_VALUES,
  and,
  anyOf,
  eq,
  isIn,
  locale as localeIn,
  LOCALE_COLUMN,
  ne,
  never,
  noMembers,
  or,
  type ListFilter,
  type MemberSet,
} from "./Filter.ts";
import { byCodePoint } from "./internal/list-order.ts";
import { knownViewer, knownViewerOf, readScopeDelegated } from "./internal/delegated-access.ts";
import { canViewOwnedRow, declaresColumns, ownedFacts } from "./internal/owned-columns.ts";
import { canonicalTag, localeChain, tagViolation } from "./internal/locale-tags.ts";
import { qOf } from "./internal/qvalue.ts";
import {
  canViewReferenceRow,
  groupArm,
  referenceListFilter,
} from "./internal/reference-columns.ts";
import {
  defineVersionChain,
  NodeNotFound,
  type ChainPatch,
  type ChainState,
  type ChainWrite,
  type ColumnValue,
  type LocalePatch,
  type LocaleStates,
  type Precondition,
  type StaleVersion,
  type VersionAction,
  type VersionChain,
  type VersionComparison,
  type VersionConflict,
  type VersionNotFound,
  type VersionSnapshot,
  type VersionChange,
  type VersionWriteMetadata,
  type NodeAlreadyExists,
  type WriteAction,
  type ChainAppendEvent,
  MAX_HISTORY_LIMIT,
  VersionNotFound as VersionNotFoundError,
} from "./VersionChain.ts";
import { snapshotOf } from "./internal/chain-reads.ts";

/** The write clock: the current instant, as the `Date` a fact stores. */
const nowDate: Effect.Effect<Date> = Effect.map(Clock.currentTimeMillis, (millis) =>
  DateTime.toDate(DateTime.makeUnsafe(millis)),
);

// ── The viewer seam ───────────────────────────────────────────────────

/**
 * The signed-in account the operation acts as: an id and a role on the application's ladder.
 *
 * @since 0.1.0
 */
export interface ViewerAccount {
  readonly id: string;
  readonly role: string;
}

/**
 * The viewer: an account, or none for an anonymous request (effect-auth's session context).
 *
 * @since 0.1.0
 */
export type Viewer = Option.Option<ViewerAccount>;

/**
 * The role axes the kernel asks about — each an application-named rung
 * (`VIEW_PRIVATE_MIN_ROLE`, `VIEW_DELETED_MIN_ROLE`, `MODERATE_MIN_ROLE`,
 * `CORPUS_WRITE_MIN_ROLE`) compared by the application's one
 * `hasRoleAtLeast`, which must fail closed on an unknown role. effect-auth's
 * role-ladder factory produces these.
 *
 * @since 0.1.0
 */
export interface AccessPolicy {
  /** May see `private` rows and drafts (gardeneria: moderator+; website: admin). */
  readonly canViewPrivate: (account: ViewerAccount) => boolean;
  /** May see soft-deleted rows (gardeneria: moderator+; website: admin). */
  readonly canViewDeleted: (account: ViewerAccount) => boolean;
  /** May write someone else's owned row (gardeneria: moderator+). */
  readonly canModerate: (account: ViewerAccount) => boolean;
  /** May write reference data directly (gardeneria: contributor+). */
  readonly canWriteCorpus: (account: ViewerAccount) => boolean;
}

/**
 * The four role axes an {@link AccessPolicy} asks about, each an
 * application-named rung (or a named `Ladder.axis`) on effect-auth's ladder.
 *
 * @since 0.2.0
 */
export interface AccessAxes<Rung extends string> {
  /** May see `private` rows and drafts. */
  readonly viewPrivate: Rung | Ladder.Axis<Rung>;
  /** May see soft-deleted rows. */
  readonly viewDeleted: Rung | Ladder.Axis<Rung>;
  /** May write someone else's owned row. */
  readonly moderate: Rung | Ladder.Axis<Rung>;
  /** May write reference data directly. */
  readonly writeCorpus: Rung | Ladder.Axis<Rung>;
}

/**
 * The kernel's {@link AccessPolicy} from effect-auth's guard kit
 * (`Guard.make`): each axis is the kit's ladder
 * (`ladder.hasAtLeast(account, rung)`), the rank comparison its role gates
 * make, which fails closed on a role outside the ladder. An account whose id
 * is empty is anonymous and holds no rung, as `Guard.make` reads it.
 * Never fails.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Context from "effect/Context";
 * import type * as Option from "effect/Option";
 * import { Guard, Ladder } from "@thomasfosterau/effect-auth";
 * import { accessPolicyFromGuards, type ViewerAccount } from "@thomasfosterau/pulpit/Subtype";
 *
 * class CurrentViewer extends Context.Service<CurrentViewer, Option.Option<ViewerAccount>>()(
 *   "@app/CurrentViewer",
 * ) {}
 * const guards = Guard.make({
 *   ladder: Ladder.make(["user", "contributor", "moderator"]),
 *   viewer: CurrentViewer,
 * });
 * const policy = accessPolicyFromGuards(guards, {
 *   viewPrivate: "moderator",
 *   viewDeleted: "moderator",
 *   moderate: "moderator",
 *   writeCorpus: "contributor",
 * });
 *
 * strictEqual(policy.canWriteCorpus({ id: "u-1", role: "contributor" }), true);
 * strictEqual(policy.canViewPrivate({ id: "u-1", role: "contributor" }), false);
 * strictEqual(policy.canModerate({ id: "u-2", role: "superuser" }), false); // off the ladder
 * strictEqual(policy.canModerate({ id: "", role: "moderator" }), false); // anonymous
 * ```
 *
 * @since 0.2.0
 */
export const accessPolicyFromGuards = <Id, User extends ViewerAccount, Rung extends string>(
  guards: Pick<Guard.Guards<Id, User, Rung>, "ladder">,
  axes: AccessAxes<NoInfer<Rung>>,
): AccessPolicy => {
  const { ladder } = guards;
  const atLeast =
    (rung: Rung | Ladder.Axis<Rung>) =>
    (account: ViewerAccount): boolean =>
      Str.isNonEmpty(account.id) && ladder.hasAtLeast(Option.some(account), rung);
  return {
    canViewPrivate: atLeast(axes.viewPrivate),
    canViewDeleted: atLeast(axes.viewDeleted),
    canModerate: atLeast(axes.moderate),
    canWriteCorpus: atLeast(axes.writeCorpus),
  };
};

/**
 * The request's {@link Viewer}, read from effect-auth's guard kit: its
 * `viewer` effect, the session context `Guard.make` was given.
 *
 * @since 0.2.0
 */
export const viewerFromGuards = <Id, User extends ViewerAccount, Rung extends string>(
  guards: Pick<Guard.Guards<Id, User, Rung>, "viewer">,
): Effect.Effect<Viewer, never, Id> => guards.viewer;

/**
 * The follower seam — the `followers` visibility state's one external fact.
 * `isFollower` answers one row's question from approved follows only;
 * `following` answers a list's, as the set `./Filter`'s `isIn` tests (a
 * subquery in SQL). A pending follow request answers false and is absent
 * from the set, so it opens no row (`PUB-009`).
 *
 * It is also the **audience seam**: the optional `isMember` /
 * `groups` pair answers the `group` visibility state's question, whether an
 * account is a member of the group a row names, in the same two readings.
 * A seam without them opens no `group` row to anyone but its owner and the
 * view-private rung (fail closed). `./Audience`'s `audienceSeam` builds the
 * pair from a membership store; spread it into the follower seam.
 *
 * @since 0.1.0
 */
export interface FollowerSeam<E, R> {
  /** Whether `followerId` has an approved follow of `ownerId`: the single-row question. */
  readonly isFollower: (followerId: string, ownerId: string) => Effect.Effect<boolean, E, R>;
  /**
   * The owners `followerId` has approved follows of, for `./Filter`'s `isIn`
   * (a subquery in SQL, never a materialised array).
   */
  readonly following: (followerId: string) => MemberSet;
  /**
   * Whether `accountId` is a member of `groupId`: the single-row question a
   * `group` row asks. Absent, no account is.
   *
   * @since 0.2.0
   */
  readonly isMember?: (accountId: string, groupId: string) => Effect.Effect<boolean, E, R>;
  /**
   * The groups `accountId` is a member of, for `./Filter`'s `isIn` (a
   * subquery in SQL: `select group_id from memberships where account_id =
   * $viewer`). Absent, a list shows no `group` row by membership.
   *
   * @since 0.2.0
   */
  readonly groups?: (accountId: string) => MemberSet;
}

/**
 * The fail-closed follower seam: nobody follows anybody.
 *
 * @since 0.1.0
 */
export const nobodyFollows: FollowerSeam<never, never> = {
  isFollower: () => Effect.succeed(false),
  following: () => noMembers,
};

/**
 * Adapt a follower seam to fail closed and continue: relationship failures
 * are logged as warnings and answer `false`, while the list sets pass through.
 * Applications that want failures to reach their readers should use the seam
 * directly instead.
 *
 * @since 0.4.0
 */
export const followersOrNobody = <E, R>(seam: FollowerSeam<E, R>): FollowerSeam<never, R> => {
  const isMember = seam.isMember;
  const orFalse = (effect: Effect.Effect<boolean, E, R>, message: string) =>
    Effect.orElseSucceed(
      Effect.tapError(effect, (error) => Effect.logWarning(message, error)),
      () => false,
    );
  const adapted = {
    isFollower: (followerId: string, ownerId: string) =>
      orFalse(seam.isFollower(followerId, ownerId), "Follower seam failed; answering false"),
    following: seam.following,
  };
  const withMember =
    isMember === undefined
      ? adapted
      : {
          ...adapted,
          isMember: (accountId: string, groupId: string) =>
            orFalse(isMember(accountId, groupId), "Member seam failed; answering false"),
        };
  return seam.groups === undefined ? withMember : { ...withMember, groups: seam.groups };
};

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

// The two gate failures are effect-auth's own `Guard` errors, so an application's error mapping encodes one class each,
// whichever library raised it.
/**
 * No signed-in viewer where one is required: the wire's 401. effect-auth's
 * `Guard.Unauthorized`, re-exported: it carries a `message` and
 * an optional `code`.
 *
 * @since 0.1.0
 */
export const Unauthorized = Guard.Unauthorized;
/** @since 0.1.0 */
export type Unauthorized = Guard.Unauthorized;

/**
 * A signed-in viewer below the rung a write needs: the wire's 403. Never
 * used to hide a row. effect-auth's `Guard.Forbidden`, re-exported: it
 * carries a `message` and an optional `code`.
 *
 * @since 0.1.0
 */
export const Forbidden = Guard.Forbidden;
/** @since 0.1.0 */
export type Forbidden = Guard.Forbidden;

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
 * is declared, and by {@link defineSearchProjection} and
 * {@link defineLocaleLevel} for a malformed declaration; never an Effect
 * failure, like `./Edges`' `EdgeDeclarationError`: a misspelt allow-list
 * entry must stop its module loading rather than silently leave a column
 * unsortable.
 *
 * @since 0.1.0
 */
export class SubtypeDeclarationError extends Schema.TaggedError<
  SubtypeDeclarationError,
  { readonly brand: unique symbol }
>()("SubtypeDeclarationError", { message: Schema.String }) {}

// ── Read scope and the row predicate ──────────────────────────────────

/**
 * The viewer's owned-material read scope — the three facts a LIST needs to
 * build its filter from, and the set-shaped counterpart of
 * {@link canViewOwned}:
 *
 * - `all` — the view-private rung: no visibility filter;
 * - `public` — anonymous: `visibility = 'public'` only;
 * - `member` — a signed-in account: `public`, OR their own rows, OR
 *   `followers` rows whose owner they follow, OR `group` rows shared with a
 *   group they belong to (`groups`, present when the seam answers it).
 *
 * @since 0.1.0
 */
export type ReadScope =
  | { readonly kind: "all" }
  | { readonly kind: "public" }
  | {
      readonly kind: "member";
      readonly userId: string;
      readonly following: MemberSet;
      /**
       * The groups the account belongs to, for `./Filter`'s `isIn`;
       * absent when the seam has no `groups`, and then no `group` row lists
       * by membership.
       *
       * @since 0.2.0
       */
      readonly groups?: MemberSet;
    };

/** A signed-in account's member scope; `groups` only when the seam answers it, so its absence is the key's. */
const memberScope = (userId: string, seam: FollowerSeam<unknown, unknown>): ReadScope => {
  const following = seam.following(userId);
  if (seam.groups === undefined) return { kind: "member", userId, following };
  return { kind: "member", userId, following, groups: seam.groups(userId) };
};

/**
 * Resolve a viewer's {@link ReadScope}. The scope's kind is effect-auth's
 * `OwnedAccess.readScope`: `public` for an anonymous viewer, and
 * for one whose id is empty; `all` for the view-private
 * rung; `member` otherwise, carrying the follower seam's own `following` and
 * (when it answers them) `groups` sets.
 *
 * @since 0.1.0
 */
export const readScopeFor = (
  viewer: Viewer,
  policy: AccessPolicy,
  followers: FollowerSeam<unknown, unknown>,
): ReadScope => {
  const scope = readScopeDelegated(viewer, policy);
  return scope.kind === "member" ? memberScope(scope.userId, followers) : { kind: scope.kind };
};

/**
 * The facts {@link canViewOwned} reads off an owned row. `draft: false` for a leaf without the axis.
 *
 * @since 0.1.0
 */
export interface OwnedFacts {
  readonly ownerId: string;
  readonly visibility: Visibility;
  readonly draft: boolean;
  /**
   * A moderated row whose state is not exactly `approved`;
   * `false` for a leaf without the axis.
   */
  readonly unapproved: boolean;
  /**
   * The group a `group` row is shared with; absent, the row
   * names no group and reads as `private`.
   *
   * @since 0.2.0
   */
  readonly groupId?: string;
}

/**
 * The owned-material read predicate — the single interpretation of the
 * three-state visibility axis plus the orthogonal `draft` axis:
 *
 * | visibility  | who may view                                                   |
 * | ----------- | -------------------------------------------------------------- |
 * | `public`    | everyone, anonymous included                                   |
 * | `followers` | the owner; the owner's followers; the view-private rung        |
 * | `group`     | the owner; the members of the row's group; the view-private rung |
 * | `private`   | the owner; the view-private rung                               |
 *
 * `draft: true` narrows whatever `visibility` allows down to the owner and
 * the rung — a `public` draft is exactly as hidden as a `private` one — and
 * so does `unapproved: true` on a moderated leaf (a `pending` or `rejected`
 * row reads only to its author and the rung). Fails with the follower or
 * member seam's `E`; callers turn `false` into {@link NodeNotFound}.
 *
 * `defineSubtype`'s `get` / `getMany` and `./Edges`' `canViewEndpoint`
 * apply the same predicate to the row they read. There, an owner column
 * holding no string (a `NULL`, an absent key) reads as no owner: no viewer
 * is its owner and the follower seam is never asked, so the row shows only
 * when `public`, not a draft and not unapproved, or to the rung, as {@link ownedListFilter}
 * lists it (`SEC-AUTH-ENUM-001`).
 *
 * The decision is effect-auth's `OwnedAccess.canView`. As there
 *, an empty `ownerId` names nobody, and a viewer whose id
 * is empty reads as anonymous.
 *
 * @since 0.1.0
 */
export const canViewOwned = <E, R>(
  viewer: Viewer,
  policy: AccessPolicy,
  followers: FollowerSeam<E, R>,
  row: OwnedFacts,
): Effect.Effect<boolean, E, R> =>
  canViewOwnedRow(viewer, policy, followers, {
    ...row,
    ownerId: Option.liftPredicate(row.ownerId, Str.isNonEmpty),
    groupId: Option.fromUndefinedOr(row.groupId),
  });

// ── Leaf access and the list filters ──────────────────────────────────

/**
 * The gate selector, mirroring the registry's `referenceData` ⊕ `owned`
 * flags: an `owned` leaf names the VIEW columns its read paths consult,
 * `draftColumn` only when the leaf actually writes the flag, and
 * `moderationColumn` only when it is a moderated family (`./Moderation`)
 * whose unapproved rows its readers must not see. A `reference`
 * leaf names `followersOfColumn` only when its rows may be `followers`-visible
 *.
 *
 * @since 0.1.0
 */
export type LeafAccess =
  | {
      readonly kind: "reference";
      /**
       * The view column that plays the owner's part for a `followers` row:
       * it holds the id of the account whose followers may read the row
       * (`PUB-009`). The column is the application's, and holds whatever id
       * its follower seam takes; no id brand is implied. Only the followers
       * check reads it: the account it names and that account's followers
       * read its `followers` rows, but it gets no other owner rights (a
       * `private` row stays the view-private rung's alone), and a value that
       * is not a string names nobody. Absent, or naming a column the view
       * lacks, a `followers` row is hidden below the view-private rung.
       *
       * @since 0.1.0
       */
      readonly followersOfColumn?: string;
      /**
       * The view column naming the group a `group` row is shared with
       *: the members of that group, as the audience seam's
       * `isMember` answers, read the row. Absent, naming a column the view
       * lacks, or holding a value that is not a string, a `group` row is
       * hidden below the view-private rung.
       *
       * @since 0.2.0
       */
      readonly groupColumn?: string;
    }
  | {
      readonly kind: "owned";
      readonly ownerColumn: string;
      readonly visibilityColumn: string;
      readonly draftColumn: Option.Option<string>;
      /**
       * The moderation state column (`ModerationState`). Declared, a row
       * whose state is not exactly `approved` reads only to its owner and
       * the view-private rung, as a draft does; absent, the leaf's reads
       * ignore moderation and the rule is the application's (`PUB-005`).
       * Owned leaves only: a reference leaf has no such axis.
       *
       * @since 0.1.0
       */
      readonly moderationColumn: Option.Option<string>;
      /**
       * The view column naming the group a `group` row is shared with
       *. Declared, the members of that group read the row when
       * it is not a draft and approved; a value that is not a string (the
       * group was deleted and the column cleared) names no group, so the row
       * reads as `private`. A declared column the view lacks fails closed
       * like the others: the leaf reads no row. Absent, a `group` row reads
       * as `private`.
       *
       * @since 0.2.0
       */
      readonly groupColumn?: string;
    };

/**
 * The owned-leaf access declaration with the conventional factory-built column names.
 *
 * @since 0.1.0
 */
export const ownedAccess = (
  options: {
    readonly draft?: boolean;
    readonly moderation?: boolean;
    /** Declare the `groupId` group column. */
    readonly group?: boolean;
  } = {},
): Extract<LeafAccess, { kind: "owned" }> => {
  const access: Extract<LeafAccess, { kind: "owned" }> = {
    kind: "owned",
    ownerColumn: "ownerId",
    visibilityColumn: "visibility",
    draftColumn: options.draft === true ? Option.some("draft") : Option.none(),
    moderationColumn: options.moderation === true ? Option.some("moderationState") : Option.none(),
  };
  if (options.group !== true) return access;
  return { ...access, groupColumn: "groupId" };
};

/**
 * The owned-leaf LIST filter — {@link ReadScope} rendered over the leaf's
 * declared view columns. When the leaf carries a draft column, every
 * non-owner arm additionally requires `draft = false`, and when it carries a
 * moderation column, `moderation = 'approved'`; a `group` row lists for the
 * members of the group its declared `groupColumn` names; the owner's own arm never
 * does, so a member lists their own drafts and unapproved rows. Columns the view lacks
 * fail closed.
 *
 * @since 0.1.0
 */
export const ownedListFilter = (
  access: Extract<LeafAccess, { kind: "owned" }>,
  viewColumns: HashSet.HashSet<string>,
  scope: ReadScope,
): ListFilter => {
  if (!declaresColumns(access, viewColumns)) return never;
  const published = (filter: ListFilter): ListFilter =>
    and(
      filter,
      ...Option.toArray(Option.map(access.draftColumn, (draft) => eq(draft, false))),
      ...Option.toArray(
        Option.map(access.moderationColumn, (moderation) => eq(moderation, "approved")),
      ),
    );
  return Match.value(scope).pipe(
    Match.discriminatorsExhaustive("kind")({
      all: (): ListFilter => always,
      public: () => published(eq(access.visibilityColumn, "public")),
      member: (member) =>
        or(
          published(eq(access.visibilityColumn, "public")),
          eq(access.ownerColumn, member.userId),
          published(
            and(
              eq(access.visibilityColumn, "followers"),
              isIn(access.ownerColumn, member.following),
            ),
          ),
          published(
            groupArm(
              access.visibilityColumn,
              Option.fromUndefinedOr(access.groupColumn),
              Option.fromUndefinedOr(member.groups),
            ),
          ),
        ),
    }),
  );
};

/**
 * The soft-delete arm of every list: tombstones only when the caller asked
 * AND holds the view-deleted rung — asking without the rung changes nothing.
 *
 * @since 0.1.0
 */
export const softDeleteFilter = (
  viewer: Viewer,
  policy: AccessPolicy,
  includeDeleted: boolean,
): ListFilter =>
  includeDeleted && Option.exists(knownViewer(viewer), policy.canViewDeleted)
    ? always
    : ne("action", "delete");

/**
 * The reference-leaf privacy arm (`PUB-009`): `visibility = 'public'` unless
 * the viewer holds the view-private rung, or the view has no visibility
 * column (an Entity leaf rides no such axis). Given a followers arm (the
 * leaf's `access`, declaring `followersOfColumn` over a view that carries
 * it, and the follower seam), a signed-in viewer also lists the `followers`
 * rows whose column names them or an account they have an approved follow of:
 * `visibility = 'followers' AND (<followersOfColumn> = <viewer> OR
 * <followersOfColumn> IN (<following>))`. A pending request is absent from
 * `<following>` and opens nothing. Without one (the default,
 * `Option.none()`), a `followers` row is the view-private rung's alone.
 * Pass `Option.some({ access, followers })` whenever the leaf declares
 * `followersOfColumn`: `defineSubtype`'s `get` / `getMany` read the
 * declared column, so the three-argument form agrees with them only for a
 * leaf without it (for one with it, `get` serves `followers` rows this
 * hides).
 *
 * @since 0.1.0
 */
export const referencePrivacyFilter = (
  viewer: Viewer,
  policy: AccessPolicy,
  viewColumns: HashSet.HashSet<string>,
  followersArm: Option.Option<{
    readonly access: Extract<LeafAccess, { kind: "reference" }>;
    readonly followers: FollowerSeam<unknown, unknown>;
  }> = Option.none(),
): ListFilter =>
  Option.match(followersArm, {
    onNone: () => referenceListFilter({}, viewColumns, publicOrAll(viewer, policy)),
    onSome: (arm) =>
      referenceListFilter(arm.access, viewColumns, readScopeFor(viewer, policy, arm.followers)),
  });

/** A read scope without the follower set: a member reads as the anonymous do. */
const publicOrAll = (viewer: Viewer, policy: AccessPolicy): ReadScope =>
  readScopeDelegated(viewer, policy).kind === "all" ? { kind: "all" } : { kind: "public" };

// ── The write gates ───────────────────────────────────────────────────

const signedIn = (viewer: Viewer): Effect.Effect<ViewerAccount, Unauthorized> =>
  Effect.fromOption(
    viewer,
    () => new Unauthorized({ message: "This operation needs a signed-in viewer." }),
  );

const atRung = (
  viewer: Viewer,
  admits: (account: ViewerAccount) => boolean,
): Effect.Effect<ViewerAccount, Unauthorized | Forbidden> =>
  Effect.filterOrFail(
    signedIn(viewer),
    admits,
    () => new Forbidden({ message: "The viewer's role is below the rung this write needs." }),
  );

/**
 * The gate for a CREATE: reference data → the corpus-write rung; owned → any signed-in account.
 *
 * @since 0.1.0
 */
export const requireCreator = (
  access: LeafAccess,
  viewer: Viewer,
  policy: AccessPolicy,
): Effect.Effect<ViewerAccount, Unauthorized | Forbidden> =>
  access.kind === "reference" ? atRung(viewer, policy.canWriteCorpus) : signedIn(viewer);

/**
 * The gate for a write to an EXISTING row: reference data → the corpus-write
 * rung; owned material → the row's owner or the moderate rung. A missing
 * owner on an owned leaf is {@link NodeNotFound}, never an open gate.
 *
 * On an owned leaf it never reads the row's visibility, draft or delete state:
 * a signed-in caller who is neither the owner nor at the moderate rung gets
 * {@link Forbidden} for any row with an owner record,
 * hidden or not, so the gate deliberately confirms existence (an
 * exception to `SEC-AUTH-ENUM-001`; docs/SECURITY.md → "Existence disclosure by the
 * write gates"). An anonymous caller gets `Unauthorized` for every id.
 *
 * On a reference leaf this is the rung check alone: it reads no row, so it
 * answers `Unauthorized` / `Forbidden` alike for every id. `defineSubtype`
 * follows it with the read rung the row demands: a row its `get`
 * hides from the caller fails {@link NodeNotFound}, as `get` does
 * (`PUB-009`, `SEC-AUTH-ENUM-001`). A caller using this gate directly on a
 * reference row must apply that check too.
 *
 * @since 0.1.0
 */
export const requireWriter = <E, R>(
  access: LeafAccess,
  viewer: Viewer,
  policy: AccessPolicy,
  row: { readonly type: string; readonly id: string },
  ownerOf: Effect.Effect<Option.Option<string>, E, R>,
): Effect.Effect<ViewerAccount, Unauthorized | Forbidden | NodeNotFound | E, R> =>
  access.kind === "reference"
    ? atRung(viewer, policy.canWriteCorpus)
    : Effect.gen(function* () {
        const account = yield* signedIn(viewer);
        const owner = yield* ownerOf;
        if (Option.isNone(owner)) return yield* new NodeNotFound(row);
        if (account.id === owner.value || policy.canModerate(account)) return account;
        return yield* new Forbidden({
          message: "Only the owner or a moderator may write this node.",
        });
      });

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

/**
 * One list page. Unless the request sets `total: false`, `total` is the
 * unpaged number of rows matching the filter. With `total: false`, `more`
 * reports whether a row exists past the page instead.
 *
 * @since 0.1.0
 */
export interface Page<A> {
  readonly rows: ReadonlyArray<A>;
  readonly total?: number;
  readonly more?: boolean;
}

const emptyPage = <A>(request: { readonly total?: boolean }): Page<A> =>
  request.total === false ? { rows: [], more: false } : { rows: [], total: 0 };

/**
 * The hard cap on a page (`SEC-INPUT-003`): no request drives an unbounded `LIMIT`.
 *
 * @since 0.1.0
 */
export const MAX_PAGE_LIMIT = 1000;

interface PageWindow {
  readonly limit: number;
  readonly offset: number;
  readonly total?: boolean;
}

/**
 * SEC-INPUT-003: a page window clamped to [1, MAX_PAGE_LIMIT] and offset >= 0; a non-finite limit reads as MAX_PAGE_LIMIT, a non-finite offset as 0. Forwards `total: false` so the store reports `more` instead of `total`.
 *
 * @since 0.4.0
 */
export const pageWindow = (request: PageWindow): PageWindow => {
  const query = {
    limit: Number.isFinite(request.limit)
      ? Math.max(1, Math.min(Math.trunc(request.limit), MAX_PAGE_LIMIT))
      : MAX_PAGE_LIMIT,
    offset: Number.isFinite(request.offset) ? Math.max(0, Math.trunc(request.offset)) : 0,
  } satisfies PageWindow;
  if (request.total === false) {
    Object.assign(query, { total: false });
  }
  return query;
};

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
 * One publication fact, as a {@link PublicationStore} records it: the
 * version made live (none for an unpublish), the instant it takes effect
 * (now, or a future one: a schedule), who recorded it and when. Facts are
 * appended, never rewritten, so a node's publication history is data
 * beside its version chain (`VERSION-CHAIN-001/002` are untouched).
 *
 * @since 0.1.0
 */
export interface PublicationFact {
  readonly id: string;
  /** The version made live, or none for an unpublish. */
  readonly version: Option.Option<bigint>;
  /** When the fact takes effect; a future instant schedules it. */
  readonly at: Date;
  readonly actorId: Option.Option<string>;
  readonly recordedAt: Date;
}

/**
 * The append-only publication log an application supplies (docs/seams.md).
 * The **effective** fact is the most recently recorded one whose `at` has
 * arrived: a later record supersedes an earlier schedule, and a schedule
 * takes effect at its stamp with no write (the read-time gate,
 * `isPublishedAt`). Applies no policy and fails only with its `E`.
 *
 * @since 0.1.0
 */
export interface PublicationStore<E, R> {
  /** Append one fact. */
  readonly record: (fact: PublicationFact) => Effect.Effect<void, E, R>;
  /** The node's effective fact at the store's clock (`now()`), or none. */
  readonly effective: (id: string) => Effect.Effect<Option.Option<PublicationFact>, E, R>;
  /** The node's facts, oldest first, at most `limit` of them. */
  readonly facts: (
    id: string,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<PublicationFact>, E, R>;
  /**
   * The pending scheduled publication of each of `ids`, in one read, at the
   * store's clock (`now()`): the node's most recently recorded fact that
   * names a version and whose `at` is still ahead, unless a later-recorded
   * fact overtakes it (one whose `at` is no later than its own, which is
   * effective by then, so the schedule never takes effect). A node with none
   * is absent. Applies no policy.
   */
  readonly scheduled: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<PublicationFact>, E, R>;
}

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

// ── The lifecycle hook seam ───────────────────────────────────────────

/**
 * A before hook's refusal: the write it was shown does not happen, and the
 * caller's transaction rolls back with it. `reason` is the hook's own,
 * for the wire's 422 (or whatever the application maps it to).
 *
 * @since 0.1.0
 */
export class WriteRejected extends Schema.TaggedError<
  WriteRejected,
  { readonly brand: unique symbol }
>()("WriteRejected", {
  type: Schema.String,
  id: Schema.String,
  action: Schema.String,
  reason: Schema.String,
}) {}

/**
 * What a {@link BeforeWriteHook} is shown: the chain's {@link ChainAppendEvent}
 * (the action, the node, the head the write extends, the patch), plus the
 * leaf's type and the request's viewer.
 *
 * @since 0.1.0
 */
export interface BeforeWriteEvent extends ChainAppendEvent {
  readonly type: string;
  readonly viewer: Viewer;
}

/**
 * A hook that runs inside the write, after its gate and its head read and
 * before the version is appended, in the caller's transaction. It returns
 * the patch the write applies (the event's, or a transformed one: a derived
 * slug, a normalised field), or fails the write, appending nothing, with
 * {@link WriteRejected} or the store's `E` (an outbox insert that failed). A
 * side effect that must not be lost belongs here, as a row the same
 * transaction writes (an outbox), never in an {@link AfterWriteHook}.
 *
 * @since 0.1.0
 */
export interface BeforeWriteHook<E, R> {
  /** Names the hook in its span and in a logged failure. */
  readonly name: string;
  readonly run: (event: BeforeWriteEvent) => Effect.Effect<ChainPatch, WriteRejected | E, R>;
  /**
   * The hook's locale-level pass on a localised leaf: shown the
   * same event, it returns the {@link LocalePatch} the write applies (the
   * event's `locales`, or a transformed one), or fails the write as `run`
   * does. **Fails closed:** a write carrying a locale patch through a hook
   * that declares no `locales` is refused with {@link WriteRejected}, so a
   * hook that validates or rewrites a column can never be bypassed by
   * writing it per locale. A hook with nothing to do per locale passes the
   * event's patch through (`(event) => Effect.succeed(event.locales ?? {})`).
   */
  readonly locales?: (event: BeforeWriteEvent) => Effect.Effect<LocalePatch, WriteRejected | E, R>;
}

/**
 * What an {@link AfterWriteHook} is shown, once the write has committed:
 * the leaf's type, the action, the version entry the write landed at, and
 * the resource as its writer now reads it (none for a `delete`, or when the
 * write hid the row from its own writer or the re-read failed).
 *
 * @since 0.1.0
 */
export interface AfterWriteEvent<Resource> {
  readonly type: string;
  readonly action: WriteAction;
  /**
   * The version the write landed at; for a `publish` or `unpublish`, which
   * append no version, the node's head, so the resource cache's
   * compare-on-set orders it after the writes before it. The
   * version a `publish` made live is the fact's.
   */
  readonly write: ChainWrite;
  readonly resource: Option.Option<Resource>;
  /** The fact a `publish` / `unpublish` recorded; none for a chain write. */
  readonly publication: Option.Option<PublicationFact>;
}

/**
 * A hook that runs after the write's transaction has committed
 * ({@link subtypeHandlers}, which owns the boundary). It never fails the
 * write: its failure, a defect included, goes to the hooks'
 * {@link LifecycleHooks.afterFailure} policy, and the next hook still runs
 * under `"log"`. It runs uninterruptibly, so a committed write always
 * reaches it; a delivery that must survive a crash is an outbox row
 * written by a {@link BeforeWriteHook} instead.
 *
 * @since 0.1.0
 */
export interface AfterWriteHook<Resource, E, R> {
  /** Names the hook in its span and in a logged failure. */
  readonly name: string;
  readonly run: (event: AfterWriteEvent<Resource>) => Effect.Effect<void, E, R>;
}

/**
 * A leaf's write side effects, composed per leaf type by the application:
 * provide them from a `Context` service (a `Layer`) through
 * {@link SubtypeDefinition.hooks}. The hooks run in array order, so their
 * order is deterministic and is the application's to choose; the default is
 * none ({@link noHooks}).
 *
 * Events fire on explicit writes only: `create`, `update`, `restore`,
 * `delete` (not an already tombstoned node's, which writes nothing) and
 * `restoreVersion`. A scheduled version whose `publishedAt` stamp arrives
 * later writes nothing and emits nothing; an application that needs a side
 * effect when scheduled content goes live drives a sweep from its cron with
 * `./Publication`'s `duePublications`.
 *
 * @since 0.1.0
 */
export interface LifecycleHooks<Resource, E, R> {
  readonly before: ReadonlyArray<BeforeWriteHook<E, R>>;
  readonly after: ReadonlyArray<AfterWriteHook<Resource, E, R>>;
  /**
   * What an after hook's failure becomes: `"log"` (the default) logs its
   * cause at error level and goes on; `"defect"` dies with it, so the
   * handler fails with a defect although the write committed.
   */
  readonly afterFailure?: "log" | "defect";
}

/**
 * No hooks: the default for a leaf that declares none.
 *
 * @since 0.1.0
 */
export const noHooks = <Resource = never, E = never, R = never>(): LifecycleHooks<
  Resource,
  E,
  R
> => ({ before: [], after: [] });

/**
 * Concatenate hook sets in order: `a`'s before hooks run before `b`'s, and
 * likewise after. The first set's `afterFailure` that is given wins.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import { composeHooks, noHooks, type BeforeWriteHook } from "@thomasfosterau/pulpit/Subtype";
 *
 * const audit: BeforeWriteHook<never, never> = {
 *   name: "audit",
 *   run: (event) => Effect.succeed(event.patch),
 * };
 * const hooks = composeHooks({ before: [audit], after: [] }, noHooks());
 * strictEqual(hooks.before[0]?.name, "audit");
 * ```
 *
 * @since 0.1.0
 */
export const composeHooks = <Resource, E, R>(
  ...sets: ReadonlyArray<LifecycleHooks<Resource, E, R>>
): LifecycleHooks<Resource, E, R> => {
  const composed: LifecycleHooks<Resource, E, R> = {
    before: Arr.flatMap(sets, (set) => set.before),
    after: Arr.flatMap(sets, (set) => set.after),
  };
  return Option.match(
    Arr.findFirst(sets, (set) => Option.fromUndefinedOr(set.afterFailure)),
    {
      onNone: () => composed,
      onSome: (afterFailure) => ({ ...composed, afterFailure }),
    },
  );
};

/** Run the before hooks in order, each shown the patch the previous one returned. */
const runBefore = <E, R>(
  hooks: ReadonlyArray<BeforeWriteHook<E, R>>,
  event: BeforeWriteEvent,
): Effect.Effect<ChainPatch, WriteRejected | E, R> =>
  Effect.reduce(
    hooks,
    () => event.patch,
    (patch, hook) =>
      hook.run({ ...event, patch }).pipe(Effect.withSpan(`${event.type}.before.${hook.name}`)),
  );

/**
 * Run the before hooks' locale passes in order, each shown the previous
 * one's locale patch. A hook with no `locales` pass refuses a write that
 * carries any locale change (fail closed) and passes `{}` on.
 */
const runBeforeLocales = <E, R>(
  hooks: ReadonlyArray<BeforeWriteHook<E, R>>,
  event: BeforeWriteEvent,
): Effect.Effect<LocalePatch, WriteRejected | E, R> =>
  Effect.reduce(
    hooks,
    (): LocalePatch => event.locales ?? {},
    (locales, hook) =>
      hook.locales === undefined
        ? Arr.isReadonlyArrayNonEmpty(writtenKeys(locales))
          ? Effect.fail(
              new WriteRejected({
                type: event.type,
                id: event.id,
                action: event.action,
                reason: `before hook '${hook.name}' does not handle a locale patch`,
              }),
            )
          : Effect.succeed(locales)
        : hook
            .locales({ ...event, locales })
            .pipe(Effect.withSpan(`${event.type}.before.${hook.name}.locales`)),
  );

const handleAfterFailure = (
  policy: Option.Option<"log" | "defect">,
  name: string,
  cause: Cause.Cause<unknown>,
) =>
  Option.exists(policy, (value) => value === "defect")
    ? Effect.die(Cause.squash(cause))
    : Effect.logError(`${name} failed`, cause);

/** Run the after hooks in order, each failure handed to the policy, never to the write. */
const runAfter = <Resource, E, R>(
  hooks: LifecycleHooks<Resource, E, R>,
  event: AfterWriteEvent<Resource>,
): Effect.Effect<void, never, R> =>
  Effect.forEach(
    hooks.after,
    (hook) =>
      hook.run(event).pipe(
        Effect.withSpan(`${event.type}.after.${hook.name}`),
        Effect.catchCause((cause) =>
          handleAfterFailure(
            Option.fromUndefinedOr(hooks.afterFailure),
            `${event.type}.after.${hook.name}`,
            cause,
          ),
        ),
      ),
    { concurrency: 1, discard: true },
  );

// ── The factory ───────────────────────────────────────────────────────

/**
 * A key's column when it is an object with a string `column`, else `""`.
 * Typed as the request types it, but read as a caller may really send it.
 */
const columnOf = (key: ListOrder | ReadonlyArray<ListOrder>): string =>
  P.isObject(key) && P.isString(key.column) ? key.column : "";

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
    P.isObject(key) &&
    P.isString(key.column) &&
    isSortable(key.column) &&
    (key.direction === "asc" || key.direction === "desc");
  // A boolean, not a guard: narrowing a typed array to `Array<unknown>` would lose its keys' type.
  const isList = (value: ReadonlyArray<ListOrder>): boolean => Arr.isArray(value);
  if (!isList(keys)) return Effect.fail(new InvalidListOrder({ type, column: columnOf(keys) }));
  return Option.match(
    Arr.findFirst(keys, (key) => !isKey(key)),
    {
      onNone: () =>
        Effect.succeed(
          Arr.map(
            Arr.dedupeWith(keys, (self, that) => self.column === that.column),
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
  const undeclared = Arr.findFirst(sortable, (column) => !HashSet.has(columns, column));
  if (Option.isSome(undeclared)) {
    throw new SubtypeDeclarationError({
      message: `${type}: sortable names '${undeclared.value}', which is not a column of the view`,
    });
  }
  return (column) => Arr.contains(sortable, column);
};

/**
 * A leaf's own read rule: the filter its rows must also match for `viewer`.
 * `includeDeleted` is whether this read shows them deleted rows.
 * See {@link SubtypeDefinition.readable}.
 *
 * @since 0.5.0
 */
export type ReadableRule = (
  viewer: Viewer,
  request: { readonly includeDeleted: boolean },
) => ListFilter;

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
  /** The follower seam; {@link nobodyFollows} when the runtime provides none. */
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
   * {@link subtypeHandlers} once its transaction has committed. Omitted, the
   * leaf has none ({@link noHooks}), and a write reads nothing extra.
   */
  readonly hooks?: Effect.Effect<LifecycleHooks<Resource, E, R>, never, R>;
  /**
   * The leaf's searchable projection ({@link defineSearchProjection}), the
   * same declaration the application's search-view generator reads. Each
   * field and the language column must be a column of the view, or
   * {@link defineSubtype} throws {@link SubtypeDeclarationError}. Omitted,
   * the leaf is not searched.
   */
  readonly search?: SearchProjection;
  /**
   * The leaf's locale level ({@link defineLocaleLevel}): which of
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
   * them; {@link subtypeHandlers} runs their after hooks.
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
   * that must gate like a write.
   */
  readonly authorize: (id: string) => Effect.Effect<ViewerAccount, Gate | NodeNotFound | E, R>;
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
   * ({@link localePreferences}). A leaf without a locale level lists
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
  /** What every list's scope is read from ({@link searchScopeFilter}). */
  const scoped = {
    access,
    columns: leaves.columns,
    policy,
    followers,
    ...(definition.readable !== undefined && { readable: definition.readable }),
  };
  const hooks = definition.hooks ?? Effect.succeed(noHooks<Resource, E, R>());
  const editorial = Option.fromUndefinedOr(definition.editorial);
  // The history reads run no hook, so they read through a chain bound without one.
  const history = defineVersionChain(type, definition.chain);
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
  const chain = defineVersionChain<E | WriteRejected, R>(
    type,
    definition.chain,
    definition.hooks === undefined && Option.isNone(editorial)
      ? {}
      : {
          beforeAppend: (event) =>
            Effect.flatMap(
              Effect.flatMap(hooks, ({ before }) =>
                Arr.isReadonlyArrayNonEmpty(before)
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
                  Arr.isReadonlyArrayNonEmpty(before)
                    ? Effect.flatMap(knownViewerOf(definition.viewer), (viewer) =>
                        runBeforeLocales(before, { ...event, type, viewer }),
                      )
                    : Effect.succeed(event.locales ?? {}),
                ),
        },
  );

  // The view's column set is fixed at bind time, so the owned leaf's
  // declared-column check is answered once, not per row.
  const ownedColumnsDeclared = access.kind === "owned" && declaresColumns(access, leaves.columns);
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
  if (Option.isSome(editorial)) {
    const missing = Arr.findFirst(
      EDITORIAL_COLUMNS,
      (column) => !HashSet.has(leaves.columns, column),
    );
    if (Option.isSome(missing)) {
      throw new SubtypeDeclarationError({
        message: `${type}: editorial column '${missing.value}' is not a column of the view`,
      });
    }
    const translated = Option.flatMap(localeLevel, (level) =>
      Arr.findFirst(EDITORIAL_COLUMNS, (column) => Arr.contains(level.columns, column)),
    );
    if (Option.isSome(translated)) {
      throw new SubtypeDeclarationError({
        message: `${type}: editorial column '${translated.value}' must be shared, not translated`,
      });
    }
  }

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
    return ownedColumnsDeclared
      ? canViewOwnedRow(viewer, policy, audience, ownedFacts(access, row))
      : Effect.succeed(false);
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
    if (isAlways(rule) || !Arr.isReadonlyArrayNonEmpty(rows)) return rows;
    const ids = Arr.dedupe(Arr.map(rows, (row) => row.id));
    const pages = yield* Effect.forEach(
      Arr.chunksOf(ids, Math.min(MAX_SET_VALUES, MAX_PAGE_LIMIT)),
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
    const found = HashSet.fromIterable(Arr.flatMap(pages, (page) => page.rows));
    return Arr.filter(rows, (row) => HashSet.has(found, row.id));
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
    const shown = Arr.head(yield* visibleRows(viewer, Option.toArray(row), audience));
    return Option.isSome(shown) ? shown.value : yield* new NodeNotFound({ type, id });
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

  /**
   * The gate for a write or history read to an existing row. On a reference
   * leaf, the corpus-write rung and then the read rung the row demands: a
   * corpus writer who can't `get` the row learns `NodeNotFound`, exactly as
   * from `get`, before any content is read or written (`PUB-009`). The rung check runs first and reads no row, so a caller below
   * it gets `Unauthorized` / `Forbidden` for every id alike. An owned leaf's
   * gate is unchanged.
   */
  const writer = (viewer: Viewer, id: string) =>
    Effect.tap(requireWriter(access, viewer, policy, { type, id }, leaves.ownerOf(id)), () =>
      access.kind === "reference" ? Effect.asVoid(visibleRow(viewer, id)) : Effect.void,
    );

  /** {@link writer} for a write to an existing node: the gate, then the leaf's lock on it. */
  const lockedWriter = (viewer: Viewer, id: string) =>
    Effect.tap(writer(viewer, id), () => definition.lock?.(id) ?? Effect.void);

  /** Hands the version a write appended to the leaf's `appended` seam. */
  const recorded = ({ id, version }: ChainWrite, action: WriteAction) =>
    definition.appended?.({ id, version, action }) ?? Effect.void;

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
      where: searchScopeFilter(scoped, viewer, {
        includeDeleted: request.includeDeleted,
        where: among,
      }),
      ...pageWindow(request),
    };
    return yield* distinctFor(viewer, query);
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
    const wanted = Arr.dedupe(locales);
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
    const found = Arr.findFirst(wanted, (tag) =>
      Arr.findFirst(readable, (row) => row[LOCALE_COLUMN] === tag).pipe(
        Option.map((row): LocalisedResource<Resource> => ({
          locale: tag,
          resource: toResource(row, viewer),
        })),
      ),
    );
    if (Option.isNone(found)) return yield* new NodeNotFound({ type, id });
    return found.value;
  });

  /** The rows a viewer reads for these heads: the heads they read, and one live read for the rest. */
  const chosenRows = (viewer: Viewer, heads: ReadonlyArray<Row>) =>
    Option.match(publication, {
      onNone: () => Effect.succeed(heads),
      onSome: ({ live }) => {
        const own = Arr.filter(heads, (head) => readsHeadOf(viewer, head));
        const others = Arr.filter(heads, (head) => !readsHeadOf(viewer, head));
        return Arr.isReadonlyArrayNonEmpty(others)
          ? Effect.map(
              live.getMany(Arr.map(others, (head) => head.id)),
              (lives): ReadonlyArray<Row> => [...own, ...lives],
            )
          : Effect.succeed(own);
      },
    });

  const getMany = Effect.fn(`${type}.getMany`)(function* (ids: ReadonlyArray<string>) {
    if (!Arr.isReadonlyArrayNonEmpty(ids)) return HashMap.empty<string, Resource>();
    const viewer = yield* knownViewerOf(definition.viewer);
    const rows = yield* chosenRows(viewer, yield* leaves.getMany(Arr.dedupe(ids)));
    const audience = memoizedFollowers(followers);
    const shown = yield* visibleRows(viewer, rows, audience);
    return HashMap.fromIterable(
      Arr.map(shown, (row) => [row.id, toResource(row, viewer)] as const),
    );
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

  const getManyLocalised = Effect.fn(`${type}.getManyLocalised`)(function* (
    ids: ReadonlyArray<string>,
    locales: ReadonlyArray<string>,
  ) {
    const unique = Arr.dedupe(ids);
    const wanted = Arr.dedupe(locales);
    if (
      !Arr.isReadonlyArrayNonEmpty(unique) ||
      !Arr.isReadonlyArrayNonEmpty(wanted) ||
      Option.isNone(localeLevel)
    ) {
      return HashMap.empty<string, LocalisedResource<Resource>>();
    }
    const viewer = yield* knownViewerOf(definition.viewer);
    const previewIds = yield* Effect.filter(unique, (id) => previewing(id));
    const audience = memoizedFollowers(followers);
    const query: LocalisedListQuery = {
      where: and(anyOf("id", unique), or(anyOf("id", previewIds), ownRule(viewer))),
      orderBy: [],
      limit: Math.min(unique.length, MAX_PAGE_LIMIT),
      offset: 0,
      total: false,
      locales: wanted,
    };
    const page = yield* readLocalised(viewer, query, or(ownHeads(viewer), anyOf("id", previewIds)));
    const shown = yield* Effect.filter(page.rows, (row) =>
      Arr.contains(previewIds, row.id)
        ? Effect.succeed(row.action !== "delete")
        : visible(viewer, row, audience),
    );
    const found = Arr.filterMap(shown, (row) => {
      const tag = row[LOCALE_COLUMN];
      return P.isString(tag) && Arr.contains(wanted, tag)
        ? Result.succeed([row.id, { locale: tag, resource: toResource(row, viewer) }] as const)
        : Result.failVoid;
    });
    return HashMap.fromIterable(found);
  });

  const list = Effect.fn(`${type}.list`)(function* (request: ListRequest) {
    const orderBy = yield* checkedOrder(type, isSortable, request.orderBy ?? []);
    const viewer = yield* knownViewerOf(definition.viewer);
    const where = searchScopeFilter(scoped, viewer, request);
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
    return { ...page, rows: Arr.map(page.rows, (row) => toResource(row, viewer)) };
  });

  const listLocalised = Effect.fn(`${type}.listLocalised`)(function* (
    request: ListRequest & { readonly locales: ReadonlyArray<string> },
  ) {
    const orderBy = yield* checkedOrder(type, isSortable, request.orderBy ?? []);
    if (Option.isNone(localeLevel)) return emptyPage<LocalisedResource<Resource>>(request);
    const viewer = yield* knownViewerOf(definition.viewer);
    const locales = Arr.dedupe(request.locales);
    const query: LocalisedListQuery = {
      // `list`'s own scope, narrowed to the requested locales' rows.
      where: and(searchScopeFilter(scoped, viewer, request), localeIn(locales)),
      orderBy,
      ...pageWindow(request),
      locales,
    };
    // The same head-or-live choice `list` makes.
    const page = yield* readLocalised(viewer, query, ownHeads(viewer));
    // A row without one of the requested tags is a store that broke the
    // contract: serve nothing for it rather than a locale nobody asked for.
    const rows = Arr.filterMap(page.rows, (row) => {
      const tag = row[LOCALE_COLUMN];
      return P.isString(tag) && locales.includes(tag)
        ? Result.succeed<LocalisedResource<Resource>>({
            locale: tag,
            resource: toResource(row, viewer),
          })
        : Result.failVoid;
    });
    return { ...page, rows };
  });

  /**
   * A history read (`READ-009`): the viewer's {@link writer} gate on `id`,
   * then `read`. `getVersion` and `compare` both run through it, so their
   * gate is one code path and `read` never runs for a caller it refuses.
   */
  const historyRead = <A, E2>(id: string, read: Effect.Effect<A, E2, R>) =>
    Effect.andThen(
      Effect.flatMap(knownViewerOf(definition.viewer), (viewer) => writer(viewer, id)),
      read,
    );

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
    const stamped = {
      id: change.id,
      version: change.version,
      action: change.action,
      timestamp: change.timestamp,
      createdAt: change.createdAt,
      updatedAt: change.timestamp,
      modifiedAt: change.modifiedAt,
    };
    const shared: Row = Option.isSome(publication)
      ? { ...change.state, ...current.value, ...stamped }
      : { ...current.value, ...change.state, ...stamped };
    const locales = change.locales ?? {};
    const rows: ReadonlyArray<Row> = R.isEmptyRecord(locales)
      ? [shared]
      : Arr.map(R.toEntries(locales), ([locale, state]): Row => ({
          ...shared,
          ...state,
          [LOCALE_COLUMN]: locale,
        }));
    const shown = yield* Effect.filter(rows, (row) => visible(Option.none(), row));
    return Option.some({
      current: toResource(current.value, Option.none()),
      changes: Arr.map(shown, (row) => ({
        resource: toResource(row, Option.none()),
        locale: Option.liftPredicate(row[LOCALE_COLUMN], P.isString),
      })),
    });
  });

  const authorize = Effect.fn(`${type}.authorize`)(function* (id: string) {
    return yield* writer(yield* knownViewerOf(definition.viewer), id);
  });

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
          if (!Arr.isReadonlyArrayNonEmpty(before)) return;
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

  const publicationOps = Option.map(publication, ({ facts }): PublicationOps<E, R> => ({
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
      if (!Arr.isReadonlyArrayNonEmpty(ids)) return HashMap.empty<string, PublicationFact>();
      const viewer = yield* knownViewerOf(definition.viewer);
      // The heads this viewer reads and may see: the rows whose draft state they are shown.
      const heads = Arr.filter(
        yield* leaves.getMany(Arr.dedupe(ids)),
        (head) => head.action !== "delete" && readsHeadOf(viewer, head),
      );
      const shown = yield* visibleRows(viewer, heads);
      if (!Arr.isReadonlyArrayNonEmpty(shown)) return HashMap.empty<string, PublicationFact>();
      const pending = yield* facts.scheduled(Arr.map(shown, (head) => head.id));
      return HashMap.fromIterable(Arr.map(pending, (fact) => [fact.id, fact] as const));
    }),
  }));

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

// ── Search ────────────────────────────────────────────────────────────

/**
 * A searchable field's rank weight, PostgreSQL's `setweight` labels from the
 * strongest (`A`) to the weakest (`D`).
 *
 * @since 0.1.0
 */
export type SearchWeight = "A" | "B" | "C" | "D";

/**
 * One indexed column of a {@link SearchProjection} and its weight.
 *
 * @since 0.1.0
 */
export interface SearchField {
  readonly column: string;
  readonly weight: SearchWeight;
}

/**
 * A leaf's searchable projection: which view columns its search
 * view indexes, at what weight, and the column naming each row's text
 * search configuration (its language), if any. Declared once, beside the
 * leaf's registry entry, so the application's search-view generator and
 * {@link defineSubtype} (`search`) read the same value. The ranking itself
 * (full text, trigram, vectors, their fusion) is the application's SQL.
 *
 * @since 0.1.0
 */
export interface SearchProjection {
  /** The indexed columns, each once, strongest first by convention. */
  readonly fields: ReadonlyArray<SearchField>;
  /** The view column holding each row's text search configuration, or none for one fixed configuration. */
  readonly languageColumn: Option.Option<string>;
}

const checkSearchProjection = (projection: SearchProjection, columns: HashSet.HashSet<string>) => {
  const named = [
    ...Arr.map(projection.fields, (field) => field.column),
    ...Option.toArray(projection.languageColumn),
  ];
  const undeclared = Arr.findFirst(named, (column) => !HashSet.has(columns, column));
  if (Option.isSome(undeclared)) {
    throw new SubtypeDeclarationError({
      message: `search names '${undeclared.value}', which is not a column of the view`,
    });
  }
};

/**
 * Declare a {@link SearchProjection}. Throws {@link SubtypeDeclarationError}
 * at import, as a registry violation is, for no field, a column named twice
 * or a weight outside `A`–`D`; {@link defineSubtype} checks the columns
 * against the view.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { defineSearchProjection } from "@thomasfosterau/pulpit/Subtype";
 *
 * const posts = defineSearchProjection({
 *   fields: [
 *     { column: "title", weight: "A" },
 *     { column: "excerpt", weight: "B" },
 *   ],
 *   languageColumn: "language",
 * });
 * strictEqual(posts.fields.length, 2);
 * ```
 *
 * @since 0.1.0
 */
export const defineSearchProjection = (declaration: {
  readonly fields: ReadonlyArray<SearchField>;
  readonly languageColumn?: string;
}): SearchProjection => {
  if (!Arr.isReadonlyArrayNonEmpty(declaration.fields)) {
    throw new SubtypeDeclarationError({ message: "search declares no field" });
  }
  const repeated = Arr.findFirst(declaration.fields, (field, index) =>
    declaration.fields.slice(0, index).some((earlier) => earlier.column === field.column),
  );
  if (Option.isSome(repeated)) {
    throw new SubtypeDeclarationError({
      message: `search names '${repeated.value.column}' twice`,
    });
  }
  const unweighted = Arr.findFirst(
    declaration.fields,
    (field) => !Arr.contains(["A", "B", "C", "D"], field.weight),
  );
  if (Option.isSome(unweighted)) {
    throw new SubtypeDeclarationError({
      message: `search weighs '${unweighted.value.column}' outside A–D`,
    });
  }
  return {
    fields: declaration.fields,
    languageColumn: Option.fromNullishOr(declaration.languageColumn),
  };
};

/**
 * The leaf's own read rule for a viewer, or `always` for a leaf without one.
 * Deleted rows are the view-deleted rung's alone, whatever was asked.
 */
const readableFilter = (
  rule: Option.Option<ReadableRule>,
  policy: AccessPolicy,
  viewer: Viewer,
  includeDeleted: boolean,
): ListFilter =>
  Option.match(rule, {
    onNone: () => always,
    onSome: (admits) =>
      admits(viewer, {
        includeDeleted: includeDeleted && Option.exists(knownViewer(viewer), policy.canViewDeleted),
      }),
  });

/**
 * The read scope a search over one leaf must apply to its hits: exactly the
 * filter {@link defineSubtype}'s `list` reads under (`list` calls this), the
 * soft-delete arm, the access kind's privacy arm (owned visibility and draft
 * through {@link ownedListFilter}; the reference privacy arm with its
 * followers, `PUB-009`), the leaf's own `readable` rule when it declares one
 * (pass it, or the search shows rows `list` hides) and the family's own
 * `where`, so a search can never
 * surface a row `list` hides (`SEC-AUTH-ENUM-001`). The application renders
 * it into its search query as the list store renders it into the list's. On
 * a leaf with the live pointer ({@link SubtypeDefinition.publication}) the
 * search matches over the rows {@link LiveView}'s `list` reads (the viewer's
 * own at the head, every other node's live row), never every head, so a
 * match never scores text a reader cannot see.
 *
 * @since 0.1.0
 */
export const searchScopeFilter = (
  leaf: {
    readonly access: LeafAccess;
    readonly columns: HashSet.HashSet<string>;
    readonly policy: AccessPolicy;
    readonly followers: FollowerSeam<unknown, unknown>;
    /** The leaf's {@link SubtypeDefinition.readable}, when it declares one. */
    readonly readable?: ReadableRule;
  },
  viewer: Viewer,
  request: Pick<ListRequest, "includeDeleted" | "where">,
): ListFilter => {
  const { access, columns, policy, followers } = leaf;
  const privacy =
    access.kind === "owned"
      ? ownedListFilter(access, columns, readScopeFor(viewer, policy, followers))
      : referencePrivacyFilter(viewer, policy, columns, Option.some({ access, followers }));
  return and(
    softDeleteFilter(viewer, policy, request.includeDeleted),
    privacy,
    readableFilter(Option.fromUndefinedOr(leaf.readable), policy, viewer, request.includeDeleted),
    request.where,
  );
};

/** Whether the viewer's rung reads every head: the view-private rung, or a reference leaf's corpus writers. */
const readsEveryHead = (access: LeafAccess, policy: AccessPolicy, viewer: Viewer): boolean =>
  Option.exists(
    knownViewer(viewer),
    (account) =>
      policy.canViewPrivate(account) ||
      (access.kind === "reference" && policy.canWriteCorpus(account)),
  );

/** The heads a viewer below the head-reading rungs reads: their own, on an owned leaf. */
const ownHeadsOf = (access: LeafAccess, viewer: Viewer): ListFilter =>
  access.kind === "owned"
    ? Option.match(knownViewer(viewer), {
        onNone: (): ListFilter => never,
        onSome: (account) => eq(access.ownerColumn, account.id),
      })
    : never;

/**
 * The heads a search over one publish-gated leaf ranks for the viewer
 *: the `headFor` {@link defineSubtype}'s `list` hands
 * {@link LiveView}'s `list`, for a search's `BranchRequest.headFor`
 * (`./Search`). Every head (`always`) for a viewer on a head-reading rung
 * (the view-private rung, or a reference leaf's corpus writers), the
 * viewer's own (`eq(ownerColumn, id)`) on an owned leaf, and none
 * (`never`) otherwise, the anonymous reader included. A branch then ranks,
 * per node, the head when it matches and the live row otherwise, so it
 * scores exactly the rows `list` would show. Meaningless on an ungated
 * leaf, whose branches ignore it.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { eq, never } from "@thomasfosterau/pulpit/Filter";
 * import { ownedAccess, searchHeadFor, type AccessPolicy } from "@thomasfosterau/pulpit/Subtype";
 *
 * const policy: AccessPolicy = {
 *   canViewPrivate: (account) => account.role === "admin",
 *   canViewDeleted: () => false,
 *   canModerate: () => false,
 *   canWriteCorpus: () => false,
 * };
 * const leaf = { access: ownedAccess({ draft: true }), policy };
 * deepStrictEqual(searchHeadFor(leaf, Option.none()), never);
 * deepStrictEqual(
 *   searchHeadFor(leaf, Option.some({ id: "u-1", role: "member" })),
 *   eq("ownerId", "u-1"),
 * );
 * ```
 *
 * @since 0.2.0
 */
export const searchHeadFor = (
  leaf: { readonly access: LeafAccess; readonly policy: AccessPolicy },
  viewer: Viewer,
): ListFilter =>
  readsEveryHead(leaf.access, leaf.policy, viewer) ? always : ownHeadsOf(leaf.access, viewer);

/**
 * Hydrate ranked search hits through the leaf's gated `getMany`: one read
 * for every hit, each re-checked against the viewer by the same predicate
 * `get` applies, so a stale or poisoned index (a hit the search scope should
 * have excluded, or one hidden since it was indexed) never leaks a row
 * (`SEC-AUTH-ENUM-001`). The hits keep their rank order, a hidden or
 * missing one is dropped, and a repeated id keeps its first, best rank.
 * Fails with the store's `E`.
 *
 * @since 0.1.0
 */
export const hydrateSearchHits = <Hit extends { readonly id: string }, Resource, E, R>(
  ops: Pick<SubtypeOps<Resource, E, R>, "getMany">,
  hits: ReadonlyArray<Hit>,
): Effect.Effect<ReadonlyArray<{ readonly hit: Hit; readonly resource: Resource }>, E, R> => {
  const ranked = Arr.dedupeWith(hits, (a, b) => a.id === b.id);
  return Effect.map(ops.getMany(Arr.map(ranked, (hit) => hit.id)), (shown) =>
    Arr.flatMap(ranked, (hit) =>
      Option.toArray(Option.map(HashMap.get(shown, hit.id), (resource) => ({ hit, resource }))),
    ),
  );
};

// ── The handlers seam ─────────────────────────────────────────────────

/**
 * The resource cache's write side: `set` writes the resource through — the
 * cache itself refuses (and evicts) a non-serveable one, so a
 * `public → private` flip self-purges — and `delete` evicts. The application
 * fills it with a cache it owns; no library is expected to provide one.
 *
 * **Compare-on-set**. Both calls carry the version they speak
 * for, and the cache keeps, per id, the highest version it has been given by
 * either. A `set` below that version is a no-op, and a `delete` (or a refused
 * `set`) raises it, outliving the entry it evicted. So a racing writer's
 * late write-through, or a read-through fill that read before a hiding
 * write, can never re-cache a resource older than one already evicted or
 * replaced for the id (`CACHE-AUTH-005`). The compare and the write must be
 * one atomic step in the cache's store: a store with no conditional write
 * cannot honour the seam. A read-through fill passes the version its read
 * saw, and goes through `set` like any other.
 *
 * **A localised leaf's cache is keyed by locale**: one entry
 * per `(id, locale)` a reader was served, so `Accept-Language` can never
 * answer one locale from another's entry. A version covers all of a node's
 * locales, so the compare-on-set version is still kept per id: a `set` of
 * any locale below it is a no-op, a `set` above it drops the id's other
 * locales (they are older versions), and `delete` evicts every locale of
 * the id. The kernel never writes a localised leaf through (its writer's
 * re-read is the node's shared row, no locale's representation): its
 * handlers evict instead ({@link SubtypeHandlersConfig.localised}), and
 * the application's read-through fill passes the locale it served.
 *
 * @since 0.1.0
 */
export interface ResourceCacheSeam<Resource, R> {
  /**
   * Write the resource through, as of `version`: a no-op below the highest
   * version the cache holds for `id`; the cache refuses (and evicts at
   * `version`) one that isn't serveable. On a localised leaf `locale`
   * names the entry's locale (since 0.2.0); absent, the id's one entry.
   * A serveable fill is best-effort; evicting a refused resource can fail
   * {@link CacheEvictionFailed}.
   */
  readonly set: (
    id: string,
    resource: Resource,
    version: bigint,
    locale?: string,
  ) => Effect.Effect<void, CacheEvictionFailed, R>;
  /**
   * Evict the resource as of `version`, which a later `set` must reach to
   * cache it again, every locale's entry of the id included. It can fail
   * {@link CacheEvictionFailed}; callers must not treat that as a successful
   * eviction.
   */
  readonly delete: (id: string, version: bigint) => Effect.Effect<void, CacheEvictionFailed, R>;
}

/**
 * The resource cache's write-through as an {@link AfterWriteHook}: an event
 * with a resource sets it, and one without (a `delete`, or a row that no
 * longer reads) evicts it (`CACHE-AUTH-005`). {@link subtypeHandlers} runs it
 * first, before the leaf's own after hooks, whenever its config has a cache,
 * and gives it the anonymous reader's resource. A caller running it alone
 * must do the same: the event an after hook is shown holds the writer's. Its failures reach
 * the hooks' `afterFailure` policy; a cache-fronted leaf should choose
 * `"defect"` so the client or job retries a failed eviction.
 *
 * @since 0.1.0
 */
export const cacheWriteThrough = <Resource, R>(
  cache: ResourceCacheSeam<Resource, R>,
): AfterWriteHook<Resource, CacheEvictionFailed, R> => ({
  name: "cache",
  run: ({ write, resource }) =>
    Option.match(resource, {
      onNone: () => cache.delete(write.id, write.version),
      onSome: (value) => cache.set(write.id, value, write.version),
    }),
});

/**
 * What a handler-record write answers: the committed `{ id, version }`, and
 * the resource as its writer re-read it after the commit. `resource` is
 * none when the write hid the row from its own writer (the re-read failed
 * `NodeNotFound`): the write still committed, so it answers the write
 * rather than a 404 that would invite a duplicating retry.
 *
 * @since 0.1.0
 */
export interface CommittedWrite<Resource> extends ChainWrite {
  /** The resource as the writer now reads it; none when the write hid it from them. */
  readonly resource: Option.Option<Resource>;
}

/**
 * The handler record a leaf contributes to a JSON:API server's resource
 * handlers — one entry per endpoint, the writes answering the committed
 * write and the resource the document assembler wraps
 * ({@link CommittedWrite}) — plus the version-restore command, which has no
 * JSON:API endpoint and is run SSR-direct.
 *
 * {@link subtypeResourceHandlers} turns the record into effect-jsonapi's
 * `ResourceHandlers.make` CRUD handlers.
 *
 * Every write re-reads the row after the chain write and hands it to the
 * leaf's after hooks ({@link LifecycleHooks}), the cache write-through
 * first; that write-through is why these exist rather than each route
 * calling the operation directly: the cache serves
 * anonymous reads, and a write that skipped it would leave them on the
 * superseded content until the TTL expired. So what it holds is the resource
 * as an anonymous reader gets it, never the writer's re-read, and a row the
 * public can't read is evicted. The re-read runs as the writer,
 * so a write that hides the row from its own writer fails it
 * (`NodeNotFound`) after the write committed; the handler then evicts the
 * entry, as it does for any re-read failure, so the cache never keeps the
 * superseded resource (`CACHE-AUTH-005`). A hidden write
 * answers its {@link CommittedWrite} with no resource, not the
 * `NodeNotFound`: the write committed. Any other re-read failure (a store
 * error, a defect, an interrupt) fails the write with its own cause. The
 * chain write runs inside `transact` (the handler seam's boundary);
 * the re-read stays outside it. An interrupt can't separate a
 * committed write from its write-through or eviction: a failure of the
 * boundary after the operation itself succeeded (an interrupt included)
 * evicts too, since the write may have committed, while a write the gate
 * or the precondition refuses never touches the cache, even when a
 * `transact` that retries internally rolled back an earlier attempt that
 * wrote: only the last attempt counts. That holds for `delete`'s eviction
 * as well.
 *
 * `restore` is the operations' `restore` with the same write-through.
 * `update`, `restore`, `delete` and `restoreVersion` take the operations' optional
 * expected version ({@link Precondition}); the HTTP layer maps a request's
 * `If-Match` onto it and a `StaleVersion` failure onto the 412.
 *
 * @since 0.1.0
 */
export interface SubtypeHandlers<Resource, E, R> {
  readonly list: SubtypeOps<Resource, E, R>["list"];
  readonly get: SubtypeOps<Resource, E, R>["get"];
  /**
   * The operations' locale fallback read, unchanged: what
   * {@link subtypeResourceHandlers} serves `get` through on a localised
   * leaf.
   *
   * @since 0.2.0
   */
  readonly getLocalised: SubtypeOps<Resource, E, R>["getLocalised"];
  /**
   * The operations' per-node locale fallback list, unchanged: what
   * {@link subtypeResourceHandlers} serves `list` through on a localised
   * leaf.
   *
   * @since 0.2.0
   */
  readonly listLocalised: SubtypeOps<Resource, E, R>["listLocalised"];
  readonly create: (
    input: CreateRequest,
  ) => Effect.Effect<
    CommittedWrite<Resource>,
    Gate | WriteRejected | NodeAlreadyExists | NodeNotFound | VersionConflict | E,
    R
  >;
  readonly update: (
    input: RestoreRequest,
  ) => Effect.Effect<
    CommittedWrite<Resource>,
    Gate | WriteRejected | NodeNotFound | StaleVersion | VersionConflict | E,
    R
  >;
  readonly restore: (
    input: RestoreRequest,
  ) => Effect.Effect<
    CommittedWrite<Resource>,
    Gate | WriteRejected | NodeNotFound | StaleVersion | VersionConflict | E,
    R
  >;
  readonly delete: (
    id: string,
    precondition?: Precondition,
  ) => Effect.Effect<
    void,
    Gate | WriteRejected | NodeNotFound | StaleVersion | VersionConflict | E,
    R
  >;
  readonly restoreVersion: (
    input: { readonly id: string; readonly version: bigint } & Precondition,
  ) => Effect.Effect<
    CommittedWrite<Resource>,
    Gate | WriteRejected | NodeNotFound | VersionNotFound | StaleVersion | VersionConflict | E,
    R
  >;
  /**
   * On a publish-gated leaf, its publication operations, each run in
   * `transact` and followed by the after hooks (`publish` / `unpublish`,
   * or `restoreVersion` for `discardDraft`) and the cache refresh. Their
   * cache stamps are the node's head, so two of them on one node compare
   * equal: the application runs them one at a time per node, the whole
   * call under one lock (docs/seams.md → the live pointer).
   */
  readonly publication: Option.Option<PublicationOps<E, R>>;
}

/**
 * What {@link subtypeHandlers} needs besides the operations.
 *
 * @since 0.1.0
 */
export interface SubtypeHandlersConfig<Resource, R> {
  /** The write boundary — always-open: a nested call is a SAVEPOINT. */
  readonly transact: <A, E2>(effect: Effect.Effect<A, E2, R>) => Effect.Effect<A, E2, R>;
  /**
   * Whether the caller is already inside a transaction, read once a write's
   * `transact` has returned. When it is, that `transact` was a SAVEPOINT and
   * nothing has committed yet, so the write refuses its cache write-through
   * and evicts instead: a resource that may still roll back is never
   * cached (`CACHE-AUTH-005`). Over `effect/sql`, it is whether
   * the fiber's context holds the client's `TransactionConnection`.
   */
  readonly inTransaction: Effect.Effect<boolean, never, R>;
  /** The leaf's cache, when it has one. */
  readonly cache: Option.Option<ResourceCacheSeam<Resource, R>>;
  /**
   * Whether the leaf is localised (it declares a locale level).
   * When it is, every write evicts the node's cache entries, every locale's,
   * at its version instead of writing a resource through: the writer's
   * re-read is the node's shared row, which is no locale's representation,
   * and the cache's entries are keyed by locale (see
   * {@link ResourceCacheSeam}). Absent or `false`, a write writes through.
   *
   * @since 0.2.0
   */
  readonly localised?: boolean;
}

/**
 * Wrap a leaf's operations as its handler record. An owned leaf may still
 * be cached — `CACHE-AUTH-005` is enforced by the cache's serveability
 * policy (`./Publication`'s `isPubliclyServeable` with `owned: true`), which
 * only ever holds its public rows, and by the handlers' own eviction when a
 * committed write can't be re-read or written through (see
 * {@link SubtypeHandlers}). Each write fails with its operation's error, or
 * with the re-read's unless that is `NodeNotFound` (a write hidden from its
 * writer, answered as a {@link CommittedWrite} with no resource).
 *
 * @since 0.1.0
 */
export const subtypeHandlers = <Resource, E, R>(
  ops: SubtypeOps<Resource, E, R>,
  config: SubtypeHandlersConfig<Resource, R>,
): SubtypeHandlers<Resource, E, R> => {
  const evict = ({ id, version }: ChainWrite) =>
    Option.match(config.cache, {
      onNone: () => Effect.void,
      onSome: (cache) =>
        Effect.flatMap(ops.hooks, (hooks) =>
          cache
            .delete(id, version)
            .pipe(
              Effect.catchCause((cause) =>
                handleAfterFailure(
                  Option.fromUndefinedOr(hooks.afterFailure),
                  `${ops.type}.after.cache`,
                  cause,
                ),
              ),
            ),
        ),
    });

  // A write runs under `uninterruptibleMask`: the chain write (inside
  // `transact`) and the re-read stay interruptible through `restore`, but
  // the step between them, and the cache step after, cannot be skipped by
  // an interrupt, so a committed write always reaches its write-through or
  // eviction (`CACHE-AUTH-005`). Once the operation itself has succeeded
  // (its gate passed and the chain write ran), any later failure of the
  // boundary, an interrupt included, evicts: the write may have committed.
  // A request the gate refused never evicts, so a forbidden request can't
  // bust the cache. The flag is cleared at the start of each attempt, so a
  // `transact` that retries internally, rolling back an attempt that wrote,
  // evicts only when its last attempt wrote.
  const committed = <A extends ChainWrite, E2>(
    restore: <AX, EX, RX>(effect: Effect.Effect<AX, EX, RX>) => Effect.Effect<AX, EX, RX>,
    operation: Effect.Effect<A, E2, R>,
  ) =>
    Effect.flatMap(Ref.make(Option.none<ChainWrite>()), (wrote) =>
      restore(
        config.transact(
          Effect.andThen(
            Ref.set(wrote, Option.none()),
            Effect.tap(operation, ({ id, version }) =>
              Ref.set(wrote, Option.some({ id, version })),
            ),
          ),
        ),
      ).pipe(
        Effect.onError(() =>
          Effect.flatMap(
            Ref.get(wrote),
            Option.match({ onNone: () => Effect.void, onSome: evict }),
          ),
        ),
      ),
    );

  /**
   * The cache write-through. The writer's re-read is shaped for the writer
   * and, on a publish-gated leaf, is the head, so it never reaches a public
   * cache: the cache is given the resource as an anonymous reader gets it,
   * or evicts (`CACHE-AUTH-005`). A row its own writer can't re-read evicts
   * without another read.
   */
  const cacheHook = (
    cache: ResourceCacheSeam<Resource, R>,
  ): AfterWriteHook<Resource, CacheEvictionFailed, R> => ({
    name: "cache",
    run: (event) =>
      Option.isNone(event.resource)
        ? cache.delete(event.write.id, event.write.version)
        : ops.publicResource(event.write.id).pipe(
            Effect.flatMap((resource) => cacheWriteThrough(cache).run({ ...event, resource })),
            Effect.catchCause(() => cache.delete(event.write.id, event.write.version)),
          ),
  });

  /**
   * The cache step inside an outer transaction: the write hasn't committed,
   * so evict at its version and cache nothing. A localised
   * leaf's every write takes it too: its entries are per locale, and the
   * writer's re-read is no locale's.
   */
  const evictHook = (
    cache: ResourceCacheSeam<Resource, R>,
  ): AfterWriteHook<Resource, CacheEvictionFailed, R> => ({
    name: "cache",
    run: ({ write }) => cache.delete(write.id, write.version),
  });

  /**
   * The after hooks for one write whose `transact` has returned: the cache
   * step first (when the leaf has a cache; a write-through, or an eviction
   * inside an outer transaction), then the leaf's own, in order.
   */
  const after = (event: AfterWriteEvent<Resource>) =>
    Effect.flatMap(Effect.zip(ops.hooks, config.inTransaction), ([hooks, nested]) =>
      runAfter<Resource, E | CacheEvictionFailed, R>(
        {
          ...hooks,
          after: [
            ...Option.toArray(
              Option.map(config.cache, nested || config.localised === true ? evictHook : cacheHook),
            ),
            ...hooks.after,
          ],
        },
        event,
      ),
    );

  /**
   * A publication fact, recorded in `transact`, then the after hooks with
   * the resource as the writer now reads it.
   */
  const published = <E2>(
    action: "publish" | "unpublish",
    operation: Effect.Effect<PublicationWrite, E2, R>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.tap(restore(config.transact(operation)), ({ fact, head }) =>
        Effect.flatMap(Effect.option(restore(ops.get(fact.id))), (resource) =>
          after({
            type: ops.type,
            action,
            write: { id: fact.id, version: head },
            resource,
            publication: Option.some(fact),
          }),
        ),
      ),
    );

  // The re-read runs as the writer, after the write committed, and its
  // outcome is the after hooks' `resource`. When it fails (the write hid
  // the row from its own writer: a corpus writer below the view-private
  // rung making a reference row `private`; a store error; an interrupt),
  // the resource is none and the cache hook evicts: the cache must never go
  // on serving the superseded resource, whatever the writer may read now
  // (`CACHE-AUTH-005`). A `NodeNotFound` re-read is a write
  // hidden from its writer: it answers the committed write with no resource,
  // not a 404 for a write that committed. Any other failure fails the
  // handler with the re-read's own cause.
  const write = <E2>(
    action: WriteAction,
    operation: Effect.Effect<ChainWrite, E2, R>,
  ): Effect.Effect<CommittedWrite<Resource>, E2 | E, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(committed(restore, operation), (written) =>
        Effect.flatMap(Effect.exit(restore(ops.get(written.id))), (reread) =>
          Effect.andThen(
            after({
              type: ops.type,
              action,
              write: { id: written.id, version: written.version },
              resource: Exit.isSuccess(reread) ? Option.some(reread.value) : Option.none(),
              publication: Option.none(),
            }),
            reread.pipe(
              Effect.asSome,
              Effect.catchTag("NodeNotFound", () => Effect.succeedNone),
              Effect.map((resource): CommittedWrite<Resource> => ({
                id: written.id,
                version: written.version,
                resource,
              })),
            ),
          ),
        ),
      ),
    );

  return {
    list: ops.list,
    get: ops.get,
    getLocalised: ops.getLocalised,
    listLocalised: ops.listLocalised,
    create: (input) => write("create", ops.create(input)),
    update: (input) => write("update", ops.update(input)),
    restore: (input) => write("restore", ops.restore(input)),
    // An already tombstoned node wrote nothing, so it emits nothing; its
    // cache entry is still evicted, as every delete's is.
    delete: (id, precondition) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(committed(restore, ops.delete(id, precondition)), (written) =>
          written.alreadyDeleted
            ? evict(written)
            : after({
                type: ops.type,
                action: "delete",
                write: { id: written.id, version: written.version },
                resource: Option.none(),
                publication: Option.none(),
              }),
        ),
      ),
    restoreVersion: ({ id, version, ...precondition }) =>
      write("restoreVersion", ops.restoreVersion(id, version, precondition)),
    publication: Option.map(ops.publication, (publication): PublicationOps<E, R> => ({
      publish: (id, options) => published("publish", publication.publish(id, options)),
      unpublish: (id) => published("unpublish", publication.unpublish(id)),
      discardDraft: (id, precondition) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.tap(committed(restore, publication.discardDraft(id, precondition)), (written) =>
            Effect.flatMap(Effect.option(restore(ops.get(written.id))), (resource) =>
              after({
                type: ops.type,
                action: "restoreVersion",
                write: written,
                resource,
                publication: Option.none(),
              }),
            ),
          ),
        ),
      facts: publication.facts,
      scheduled: publication.scheduled,
    })),
  };
};

// ── The locale on the wire ────────────────────────────────────────────

/**
 * The language tags an `Accept-Language` header asks for (RFC 9110 §12.5.4),
 * most preferred first: each range ordered by its `q` weight (1 when
 * absent), ties in the header's own order. A range weighted 0, the wildcard
 * `*`, an empty range and one with a malformed weight are dropped, so a
 * header that names nothing usable asks for nothing. Tags are kept as
 * given: {@link localePreferences} canonicalises them. Absent, nothing.
 * Never throws.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { acceptLanguage } from "@thomasfosterau/pulpit/Subtype";
 *
 * deepStrictEqual(acceptLanguage("fr-CH, fr;q=0.9, en;q=0.8, *;q=0.5"), ["fr-CH", "fr", "en"]);
 * deepStrictEqual(acceptLanguage("en;q=0.2, de"), ["de", "en"]);
 * deepStrictEqual(acceptLanguage(undefined), []);
 * ```
 *
 * @since 0.2.0
 */
// oxlint-disable-next-line effect/prefer-option-over-null -- a request header is present or not, and every HTTP layer hands it over as `string | undefined`; taking that directly saves each caller an `Option` round trip
export const acceptLanguage = (header: string | undefined): ReadonlyArray<string> =>
  header === undefined
    ? []
    : Arr.map(
        Arr.sort(
          Arr.filterMap(Arr.map(header.split(","), Str.trim), (range, index) =>
            weightedRange(range, index),
          ),
          languageOrder,
        ),
        (weighted) => weighted.tag,
      );

/** One `Accept-Language` range, parsed: its tag, weight and position. */
interface WeightedRange {
  readonly tag: string;
  readonly q: number;
  readonly index: number;
}

const weightedRange = (range: string, index: number) => {
  const [tag = "", ...parameters] = Arr.map(range.split(";"), Str.trim);
  const q = qOf(parameters);
  return tag === "" || tag === "*" || !(q > 0)
    ? Result.failVoid
    : Result.succeed<WeightedRange>({ tag, q, index });
};

const languageOrder = Order.combine(
  Order.mapInput(Order.flip(Order.Number), (range: WeightedRange) => range.q),
  Order.mapInput(Order.Number, (range: WeightedRange) => range.index),
);

/**
 * The locales a localised read tries, in order: each requested tag, each
 * followed by its CLDR ancestors (`en-AU` → `en-001` → `en`, `es-MX` →
 * `es-419` → `es`), then the leaf's default, each tag once. Tags are
 * canonicalised (`en-au` reads `en-AU`), as the write path stores them, and
 * malformed ones dropped. CLDR never crosses scripts: `zh-TW` falls back to
 * `zh-Hant`, not to `zh`, which is Simplified. What
 * {@link subtypeResourceHandlers} hands `getLocalised` for a request's
 * `Accept-Language`. Never throws.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { localePreferences } from "@thomasfosterau/pulpit/Subtype";
 *
 * deepStrictEqual(localePreferences(["fr-CH", "de"], "en"), ["fr-CH", "fr", "de", "en"]);
 * deepStrictEqual(localePreferences(["es-MX"], "en"), ["es-MX", "es-419", "es", "en"]);
 * deepStrictEqual(localePreferences([], "en"), ["en"]);
 * ```
 *
 * @since 0.2.0
 */
export const localePreferences = (
  requested: ReadonlyArray<string>,
  defaultLocale: string,
): ReadonlyArray<string> =>
  Arr.dedupe([
    ...Arr.flatMap(requested, localeChain),
    ...Option.toArray(canonicalTag(defaultLocale)),
  ]);

/**
 * How a localised leaf's JSON:API handlers read the request's locale and
 * report the one they served (the
 * locale travels in `Accept-Language` / `Content-Language`, never a query
 * parameter). effect-jsonapi's handlers see only the decoded params, query
 * and payload, so the application reads the headers from its own request
 * context (`HttpServerRequest`'s `headers`) and sets the response's
 * (`HttpEffect.appendPreResponseHandler`); see docs/read-model.md → `./Subtype` → Localisation, "On the wire".
 *
 * @since 0.2.0
 */
export interface LocaleWire<R> {
  /** The leaf's locale level: which payload columns are translated. */
  readonly level: LocaleLevel;
  /** The locale a read falls back to last, and a write lands in without a `Content-Language`. */
  readonly defaultLocale: string;
  /** The request's `Accept-Language` header, if it has one. */
  readonly acceptLanguage: Effect.Effect<Option.Option<string>, never, R>;
  /** The request's `Content-Language` header, if it has one. */
  readonly contentLanguage: Effect.Effect<Option.Option<string>, never, R>;
  /**
   * Called with the locale a response carries, once a read has found it:
   * the application sets `Content-Language` to it and `Vary:
   * Accept-Language` on the response (and keys any cache it fills by it).
   */
  readonly served: (locale: string) => Effect.Effect<void, never, R>;
  /**
   * Called instead of `served` when a response carries no single locale (a
   * localised list whose items fell back to different locales, or an empty
   * one): the application sets `Vary: Accept-Language` alone,
   * so no cache answers another preference with this body.
   *
   * @since 0.2.0
   */
  readonly varied: Effect.Effect<void, never, R>;
}

/**
 * The first tag of a `Content-Language` header, canonicalised; the default
 * without one. A malformed tag is left as sent, for the write to refuse.
 */
const writeLocale = <R>(wire: LocaleWire<R>): Effect.Effect<string, never, R> =>
  Effect.map(wire.contentLanguage, (header) =>
    Option.getOrElse(
      Option.map(
        Option.flatMap(header, (value) => Arr.head(acceptLanguageTags(value))),
        (tag) => Option.getOrElse(canonicalTag(tag), () => tag),
      ),
      () => wire.defaultLocale,
    ),
  );

/** A comma-separated tag list's non-empty tags, in order. */
const acceptLanguageTags = (header: string): ReadonlyArray<string> =>
  Arr.filter(Arr.map(header.split(","), Str.trim), (tag) => tag !== "");

/** Split a state or patch into its shared columns and the level's translated ones. */
const splitTranslated = <V>(
  level: LocaleLevel,
  values: { readonly [column: string]: V },
): readonly [{ readonly [column: string]: V }, { readonly [column: string]: V }] => {
  const isTranslated = (_: V, column: string) => level.columns.includes(column);
  return [
    R.filter(values, (value, column) => !isTranslated(value, column)),
    R.filter(values, isTranslated),
  ];
};

/**
 * `get` over the locale fallback read: the request's `Content-Language`
 * first (a write's response answers in the locale it wrote), then its
 * `Accept-Language` preferences, then the default; the locale served is
 * reported through {@link LocaleWire.served}.
 */
const localisedGet = <Resource, E, R>(
  handlers: SubtypeHandlers<Resource, E, R>,
  wire: LocaleWire<R>,
) =>
  Effect.fnUntraced(function* (id: string) {
    const written = Arr.flatMap(Option.toArray(yield* wire.contentLanguage), acceptLanguageTags);
    const asked = acceptLanguage(Option.getOrUndefined(yield* wire.acceptLanguage));
    const found = yield* handlers.getLocalised(
      id,
      localePreferences([...written, ...asked], wire.defaultLocale),
    );
    yield* wire.served(found.locale);
    return found.resource;
  });

/**
 * `list` over the per-node locale fallback: the request's
 * `Accept-Language` preferences, then the default. A page whose items all
 * share a locale reports it through {@link LocaleWire.served}; any other
 * reports {@link LocaleWire.varied}.
 */
const localisedList = <Resource, E, R>(
  handlers: SubtypeHandlers<Resource, E, R>,
  wire: LocaleWire<R>,
) =>
  Effect.fnUntraced(function* (request: ListRequest) {
    const asked = acceptLanguage(Option.getOrUndefined(yield* wire.acceptLanguage));
    const page = yield* handlers.listLocalised({
      ...request,
      locales: localePreferences(asked, wire.defaultLocale),
    });
    const served = Arr.dedupe(Arr.map(page.rows, (row) => row.locale));
    yield* served.length === 1 && Arr.isReadonlyArrayNonEmpty(served)
      ? wire.served(served[0])
      : wire.varied;
    return { ...page, rows: Arr.map(page.rows, (row) => row.resource) };
  });

// ── effect-jsonapi's ResourceHandlers ─────────────────────────────────

/**
 * What {@link subtypeResourceHandlers} needs besides the handler record:
 * effect-jsonapi's `ResourceHandlers.make` config without its `ops`, `cache`
 * and `transact` (the record already owns the write boundary, the re-read and
 * the cache write-through), plus the three mappings from the endpoint's
 * decoded inputs onto the operations' own.
 *
 * @since 0.1.0
 */
export interface SubtypeResourceHandlersConfig<
  TQuery,
  TCreate,
  TUpdate extends { readonly id: string },
  V,
  RV,
  RL,
  Targets extends Handlers.IncludeTargets,
  Type extends string = string,
> extends Omit<
  ResourceHandlers.ReadOnlyConfig<
    TQuery,
    Assemble.ResourceLike,
    string,
    V,
    never,
    never,
    RV,
    RL,
    never,
    Targets
  >,
  "ops" | "cache" | "metaNames"
> {
  /**
   * The resource's JSON:API type, which a hidden write's identifier
   * document names (`data.type`): effect-jsonapi's `hiddenWrite.type`.
   */
  readonly type: Type;
  /** The decoded list query as a {@link ListRequest}: its page, `includeDeleted`, `where` and order. */
  readonly listRequest: (query: TQuery) => ListRequest;
  /** The decoded create payload as the operation's input: the client id, if any, and the state. */
  readonly createInput: (payload: TCreate) => CreateRequest;
  /**
   * The decoded update payload as the operation's input: the id, the
   * tri-state patch and the optional expected version and change metadata.
   */
  readonly updateInput: (payload: TUpdate) => UpdateRequest;
}

/**
 * A leaf's {@link SubtypeHandlers} as effect-jsonapi's CRUD handlers
 * (`ResourceHandlers.make`), keyed by the endpoint names `Group.flat`
 * declares. Each write goes through the record, so it keeps the
 * record's `transact` boundary, writer re-read, lifecycle hooks and cache
 * write-through (`CACHE-AUTH-005`); effect-jsonapi is given no `cache` and no
 * `transact` of its own, and its mutation tail re-reads the row once more
 * with `get` to assemble the document. `list` answers the page with the
 * unpaged total, and `delete` the 204. `restore` and `restoreVersion` have no
 * JSON:API endpoint and stay on the record. The handlers fail with the
 * record's errors (and effect-jsonapi's `Conflict` for an `update` whose
 * payload id is not the route's, before any operation runs); mapping them to
 * the wire is the application's `ServerErrors`.
 *
 * A `create` / `update` whose committed write hides the row from its writer
 * (the re-read fails `NodeNotFound`) answers effect-jsonapi's committed
 * identifier document, `{ data: { type, id, meta: { version } } }` at the
 * endpoint's own status, not a 404 (effect-jsonapi's `hiddenWrite`).
 * Declare the group with `Group.flat({ …, hiddenWrites: true })`
 * so its `create` / `update` success admits that document.
 *
 * @since 0.1.0
 */
export const subtypeResourceHandlers = <
  Resource extends Assemble.ResourceLike,
  E,
  R,
  TQuery,
  TCreate,
  TUpdate extends { readonly id: string },
  V = undefined,
  RV = never,
  RL = never,
  Targets extends Handlers.IncludeTargets = never,
>(
  handlers: SubtypeHandlers<Resource, E, R>,
  config: SubtypeResourceHandlersConfig<
    TQuery,
    TCreate,
    TUpdate,
    V,
    RV,
    RL,
    Targets,
    Resource["type"]
  >,
  locale?: LocaleWire<R>,
) => {
  const { type, listRequest, createInput, updateInput, ...rest } = config;
  const wire = Option.fromUndefinedOr(locale);
  const get = Option.match(wire, {
    onNone: () => handlers.get,
    onSome: (negotiated) => localisedGet(handlers, negotiated),
  });
  const list = Option.match(wire, {
    onNone: () => handlers.list,
    onSome: (negotiated) => localisedList(handlers, negotiated),
  });
  // On a localised leaf, the payload's translated columns land in the
  // `Content-Language` locale (the default without one) and the rest stay
  // shared; one version of the whole node either way.
  const createRequest = (payload: TCreate): Effect.Effect<CreateRequest, never, R> => {
    const input = createInput(payload);
    return Option.match(wire, {
      onNone: () => Effect.succeed(input),
      onSome: (negotiated) =>
        Effect.map(writeLocale(negotiated), (tag): CreateRequest => {
          const [shared, translated] = splitTranslated(negotiated.level, input.state);
          return R.isEmptyRecord(translated)
            ? { id: input.id, state: shared }
            : { id: input.id, state: shared, locales: { [tag]: translated } };
        }),
    });
  };
  const updateRequest = (payload: TUpdate): Effect.Effect<RestoreRequest, never, R> => {
    const input = updateInput(payload);
    return Option.match(wire, {
      onNone: () => Effect.succeed(input),
      onSome: (negotiated) =>
        Effect.map(writeLocale(negotiated), (tag): RestoreRequest => {
          const [shared, translated] = splitTranslated(negotiated.level, input.patch);
          return R.some(translated, (value) => value !== undefined)
            ? { ...input, patch: shared, locales: { [tag]: translated } }
            : { ...input, patch: shared };
        }),
    });
  };
  return ResourceHandlers.make<
    TQuery,
    TCreate,
    TUpdate,
    Resource,
    string,
    V,
    | E
    | Gate
    | InvalidListOrder
    | WriteRejected
    | NodeAlreadyExists
    | NodeNotFound
    | StaleVersion
    | VersionConflict,
    R,
    R,
    RV,
    RL,
    never,
    Targets,
    never,
    never,
    never,
    Resource["type"]
  >({
    ...rest,
    hiddenWrite: { type, when: (error) => P.isTagged(error, "NodeNotFound") },
    ops: {
      list: (query) =>
        Effect.map(list({ ...listRequest(query), total: true }), (page) => ({
          items: page.rows,
          totalCount: page.total ?? 0,
        })),
      get,
      // The committed version rides along: a write hidden from its writer
      // answers it as `data.meta.version`.
      create: (payload) =>
        Effect.map(Effect.flatMap(createRequest(payload), handlers.create), ({ id, version }) => ({
          id,
          version,
        })),
      update: (payload) =>
        Effect.map(Effect.flatMap(updateRequest(payload), handlers.update), ({ id, version }) => ({
          id,
          version,
        })),
      delete: (id) => handlers.delete(id),
    },
  });
};

// ── Localisation ──────────────────────────────────────────────────────

/**
 * A leaf's locale level (model (b)): the columns translated per
 * locale. Every other column of the leaf is shared by all of a node's
 * locales, so one value serves the whole node; history, draft, visibility and
 * publication are the node's, never a locale's. Declared once, beside the
 * leaf's registry entry (flagged `localised`), so the application's view
 * generator and {@link defineSubtype} (`locales`) read the same value, as a
 * {@link SearchProjection} is.
 *
 * @since 0.1.0
 */
export interface LocaleLevel {
  /** The translated columns, each once. */
  readonly columns: ReadonlyArray<string>;
}

/**
 * What {@link SubtypeOps.getLocalised} returns: the locale it fell back to
 * and the resource in that locale.
 *
 * @since 0.1.0
 */
export interface LocalisedResource<Resource> {
  readonly locale: string;
  readonly resource: Resource;
}

/** The names a view keeps for itself: no translated column may take one. */
const RESERVED_COLUMNS = HashSet.make("id", "version", "action", LOCALE_COLUMN);

/**
 * The columns a leaf's read gate reads: none of them may be
 * translated, so every locale row carries the node's one owner, visibility,
 * draft and moderation state.
 */
const accessColumns = (access: LeafAccess): ReadonlyArray<string> =>
  access.kind === "owned"
    ? [
        access.ownerColumn,
        access.visibilityColumn,
        ...Option.toArray(access.draftColumn),
        ...Option.toArray(access.moderationColumn),
      ]
    : ["visibility", ...(access.followersOfColumn === undefined ? [] : [access.followersOfColumn])];

/** The columns a live view stamps on a publish-gated leaf's rows. */
const PUBLICATION_COLUMNS: ReadonlyArray<string> = ["draft", "publishedAt"];

const checkLocaleLevel = (
  level: LocaleLevel,
  columns: HashSet.HashSet<string>,
  gated: ReadonlyArray<string>,
) => {
  const gate = Arr.findFirst(level.columns, (column) => gated.includes(column));
  if (Option.isSome(gate)) {
    throw new SubtypeDeclarationError({
      message: `locales names '${gate.value}', which the read gate reads: it must be shared`,
    });
  }
  const undeclared = Arr.findFirst(
    [...level.columns, LOCALE_COLUMN],
    (column) => !HashSet.has(columns, column),
  );
  if (Option.isSome(undeclared)) {
    throw new SubtypeDeclarationError({
      message: `locales names '${undeclared.value}', which is not a column of the view`,
    });
  }
};

/** The keys of a patch that set or clear a value (an `undefined` key carries forward). */
const writtenKeys = <A>(patch: R.ReadonlyRecord<string, A>): ReadonlyArray<string> =>
  Arr.filter(R.keys(patch), (key) => patch[key] !== undefined);

/**
 * Why a write breaks the locale level, or none: `translated` is the leaf's
 * declared columns (none for a leaf with no locale level).
 */
const localeViolation = (
  translated: Option.Option<ReadonlyArray<string>>,
  state: ChainPatch,
  locales: LocalePatch,
): Option.Option<string> => {
  const tags = writtenKeys(locales);
  if (Option.isNone(translated)) {
    return Arr.isReadonlyArrayNonEmpty(tags)
      ? Option.some("the leaf declares no locale level")
      : Option.none();
  }
  const isTranslated = (column: string) => translated.value.includes(column);
  const shared = Arr.findFirst(writtenKeys(state), isTranslated);
  if (Option.isSome(shared)) {
    return Option.some(`'${shared.value}' is translated: write it per locale`);
  }
  // Dropping a locale names a tag already stored, whatever its spelling.
  const misspelt = Arr.findFirst(tags, (tag) =>
    locales[tag] === null ? Option.none() : tagViolation(tag),
  );
  if (Option.isSome(misspelt)) return misspelt;
  return Arr.findFirst(tags, (tag) =>
    Option.fromNullishOr(locales[tag]).pipe(
      Option.flatMap((change) =>
        Arr.findFirst(writtenKeys(change), (column) => !isTranslated(column)),
      ),
      Option.map(
        (column) =>
          `locale '${tag}' names '${column}', a shared column: write it once, for every locale`,
      ),
    ),
  );
};

/**
 * Declare a {@link LocaleLevel}. Throws {@link SubtypeDeclarationError} at
 * import, as a registry violation is, for no column, a column named twice or
 * one the view keeps for itself (`id`, `version`, `action`,
 * {@link LOCALE_COLUMN}); {@link defineSubtype} checks the columns against
 * the view.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { defineLocaleLevel } from "@thomasfosterau/pulpit/Subtype";
 *
 * const pages = defineLocaleLevel({ columns: ["title", "body", "slug"] });
 * deepStrictEqual(pages.columns, ["title", "body", "slug"]);
 * ```
 *
 * @since 0.1.0
 */
export const defineLocaleLevel = (declaration: {
  readonly columns: ReadonlyArray<string>;
}): LocaleLevel => {
  if (!Arr.isReadonlyArrayNonEmpty(declaration.columns)) {
    throw new SubtypeDeclarationError({ message: "locales declares no column" });
  }
  const repeated = Arr.findFirst(declaration.columns, (column, index) =>
    declaration.columns.slice(0, index).includes(column),
  );
  if (Option.isSome(repeated)) {
    throw new SubtypeDeclarationError({ message: `locales names '${repeated.value}' twice` });
  }
  const reserved = Arr.findFirst(declaration.columns, (column) =>
    HashSet.has(RESERVED_COLUMNS, column),
  );
  if (Option.isSome(reserved)) {
    throw new SubtypeDeclarationError({
      message: `locales names '${reserved.value}', which the view keeps for itself`,
    });
  }
  return { columns: [...declaration.columns] };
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
    const union = Arr.sort(Arr.dedupe(Arr.flatten(pages)), byCodePoint);
    const { limit, offset } = pageWindow(request);
    const rows = union.slice(offset, offset + limit);
    return request.total === false
      ? { rows, more: union.length > offset + rows.length }
      : { rows, total: union.length };
  });
