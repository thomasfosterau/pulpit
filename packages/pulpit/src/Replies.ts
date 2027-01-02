/**
 * **Replies** — the capability that lets any leaf be a reply: where a node
 * sits in a thread, and the gates a reply reads through. A comment, a forum
 * reply and a social post differ only in what they may hang off, so one
 * family covers them; `./Comments` is its preset for moderated comments.
 *
 * ## The model
 *
 * - **A reply is an ordinary leaf** with four more columns, which `create`
 *   alone writes: `targetType` and `targetId` (the thread's root), `parentId`
 *   (the reply it answers, `null` when it answers the root itself) and
 *   `depth` (`0` for an answer to the root). Leave them out of the leaf's
 *   update input: a reply never moves.
 * - **The root** is a node of another leaf ({@link RepliesDefinition.targets}),
 *   such as an article or a forum topic. With
 *   {@link RepliesDefinition.startsThreads}, it may also be a node of the
 *   leaf itself: a social post that answers nothing has four empty places
 *   (`null`, `null`, `null`, `0`) and is the root of what answers it.
 * - **The caller names only what it answers.** `create` reads the root and
 *   the depth off the parent, so the two can't disagree.
 *
 * ## The read gates (all of them, `SEC-AUTH-ENUM-001`)
 *
 * A reply reads to a viewer only when the leaf's own `get` serves it, its
 * moderation state admits them (where the leaf is moderated), and they can
 * read the thread's root. Anything else is `NodeNotFound`, never
 * `Forbidden`. Edits, deletes and history stay the leaf's own operations.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#replies.
 *
 * @copyright Thomas Foster
 * @module pulpit/replies
 * @since 0.7.0
 */

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { AreaModerators } from "./Access.ts";
import { canViewModerated, moderationListFilter, type ModeratedColumns } from "./Comments.ts";
import { always, type Page } from "./Filter.ts";
import type { WriteRejected } from "./Hooks.ts";
import type { InvalidListOrder, LeafRow, LeafStore, ListOrder, SubtypeOps } from "./Subtype.ts";
import type {
  ChainState,
  ChainWrite,
  NodeAlreadyExists,
  NodeNotFound,
  VersionConflict,
} from "./VersionChain.ts";
import type { AccessPolicy, Forbidden, Unauthorized, Viewer } from "./Viewer.ts";
import { knownViewerOf } from "./internal/delegated-access.ts";
import { depthOf, placed, replyGates } from "./internal/reply-gates.ts";

/**
 * A reply that would nest deeper than the family's `maxDepth`: the wire's
 * 422.
 *
 * @since 0.7.0
 */
export class ReplyDepthExceeded extends Schema.TaggedError<
  ReplyDepthExceeded,
  { readonly brand: unique symbol }
>()("ReplyDepthExceeded", {
  type: Schema.String,
  parentId: Schema.String,
  maxDepth: Schema.Finite,
}) {}

/**
 * A node that answers nothing, on a leaf that can't start a thread: the
 * wire's 422.
 *
 * @since 0.7.0
 */
export class ReplyTargetRequired extends Schema.TaggedError<
  ReplyTargetRequired,
  { readonly brand: unique symbol }
>()("ReplyTargetRequired", { type: Schema.String }) {}

/**
 * A replies family declared against the rules. Thrown by
 * {@link defineReplies} when the family is declared, never an Effect failure.
 *
 * @since 0.7.0
 */
export class ReplyDeclarationError extends Schema.TaggedError<
  ReplyDeclarationError,
  { readonly brand: unique symbol }
>()("ReplyDeclarationError", { message: Schema.String }) {}

/**
 * A leaf a reply may hang off: its read, which the root gate runs as the
 * viewer.
 *
 * @since 0.7.0
 */
export interface ReplyTarget<E, R> {
  /** The leaf's own `get`: `NodeNotFound` for a node the viewer can't read. */
  readonly get: (id: string) => Effect.Effect<unknown, NodeNotFound | E, R>;
}

/**
 * A replies family's declaration.
 *
 * @since 0.7.0
 */
export interface RepliesDefinition<Resource, E, R> {
  /** The replying leaf's operations. */
  readonly replies: SubtypeOps<Resource, E, R>;
  /** The replying leaf's current-version view: the rows the gates read their facts from. */
  readonly leaves: LeafStore<LeafRow, E, R>;
  /**
   * The other leaves a thread may hang off, by wire type; any other type is
   * `NodeNotFound`. Never the replying leaf itself: that is `startsThreads`.
   */
  readonly targets: { readonly [type: string]: ReplyTarget<E, R> };
  /** Whether a node may answer nothing and start a thread of its own. Default `false`. */
  readonly startsThreads?: boolean;
  readonly viewer: Effect.Effect<Viewer, never, R>;
  readonly policy: AccessPolicy;
  /**
   * The columns of a moderated leaf (one whose hooks carry
   * `moderationHook`): an unapproved reply then reads only to its author and
   * the moderate rung. Absent, the family applies no moderation gate.
   */
  readonly moderation?: ModeratedColumns;
  /**
   * With `moderation`: who moderates a reply through its area, as the
   * replying leaf's own `areaModerators` has them. They read its unapproved
   * replies here too.
   */
  readonly areaModerators?: AreaModerators<E, R>;
  /**
   * How deep replies nest under an answer to the root: `0` is flat. A
   * non-negative safe integer; absent, there is no limit.
   */
  readonly maxDepth?: number;
}

/**
 * A reply's create: what it answers, and the leaf's own columns.
 *
 * @since 0.7.0
 */
export interface ReplyCreate {
  readonly id: Option.Option<string>;
  /**
   * The node being answered: one of a target leaf, or a node of the replying
   * leaf. None starts a thread.
   */
  readonly replyTo: Option.Option<{ readonly type: string; readonly id: string }>;
  readonly state: ChainState;
}

/**
 * One page of a thread: the replies under one root.
 *
 * @since 0.7.0
 */
export interface ReplyListRequest {
  readonly targetType: string;
  readonly targetId: string;
  /**
   * None: every reply in the thread; some none: the answers to the root
   * (`depth = 0`); some parent: that reply's answers.
   */
  readonly parentId: Option.Option<Option.Option<string>>;
  readonly limit: number;
  readonly offset: number;
  /** Tombstoned replies too, for the view-deleted rung (as the leaf's own `list` takes it). */
  readonly includeDeleted: boolean;
  readonly orderBy?: ReadonlyArray<ListOrder>;
}

/**
 * The operations {@link defineReplies} produces.
 *
 * @since 0.7.0
 */
export interface ReplyOps<Resource, E, R> {
  /**
   * Answer a node the viewer can read, or start a thread. Fails
   * `NodeNotFound` for a node they can't read or whose root they can't;
   * {@link ReplyTargetRequired} for no node on a leaf that can't start
   * threads; {@link ReplyDepthExceeded} past `maxDepth`; and as the leaf's
   * own `create` does.
   */
  readonly create: (
    input: ReplyCreate,
  ) => Effect.Effect<
    ChainWrite,
    | NodeNotFound
    | ReplyDepthExceeded
    | ReplyTargetRequired
    | Unauthorized
    | Forbidden
    | WriteRejected
    | NodeAlreadyExists
    | VersionConflict
    | E,
    R
  >;
  /** One reply or thread start, through every read gate; `NodeNotFound` otherwise. */
  readonly get: (id: string) => Effect.Effect<Resource, NodeNotFound | E, R>;
  /**
   * A root's replies, after the root gate (`NodeNotFound` for a root the
   * viewer can't read, or a node of the replying leaf that is itself a
   * reply). The page is clamped to `MAX_PAGE_LIMIT`; an unsortable order
   * fails `InvalidListOrder`.
   */
  readonly listByTarget: (
    request: ReplyListRequest,
  ) => Effect.Effect<Page<Resource>, NodeNotFound | InvalidListOrder | E, R>;
}

const declarationProblem = <E, R>(
  type: string,
  definition: {
    readonly targets: { readonly [type: string]: ReplyTarget<E, R> };
    readonly startsThreads: boolean;
    readonly maxDepth: number;
  },
): Option.Option<string> => {
  if (!Number.isSafeInteger(definition.maxDepth) || definition.maxDepth < 0) {
    return Option.some(`maxDepth must be a non-negative safe integer, not ${definition.maxDepth}`);
  }
  if (Record.has(definition.targets, type)) {
    return Option.some("a leaf is not its own target: declare startsThreads instead");
  }
  return !definition.startsThreads && Record.isEmptyReadonlyRecord(definition.targets)
    ? Option.some("no target and startsThreads is off, so nothing could be created")
    : Option.none();
};

/**
 * Bind a replies family over its leaf. Throws {@link ReplyDeclarationError}
 * for a `maxDepth` that is not a non-negative safe integer, the leaf among
 * its own `targets`, or a family that could create nothing.
 *
 * @since 0.7.0
 */
export const defineReplies = <Resource, E, R>(
  definition: RepliesDefinition<Resource, E, R>,
): ReplyOps<Resource, E, R> => {
  const { replies, policy, moderation, targets } = definition;
  const type = replies.type;
  const startsThreads = definition.startsThreads ?? false;
  const maxDepth = definition.maxDepth ?? Number.MAX_SAFE_INTEGER;
  const problem = declarationProblem(type, { targets, startsThreads, maxDepth });
  if (Option.isSome(problem)) {
    throw new ReplyDeclarationError({ message: `${type}: ${problem.value}` });
  }
  const gates = replyGates({
    type,
    get: replies.get,
    row: definition.leaves.get,
    targets,
    starters: startsThreads,
    admits: (viewer, row) =>
      moderation === undefined || canViewModerated(viewer, policy, moderation, row),
    admitted: (viewer) =>
      moderation === undefined ? always : moderationListFilter(viewer, policy, moderation),
    areaModerators: Option.fromUndefinedOr(definition.areaModerators),
  });

  /** Where an answer to `ref` sits, once the viewer may read it. */
  const placeUnder = Effect.fnUntraced(function* (
    viewer: Viewer,
    ref: { readonly type: string; readonly id: string },
  ) {
    const underRoot = { target: Option.some(ref), parentId: Option.none<string>(), depth: 0 };
    if (ref.type !== type) {
      yield* gates.targetReadable(viewer, ref);
      return underRoot;
    }
    const parent = yield* gates.readable(viewer, ref.id);
    if (Option.isNone(parent.target)) return underRoot;
    const depth = depthOf(parent.row) + 1;
    if (depth > maxDepth) {
      return yield* new ReplyDepthExceeded({ type, parentId: ref.id, maxDepth });
    }

    return { target: parent.target, parentId: Option.some(ref.id), depth };
  });

  const create = Effect.fn(`${type}.replies.create`)(function* (input: ReplyCreate) {
    const viewer = yield* knownViewerOf(definition.viewer);
    if (Option.isSome(input.replyTo)) {
      return yield* replies.create(placed(input, yield* placeUnder(viewer, input.replyTo.value)));
    }
    if (!startsThreads) return yield* new ReplyTargetRequired({ type });
    return yield* replies.create(
      placed(input, { target: Option.none(), parentId: Option.none(), depth: 0 }),
    );
  });

  const get = Effect.fn(`${type}.replies.get`)(function* (id: string) {
    return (yield* gates.readable(yield* knownViewerOf(definition.viewer), id)).resource;
  });

  const listByTarget = Effect.fn(`${type}.replies.listByTarget`)(function* (
    request: ReplyListRequest,
  ) {
    const viewer = yield* knownViewerOf(definition.viewer);
    return yield* replies.list(yield* gates.threadPage(viewer, request));
  });

  return { create, get, listByTarget };
};
