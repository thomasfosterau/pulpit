/**
 * The pieces `./Proposals` and `./Moderation`'s reports share: both are
 * plain-row families (not nodes) with a sign-in gate, a write clock and a
 * page query narrowed to one leaf type, an optional target and an
 * optional status.
 *
 * @module pulpit/internal/plain-rows
 */

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { always, and, eq, pageWindow, type ListFilter } from "../Filter.ts";
import { Forbidden, Unauthorized, type Viewer, type ViewerAccount } from "../Viewer.ts";

export const dateAt = (millis: number): Date => DateTime.toDate(DateTime.makeUnsafe(millis));

/** The write clock: the current instant, as the `Date` a row stores. */
export const nowDate: Effect.Effect<Date> = Effect.map(Clock.currentTimeMillis, dateAt);

/** The signed-in account, or `Unauthorized`. */
export const accountOf = (viewer: Viewer): Effect.Effect<ViewerAccount, Unauthorized> =>
  Effect.fromOption(
    viewer,
    () => new Unauthorized({ message: "This operation needs a signed-in viewer." }),
  );

/** The signed-in account for a write: `Forbidden` while it is suspended (`SUSPEND-001`). */
export const writingAccountOf = (
  viewer: Viewer,
): Effect.Effect<ViewerAccount, Unauthorized | Forbidden> =>
  Effect.filterOrFail(
    accountOf(viewer),
    (account) => account.suspended !== true,
    () => new Forbidden({ message: "This account is suspended." }),
  );

/** {@link writingAccountOf} over the request's viewer effect. */
export const writing = <R>(
  viewer: Effect.Effect<Viewer, never, R>,
): Effect.Effect<ViewerAccount, Unauthorized | Forbidden, R> =>
  Effect.flatMap(viewer, writingAccountOf);

/** The viewer as a read that passes a write gate sees it: a suspension doesn't count. */
export const asReader = (viewer: Viewer): Viewer =>
  Option.map(viewer, (account) => ({ ...account, suspended: false }));

/** {@link accountOf} over the request's viewer effect. */
export const signedIn = <R>(
  viewer: Effect.Effect<Viewer, never, R>,
): Effect.Effect<ViewerAccount, Unauthorized, R> => Effect.flatMap(viewer, accountOf);

interface PlainRowQuery {
  readonly where: ListFilter;
  readonly limit: number;
  readonly offset: number;
  readonly total?: boolean;
}

/**
 * A list request's store query: the leaf's rows under the viewer's `scope`,
 * narrowed by target and status when asked, the page clamped to
 * `MAX_PAGE_LIMIT` (`SEC-INPUT-003`).
 */
export const plainRowQuery = <Status extends string>(
  type: string,
  scope: ListFilter,
  request: {
    readonly targetId: Option.Option<string>;
    readonly status: Option.Option<Status>;
    readonly limit: number;
    readonly offset: number;
    readonly total?: boolean;
  },
): PlainRowQuery => ({
  where: and(
    eq("targetType", type),
    scope,
    Option.match(request.targetId, { onNone: () => always, onSome: (id) => eq("targetId", id) }),
    Option.match(request.status, {
      onNone: () => always,
      onSome: (status) => eq("status", status),
    }),
  ),
  ...pageWindow(request),
});
