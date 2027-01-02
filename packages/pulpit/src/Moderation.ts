/**
 * **The moderation workflow** — the rules that move a leaf's row between
 * moderation states, the threshold grading of a classifier's scores, the
 * review-queue filter, and member reports.
 *
 * The behavioural spec is gardeneria's comment moderation
 * (`apps/api/src/operations/comments.ts`' `moderateCommentE`), its moderation
 * plane (`apps/api/src/operations/moderation.ts`) and its threshold grader
 * (`packages/jobs/src/moderation/thresholds.ts`), with their tests; a
 * `#NNN` here names a gardeneria issue.
 *
 * ## The model
 *
 * The kernel owns the rules; the transport (a queue, the classifier run, the
 * API-call ledger, moderator notifications) stays the application's.
 *
 * - **The state lives on the version row**, in the leaf's
 *   `moderationState` column ({@link ModerationState}): a decision is an
 *   appended version, so history shows who decided what, and when.
 * - **Transitions.** Every new row starts `pending`. Only the moderate rung
 *   changes the state: `pending → approved | rejected`, re-moderation
 *   between `approved` and `rejected`, and re-review back to `pending`
 *   ({@link isModerationTransition}). A write by anyone else that changes the
 *   state fails `WriteRejected`.
 * - **Re-review triggers are the leaf's**: an edit that changes one of its
 *   declared `reReviewOn` attributes sends an `approved` row back to
 *   `pending` ({@link ModerationDeclaration}).
 * - **Owners withdraw their own content** by deleting it: the owned write
 *   gate admits its owner in every moderation state, and a tombstone needs
 *   no decision.
 *
 * {@link moderationHook} enforces the rules as a before hook (`./Hooks`'
 * lifecycle seam), so every write path honours them, and
 * {@link defineModeration}'s `moderate` is the decision itself.
 *
 * ## Grading and the queue
 *
 * {@link gradeScores} turns a classifier's per-category scores (shaped like
 * effect-ai-ext's `ModerationModel` output; pulpit doesn't import it) into a
 * verdict against the application's thresholds. Classification itself runs
 * from an application's after hook. The review queue is the leaf's pending
 * rows ({@link reviewQueueFilter}) plus the open member reports
 * ({@link defineReports}), both the moderate rung's alone. A report is
 * `open` until it closes once ({@link isReportTransition}); given the
 * leaf's moderation, upholding a report rejects its target, and a content
 * decision through {@link withReports} settles the target's open reports.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/history-and-review.md#moderation.
 *
 * @copyright Thomas Foster
 * @module pulpit/moderation
 * @since 0.1.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { AreaModeratedLeaf, AreaModerators } from "./Access.ts";
import type { BoundBudget } from "./Budgets.ts";
import { always, and, eq, never, or, type ListFilter, type Page } from "./Filter.ts";
import { changesAny, isTransition } from "./internal/moderation-rules.ts";
import { nowDate, plainRowQuery, signedIn as signedInAs } from "./internal/plain-rows.ts";
import { ModerationState } from "./Publication.ts";
import { WriteRejected, type BeforeWriteEvent, type BeforeWriteHook } from "./Hooks.ts";
import type { SubtypeOps } from "./Subtype.ts";
import {
  Forbidden,
  Unauthorized,
  type AccessPolicy,
  type Viewer,
  type ViewerAccount,
} from "./Viewer.ts";
import type {
  ChainPatch,
  ChainWrite,
  ColumnValue,
  NodeNotFound,
  Precondition,
  StaleVersion,
  VersionConflict,
} from "./VersionChain.ts";
import { knownViewerOf } from "./internal/delegated-access.ts";

// ── Transitions ───────────────────────────────────────────────────────

/**
 * Whether a row may move from `from` (none for a row being created) to
 * `to`: a new row only to `pending`; an existing one to any other state
 * (decision, re-moderation, re-review). Staying put is no transition.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { isModerationTransition } from "@thomasfosterau/pulpit/Moderation";
 *
 * strictEqual(isModerationTransition(Option.none(), "pending"), true);
 * strictEqual(isModerationTransition(Option.none(), "approved"), false);
 * strictEqual(isModerationTransition(Option.some("pending"), "approved"), true);
 * strictEqual(isModerationTransition(Option.some("approved"), "approved"), false);
 * ```
 *
 * @since 0.1.0
 */
export const isModerationTransition = (
  from: Option.Option<ModerationState>,
  to: ModerationState,
): boolean => isTransition(from, to);

/**
 * A leaf's moderation columns and its re-review triggers.
 *
 * @since 0.1.0
 */
export interface ModerationDeclaration {
  /** The state column ({@link ModerationState}); conventionally `moderationState`. */
  readonly column: string;
  /** The column a decision stamps with its instant, when the leaf has one. */
  readonly moderatedAtColumn: Option.Option<string>;
  /** The column a decision stamps with the deciding account's id, when the leaf has one. */
  readonly moderatedByColumn: Option.Option<string>;
  /**
   * The attributes whose change sends an `approved` row back to `pending`
   * (a comment's `body`, an image's file). Empty, an approval survives
   * every edit.
   */
  readonly reReviewOn: ReadonlyArray<string>;
}

/**
 * The declaration with the conventional column names.
 *
 * @since 0.1.0
 */
export const moderatedColumns = (reReviewOn: ReadonlyArray<string>): ModerationDeclaration => ({
  column: "moderationState",
  moderatedAtColumn: Option.some("moderatedAt"),
  moderatedByColumn: Option.some("moderatedBy"),
  reReviewOn,
});

const isModerationState = Schema.is(ModerationState);

/** A column's value in a state or patch, absent (or `undefined`) as none. */
const valueOf = (values: ChainPatch, column: string): Option.Option<ColumnValue> =>
  Option.fromUndefinedOr(values[column]);

/** The prior state's moderation state, or none (a create, or a value outside the vocabulary). */
const priorState = (event: BeforeWriteEvent, column: string): Option.Option<ModerationState> =>
  Option.flatMap(event.prior, (prior) =>
    Option.filter(valueOf(prior.state, column), isModerationState),
  );

/** The decision stamps for a patch, by the leaf's declared columns. */
const stamps = (
  declaration: ModerationDeclaration,
  account: ViewerAccount,
  now: Date,
): ChainPatch => ({
  ...Option.match(declaration.moderatedAtColumn, {
    onNone: () => ({}),
    onSome: (column) => Record.singleton(column, now),
  }),
  ...Option.match(declaration.moderatedByColumn, {
    onNone: () => ({}),
    onSome: (column) => Record.singleton(column, account.id),
  }),
});

/** The prior row's moderation columns, carried over a restored version's. */
const carried = (event: BeforeWriteEvent, declaration: ModerationDeclaration): ChainPatch =>
  Option.match(event.prior, {
    onNone: () => ({}),
    onSome: (prior) =>
      Record.fromEntries(
        Array.map(
          [
            declaration.column,
            ...Option.toArray(declaration.moderatedAtColumn),
            ...Option.toArray(declaration.moderatedByColumn),
          ],
          (column) => [column, prior.state[column] ?? null] as const,
        ),
      ),
  });

/**
 * Whether the write changes a re-review attribute. A `restoreVersion` patch is
 * the whole restored state, so a column it leaves out is one it drops.
 */
const touchesReview = (event: BeforeWriteEvent, declaration: ModerationDeclaration): boolean => {
  const before: ChainPatch = Option.match(event.prior, {
    onNone: () => ({}),
    onSome: ({ state }) => state,
  });
  const written = Record.filter(event.patch, (value) => value !== undefined);
  return changesAny(
    declaration.reReviewOn,
    before,
    event.action === "restoreVersion" ? written : { ...before, ...written },
  );
};

/**
 * The moderation rules applied to one write: the patch the write should
 * apply, or the reason it is refused. Pure, so every case is testable
 * without a chain.
 *
 * - A **create** stores `pending`; a patch asking for another state is refused.
 * - A **delete** is untouched (withdrawal needs no decision).
 * - A **`restoreVersion`** by anyone but the moderate rung carries the
 *   prior row's moderation columns over the restored version's, so an old
 *   approval never comes back with old content.
 * - A patch that **changes the state** is a decision: refused below the
 *   moderate rung or outside {@link isModerationTransition}, and otherwise
 *   stamped (`moderatedAtColumn`, `moderatedByColumn`). A patch that sets
 *   the state it already has changes nothing.
 * - Otherwise, an edit that changes a `reReviewOn` attribute of an
 *   `approved` row sends it back to `pending`.
 *
 * @since 0.1.0
 */
export const moderatePatch = (
  event: BeforeWriteEvent,
  declaration: ModerationDeclaration,
  policy: AccessPolicy,
  now: Date,
): Result.Result<ChainPatch, string> => {
  const moderator = Option.filter(event.viewer, policy.canModerate);
  if (event.action === "delete") return Result.succeed(event.patch);
  if (event.action === "create") return created(event.patch, declaration.column);
  const patch =
    event.action === "restoreVersion" && Option.isNone(moderator)
      ? { ...event.patch, ...carried(event, declaration) }
      : event.patch;
  const from = priorState(event, declaration.column);
  const asked = Option.filter(
    valueOf(patch, declaration.column),
    (value) => !Option.exists(from, (state) => state === value),
  );
  return Option.isSome(asked)
    ? decided({ event, patch, from, asked: asked.value, moderator, declaration, now })
    : Result.succeed(reReviewed({ ...event, patch }, from, declaration));
};

/** A create's patch: `pending`, whatever it asked for, unless it asked for another state. */
const created = (patch: ChainPatch, column: string): Result.Result<ChainPatch, string> =>
  Option.exists(valueOf(patch, column), (asked) => asked !== "pending")
    ? Result.fail(`a new row starts pending; ${column} is the moderate rung's to change`)
    : Result.succeed({ ...patch, [column]: "pending" });

/** A patch that changes the state: the rung's decision, stamped (a restored version unstamped). */
const decided = (decision: {
  readonly event: BeforeWriteEvent;
  readonly patch: ChainPatch;
  readonly from: Option.Option<ModerationState>;
  readonly asked: ColumnValue;
  readonly moderator: Option.Option<ViewerAccount>;
  readonly declaration: ModerationDeclaration;
  readonly now: Date;
}): Result.Result<ChainPatch, string> => {
  const { patch, asked, moderator, declaration } = decision;
  const { column } = declaration;
  if (Option.isNone(moderator)) return Result.fail(`${column} is the moderate rung's to change`);
  if (!isModerationState(asked) || !isModerationTransition(decision.from, asked)) {
    return Result.fail(
      `${column} can't move to ${Predicate.isString(asked) ? asked : Formatter.format(asked)}`,
    );
  }
  return Result.succeed(
    decision.event.action === "restoreVersion"
      ? patch
      : { ...patch, ...stamps(declaration, moderator.value, decision.now) },
  );
};

/** An edit that leaves the state alone: back to `pending` when it touches a re-review attribute of an approved row. */
const reReviewed = (
  event: BeforeWriteEvent,
  from: Option.Option<ModerationState>,
  declaration: ModerationDeclaration,
): ChainPatch =>
  Option.exists(from, (state) => state === "approved") && touchesReview(event, declaration)
    ? { ...event.patch, [declaration.column]: "pending" }
    : event.patch;

/**
 * Whether the write's viewer moderates, by area, both the row as it stands
 * and the row the write would leave: a decision never reaches an area the
 * viewer doesn't moderate, by moving the row there either. The view's row
 * fills in the columns a version doesn't repeat.
 */
const decidesInArea = <E, R>(
  event: BeforeWriteEvent,
  declaration: ModerationDeclaration,
  { leaves, moderators }: AreaModeratedLeaf<E, R>,
): Effect.Effect<boolean, E, R> => {
  const isRestore = event.action === "restoreVersion";
  const isDecision = isRestore || Option.isSome(valueOf(event.patch, declaration.column));
  if (event.action === "delete" || Option.isNone(event.prior) || !isDecision) {
    return Effect.succeed(false);
  }
  const { state } = event.prior.value;
  const written = Record.filter(event.patch, Predicate.isNotUndefined);
  return Effect.flatMap(leaves.get(event.id), (found) => {
    const row = Option.getOrElse(found, () => ({}));
    const permanent = Record.filter(row, (_, column) => !Record.has(state, column));
    const after = isRestore ? { ...permanent, ...written } : { ...row, ...state, ...written };
    return Effect.zipWith(
      moderators.admits(event.viewer, { ...row, ...state }),
      moderators.admits(event.viewer, after),
      (before, next) => before && next,
    );
  });
};

/**
 * The moderation rules ({@link moderatePatch}) as a before hook for the
 * leaf's `LifecycleHooks`: every write applies them, and a refusal
 * fails the write with `WriteRejected`, appending nothing. Compose it first,
 * so later hooks see the state it settled.
 *
 * `area` names the leaf's area moderators, who then decide in their own area
 * as the moderate rung does everywhere. With it, moving a row to another
 * area (a change to one of {@link AreaModerators.columns}) is a re-review:
 * an approved row goes back to `pending`, whoever moves it.
 *
 * @since 0.1.0
 */
export const moderationHook = <E = never, R = never>(
  declaration: ModerationDeclaration,
  policy: AccessPolicy,
  area?: AreaModeratedLeaf<E, R>,
): BeforeWriteHook<E, R> => {
  const rules: ModerationDeclaration = {
    ...declaration,
    reReviewOn: [...declaration.reReviewOn, ...(area?.moderators.columns ?? [])],
  };
  return {
    name: "moderation",
    run: (event) =>
      Effect.gen(function* () {
        const byArea =
          area !== undefined &&
          !Option.exists(event.viewer, policy.canModerate) &&
          (yield* decidesInArea(event, declaration, area));
        const rungs = byArea ? { ...policy, canModerate: () => true } : policy;

        return yield* Effect.fromResult(
          Result.mapError(
            moderatePatch(event, rules, rungs, yield* nowDate),
            (reason) =>
              new WriteRejected({ type: event.type, id: event.id, action: event.action, reason }),
          ),
        );
      }),
  };
};

// ── The decision ──────────────────────────────────────────────────────

/**
 * The operations {@link defineModeration} produces.
 *
 * @since 0.1.0
 */
export interface ModerationOps<E, R> {
  /**
   * Record a decision: append the state through the target's own `update`,
   * which runs the {@link moderationHook} (stamping it). Fails
   * `Unauthorized` when anonymous and `Forbidden` below the moderate rung,
   * before anything is read unless the row's area has moderators, then as the target's `update` does
   * (`NodeNotFound` for a missing or tombstoned row, `StaleVersion`, and
   * `WriteRejected` from its hooks).
   */
  readonly moderate: (
    id: string,
    decision: ModerationState,
    precondition?: Precondition,
  ) => Effect.Effect<
    ChainWrite,
    Unauthorized | Forbidden | NodeNotFound | StaleVersion | VersionConflict | WriteRejected | E,
    R
  >;
}

/** Whether the viewer moderates the area the row at `id` is in; false for no such row. */
const moderatesRow = <E, R>(
  area: Option.Option<AreaModeratedLeaf<E, R>>,
  viewer: Viewer,
  id: string,
): Effect.Effect<boolean, E, R> =>
  Option.match(area, {
    onNone: () => Effect.succeed(false),
    onSome: ({ leaves, moderators }) =>
      Effect.flatMap(
        leaves.get(id),
        Option.match({
          onNone: () => Effect.succeed(false),
          onSome: (row) => moderators.admits(viewer, row),
        }),
      ),
  });

/**
 * Bind a leaf's moderation decision. The leaf's hooks must include
 * {@link moderationHook} with the same declaration: it is what admits the
 * decision and stamps it. Given `area`, the moderators of a row's area decide
 * on it too; anyone else is `Forbidden`, whether or not there is such a row.
 *
 * @since 0.1.0
 */
export const defineModeration = <Resource, E, R>(definition: {
  readonly target: SubtypeOps<Resource, E, R>;
  readonly declaration: ModerationDeclaration;
  readonly viewer: Effect.Effect<Viewer, never, R>;
  readonly policy: AccessPolicy;
  /** The leaf's area moderators, as its `moderationHook` has them. */
  readonly area?: AreaModeratedLeaf<E, R>;
}): ModerationOps<E, R> => ({
  moderate: Effect.fn(`${definition.target.type}.moderate`)(function* (
    id: string,
    decision: ModerationState,
    precondition: Precondition = {},
  ) {
    const viewer = yield* knownViewerOf(definition.viewer);
    if (Option.isNone(viewer))
      return yield* new Unauthorized({ message: "This operation needs a signed-in viewer." });
    if (
      !definition.policy.canModerate(viewer.value) &&
      !(yield* moderatesRow(Option.fromUndefinedOr(definition.area), viewer, id))
    ) {
      return yield* new Forbidden({ message: "Only a moderator may do this." });
    }
    return yield* definition.target.update({
      id,
      patch: { [definition.declaration.column]: decision },
      ...precondition,
    });
  }),
});

/**
 * The review queue's leaf half as a list filter: the `pending` rows, for
 * the moderate rung, and those in their own areas for the moderators `area`
 * names (`never` for anyone else). Pass it as a list request's `where`; the
 * leaf's own read arms still apply.
 *
 * @since 0.1.0
 */
export const reviewQueueFilter = (
  viewer: Viewer,
  policy: AccessPolicy,
  column: string = "moderationState",
  area?: Pick<AreaModerators<unknown, unknown>, "filter">,
): ListFilter =>
  Option.exists(viewer, policy.canModerate)
    ? eq(column, "pending")
    : and(eq(column, "pending"), area?.filter(viewer) ?? never);

// ── Threshold grading ─────────────────────────────────────────────────

/**
 * A classifier's report, shaped like effect-ai-ext's `ModerationModel`
 * output: its own flag, and a score in `[0, 1]` per category it assessed.
 * A category it didn't assess is absent, never `0`.
 *
 * @since 0.1.0
 */
export interface ModerationScores {
  readonly flagged: boolean;
  readonly categoryScores: { readonly [category: string]: number };
}

/**
 * The band a flagged row lands in, from its worst breach.
 *
 * @since 0.1.0
 */
export const ModerationPriority = Schema.Literals(["low", "medium", "high", "urgent"]);
/**
 * The {@link ModerationPriority} literal union.
 *
 * @since 0.1.0
 */
export type ModerationPriority = typeof ModerationPriority.Type;

/**
 * A graded report.
 *
 * @since 0.1.0
 */
export interface ModerationGrade {
  /** The classifier's own flag, or a threshold breach. */
  readonly isFlagged: boolean;
  /** The categories that cleared their threshold, sorted. */
  readonly exceeded: ReadonlyArray<string>;
  /** The highest score across every category, or `0` when none was scored. */
  readonly topScore: number;
  readonly priority: ModerationPriority;
}

/**
 * The bar a category with no configured threshold is graded against;
 * strictly above it flags. A starting point to tune, not a measured value.
 *
 * @since 0.1.0
 */
export const DEFAULT_MODERATION_THRESHOLD = 0.5;

/** The band for a breach: round cut points, a starting policy. */
const bandFor = (score: number): ModerationPriority =>
  score >= 0.9 ? "urgent" : score >= 0.75 ? "high" : score >= 0.5 ? "medium" : "low";

const top = (values: ReadonlyArray<readonly [string, number]>) =>
  Array.reduce(values, 0, (worst, [, score]) => Math.max(worst, score));

/**
 * Grade a classifier's scores against the leaf's thresholds (a category
 * missing from `thresholds` grades against `defaultThreshold`). A category
 * breaches when its score is strictly above its bar; an unassessed one is
 * absent and can't breach. The classifier's own flag is never overridden
 * downward, only added to (raise a category's bar to `1` to ignore it). The
 * band is the worst breaching score's, or the top score's for a flag with
 * no breach. Pure.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { gradeScores } from "@thomasfosterau/pulpit/Moderation";
 *
 * deepStrictEqual(
 *   gradeScores({ flagged: false, categoryScores: { hate: 0.8, spam: 0.3 } }, { spam: 0.2 }),
 *   { isFlagged: true, exceeded: ["hate", "spam"], topScore: 0.8, priority: "high" },
 * );
 * ```
 *
 * @since 0.1.0
 */
export const gradeScores = (
  scores: ModerationScores,
  thresholds: { readonly [category: string]: number },
  defaultThreshold: number = DEFAULT_MODERATION_THRESHOLD,
): ModerationGrade => {
  const entries = Record.toEntries(scores.categoryScores);
  const breaches = Array.filter(
    entries,
    ([category, score]) => score > (thresholds[category] ?? defaultThreshold),
  );
  const topScore = top(entries);
  const topExceeded = top(breaches);
  return {
    isFlagged: scores.flagged || Array.isReadonlyArrayNonEmpty(breaches),
    exceeded: Array.sort(
      Array.map(breaches, ([category]) => category),
      Order.String,
    ),
    topScore,
    priority: bandFor(topExceeded > 0 ? topExceeded : scores.flagged ? topScore : 0),
  };
};

// ── Member reports ────────────────────────────────────────────────────

/**
 * A report's status: `open` until the moderate rung resolves it (acted on)
 * or dismisses it.
 *
 * @since 0.1.0
 */
export const ReportStatus = Schema.Literals(["open", "resolved", "dismissed"]);
/**
 * The {@link ReportStatus} literal union.
 *
 * @since 0.1.0
 */
export type ReportStatus = typeof ReportStatus.Type;

/**
 * The report state machine: whether a report may move from `from` to `to`.
 * A report is filed `open` and closes once, as `resolved` (upheld: the
 * content was acted on) or `dismissed`; a closed report never moves again.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { isReportTransition } from "@thomasfosterau/pulpit/Moderation";
 *
 * strictEqual(isReportTransition("open", "resolved"), true);
 * strictEqual(isReportTransition("open", "dismissed"), true);
 * strictEqual(isReportTransition("resolved", "dismissed"), false);
 * strictEqual(isReportTransition("open", "open"), false);
 * ```
 *
 * @since 0.3.0
 */
export const isReportTransition = (from: ReportStatus, to: ReportStatus): boolean =>
  from === "open" && to !== "open";

/**
 * The report outcome a content moderation decision settles a target's
 * open reports with: rejecting the content upholds them (`resolved`),
 * approving it dismisses them, and `pending` (a re-review) leaves them open.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { reportOutcomeOf } from "@thomasfosterau/pulpit/Moderation";
 *
 * deepStrictEqual(reportOutcomeOf("rejected"), Option.some("resolved"));
 * deepStrictEqual(reportOutcomeOf("approved"), Option.some("dismissed"));
 * deepStrictEqual(reportOutcomeOf("pending"), Option.none());
 * ```
 *
 * @since 0.3.0
 */
export const reportOutcomeOf = (
  decision: ModerationState,
): Option.Option<Exclude<ReportStatus, "open">> => REPORT_OUTCOMES[decision];

const REPORT_OUTCOMES: Readonly<
  Record<ModerationState, Option.Option<Exclude<ReportStatus, "open">>>
> = {
  rejected: Option.some("resolved"),
  approved: Option.some("dismissed"),
  pending: Option.none(),
};

/**
 * One member report, filed against a node.
 *
 * @since 0.1.0
 */
export interface ReportRow {
  readonly id: string;
  readonly targetId: string;
  readonly targetType: string;
  readonly reporterId: string;
  /** The application's reason code (`spam`, `harassment`, …). */
  readonly reason: string;
  readonly details: Option.Option<string>;
  readonly status: ReportStatus;
  readonly filedAt: Date;
  readonly resolvedAt: Option.Option<Date>;
  readonly resolvedBy: Option.Option<string>;
  readonly resolutionNote: Option.Option<string>;
}

/**
 * The write that closes an open report.
 *
 * @since 0.1.0
 */
export interface ReportResolution {
  readonly status: Exclude<ReportStatus, "open">;
  readonly resolvedAt: Date;
  readonly resolvedBy: string;
  readonly resolutionNote: Option.Option<string>;
}

/**
 * The report table an application supplies. It applies no policy, never
 * opens a transaction, and fails only with its `E` (docs/seams.md).
 *
 * @since 0.1.0
 */
export interface ReportStore<E, R> {
  readonly mintId: Effect.Effect<string, E, R>;
  readonly insert: (row: ReportRow) => Effect.Effect<void, E, R>;
  readonly get: (id: string) => Effect.Effect<Option.Option<ReportRow>, E, R>;
  /** One row, `FOR UPDATE`, so two resolutions serialise. */
  readonly lock: (id: string) => Effect.Effect<Option.Option<ReportRow>, E, R>;
  readonly close: (id: string, resolution: ReportResolution) => Effect.Effect<void, E, R>;
  /**
   * Close every `open` report against `targetId` with `resolution` (a
   * content moderation decision settling the target's queue); a closed
   * report is left as it is. Returns how many it closed.
   */
  readonly closeOpen: (
    targetId: string,
    resolution: ReportResolution,
  ) => Effect.Effect<number, E, R>;
  /**
   * Account erasure, at most `limit` rows per call
   * (`PERF-DB-001`): delete the reports the account filed, and on any
   * report it resolved replace `resolvedBy` with `replacement` (the
   * application's tombstone account). Returns how many rows it deleted or
   * rewrote, so `./Erasure` calls it again until it answers fewer than
   * `limit`.
   */
  readonly eraseReporter: (query: {
    readonly accountId: string;
    readonly replacement: string;
    readonly limit: number;
  }) => Effect.Effect<number, E, R>;
  /**
   * The page under `where`, newest first (`filed_at DESC, id DESC`), with
   * the unpaged total by default, or `more` with `total: false`. `where`
   * reads `reporterId`, `targetId`, `targetType` and `status`.
   */
  readonly list: (query: {
    readonly where: ListFilter;
    readonly limit: number;
    readonly offset: number;
    readonly total?: boolean;
  }) => Effect.Effect<Page<ReportRow>, E, R>;
}

/**
 * No report at that id the viewer may read: the wire's 404.
 *
 * @since 0.1.0
 */
export class ReportNotFound extends Schema.TaggedError<
  ReportNotFound,
  { readonly brand: unique symbol }
>()("ReportNotFound", {
  id: Schema.String,
}) {}

/**
 * The report is already resolved or dismissed: the wire's 409.
 *
 * @since 0.1.0
 */
export class ReportClosed extends Schema.TaggedError<
  ReportClosed,
  { readonly brand: unique symbol }
>()("ReportClosed", {
  id: Schema.String,
  status: ReportStatus,
}) {}

/**
 * The operations {@link defineReports} produces.
 *
 * @since 0.1.0
 */
export interface ReportOps<E, R> {
  /**
   * File a report against `targetId`. Fails `Unauthorized` when anonymous
   * and `NodeNotFound` when the reporter can't `get` the target, never
   * `Forbidden` (`SEC-AUTH-ENUM-001`), and `WriteRejected` (`RATE_LIMITED`)
   * when the declared budget is spent. The answer is the reporter's own
   * report: never whether others reported the same node.
   */
  readonly file: (input: {
    readonly targetId: string;
    readonly reason: string;
    readonly details: Option.Option<string>;
  }) => Effect.Effect<{ readonly id: string }, Unauthorized | NodeNotFound | WriteRejected | E, R>;
  /** One report, for its reporter, the moderate rung or its area's moderators; `ReportNotFound` otherwise. */
  readonly get: (id: string) => Effect.Effect<ReportRow, ReportNotFound | E, R>;
  /**
   * One page, newest first: every report for the moderate rung (the queue's
   * report half, by `status: open`), the viewer's own for anyone else, and
   * with them those in the areas the viewer moderates.
   */
  readonly list: (request: {
    readonly targetId: Option.Option<string>;
    readonly status: Option.Option<ReportStatus>;
    readonly limit: number;
    readonly offset: number;
    readonly total?: boolean;
  }) => Effect.Effect<Page<ReportRow>, E, R>;
  /**
   * Close an open report as `resolved` (upheld) or `dismissed`
   * ({@link isReportTransition}). Fails `Unauthorized` / `Forbidden` below
   * the moderate rung, before the report is read, or with area moderators
   * the same way whether or not there is such a report, then `ReportNotFound` and
   * `ReportClosed`.
   *
   * With the leaf's `moderation` declared, upholding a report is a content
   * decision: the target is moderated `rejected` (through its own
   * `moderate`, so the hook stamps it) and every open report against it
   * closes `resolved` with the same note, so one decision settles the
   * target's queue. That write fails as `moderate` does (`StaleVersion`,
   * `VersionConflict`, `WriteRejected`); a target already gone
   * (`NodeNotFound`, a tombstone) still closes its reports. Dismissing
   * closes this report alone and leaves the content as it is. Without
   * `moderation`, acting on the node is the target's own operation, called
   * separately.
   */
  readonly resolve: (
    id: string,
    outcome: Exclude<ReportStatus, "open">,
    note: Option.Option<string>,
  ) => Effect.Effect<
    void,
    | Unauthorized
    | Forbidden
    | ReportNotFound
    | ReportClosed
    | StaleVersion
    | VersionConflict
    | WriteRejected
    | E,
    R
  >;
}

/**
 * Bind member reports against one leaf: filed by a signed-in account that
 * can read the target, read by their reporter and the moderate rung, and
 * resolved by the moderate rung. Given `areaModerators`, the moderators of the
 * area a report's target is in read and resolve it too.
 *
 * @since 0.1.0
 */
export const defineReports = <Resource, E, R>(definition: {
  readonly target: SubtypeOps<Resource, E, R>;
  readonly reports: ReportStore<E, R>;
  readonly viewer: Effect.Effect<Viewer, never, R>;
  readonly policy: AccessPolicy;
  /**
   * A write budget on `file` (`./Budgets`' `bindBudget`), spent
   * as the `file` action once the reporter can read the target and before
   * the report is stored. Omitted, reports are unthrottled.
   */
  readonly budget?: BoundBudget<E, R>;
  /**
   * The leaf's moderation decision ({@link defineModeration} over the same
   * `target`). Declared, upholding a report rejects the target and settles
   * its open reports (see {@link ReportOps}'s `resolve`). Omitted, reports
   * and moderation decisions are independent.
   */
  readonly moderation?: ModerationOps<E, R>;
  /**
   * Who moderates a report through its target's area: `./AreaRoles`'
   * `targetModerators`, which reads the report's `targetType` and `targetId`.
   * Give the same area to `moderation`, or upholding a report fails
   * `Forbidden` for them.
   *
   * @since 0.7.0
   */
  readonly areaModerators?: AreaModerators<E, R>;
}): ReportOps<E, R> => {
  const { target, reports, policy, areaModerators } = definition;
  const type = target.type;

  const signedIn = signedInAs(knownViewerOf(definition.viewer));

  const file = Effect.fn(`${type}.reports.file`)(function* (input: {
    readonly targetId: string;
    readonly reason: string;
    readonly details: Option.Option<string>;
  }) {
    const account = yield* signedIn;
    // A target the reporter can't read is missing to them (SEC-AUTH-ENUM-001).
    yield* target.get(input.targetId);
    if (definition.budget !== undefined) {
      yield* definition.budget.spend(Option.some(account), "file", input.targetId);
    }
    const id = yield* reports.mintId;
    yield* reports.insert({
      id,
      targetId: input.targetId,
      targetType: type,
      reporterId: account.id,
      reason: input.reason,
      details: input.details,
      status: "open",
      filedAt: yield* nowDate,
      resolvedAt: Option.none(),
      resolvedBy: Option.none(),
      resolutionNote: Option.none(),
    });

    return { id };
  });

  /** Whether the viewer moderates the area of a report against this leaf. */
  const inTheirArea = (viewer: Viewer, row: ReportRow): Effect.Effect<boolean, E, R> =>
    areaModerators === undefined || row.targetType !== type
      ? Effect.succeed(false)
      : areaModerators.admits(viewer, {
          id: row.id,
          reporterId: row.reporterId,
          targetId: row.targetId,
          targetType: row.targetType,
          status: row.status,
        });

  const readable = (viewer: Viewer, row: ReportRow): Effect.Effect<boolean, E, R> =>
    row.targetType === type &&
    Option.exists(viewer, (account) => policy.canModerate(account) || account.id === row.reporterId)
      ? Effect.succeed(true)
      : inTheirArea(viewer, row);

  const get = Effect.fn(`${type}.reports.get`)(function* (id: string) {
    const viewer = yield* knownViewerOf(definition.viewer);
    const row = yield* reports.get(id);
    if (Option.isNone(row) || !(yield* readable(viewer, row.value))) {
      return yield* new ReportNotFound({ id });
    }

    return row.value;
  });

  const list = Effect.fn(`${type}.reports.list`)(function* (request: {
    readonly targetId: Option.Option<string>;
    readonly status: Option.Option<ReportStatus>;
    readonly limit: number;
    readonly offset: number;
    readonly total?: boolean;
  }) {
    const viewer = yield* knownViewerOf(definition.viewer);
    const scope = Option.match(viewer, {
      onNone: (): ListFilter => never,
      onSome: (account): ListFilter =>
        policy.canModerate(account)
          ? always
          : or(eq("reporterId", account.id), areaModerators?.filter(viewer) ?? never),
    });
    return yield* reports.list(plainRowQuery(type, scope, request));
  });

  const resolve = Effect.fn(`${type}.reports.resolve`)(function* (
    id: string,
    outcome: Exclude<ReportStatus, "open">,
    note: Option.Option<string>,
  ) {
    const account = yield* signedIn;
    if (!policy.canModerate(account)) {
      const asked = areaModerators === undefined ? Option.none() : yield* reports.get(id);
      if (Option.isNone(asked) || !(yield* inTheirArea(Option.some(account), asked.value))) {
        return yield* new Forbidden({ message: "Only a moderator may resolve a report." });
      }
    }
    const row = yield* reports.lock(id);
    if (Option.isNone(row) || row.value.targetType !== type) {
      return yield* new ReportNotFound({ id });
    }
    if (!isReportTransition(row.value.status, outcome)) {
      return yield* new ReportClosed({ id, status: row.value.status });
    }
    const resolution: ReportResolution = {
      status: outcome,
      resolvedAt: yield* nowDate,
      resolvedBy: account.id,
      resolutionNote: note,
    };
    const moderation = definition.moderation;
    if (outcome === "dismissed" || moderation === undefined) {
      return yield* reports.close(id, resolution);
    }
    // Upheld: the content decision, then the target's whole queue (this report included).
    const { targetId } = row.value;
    yield* Effect.catchTag(
      moderation.moderate(targetId, "rejected"),
      "NodeNotFound",
      () => Effect.void,
    );
    return yield* Effect.asVoid(reports.closeOpen(targetId, resolution));
  });

  return { file, get, list, resolve };
};

/**
 * A leaf's moderation decision that also settles the member reports
 * against the target: `moderate(id, decision)` runs `moderation`'s own
 * decision, then closes every open report against `id` as
 * {@link reportOutcomeOf} says (`rejected` upholds them as `resolved`,
 * `approved` dismisses them, `pending` leaves them open), stamped by the
 * deciding moderator. Use it wherever the moderate rung decides content,
 * so a decision made from the leaf's review queue clears the report queue
 * too. Its gate and errors are `moderation`'s; it closes nothing when the
 * decision fails.
 *
 * @since 0.3.0
 */
export const withReports = <E, R>(definition: {
  readonly moderation: ModerationOps<E, R>;
  readonly reports: ReportStore<E, R>;
  readonly viewer: Effect.Effect<Viewer, never, R>;
}): ModerationOps<E, R> => ({
  moderate: (id, decision, precondition) =>
    Effect.gen(function* () {
      const write = yield* definition.moderation.moderate(id, decision, precondition);
      // `moderate` admitted the viewer, so it is a signed-in moderator here.
      const settled = Option.zipWith(
        reportOutcomeOf(decision),
        yield* knownViewerOf(definition.viewer),
        (status, account) => ({ status, resolvedBy: account.id }),
      );
      if (Option.isSome(settled)) {
        yield* definition.reports.closeOpen(id, {
          ...settled.value,
          resolvedAt: yield* nowDate,
          resolutionNote: Option.none(),
        });
      }

      return write;
    }),
});
