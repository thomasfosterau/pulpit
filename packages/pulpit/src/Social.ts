/**
 * **The social graph** — follow, mute and block between
 * accounts, as relationship facts with their own gates, the follower and
 * following lists, a {@link FollowerSeam} built from the graph so
 * `followers` rows work end to end, and an opt-in read filter over the
 * accounts a viewer silenced.
 *
 * The behavioural spec is gardeneria's `social.follows` and its operations
 * (`apps/api/src/operations/follows.ts`), with their tests.
 *
 * ## The model
 *
 * - **A relationship is a fact**, keyed `(kind, from, to)` for the kinds
 *   `follow`, `follow_request`, `mute` and `block`: no history; asserting one
 *   twice is a no-op, removing it hard-deletes it. Only the actor writes their own
 *   (`from` is always the viewer).
 * - **Following is immediate by default.** When the application supplies
 *   {@link AccountVisibility}, a follow first requires a visible target. Its
 *   optional approval rule marks locked accounts: their follows stay pending
 *   until the target approves them, and a pending request grants no access.
 * - **A block suppresses interaction only.** Neither side may follow the
 *   other while either blocks the other ({@link InteractionBlocked}), a
 *   block removes both accounts' follows and follow requests of each other,
 *   and other modules gate an interaction (a reaction, a reply, a mention) on
 *   {@link SocialOps.interactionAllowed}. It hides no content by itself:
 *   {@link SocialOps.silencedFilter} is the opt-in read filter that drops
 *   the authors a viewer muted or blocked from a feed or a thread.
 * - **A mute is one-way and private**: it only feeds that read filter.
 *
 * Mute and block lists are their owner's alone; the follower and following
 * lists are public, filtered through the application's account visibility
 * ({@link AccountVisibility}).
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#social.
 *
 * @copyright Thomas Foster
 * @module pulpit/social
 * @since 0.1.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  always,
  isNotIn,
  pageWindow,
  type ListFilter,
  type MemberSet,
  type Page,
} from "./Filter.ts";
import { nowDate, signedIn as signedInAs, writing } from "./internal/plain-rows.ts";
import type { FollowerSeam, Forbidden, Unauthorized, Viewer, ViewerAccount } from "./Viewer.ts";
import { knownViewerOf } from "./internal/delegated-access.ts";

// ── Vocabulary ────────────────────────────────────────────────────────

/**
 * The relationship kinds.
 *
 * @since 0.1.0
 */
export const RelationshipKind = Schema.Literals(["follow", "follow_request", "mute", "block"]);
/**
 * The {@link RelationshipKind} literal union.
 *
 * @since 0.1.0
 */
export type RelationshipKind = typeof RelationshipKind.Type;

/**
 * One stored relationship: `from` follows, requests to follow, mutes or
 * blocks `to`. Only a `follow` row is an approved follow.
 *
 * @since 0.1.0
 */
export interface Relationship {
  readonly kind: RelationshipKind;
  readonly from: string;
  readonly to: string;
  readonly at: Date;
}

/**
 * A relationship's primary key, without its timestamp.
 *
 * @since 0.4.0
 */
export type RelationshipKey = Pick<Relationship, "kind" | "from" | "to">;

// ── Errors ────────────────────────────────────────────────────────────

/**
 * Either account blocks the other, so the interaction is refused: the
 * wire's 403. It tells the actor a block exists between the two, as every
 * social network's refusal does.
 *
 * @since 0.1.0
 */
export class InteractionBlocked extends Schema.TaggedError<
  InteractionBlocked,
  { readonly brand: unique symbol }
>()("InteractionBlocked", { accountId: Schema.String }) {}

/**
 * A relationship with oneself: the wire's 422.
 *
 * @since 0.1.0
 */
export class SelfRelationship extends Schema.TaggedError<
  SelfRelationship,
  { readonly brand: unique symbol }
>()("SelfRelationship", {
  kind: RelationshipKind,
}) {}

/**
 * No such account, or one the viewer may not see: the wire's 404. A hidden
 * and a missing account answer alike, so the follow gate confirms neither
 * (`SEC-AUTH-ENUM-001`).
 *
 * @since 0.4.0
 */
export class AccountNotVisible extends Schema.TaggedError<
  AccountNotVisible,
  { readonly brand: unique symbol }
>()("AccountNotVisible", { accountId: Schema.String }) {}

/**
 * No pending follow request from the account to the viewer: the wire's 404.
 *
 * @since 0.4.0
 */
export class FollowRequestNotFound extends Schema.TaggedError<
  FollowRequestNotFound,
  { readonly brand: unique symbol }
>()("FollowRequestNotFound", { accountId: Schema.String }) {}

// ── The seams ─────────────────────────────────────────────────────────

/**
 * The relationship table an application supplies (gardeneria's
 * `social.follows`, widened by a `kind` column), keyed
 * `(kind, from_id, to_id)` with both account foreign keys cascading. A store
 * seam: no policy, never opens a transaction, fails only with its `E`. See
 * docs/seams.md.
 *
 * @since 0.1.0
 */
export interface SocialStore<E, R> {
  /** Insert the relationship (`ON CONFLICT DO NOTHING`); whether a row was written. Used for a mute. */
  readonly add: (relationship: Relationship) => Effect.Effect<boolean, E, R>;
  /**
   * Insert an approved follow or a pending `follow_request` unless a block
   * stands between the accounts: `"added"`, `"present"` or `"blocked"`.
   * An approved follow supersedes a pending request in the same write; a
   * request over an approved follow is a no-op. The check and write are one
   * atomic step against {@link SocialStore.addBlock} and
   * {@link SocialStore.approveFollow}, and removal of either follow kind on
   * the same pair, under their shared
   * unordered-pair lock, so a concurrent block never leaves access standing.
   */
  readonly addFollow: (
    relationship: Relationship & { readonly kind: "follow" | "follow_request" },
  ) => Effect.Effect<"added" | "present" | "blocked", E, R>;
  /**
   * Approve the pending request `relationship.from` → `relationship.to` by
   * inserting its approved follow and deleting the request: `"approved"`,
   * `"present"` (the follow already existed), `"missing"` (no request) or
   * `"blocked"`. This is one atomic step under the same unordered-pair lock
   * as {@link SocialStore.addFollow} and {@link SocialStore.addBlock}.
   */
  readonly approveFollow: (
    relationship: Relationship & { readonly kind: "follow" },
  ) => Effect.Effect<"approved" | "present" | "missing" | "blocked", E, R>;
  /**
   * Insert a block and delete both approved follows and pending requests
   * between the two accounts, as one atomic step against
   * {@link SocialStore.addFollow} on the same pair (the same pair lock);
   * whether the block row was written.
   */
  readonly addBlock: (relationship: Relationship) => Effect.Effect<boolean, E, R>;
  /**
   * Delete the relationship; whether a row went. Removing either follow kind
   * takes the same unordered-pair lock as the follow writes.
   */
  readonly remove: (
    kind: RelationshipKind,
    from: string,
    to: string,
  ) => Effect.Effect<boolean, E, R>;
  /** Whether the relationship is stored. */
  readonly has: (kind: RelationshipKind, from: string, to: string) => Effect.Effect<boolean, E, R>;
  /**
   * Whether any of the relationship keys is stored. Stores that can read
   * several keys in one round trip should provide this; operations fall back
   * to `has` when it is absent. An empty list answers `false`.
   */
  readonly anyOf?: (relationships: ReadonlyArray<RelationshipKey>) => Effect.Effect<boolean, E, R>;
  /**
   * One page of an account's relationships of `kind`, newest first
   * (`at DESC`, then the other account's id): by `from` (whom it follows,
   * requests to follow, mutes or blocks) or by `to` (those accounts), with
   * the unpaged total by default, or `more` with `total: false`.
   */
  readonly list: (query: {
    readonly kind: RelationshipKind;
    readonly side: "from" | "to";
    readonly accountId: string;
    readonly limit: number;
    readonly offset: number;
    readonly total?: boolean;
  }) => Effect.Effect<Page<{ readonly accountId: string; readonly at: Date }>, E, R>;
  /** Whether an approved `follow` row stands, as the follower seam asks it. */
  readonly isFollowing: (follower: string, followed: string) => Effect.Effect<boolean, E, R>;
  /** The accounts with an approved follow, for `./Filter`'s `isIn` (a subquery in SQL). */
  readonly followingOf: (follower: string) => MemberSet;
  /** The accounts `viewer` muted or blocked, for `./Filter`'s `isNotIn` (a subquery in SQL). */
  readonly silencedBy: (viewer: string) => MemberSet;
  /**
   * Delete at most `limit` of the relationships from or to the account
   * (account erasure, in bounded batches: `PERF-DB-001`); how
   * many went. `./Erasure` calls it again until it deletes fewer than `limit`.
   */
  readonly eraseAccount: (accountId: string, limit: number) => Effect.Effect<number, E, R>;
}

/**
 * Whether any relationship key is stored, using the store's batched read when
 * available and sequential `has` reads otherwise.
 *
 * @since 0.4.0
 */
export const hasAny = <E, R>(
  store: Pick<SocialStore<E, R>, "has" | "anyOf">,
  relationships: ReadonlyArray<RelationshipKey>,
): Effect.Effect<boolean, E, R> => {
  if (Array.isReadonlyArrayEmpty(relationships)) return Effect.succeed(false);
  if (store.anyOf !== undefined) return store.anyOf(relationships);
  return Effect.map(
    Effect.all(
      Array.map(relationships, ({ kind, from, to }) => store.has(kind, from, to)),
      { concurrency: 1 },
    ),
    Array.some((found) => found),
  );
};

/**
 * The application's own account visibility (a private profile, a suspended
 * account). `visible` gates follows and filters follower and following lists.
 * Without this seam, every signed-in account can follow every other account
 * immediately: `followers` then protects only against anonymous and blocked
 * readers.
 *
 * @since 0.1.0
 */
export interface AccountVisibility<R> {
  readonly visible: (
    viewer: Viewer,
    accountIds: ReadonlyArray<string>,
  ) => Effect.Effect<HashSet.HashSet<string>, never, R>;
  /**
   * The visible accounts that require an approved follow (locked accounts).
   * Omit this rule to make every visible account immediately followable.
   *
   * @since 0.4.0
   */
  readonly approvalRequired?: (
    viewer: Viewer,
    accountIds: ReadonlyArray<string>,
  ) => Effect.Effect<HashSet.HashSet<string>, never, R>;
}

/**
 * The follower seam a social store fills (`./Viewer`'s
 * {@link FollowerSeam}), so a `followers` row is readable by the accounts
 * with an approved follow of its owner. A pending request grants no access.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import { socialFollowers } from "@thomasfosterau/pulpit/Social";
 * import { makeInMemorySocialStore } from "@thomasfosterau/pulpit/testing";
 *
 * const store = makeInMemorySocialStore();
 * Effect.runSync(store.add({ kind: "follow", from: "u-1", to: "u-2", at: new Date(0) }));
 * const followers = socialFollowers(store);
 * strictEqual(Effect.runSync(followers.isFollower("u-1", "u-2")), true);
 * strictEqual(Effect.runSync(followers.isFollower("u-2", "u-1")), false);
 * ```
 *
 * @since 0.1.0
 */
export const socialFollowers = <E, R>(
  store: Pick<SocialStore<E, R>, "isFollowing" | "followingOf">,
): FollowerSeam<E, R> => ({
  isFollower: store.isFollowing,
  following: store.followingOf,
});

// ── The operations ────────────────────────────────────────────────────

/**
 * The social graph's declaration.
 *
 * @since 0.1.0
 */
export interface SocialDefinition<E, R> {
  readonly store: SocialStore<E, R>;
  /** The request's viewer. */
  readonly viewer: Effect.Effect<Viewer, never, R>;
  /**
   * Account visibility and the optional locked-account rule; omitted, follows
   * are immediate.
   */
  readonly accounts?: AccountVisibility<R>;
}

/**
 * A page request: clamped to `[1, MAX_PAGE_LIMIT]` and an offset `≥ 0`.
 *
 * @since 0.1.0
 */
export interface SocialPageRequest {
  readonly limit: number;
  readonly offset: number;
}

/**
 * One account on a list, and when the relationship began.
 *
 * @since 0.1.0
 */
export interface Related {
  readonly accountId: string;
  readonly at: Date;
}

/**
 * The result of a follow: `following` is approved and grants access;
 * `pending` awaits the target's approval and grants none.
 *
 * @since 0.4.0
 */
export interface FollowResult {
  readonly changed: boolean;
  readonly status: "following" | "pending";
}

/**
 * The operations {@link defineSocial} produces. Every write is the
 * viewer's own and fails `Unauthorized` when anonymous; asserting a
 * relationship again, or removing one that isn't there, changes nothing
 * (`changed: false`).
 *
 * @since 0.1.0
 */
export interface SocialOps<E, R> {
  /**
   * Follow `accountId`, immediately or with a pending request when its
   * account requires approval. Fails {@link SelfRelationship} for oneself,
   * {@link AccountNotVisible} for a hidden target and
   * {@link InteractionBlocked} when either account blocks the other.
   */
  readonly follow: (
    accountId: string,
  ) => Effect.Effect<
    FollowResult,
    Unauthorized | Forbidden | SelfRelationship | AccountNotVisible | InteractionBlocked | E,
    R
  >;
  /** Unfollow `accountId`, or cancel the viewer's pending request to it. */
  readonly unfollow: (
    accountId: string,
  ) => Effect.Effect<{ readonly changed: boolean }, Unauthorized | Forbidden | E, R>;
  /**
   * Approve `accountId`'s pending request to the viewer. Fails
   * {@link FollowRequestNotFound} when no request stands,
   * {@link AccountNotVisible} when the follower is hidden and
   * {@link InteractionBlocked} when either account blocks the other.
   */
  readonly approveFollow: (
    accountId: string,
  ) => Effect.Effect<
    { readonly changed: boolean },
    Unauthorized | Forbidden | FollowRequestNotFound | AccountNotVisible | InteractionBlocked | E,
    R
  >;
  /** Reject `accountId`'s pending request to the viewer. */
  readonly rejectFollow: (
    accountId: string,
  ) => Effect.Effect<{ readonly changed: boolean }, Unauthorized | Forbidden | E, R>;
  /** The viewer's incoming pending follow requests, newest first. */
  readonly followRequests: (
    request: SocialPageRequest,
  ) => Effect.Effect<Page<Related>, Unauthorized | E, R>;
  /** Mute `accountId` (one-way and private). Fails {@link SelfRelationship} for oneself. */
  readonly mute: (
    accountId: string,
  ) => Effect.Effect<
    { readonly changed: boolean },
    Unauthorized | Forbidden | SelfRelationship | E,
    R
  >;
  readonly unmute: (
    accountId: string,
  ) => Effect.Effect<{ readonly changed: boolean }, Unauthorized | Forbidden | E, R>;
  /**
   * Block `accountId`: also removes each account's approved follow and
   * pending request involving the other. Fails {@link SelfRelationship} for
   * oneself.
   */
  readonly block: (
    accountId: string,
  ) => Effect.Effect<
    { readonly changed: boolean },
    Unauthorized | Forbidden | SelfRelationship | E,
    R
  >;
  readonly unblock: (
    accountId: string,
  ) => Effect.Effect<{ readonly changed: boolean }, Unauthorized | Forbidden | E, R>;
  /**
   * The accounts following `accountId`, newest first, as the application's
   * account visibility shows them. A subject the viewer can't see answers
   * as an account with no followers.
   */
  readonly followers: (
    accountId: string,
    request: SocialPageRequest,
  ) => Effect.Effect<RelatedPage, E, R>;
  /** The accounts `accountId` follows, as {@link SocialOps.followers} shows them. */
  readonly following: (
    accountId: string,
    request: SocialPageRequest,
  ) => Effect.Effect<RelatedPage, E, R>;
  /** The viewer's own mutes, newest first. Fails `Unauthorized` when anonymous. */
  readonly muted: (request: SocialPageRequest) => Effect.Effect<Page<Related>, Unauthorized | E, R>;
  /** The viewer's own blocks, newest first. Fails `Unauthorized` when anonymous. */
  readonly blocked: (
    request: SocialPageRequest,
  ) => Effect.Effect<Page<Related>, Unauthorized | E, R>;
  /** Whether `a` and `b` may interact: neither blocks the other. Always true for one account with itself. */
  readonly interactionAllowed: (a: string, b: string) => Effect.Effect<boolean, E, R>;
  /**
   * The opt-in read filter that drops what the viewer silenced:
   * `column` (an author column) not in the accounts the viewer muted or
   * blocked, through `./Filter`'s `isNotIn` (a `NULL` author is kept). The
   * anonymous have silenced nobody: `always`.
   */
  readonly silencedFilter: (column: string) => Effect.Effect<ListFilter, never, R>;
}

/**
 * One page of a public follower or following list. `total` counts only
 * accounts the viewer may see: it is the store's total when the
 * application declares no {@link AccountVisibility}, and none when it does
 * (the store's count would include accounts the seam hides), so a filtered
 * page may also hold fewer than `limit` rows.
 *
 * @since 0.1.0
 */
export interface RelatedPage {
  readonly rows: ReadonlyArray<Related>;
  readonly total: Option.Option<number>;
}

const notSelf = (kind: RelationshipKind, account: ViewerAccount, to: string) =>
  account.id === to ? Effect.fail(new SelfRelationship({ kind })) : Effect.void;

/**
 * Bind the social graph's operations. Every operation is traced as
 * `social.<operation>`, and the writes run in the caller's transaction.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { defineSocial } from "@thomasfosterau/pulpit/Social";
 * import { makeInMemorySocialStore } from "@thomasfosterau/pulpit/testing";
 *
 * const social = defineSocial({
 *   store: makeInMemorySocialStore(),
 *   viewer: Effect.succeedSome({ id: "u-1", role: "user" }),
 * });
 * const program = Effect.gen(function* () {
 *   yield* social.follow("u-2");
 *   return yield* social.following("u-1", { limit: 10, offset: 0 });
 * });
 * // No AccountVisibility seam: follows are immediate and the total is the store's.
 * strictEqual(Option.getOrElse(Effect.runSync(program).total, () => 0), 1);
 * ```
 *
 * @since 0.1.0
 */
export const defineSocial = <E, R>(definition: SocialDefinition<E, R>): SocialOps<E, R> => {
  const { store } = definition;
  const signedIn = signedInAs(knownViewerOf(definition.viewer));
  const writer = writing(knownViewerOf(definition.viewer));

  const assertVisible = Effect.fnUntraced(function* (account: ViewerAccount, to: string) {
    const { accounts } = definition;
    if (accounts === undefined) return true;
    const shown = yield* accounts.visible(Option.some(account), [to]);
    if (!HashSet.has(shown, to)) return yield* new AccountNotVisible({ accountId: to });

    return true;
  });

  const requiresApproval = Effect.fnUntraced(function* (account: ViewerAccount, to: string) {
    const rule = definition.accounts?.approvalRequired;
    if (rule === undefined) return false;
    return HashSet.has(yield* rule(Option.some(account), [to]), to);
  });

  const assert = (kind: RelationshipKind, account: ViewerAccount, to: string) =>
    Effect.flatMap(nowDate, (at) =>
      Effect.map(store.add({ kind, from: account.id, to, at }), (changed) => ({ changed })),
    );
  const retract = (kind: RelationshipKind, operation: string) =>
    Effect.fn(`social.${operation}`)(function* (to: string) {
      const account = yield* writer;

      return { changed: yield* store.remove(kind, account.id, to) };
    });

  const interactionAllowed = Effect.fn("social.interactionAllowed")(function* (
    left: string,
    right: string,
  ) {
    if (left === right) return true;
    if (store.anyOf !== undefined) {
      return !(yield* store.anyOf([
        { kind: "block", from: left, to: right },
        { kind: "block", from: right, to: left },
      ]));
    }

    return !(yield* store.has("block", left, right)) && !(yield* store.has("block", right, left));
  });

  const follow = Effect.fn("social.follow")(function* (to: string) {
    const account = yield* writer;
    yield* notSelf("follow", account, to);
    yield* assertVisible(account, to);
    const kind = (yield* requiresApproval(account, to)) ? "follow_request" : "follow";
    // The block check is part of the store's insert, never a read before
    // it, so a concurrent block can't land in between.
    const at = yield* nowDate;
    const outcome = yield* store.addFollow({ kind, from: account.id, to, at });
    if (outcome === "blocked") return yield* new InteractionBlocked({ accountId: to });
    if (
      kind === "follow_request" &&
      outcome === "present" &&
      (yield* store.has("follow", account.id, to))
    ) {
      return { changed: false, status: "following" as const };
    }

    return {
      changed: outcome === "added",
      status: kind === "follow" ? ("following" as const) : ("pending" as const),
    };
  });

  const unfollow = Effect.fn("social.unfollow")(function* (to: string) {
    const account = yield* writer;
    const following = yield* store.remove("follow", account.id, to);
    const requested = yield* store.remove("follow_request", account.id, to);

    return { changed: following || requested };
  });

  const approveFollow = Effect.fn("social.approveFollow")(function* (from: string) {
    const account = yield* writer;
    yield* assertVisible(account, from);
    const at = yield* nowDate;
    const outcome = yield* store.approveFollow({
      kind: "follow",
      from,
      to: account.id,
      at,
    });
    if (outcome === "missing") {
      return yield* new FollowRequestNotFound({ accountId: from });
    }
    if (outcome === "blocked") return yield* new InteractionBlocked({ accountId: from });

    return { changed: outcome === "approved" };
  });

  const rejectFollow = Effect.fn("social.rejectFollow")(function* (from: string) {
    const account = yield* writer;

    return { changed: yield* store.remove("follow_request", from, account.id) };
  });

  const mute = Effect.fn("social.mute")(function* (to: string) {
    const account = yield* writer;
    yield* notSelf("mute", account, to);
    return yield* assert("mute", account, to);
  });

  const block = Effect.fn("social.block")(function* (to: string) {
    const account = yield* writer;
    yield* notSelf("block", account, to);
    // A block ends both follows and requests between the accounts in one atomic step.
    const at = yield* nowDate;

    return { changed: yield* store.addBlock({ kind: "block", from: account.id, to, at }) };
  });

  const publicList = (side: "from" | "to", operation: string) =>
    Effect.fn(`social.${operation}`)(function* (accountId: string, request: SocialPageRequest) {
      const { accounts } = definition;
      if (accounts === undefined) {
        const page = yield* store.list({ kind: "follow", side, accountId, ...pageWindow(request) });
        return { rows: page.rows, total: Option.some(page.total ?? 0) };
      }
      const viewer = yield* knownViewerOf(definition.viewer);
      // A subject the viewer can't see answers as one with no relationships.
      if (!HashSet.has(yield* accounts.visible(viewer, [accountId]), accountId)) {
        return { rows: [], total: Option.none() };
      }
      const page = yield* store.list({
        kind: "follow",
        side,
        accountId,
        ...pageWindow(request),
        total: false,
      });
      const shown = Array.isReadonlyArrayNonEmpty(page.rows)
        ? yield* accounts.visible(
            viewer,
            Array.map(page.rows, (row) => row.accountId),
          )
        : HashSet.empty<string>();

      return {
        rows: Array.filter(page.rows, (row) => HashSet.has(shown, row.accountId)),
        total: Option.none(),
      };
    });

  const ownList = (kind: RelationshipKind, side: "from" | "to", operation: string) =>
    Effect.fn(`social.${operation}`)(function* (request: SocialPageRequest) {
      const account = yield* signedIn;
      return yield* store.list({
        kind,
        side,
        accountId: account.id,
        ...pageWindow(request),
      });
    });

  const silencedFilter = (column: string) =>
    Effect.map(knownViewerOf(definition.viewer), (viewer) =>
      Option.match(viewer, {
        onNone: (): ListFilter => always,
        onSome: (account): ListFilter => isNotIn(column, store.silencedBy(account.id)),
      }),
    );

  return {
    follow,
    unfollow,
    approveFollow,
    rejectFollow,
    followRequests: ownList("follow_request", "to", "followRequests"),
    mute,
    unmute: retract("mute", "unmute"),
    block,
    unblock: retract("block", "unblock"),
    followers: publicList("to", "followers"),
    following: publicList("from", "following"),
    muted: ownList("mute", "from", "muted"),
    blocked: ownList("block", "from", "blocked"),
    interactionAllowed,
    silencedFilter,
  };
};
