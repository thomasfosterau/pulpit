/**
 * **Ordered collections** — positioned members of a parent
 * node: a list's items, an album's media, a byline's authors, a menu's
 * entries.
 *
 * The behavioural spec is website's ordered list items (a reorder appends
 * a parent version) and in-the-dark's list entries (an updatable position
 * beside the chain), with their tests.
 *
 * ## The model
 *
 * Both models, opt-in per family, over **one store seam**
 * ({@link CollectionStore}), which holds each member's position:
 *
 * - **`mutable`** (the default): the order is state beside the chain, like
 *   an edge. A write changes the store and nothing else.
 * - **`versioned`**: every write also appends a parent version through the
 *   parent leaf's own `update`, recording the whole order (the member ids,
 *   in order, with any `data`) in a declared parent column, so `VERSION-CHAIN-001` covers it
 *   and history shows each reorder. After the parent's `restoreVersion`,
 *   {@link CollectionOps.resync} replaces the store's order with the one
 *   the restored version records, keeping only the members the writer can
 *   read, as `append` does.
 *
 *   That column holds the id of every member, the ones a reader of the
 *   parent may not be able to read included, so it must stay out of the
 *   parent's viewer-facing resource (`EDGE-001`): wrap the parent leaf's
 *   `toResource` with {@link hideRecordedOrder}. The parent's history
 *   (`getVersion`, `compare`) still shows it, behind the write gate
 *   (`READ-009`).
 *
 * ## The gates
 *
 * - **Reads** go through the parent's read gate (`get`): a hidden parent is
 *   `NodeNotFound`, never `Forbidden` (`SEC-AUTH-ENUM-001`). Each member is
 *   read through the member leaf's own gate (`getMany`), and one the viewer
 *   can't read is omitted, from the page and from its total, as `EDGE-001`
 *   omits an edge with a hidden end.
 * - **Writes** pass the parent's write gate (`authorize`), and a member must
 *   be one the writer can read (`NodeNotFound` otherwise).
 * - A collection holds at most {@link MAX_COLLECTION_SIZE} members, so every
 *   read and reorder is one bounded read (`SEC-INPUT-003`).
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/structure.md#collections.
 *
 * @copyright Thomas Foster
 * @module pulpit/collections
 * @since 0.1.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { Page } from "./Filter.ts";
import type { WriteRejected } from "./Hooks.ts";
import type { LeafRow, SubtypeOps } from "./Subtype.ts";
import type { Forbidden, Unauthorized } from "./Viewer.ts";
import {
  NodeNotFound,
  type ColumnValue,
  type StaleVersion,
  type VersionChain,
  type VersionConflict,
} from "./VersionChain.ts";
import { snapshotOf } from "./internal/chain-reads.ts";
import { MAX_MEMBERS, membersPage, orderOf as readOrder } from "./internal/collection-read.ts";

/**
 * The most members a collection holds (`SEC-INPUT-003`): every read and
 * reorder reads the whole order once, so it is bounded.
 *
 * @since 0.1.0
 */
export const MAX_COLLECTION_SIZE = MAX_MEMBERS;

// ── Errors ────────────────────────────────────────────────────────────

/**
 * The member is already in the collection: the wire's 409.
 *
 * @since 0.1.0
 */
export class AlreadyMember extends Schema.TaggedError<
  AlreadyMember,
  { readonly brand: unique symbol }
>()("AlreadyMember", {
  parentId: Schema.String,
  memberId: Schema.String,
}) {}

/**
 * The member is not in the collection: the wire's 404.
 *
 * @since 0.1.0
 */
export class NotMember extends Schema.TaggedError<NotMember, { readonly brand: unique symbol }>()(
  "NotMember",
  {
    parentId: Schema.String,
    memberId: Schema.String,
  },
) {}

/**
 * The collection already holds {@link MAX_COLLECTION_SIZE} members: the
 * wire's 409.
 *
 * @since 0.1.0
 */
export class CollectionFull extends Schema.TaggedError<
  CollectionFull,
  { readonly brand: unique symbol }
>()("CollectionFull", {
  parentId: Schema.String,
  max: Schema.Finite,
}) {}

// ── The seam ──────────────────────────────────────────────────────────

/**
 * One member's place in a collection, and what the family keeps about it
 * there: a photo's crop in this album, say. `data` is about this membership,
 * not the member, so the same node in another collection has its own.
 *
 * @since 0.1.0
 */
export interface CollectionEntry {
  readonly memberId: string;
  readonly position: number;
  /** A JSON object the kernel stores and returns without reading it. */
  readonly data: Option.Option<Schema.JsonObject>;
}

/**
 * The membership table an application supplies, keyed
 * `(parent_id, member_id)` with both foreign keys cascading. A store seam:
 * no policy, never opens a transaction, fails only with its `E`. See docs/seams.md.
 *
 * @since 0.1.0
 */
export interface CollectionStore<E, R> {
  /**
   * The parent's members, by position then member id, at most `limit`
   * (never more than {@link MAX_COLLECTION_SIZE} + 1, so the caller can
   * tell a full collection).
   */
  readonly entries: (
    parentId: string,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<CollectionEntry>, E, R>;
  /** Replace the parent's whole order with `entries` (positions `0…n-1`), each one's `data` included, in one statement. */
  readonly replace: (
    parentId: string,
    entries: ReadonlyArray<CollectionEntry>,
  ) => Effect.Effect<void, E, R>;
}

// ── The operations ────────────────────────────────────────────────────

/**
 * How a family keeps its order: beside the chain (`mutable`, the default)
 * or in a parent column, versioned with the parent (`versioned`).
 *
 * @since 0.1.0
 */
export type CollectionMode<E, R> =
  | { readonly kind: "mutable" }
  | {
      readonly kind: "versioned";
      /**
       * The parent column recording the order: a `jsonb` array of the member
       * ids, in order, one with `data` as `{ id, data }`. Keep it out of the parent's resource with
       * {@link hideRecordedOrder} (`EDGE-001`).
       */
      readonly column: string;
      /** The parent leaf's version chain, read (ungated) by `resync` for the restored order. */
      readonly chain: VersionChain<E, R>;
    };

/**
 * One family's collection: the parent and member leaves' gated operations,
 * the store and the mode.
 *
 * @since 0.1.0
 */
export interface CollectionDefinition<Parent, Member, E, R> {
  /** The family's name, traced as `${type}.<operation>`. */
  readonly type: string;
  /** The parent leaf: `get` gates a read, `authorize` a write, `update` records a versioned order. */
  readonly parent: Pick<SubtypeOps<Parent, E, R>, "get" | "authorize" | "update">;
  /** The member leaf's gated batch read. */
  readonly members: Pick<SubtypeOps<Member, E, R>, "getMany">;
  readonly store: CollectionStore<E, R>;
  /** The order's model; `mutable` when omitted. */
  readonly mode?: CollectionMode<E, R>;
}

/**
 * One member as a read returns it: its id, its position among the members
 * the viewer can see (from 0), and the member resource.
 *
 * @since 0.1.0
 */
export interface CollectionMember<Member> {
  readonly memberId: string;
  readonly index: number;
  readonly resource: Member;
  /** What {@link CollectionOps.setData} last recorded for the member here. */
  readonly data: Option.Option<Schema.JsonObject>;
}

type WriteFailure =
  | Unauthorized
  | Forbidden
  | NodeNotFound
  | WriteRejected
  | StaleVersion
  | VersionConflict;

/**
 * The operations {@link defineCollection} produces.
 *
 * @since 0.1.0
 */
export interface CollectionOps<Member, E, R> {
  /**
   * One page of the members the viewer can read, in order, with their
   * total: the parent's read gate first (`NodeNotFound`), each member
   * through its own leaf's, a hidden one omitted. The limit is clamped to
   * `[1, MAX_PAGE_LIMIT]`.
   */
  readonly list: (
    parentId: string,
    request: { readonly limit: number; readonly offset: number },
  ) => Effect.Effect<Page<CollectionMember<Member>>, NodeNotFound | E, R>;
  /**
   * Add `memberId` at the end. Fails the parent's write gate, `NodeNotFound`
   * for a member the writer can't read, {@link AlreadyMember} and
   * {@link CollectionFull}; on a versioned family, the parent `update`'s
   * failures too.
   */
  readonly append: (
    parentId: string,
    memberId: string,
  ) => Effect.Effect<void, WriteFailure | AlreadyMember | CollectionFull | E, R>;
  /**
   * Move `memberId` to `index` (clamped to the order's bounds), shifting the
   * members between. Fails the parent's write gate and {@link NotMember}.
   */
  readonly move: (
    parentId: string,
    memberId: string,
    index: number,
  ) => Effect.Effect<void, WriteFailure | NotMember | E, R>;
  /** Remove `memberId`. Fails the parent's write gate and {@link NotMember}. */
  readonly remove: (
    parentId: string,
    memberId: string,
  ) => Effect.Effect<void, WriteFailure | NotMember | E, R>;
  /**
   * Record `data` about `memberId`'s place in this collection, or clear it
   * with none; the member itself is untouched. On a versioned family this
   * appends a parent version, so an earlier value can be restored. Fails the
   * parent's write gate and {@link NotMember}.
   *
   * The kernel doesn't read `data`: decode a client's with a schema first,
   * which also bounds its size.
   */
  readonly setData: (
    parentId: string,
    memberId: string,
    data: Option.Option<Schema.JsonObject>,
  ) => Effect.Effect<void, WriteFailure | NotMember | E, R>;
  /**
   * The `data` recorded for `memberId`, behind the gates `list` applies: a
   * parent or member the viewer can't read, and one that isn't in the
   * collection, are each `NodeNotFound` (`SEC-AUTH-ENUM-001`).
   */
  readonly dataOf: (
    parentId: string,
    memberId: string,
  ) => Effect.Effect<Option.Option<Schema.JsonObject>, NodeNotFound | E, R>;
  /**
   * A versioned family's store order replaced by the order the parent's
   * head records (after the parent's `restoreVersion`), behind the parent's
   * write gate, keeping only the members the writer can read (as `append`
   * checks). A mutable family, or a head recording no order, leaves the
   * store as it is.
   */
  readonly resync: (
    parentId: string,
  ) => Effect.Effect<void, Unauthorized | Forbidden | NodeNotFound | E, R>;
}

/**
 * Wrap a parent leaf's `toResource` so the row it maps no longer carries a
 * versioned collection's order `column`: the recorded order names every
 * member, the ones the viewer can't read included, so it must never reach
 * a reader of the parent (`EDGE-001`). The chain still records it, so
 * {@link CollectionOps.resync} reads it back.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { hideRecordedOrder } from "@thomasfosterau/pulpit/Collections";
 *
 * const toResource = hideRecordedOrder("memberOrder", (row) => row);
 * const row = { id: "l-1", version: 2n, action: "update", title: "Ferns", memberOrder: ["i-1"] } as const;
 * deepStrictEqual(toResource(row), { id: "l-1", version: 2n, action: "update", title: "Ferns" });
 * ```
 *
 * @since 0.1.0
 */
export const hideRecordedOrder =
  <Resource, Args extends ReadonlyArray<unknown>>(
    column: string,
    toResource: (row: LeafRow, ...args: Args) => Resource,
  ): ((row: LeafRow, ...args: Args) => Resource) =>
  (row, ...args) => {
    const { [column]: _recorded, ...rest } = row;
    return toResource({ ...rest, id: row.id, version: row.version, action: row.action }, ...args);
  };

/** A member and its `data`, its position being where it stands in the array. */
type Placed = Omit<CollectionEntry, "position">;

/** The order with positions `0…n-1`. */
const renumber = (order: ReadonlyArray<Placed>): ReadonlyArray<CollectionEntry> =>
  Array.map(order, ({ memberId, data }, position) => ({ memberId, position, data }));

const isAt = (memberId: string) => (entry: Placed) => entry.memberId === memberId;

/** An entry as a versioned family's column records it: the bare id, or the id with its `data`. */
const recordOf = ({ memberId, data }: Placed): Schema.Json =>
  Option.match(data, {
    onNone: () => memberId,
    onSome: (value) => ({ id: memberId, data: value }),
  });

const decodeRecord = Schema.decodeUnknownOption(
  Schema.Union([Schema.String, Schema.Struct({ id: Schema.String, data: Schema.JsonObject })]),
);

/** Read back an order {@link recordOf} wrote, skipping anything else the column was given. */
const placedOf = (column: ReadonlyArray<ColumnValue>): ReadonlyArray<Placed> =>
  Array.dedupeWith(
    Array.map(Array.getSomes(Array.map(column, (value) => decodeRecord(value))), (record): Placed =>
      Predicate.isString(record)
        ? { memberId: record, data: Option.none() }
        : { memberId: record.id, data: Option.some(record.data) },
    ),
    (left, right) => left.memberId === right.memberId,
  );

/**
 * Bind one family's collection operations. Every operation is traced as
 * `${type}.<operation>`, and the writes run in the caller's transaction (a
 * versioned family's store write and parent append commit together).
 *
 * @since 0.1.0
 */
export const defineCollection = <Parent, Member, E, R>(
  definition: CollectionDefinition<Parent, Member, E, R>,
): CollectionOps<Member, E, R> => {
  const { type, parent, members, store } = definition;
  const mode: CollectionMode<E, R> = definition.mode ?? { kind: "mutable" };

  /** The whole order (one bounded read). */
  const orderOf = (parentId: string) => readOrder(store, parentId);

  /** Write the new order to the store and, on a versioned family, to the parent's chain. */
  const commit = Effect.fnUntraced(function* (parentId: string, order: ReadonlyArray<Placed>) {
    yield* store.replace(parentId, renumber(order));
    if (mode.kind === "versioned") {
      yield* parent.update({ id: parentId, patch: { [mode.column]: Array.map(order, recordOf) } });
    }
  });

  /** The members of `order` the viewer can read, by id. */
  const readableOf = (order: ReadonlyArray<Placed>) => {
    const ids = Array.map(order, (entry) => entry.memberId);
    return Array.isReadonlyArrayNonEmpty(ids)
      ? members.getMany(ids)
      : Effect.succeed(HashMap.empty<string, Member>());
  };

  const list = Effect.fn(`${type}.list`)(function* (
    parentId: string,
    request: { readonly limit: number; readonly offset: number },
  ) {
    // A parent the viewer can't read is missing to them (SEC-AUTH-ENUM-001).
    yield* parent.get(parentId);
    return yield* membersPage(store, members.getMany, parentId, request);
  });

  /** A member's entry and the order it is in, behind the parent's write gate. */
  const placeOf = Effect.fnUntraced(function* (parentId: string, memberId: string) {
    yield* parent.authorize(parentId);
    const order = yield* orderOf(parentId);
    const entry = Array.findFirst(order, isAt(memberId));
    if (Option.isNone(entry)) return yield* new NotMember({ parentId, memberId });

    return { order, entry: entry.value };
  });

  const append = Effect.fn(`${type}.append`)(function* (parentId: string, memberId: string) {
    yield* parent.authorize(parentId);
    const readable = yield* members.getMany([memberId]);
    if (!HashMap.has(readable, memberId)) {
      return yield* new NodeNotFound({ type, id: memberId });
    }
    const order = yield* orderOf(parentId);
    if (Array.some(order, isAt(memberId))) return yield* new AlreadyMember({ parentId, memberId });
    if (order.length >= MAX_COLLECTION_SIZE) {
      return yield* new CollectionFull({ parentId, max: MAX_COLLECTION_SIZE });
    }
    return yield* commit(parentId, [...order, { memberId, data: Option.none() }]);
  });

  const move = Effect.fn(`${type}.move`)(function* (
    parentId: string,
    memberId: string,
    index: number,
  ) {
    const { order, entry: moved } = yield* placeOf(parentId, memberId);
    const rest = Array.filter(order, (entry) => entry.memberId !== memberId);
    const at = Math.max(0, Math.min(Number.isFinite(index) ? Math.trunc(index) : 0, rest.length));
    return yield* commit(parentId, [...rest.slice(0, at), moved, ...rest.slice(at)]);
  });

  const remove = Effect.fn(`${type}.remove`)(function* (parentId: string, memberId: string) {
    const { order } = yield* placeOf(parentId, memberId);
    return yield* commit(
      parentId,
      Array.filter(order, (entry) => entry.memberId !== memberId),
    );
  });

  const setData = Effect.fn(`${type}.setData`)(function* (
    parentId: string,
    memberId: string,
    data: Option.Option<Schema.JsonObject>,
  ) {
    const { order } = yield* placeOf(parentId, memberId);
    return yield* commit(
      parentId,
      Array.map(order, (entry) => (entry.memberId === memberId ? { memberId, data } : entry)),
    );
  });

  const dataOf = Effect.fn(`${type}.dataOf`)(function* (parentId: string, memberId: string) {
    yield* parent.get(parentId);
    const entry = Array.findFirst(yield* orderOf(parentId), isAt(memberId));
    const readable = yield* readableOf(Option.toArray(entry));
    if (Option.isNone(entry) || !HashMap.has(readable, memberId)) {
      return yield* new NodeNotFound({ type, id: memberId });
    }

    return entry.value.data;
  });

  const resync = Effect.fn(`${type}.resync`)(function* (parentId: string) {
    yield* parent.authorize(parentId);
    if (mode.kind !== "versioned") return;
    const head = yield* mode.chain.head(parentId);
    if (Option.isNone(head)) return;
    const snapshot = yield* snapshotOf(mode.chain, parentId, head.value.version);
    const recorded = Option.flatMap(snapshot, (version) => {
      const value = version.state[mode.column] ?? null;
      return Array.isArray<ColumnValue>(value) ? Option.some(value) : Option.none();
    });
    if (Option.isNone(recorded)) return;
    const order = Array.take(placedOf(recorded.value), MAX_COLLECTION_SIZE);
    // Gate parity with `append`: the column is writable through the parent's
    // own `update`, so keep only the members the writer can read.
    const readable = yield* readableOf(order);
    yield* store.replace(
      parentId,
      renumber(Array.filter(order, (entry) => HashMap.has(readable, entry.memberId))),
    );
  });

  return { list, append, move, remove, setData, dataOf, resync };
};
