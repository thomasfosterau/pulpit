/**
 * **The comments family** — threaded comments on any node, as versioned
 * owned leaves, behind the target's own read gate and the moderation gate.
 * It is the preset of `./Replies` for a leaf that always has a target.
 *
 * The behavioural spec is gardeneria's `apps/api/src/operations/comments.ts`
 * (`isCommentReadableBy`, `moderationVisibilityFilter`,
 * `targetVisibilityFilter`) and its tests
 * (`comment-visibility.test.ts`, `comment-target-visibility-flip.test.ts`);
 * a `#NNN` here names a gardeneria issue.
 *
 * ## The model
 *
 * - **A comment is a versioned owned leaf**, built with `./Subtype`'s
 *   `defineSubtype`: edits append versions, a delete tombstones, and its
 *   history is gated like any leaf's. Its moderation state is
 *   `./Moderation`'s, so the leaf's hooks carry `moderationHook` (a new
 *   comment starts `pending`).
 * - **Reply depth is the family's `maxDepth`**, default `1` (gardeneria):
 *   `0` is flat (website), `N` threads `N` deep. A reply past it fails
 *   {@link CommentDepthExceeded}. Each comment stores its `targetType`,
 *   `targetId`, `parentId` (`null` at the top) and `depth` (`0` at the
 *   top), written by `create`.
 *
 * ## The read gates (all three, `SEC-AUTH-ENUM-001`)
 *
 * A comment reads to a viewer only when:
 *
 * 1. the comment leaf's own `get` serves it (its owned visibility, and a
 *    tombstone only to the view-deleted rung);
 * 2. it is `approved`, or the viewer wrote it, or holds the moderate rung,
 *    or moderates its area ({@link CommentsDefinition.areaModerators})
 *    ({@link canViewModerated} / {@link moderationListFilter}, one rule in
 *    two readings): moderation is not ownership, so the target's owner
 *    does not see a pending comment on their own row;
 * 3. the viewer can read its target, through the target leaf's own `get`:
 *    a comment on a target they can't read is missing to them, whatever
 *    its own state, and listing by target checks the target first.
 *
 * Anything else is `NodeNotFound`, never `Forbidden`. Writes to an
 * existing comment are the comment leaf's own (its author, or the moderate
 * rung).
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#comments.
 *
 * @copyright Thomas Foster
 * @module pulpit/comments
 * @since 0.1.0
 */

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { AreaModerators } from "./Access.ts";
import { always, eq, or, type ListFilter, type Page } from "./Filter.ts";
import type { ModerationDeclaration } from "./Moderation.ts";
import type { WriteRejected } from "./Hooks.ts";
import type { InvalidListOrder, LeafRow, LeafStore, ListOrder, SubtypeOps } from "./Subtype.ts";
import type { AccessPolicy, Forbidden, Unauthorized, Viewer } from "./Viewer.ts";
import {
  NodeNotFound,
  type ChainState,
  type ChainWrite,
  type NodeAlreadyExists,
  type VersionConflict,
} from "./VersionChain.ts";
import { knownViewerOf } from "./internal/delegated-access.ts";
import { depthOf, placed, replyGates } from "./internal/reply-gates.ts";

// ── Errors ────────────────────────────────────────────────────────────

/**
 * A reply that would nest deeper than the family's `maxDepth`: the wire's
 * 422.
 *
 * @since 0.1.0
 */
export class CommentDepthExceeded extends Schema.TaggedError<
  CommentDepthExceeded,
  { readonly brand: unique symbol }
>()("CommentDepthExceeded", {
  type: Schema.String,
  parentId: Schema.String,
  maxDepth: Schema.Finite,
}) {}

/**
 * A comments family declared against the rules: a `maxDepth` that is not
 * a non-negative safe integer. Thrown by {@link defineComments} when the
 * family is declared, never an Effect failure.
 *
 * @since 0.1.0
 */
export class CommentDeclarationError extends Schema.TaggedError<
  CommentDeclarationError,
  { readonly brand: unique symbol }
>()("CommentDeclarationError", { message: Schema.String }) {}

// ── The moderation gate ───────────────────────────────────────────────

/**
 * The columns the moderation gate reads: the comment's author (its owner
 * column) and its moderation state.
 *
 * @since 0.1.0
 */
export interface ModeratedColumns {
  readonly authorColumn: string;
  readonly stateColumn: string;
}

/**
 * The moderation gate on one comment row: the moderate rung reads every
 * state, a signed-in viewer their own comments in every state, and
 * everyone else only an exactly `approved` one. The single-row reading of
 * {@link moderationListFilter}; the two never disagree. Never fails.
 *
 * @since 0.1.0
 */
export const canViewModerated = (
  viewer: Viewer,
  policy: AccessPolicy,
  columns: ModeratedColumns,
  row: LeafRow,
): boolean =>
  row[columns.stateColumn] === "approved" ||
  Option.exists(
    viewer,
    (account) =>
      policy.canModerate(account) ||
      (Predicate.isString(row[columns.authorColumn]) && row[columns.authorColumn] === account.id),
  );

/**
 * The moderation gate as a list filter: {@link canViewModerated}'s three
 * arms.
 *
 * @since 0.1.0
 */
export const moderationListFilter = (
  viewer: Viewer,
  policy: AccessPolicy,
  columns: ModeratedColumns,
): ListFilter =>
  Option.match(viewer, {
    onNone: (): ListFilter => eq(columns.stateColumn, "approved"),
    onSome: (account): ListFilter =>
      policy.canModerate(account)
        ? always
        : or(eq(columns.stateColumn, "approved"), eq(columns.authorColumn, account.id)),
  });

// ── The family ────────────────────────────────────────────────────────

/**
 * A target leaf a comment may hang off: its read, which the target gate
 * runs as the viewer.
 *
 * @since 0.1.0
 */
export interface CommentTarget<E, R> {
  /** The target leaf's own `get`: `NodeNotFound` for a target the viewer can't read. */
  readonly get: (id: string) => Effect.Effect<unknown, NodeNotFound | E, R>;
}

/**
 * A comments family's declaration.
 *
 * @since 0.1.0
 */
export interface CommentsDefinition<Resource, E, R> {
  /**
   * The comment leaf's operations (`defineSubtype` over an owned access,
   * with `moderationHook` among its hooks).
   */
  readonly comments: SubtypeOps<Resource, E, R>;
  /** The comment leaf's current-version view: the rows the gates read their facts from. */
  readonly leaves: LeafStore<LeafRow, E, R>;
  /** The leaves a comment may target, by wire type; any other type is `NodeNotFound`. */
  readonly targets: { readonly [type: string]: CommentTarget<E, R> };
  readonly viewer: Effect.Effect<Viewer, never, R>;
  readonly policy: AccessPolicy;
  /** The moderation declaration the comment leaf's hook uses; its `column` is the state the gate reads. */
  readonly moderation: ModerationDeclaration;
  /** The comment's author column: the leaf's `ownerColumn` (conventionally `ownerId`). */
  readonly authorColumn: string;
  /**
   * How deep replies nest: `0` flat, `1` (the default) one level of
   * replies, `N` deeper. A non-negative safe integer, or
   * {@link defineComments} throws {@link CommentDeclarationError}.
   */
  readonly maxDepth?: number;
  /**
   * Who moderates a comment through its target's area, as the comment leaf's
   * own `areaModerators` has them (`./AreaRoles`' `targetModerators`): they
   * read its unapproved comments here too.
   *
   * @since 0.7.0
   */
  readonly areaModerators?: AreaModerators<E, R>;
}

/**
 * A comment create: its target, its parent comment (none for a top-level
 * comment), and the leaf's own columns (its body, its visibility).
 *
 * @since 0.1.0
 */
export interface CommentCreate {
  readonly id: Option.Option<string>;
  readonly targetType: string;
  readonly targetId: string;
  readonly parentId: Option.Option<string>;
  readonly state: ChainState;
}

/**
 * One page of a target's comments.
 *
 * @since 0.1.0
 */
export interface CommentListRequest {
  readonly targetType: string;
  readonly targetId: string;
  /**
   * None: every comment on the target; some none: the top-level comments
   * (`depth = 0`); some parent: that comment's replies.
   */
  readonly parentId: Option.Option<Option.Option<string>>;
  readonly limit: number;
  readonly offset: number;
  /** Tombstoned comments too, for the view-deleted rung (as the leaf's own `list` takes it). */
  readonly includeDeleted: boolean;
  readonly orderBy?: ReadonlyArray<ListOrder>;
}

/**
 * The operations {@link defineComments} produces.
 *
 * @since 0.1.0
 */
export interface CommentOps<Resource, E, R> {
  /**
   * Comment on a target the viewer can read, as a reply to `parentId`
   * when given (a comment on the same target the viewer can read). Fails
   * `NodeNotFound` for an unreadable target or parent, a parent on another
   * target included; {@link CommentDepthExceeded} past `maxDepth`; and as
   * the comment leaf's `create` does (`Unauthorized` when anonymous).
   */
  readonly create: (
    input: CommentCreate,
  ) => Effect.Effect<
    ChainWrite,
    | NodeNotFound
    | CommentDepthExceeded
    | Unauthorized
    | Forbidden
    | WriteRejected
    | NodeAlreadyExists
    | VersionConflict
    | E,
    R
  >;
  /** One comment, through all three read gates; `NodeNotFound` otherwise. */
  readonly get: (id: string) => Effect.Effect<Resource, NodeNotFound | E, R>;
  /**
   * A target's comments, after its target gate (`NodeNotFound` for a target
   * the viewer can't read), through the comment leaf's own list and the
   * moderation gate. The page is clamped to `MAX_PAGE_LIMIT`; an unsortable
   * order fails `InvalidListOrder`, as the comment leaf's `list` does.
   */
  readonly listByTarget: (
    request: CommentListRequest,
  ) => Effect.Effect<Page<Resource>, NodeNotFound | InvalidListOrder | E, R>;
}

/**
 * Bind a comments family over its comment leaf. Edits, deletes and history
 * stay the comment leaf's own operations.
 *
 * @since 0.1.0
 */
export const defineComments = <Resource, E, R>(
  definition: CommentsDefinition<Resource, E, R>,
): CommentOps<Resource, E, R> => {
  const { comments, policy } = definition;
  const type = comments.type;
  const maxDepth = definition.maxDepth ?? 1;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) {
    throw new CommentDeclarationError({
      message: `${type}: maxDepth must be a non-negative safe integer, not ${maxDepth}`,
    });
  }
  const columns: ModeratedColumns = {
    authorColumn: definition.authorColumn,
    stateColumn: definition.moderation.column,
  };

  const gates = replyGates({
    type,
    get: comments.get,
    row: definition.leaves.get,
    targets: definition.targets,
    starters: false,
    admits: (viewer, row) => canViewModerated(viewer, policy, columns, row),
    admitted: (viewer) => moderationListFilter(viewer, policy, columns),
    areaModerators: Option.fromUndefinedOr(definition.areaModerators),
  });

  const create = Effect.fn(`${type}.comments.create`)(function* (input: CommentCreate) {
    const viewer = yield* knownViewerOf(definition.viewer);
    const target = { type: input.targetType, id: input.targetId };
    yield* gates.targetReadable(viewer, target);
    let depth = 0;
    if (Option.isSome(input.parentId)) {
      const parentId = input.parentId.value;
      const { row } = yield* gates.readable(viewer, parentId);
      if (row["targetId"] !== target.id || row["targetType"] !== target.type) {
        return yield* new NodeNotFound({ type, id: parentId });
      }
      depth = depthOf(row) + 1;
      if (depth > maxDepth) return yield* new CommentDepthExceeded({ type, parentId, maxDepth });
    }
    return yield* comments.create(
      placed(input, {
        target: Option.some(target),
        parentId: input.parentId,
        depth,
      }),
    );
  });

  const get = Effect.fn(`${type}.comments.get`)(function* (id: string) {
    return (yield* gates.readable(yield* knownViewerOf(definition.viewer), id)).resource;
  });

  const listByTarget = Effect.fn(`${type}.comments.listByTarget`)(function* (
    request: CommentListRequest,
  ) {
    const viewer = yield* knownViewerOf(definition.viewer);
    return yield* comments.list(yield* gates.threadPage(viewer, request));
  });

  return { create, get, listByTarget };
};
