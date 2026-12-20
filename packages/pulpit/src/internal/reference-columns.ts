/**
 * **The reference leaf's privacy arm** (`PUB-009`), shared by `./Subtype`
 * and `./Edges` so a reference row is read one way: as a list filter
 * ({@link referenceListFilter}, behind `referencePrivacyFilter`, the subtype
 * `list` and `./Edges`' `endpointFilter`) and as a row predicate
 * ({@link canViewReferenceRow}, behind `defineSubtype`'s `visibleRow` and
 * `./Edges`' `canViewEndpoint`).
 *
 * The row's facts are read by `ownedFacts`, so an owner-like value that is
 * not a non-empty string reads as no owner and never reaches the follower
 * seam. The row predicate's decision is effect-auth's
 * `ReferenceAccess.canView`; the list filter stays the kernel's,
 * since effect-auth's drizzle filter renders no group arm.
 *
 * Internal: not a package entry point (absent from `package.json`
 * `exports`) and excluded from the generated API docs (`docgen.json`).
 * Typed structurally, so it never imports `./Subtype`.
 *
 * @internal
 */
import type * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import { always, and, eq, isIn, never, or, type ListFilter } from "../Filter.ts";
import type { ColumnValue } from "../VersionChain.ts";
import {
  canViewReferenceDelegated,
  referenceRowOf,
  type Account,
  type PrivateRung,
  type Seam,
} from "./delegated-access.ts";
import { ownedFacts } from "./owned-columns.ts";

/** The reference access declaration, structurally (`./Subtype`'s reference `LeafAccess` fits). */
interface ReferenceColumns {
  readonly followersOfColumn?: string;
  readonly groupColumn?: string;
}

/** The read scope the arm reads, structurally (`./Subtype`'s `ReadScope` fits). */
type Scope<Following> =
  | { readonly kind: "all" }
  | { readonly kind: "public" }
  | {
      readonly kind: "member";
      readonly userId: string;
      readonly following: Following;
      readonly groups?: Following;
    };

/** The reference axis's one column; a view without it rides no privacy axis. */
const VISIBILITY = "visibility";

/**
 * The column whose followers may read a `followers` row, when the leaf
 * declares one and the view carries it. A declared column the view lacks
 * reads as none: the followers arm then matches nothing (fail closed).
 */
const followersColumn = (
  access: ReferenceColumns,
  viewColumns: HashSet.HashSet<string>,
): Option.Option<string> =>
  Option.filter(Option.fromUndefinedOr(access.followersOfColumn), (column) =>
    HashSet.has(viewColumns, column),
  );

/**
 * The column naming a `group` row's group, when the leaf declares one and
 * the view carries it. A declared column the view lacks reads
 * as none: the group arm then matches nothing (fail closed).
 */
const groupColumnOf = (
  access: ReferenceColumns,
  viewColumns: HashSet.HashSet<string>,
): Option.Option<string> =>
  Option.filter(Option.fromUndefinedOr(access.groupColumn), (column) =>
    HashSet.has(viewColumns, column),
  );

/**
 * The group arm of a member's list: `<visibility> = 'group' AND
 * <groupColumn> IN (<groups>)`, when the column is there and the read scope
 * carries the viewer's groups; otherwise `never`. Shared by the owned and
 * reference list filters.
 *
 * @internal
 */
export const groupArm = <Following>(
  visibilityColumn: string,
  groupColumn: Option.Option<string>,
  groups: Option.Option<Following>,
): ListFilter<Following> =>
  Option.match(Option.all([groupColumn, groups]), {
    onNone: (): ListFilter<Following> => never,
    onSome: ([column, set]) => and<Following>(eq(visibilityColumn, "group"), isIn(column, set)),
  });

/**
 * The reference privacy arm as a list filter: `always` over a view without a
 * `visibility` column or for the view-private rung (`scope.kind === "all"`);
 * otherwise `visibility = 'public'`, and for a signed-in viewer also
 * `visibility = 'followers' AND (<followersOfColumn> = <viewer> OR
 * <followersOfColumn> IN (<following>))` when the leaf declares that column
 * and the view carries it: the account the column names and its
 * approved followers read its `followers` rows; a pending follow request is
 * absent from the following set and opens nothing. Its `private` rows stay
 * the view-private rung's alone. A `group` row lists for the members of the
 * group its declared `groupColumn` names ({@link groupArm}).
 * Never throws.
 *
 * @internal
 */
export const referenceListFilter = <Following>(
  access: ReferenceColumns,
  viewColumns: HashSet.HashSet<string>,
  scope: Scope<Following>,
): ListFilter<Following> => {
  if (!HashSet.has(viewColumns, VISIBILITY)) return always;
  const column = followersColumn(access, viewColumns);
  return Match.value(scope).pipe(
    Match.discriminatorsExhaustive("kind")({
      all: (): ListFilter<Following> => always,
      public: (): ListFilter<Following> => eq(VISIBILITY, "public"),
      member: (member): ListFilter<Following> =>
        or<Following>(
          eq(VISIBILITY, "public"),
          Option.match(column, {
            onNone: (): ListFilter<Following> => never,
            onSome: (followed) =>
              and<Following>(
                eq(VISIBILITY, "followers"),
                or<Following>(eq(followed, member.userId), isIn(followed, member.following)),
              ),
          }),
          groupArm(
            VISIBILITY,
            groupColumnOf(access, viewColumns),
            Option.fromUndefinedOr(member.groups),
          ),
        ),
    }),
  );
};

/**
 * The reference privacy arm as a row predicate, the same facts as
 * {@link referenceListFilter}, decided by effect-auth's
 * `ReferenceAccess.canView`: a view without a `visibility`
 * column shows the row; otherwise it shows when its visibility is exactly
 * `public`, to the view-private rung, or, when it is exactly `followers` and
 * the leaf declares a followers column the view carries, to the signed-in
 * account that column names and to its approved followers, as the follower
 * seam answers; a pending request answers false and opens nothing. A `group`
 * row shows to the members of the group its
 * declared `groupColumn` (one the view carries) names, as the audience
 * seam's `isMember` answers. That account's `private` rows stay
 * the view-private rung's alone. A visibility outside the enum (a `NULL`
 * included) reads as `private`, never as an absent axis. A column value that
 * is not a non-empty string names no account, so it never matches the
 * viewer and the seam is never asked about it. A
 * viewer whose id is empty reads as anonymous. Anything
 * else is hidden, which the caller answers as `NodeNotFound`
 * (`SEC-AUTH-ENUM-001`). The soft-delete axis is the caller's. Fails with the
 * follower or member seam's `E`.
 *
 * @internal
 */
export const canViewReferenceRow = <A extends Account, E, R>(
  access: ReferenceColumns,
  viewColumns: HashSet.HashSet<string>,
  viewer: Option.Option<A>,
  policy: PrivateRung<A>,
  followers: Seam<E, R>,
  row: { readonly [column: string]: ColumnValue },
): Effect.Effect<boolean, E, R> =>
  canViewReferenceDelegated(
    viewer,
    policy,
    followers,
    referenceRowOf({
      visibility: HashSet.has(viewColumns, VISIBILITY)
        ? Option.some(row[VISIBILITY] ?? null)
        : Option.none(),
      followersOf: Option.flatMap(
        followersColumn(access, viewColumns),
        (column) =>
          ownedFacts(
            {
              ownerColumn: column,
              visibilityColumn: VISIBILITY,
              draftColumn: Option.none(),
              moderationColumn: Option.none(),
            },
            row,
          ).ownerId,
      ),
      groupId: Option.flatMap(groupColumnOf(access, viewColumns), (column) =>
        Option.liftPredicate(row[column], P.isString),
      ),
    }),
  );
