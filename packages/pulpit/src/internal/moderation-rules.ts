/**
 * The moderation rules `./Moderation`, `./Traits` and `./Leaf` share: the
 * states, the transitions between them, and when an edit needs a new review.
 *
 * Internal: loads in the browser with `./Traits`, so it imports only `effect`.
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ChainPatch } from "../VersionChain.ts";

/** `./Publication`'s `ModerationState`. */
export const ModerationState = Schema.Literals(["pending", "approved", "rejected"]);
export type ModerationState = typeof ModerationState.Type;

/** `./Moderation`'s `isModerationTransition`. */
export const isTransition = (from: Option.Option<ModerationState>, to: ModerationState): boolean =>
  Option.match(from, { onNone: () => to === "pending", onSome: (state) => state !== to });

/** Whether any of `columns` differs between two states of a row; a missing column and a cleared one are alike. */
export const changesAny = (
  columns: ReadonlyArray<string>,
  before: ChainPatch,
  after: ChainPatch,
): boolean =>
  Array.some(
    columns,
    (column) =>
      !Equal.equals(Option.fromNullishOr(before[column]), Option.fromNullishOr(after[column])),
  );
