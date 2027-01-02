/**
 * **The viewer**: who a request acts for, the role axes the kernel asks
 * about, whom an account follows and which groups it is in, and the two
 * errors a gate fails with. Every gated module takes these; the decisions
 * themselves are effect-auth's.
 *
 * A follower seam an application doesn't provide answers "nobody follows
 * anybody" ({@link nobodyFollows}): fail closed.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#viewer.
 *
 * @copyright Thomas Foster
 * @module pulpit/viewer
 * @since 0.5.0
 */

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as String from "effect/String";
import { Guard, type Ladder } from "@thomasfosterau/effect-auth";
import { noMembers, type MemberSet } from "./Filter.ts";

/**
 * The signed-in account the operation acts as: an id and a role on the application's ladder.
 *
 * @since 0.1.0
 */
export interface ViewerAccount {
  readonly id: string;
  readonly role: string;
  /**
   * `true` refuses the account every write with `Forbidden`, whatever its role
   * or what it owns; it still reads as before (`SUSPEND-001`). The application
   * sets it on the viewer. Absent is `false`.
   *
   * @since 0.7.0
   */
  readonly suspended?: boolean;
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
 * import { accessPolicyFromGuards, type ViewerAccount } from "@thomasfosterau/pulpit/Viewer";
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
      String.isNonEmpty(account.id) && ladder.hasAtLeast(Option.some(account), rung);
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
