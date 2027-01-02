/**
 * **A leaf's access rules**: its access kind (`reference` or `owned`), the
 * filter a list reads under, the predicate a single row is checked by, and
 * the gates a write passes. `./Subtype` applies them to a leaf's operations
 * and `./Edges` to an edge's ends.
 *
 * A declaration naming columns the view lacks fails closed: nothing lists
 * and no row is shown.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#access.
 *
 * @copyright Thomas Foster
 * @module pulpit/access
 * @since 0.5.0
 */

import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as String from "effect/String";
import type { Visibility } from "./Content.ts";
import {
  always,
  and,
  eq,
  isIn,
  ne,
  never,
  or,
  type FilterRow,
  type ListFilter,
  type MemberSet,
} from "./Filter.ts";
import { NodeNotFound } from "./VersionChain.ts";
import {
  Forbidden,
  type AccessPolicy,
  type FollowerSeam,
  type Unauthorized,
  type Viewer,
  type ViewerAccount,
} from "./Viewer.ts";
import { knownViewer, readScopeDelegated } from "./internal/delegated-access.ts";
import { canViewOwnedRow, declaresColumns } from "./internal/owned-columns.ts";
import { writingAccountOf } from "./internal/plain-rows.ts";
import { groupArm, referenceListFilter } from "./internal/reference-columns.ts";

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
    ownerId: Option.liftPredicate(row.ownerId, String.isNonEmpty),
    groupId: Option.fromUndefinedOr(row.groupId),
  });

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
 * fail closed. `moderated` is the rows the viewer moderates
 * ({@link AreaModerators.filter}): an unapproved one lists as if approved.
 *
 * @since 0.1.0
 */
export const ownedListFilter = (
  access: Extract<LeafAccess, { kind: "owned" }>,
  viewColumns: HashSet.HashSet<string>,
  scope: ReadScope,
  moderated: ListFilter = never,
): ListFilter => {
  if (!declaresColumns(access, viewColumns)) return never;
  const published = (filter: ListFilter): ListFilter =>
    and(
      filter,
      ...Option.toArray(Option.map(access.draftColumn, (draft) => eq(draft, false))),
      ...Option.toArray(
        Option.map(access.moderationColumn, (moderation) =>
          or(eq(moderation, "approved"), moderated),
        ),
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

const atRung = (
  viewer: Viewer,
  admits: (account: ViewerAccount) => boolean,
): Effect.Effect<ViewerAccount, Unauthorized | Forbidden> =>
  Effect.filterOrFail(
    writingAccountOf(viewer),
    admits,
    () => new Forbidden({ message: "The viewer's role is below the rung this write needs." }),
  );

/**
 * The gate for a CREATE: reference data → the corpus-write rung; owned → any signed-in account.
 * A suspended account gets `Forbidden` from both (`SUSPEND-001`).
 *
 * @since 0.1.0
 */
export const requireCreator = (
  access: LeafAccess,
  viewer: Viewer,
  policy: AccessPolicy,
): Effect.Effect<ViewerAccount, Unauthorized | Forbidden> =>
  access.kind === "reference" ? atRung(viewer, policy.canWriteCorpus) : writingAccountOf(viewer);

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
 * `moderatesHere` lets through an account that moderates this row's area
 * ({@link AreaModerators}). It is asked only of a signed-in caller the gate
 * would otherwise refuse, and never on a reference leaf.
 *
 * A suspended account gets `Forbidden` for every id, its own rows included
 * (`SUSPEND-001`).
 *
 * @since 0.1.0
 */
export const requireWriter = <E, R>(
  access: LeafAccess,
  viewer: Viewer,
  policy: AccessPolicy,
  row: { readonly type: string; readonly id: string },
  ownerOf: Effect.Effect<Option.Option<string>, E, R>,
  moderatesHere: Effect.Effect<boolean, E, R> = Effect.succeed(false),
): Effect.Effect<ViewerAccount, Unauthorized | Forbidden | NodeNotFound | E, R> =>
  access.kind === "reference"
    ? atRung(viewer, policy.canWriteCorpus)
    : Effect.gen(function* () {
        const account = yield* writingAccountOf(viewer);
        const owner = yield* ownerOf;
        if (Option.isNone(owner)) return yield* new NodeNotFound(row);
        if (account.id === owner.value || policy.canModerate(account)) return account;
        if (yield* moderatesHere) return account;
        return yield* new Forbidden({
          message: "Only the owner or a moderator may write this node.",
        });
      });

/**
 * Who moderates a row through the area it belongs to, beside the site-wide
 * moderate rung: `./AreaRoles`' `areaModerators` for a row that names its
 * area, and `targetModerators` for one that hangs off such a row (a comment,
 * a report). `admits` and `filter` are one rule in two readings and must
 * agree on every row; both refuse an anonymous viewer.
 *
 * @since 0.7.0
 */
export interface AreaModerators<E, R> {
  /** The columns that place a row in its area. Changing one sends an approved row back for review. */
  readonly columns: ReadonlyArray<string>;
  /** Whether the viewer moderates the area the row is in. */
  readonly admits: (viewer: Viewer, row: FilterRow) => Effect.Effect<boolean, E, R>;
  /** The rows `admits` is true of. */
  readonly filter: (viewer: Viewer) => ListFilter;
}

/**
 * A leaf's rows with their area moderators, for a rule that is given only a
 * row's id.
 *
 * @since 0.7.0
 */
export interface AreaModeratedLeaf<E, R> {
  /** The leaf's current-version view. */
  readonly leaves: {
    readonly get: (id: string) => Effect.Effect<Option.Option<FilterRow>, E, R>;
  };
  readonly moderators: AreaModerators<E, R>;
}

/**
 * A leaf's own read rule: the filter its rows must also match for `viewer`.
 * `includeDeleted` is whether this read shows them deleted rows.
 * See `SubtypeDefinition.readable`.
 *
 * @since 0.5.0
 */
export type ReadableRule = (
  viewer: Viewer,
  request: { readonly includeDeleted: boolean },
) => ListFilter;
