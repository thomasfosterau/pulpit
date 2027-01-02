/**
 * The gates and the placing every reply family shares: `./Replies` and its
 * preset `./Comments`. A reply reads only when its leaf's own `get` serves
 * it, the family's `admits` rule does, and the viewer can read the thing it
 * hangs off (`SEC-AUTH-ENUM-001`).
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import type { AreaModerators } from "../Access.ts";
import { always, and, eq, or, MAX_PAGE_LIMIT, type ListFilter } from "../Filter.ts";
import { NodeNotFound, type ChainState, type ColumnValue } from "../VersionChain.ts";
import type { Viewer } from "../Viewer.ts";

/** @internal */
export interface ReadableTarget<E, R> {
  readonly get: (id: string) => Effect.Effect<unknown, NodeNotFound | E, R>;
}

/** What a reply hangs off: a node of a target leaf, or the node that starts its thread. @internal */
export interface TargetRef {
  readonly type: string;
  readonly id: string;
}

/** A row's columns, typed structurally: an internal module sits below `./Subtype`. @internal */
export interface ReplyColumns {
  readonly [column: string]: ColumnValue;
}

/** @internal */
export interface ReplyGates<Resource, Row extends ReplyColumns, E, R> {
  readonly type: string;
  /** The leaf's own gated read. */
  readonly get: (id: string) => Effect.Effect<Resource, NodeNotFound | E, R>;
  /** The leaf's row, ungated: read only after `get` has served it. */
  readonly row: (id: string) => Effect.Effect<Option.Option<Row>, E, R>;
  readonly targets: { readonly [type: string]: ReadableTarget<E, R> };
  /** Whether a node of this leaf may hang off nothing, and so start a thread of its own. */
  readonly starters: boolean;
  /** The family's own rule on a row, and the same rule as a list filter. */
  readonly admits: (viewer: Viewer, row: Row) => boolean;
  readonly admitted: (viewer: Viewer) => ListFilter;
  /** Who else the rule admits: the moderators of a row's area. */
  readonly areaModerators: Option.Option<AreaModerators<E, R>>;
}

/** @internal */
export interface ReplyListing<Order> {
  readonly targetType: string;
  readonly targetId: string;
  readonly parentId: Option.Option<Option.Option<string>>;
  readonly limit: number;
  readonly offset: number;
  readonly includeDeleted: boolean;
  readonly orderBy?: ReadonlyArray<Order>;
}

/** What a row hangs off: none for a thread's start. A malformed pair fails, so it reads to nobody. */
const targetOf = (row: ReplyColumns): Option.Option<Option.Option<TargetRef>> => {
  const type = row["targetType"];
  const id = row["targetId"];
  if (Predicate.isString(type) && Predicate.isString(id)) {
    return Option.some(Option.some({ type, id }));
  }
  return Predicate.isNullish(type) && Predicate.isNullish(id)
    ? Option.some(Option.none())
    : Option.none();
};

/** A row's stored depth; a value that is no number reads as past every limit. @internal */
export const depthOf = (row: ReplyColumns): number => {
  const depth = row["depth"];
  return Predicate.isNumber(depth) ? depth : Number.POSITIVE_INFINITY;
};

/** @internal */
export const replyGates = <Resource, Row extends ReplyColumns, E, R>(
  family: ReplyGates<Resource, Row, E, R>,
) => {
  const { type } = family;

  /** A node through the leaf's own read and the family's rule, with what it hangs off. */
  const admittedRow = Effect.fnUntraced(function* (viewer: Viewer, id: string) {
    const resource = yield* family.get(id);
    const found = yield* Effect.filter(Option.toArray(yield* family.row(id)), (row) =>
      family.admits(viewer, row)
        ? Effect.succeed(true)
        : Option.match(family.areaModerators, {
            onNone: () => Effect.succeed(false),
            onSome: (moderators) => moderators.admits(viewer, row),
          }),
    );
    const read = Option.flatMap(Array.head(found), (row) =>
      Option.map(targetOf(row), (target) => ({ resource, row, target })),
    );
    if (Option.isNone(read)) return yield* new NodeNotFound({ type, id });

    return read.value;
  });

  /** The target gate: a target leaf's own read, or a readable thread start of this leaf. */
  const targetReadable = (
    viewer: Viewer,
    ref: TargetRef,
  ): Effect.Effect<void, NodeNotFound | E, R> => {
    const missing = new NodeNotFound(ref);
    if (family.starters && ref.type === type) {
      return Effect.flatMap(admittedRow(viewer, ref.id), (start) =>
        Option.isNone(start.target) ? Effect.void : Effect.fail(missing),
      );
    }
    // `Record.get` reads own keys only: the type comes off the wire.
    return Option.match(Record.get(family.targets, ref.type), {
      onNone: () => Effect.fail(missing),
      onSome: (target) => Effect.asVoid(target.get(ref.id)),
    });
  };

  /** A node through every gate, or `NodeNotFound`. */
  const readable = Effect.fnUntraced(function* (viewer: Viewer, id: string) {
    const read = yield* admittedRow(viewer, id);
    const missing = new NodeNotFound({ type, id });
    if (Option.isSome(read.target)) {
      yield* Effect.mapError(targetReadable(viewer, read.target.value), () => missing);
    } else if (!family.starters) return yield* missing;

    return read;
  });

  /** The leaf's list request for one page of a thread, once the viewer may read its root. */
  const threadPage = Effect.fnUntraced(function* <Order>(
    viewer: Viewer,
    request: ReplyListing<Order>,
  ) {
    yield* targetReadable(viewer, { type: request.targetType, id: request.targetId });
    const parent = Option.match(request.parentId, {
      onNone: (): ListFilter => always,
      onSome: Option.match({
        onNone: (): ListFilter => eq("depth", 0),
        onSome: (id) => eq("parentId", id),
      }),
    });

    return {
      where: and(
        eq("targetType", request.targetType),
        eq("targetId", request.targetId),
        or(
          family.admitted(viewer),
          ...Array.map(Option.toArray(family.areaModerators), (moderators) =>
            moderators.filter(viewer),
          ),
        ),
        parent,
      ),
      includeDeleted: request.includeDeleted,
      limit: Math.min(request.limit, MAX_PAGE_LIMIT),
      offset: request.offset,
      orderBy: request.orderBy ?? [],
    };
  });

  return { targetReadable, readable, threadPage };
};

/** A node's create request with its place in the thread, which overrides whatever `state` says of it. @internal */
export const placed = (
  input: { readonly id: Option.Option<string>; readonly state: ChainState },
  place: {
    readonly target: Option.Option<TargetRef>;
    readonly parentId: Option.Option<string>;
    readonly depth: number;
  },
) => ({
  id: input.id,
  state: {
    ...input.state,
    targetType: Option.getOrNull(Option.map(place.target, (target) => target.type)),
    targetId: Option.getOrNull(Option.map(place.target, (target) => target.id)),
    parentId: Option.getOrNull(place.parentId),
    depth: place.depth,
  },
});
