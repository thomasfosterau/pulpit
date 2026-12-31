/**
 * Ordered collections: both models over one store seam (the
 * order beside the chain, the default, and the order versioned with the
 * parent), the parent's read gate on a read and its write gate on a write,
 * and a member the viewer can't read omitted from the page and its total.
 *
 * @module tests/collections
 */

import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import {
  defineCollection,
  hideRecordedOrder,
  MAX_COLLECTION_SIZE,
  type CollectionMode,
} from "../src/Collections.ts";
import { ownedAccess } from "../src/Access.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import type { Viewer } from "../src/Viewer.ts";
import {
  makeInMemoryVersionChain,
  makeInMemoryCollectionStore,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
} from "../src/testing.ts";
import { gardeneriaPolicy, member, NOW, otherMember } from "./fixtures.ts";

const tagOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);

    return Exit.isFailure(exit)
      ? Option.map(Exit.findErrorOption(exit), (value) => value._tag)
      : Option.none();
  });

const setup = (versioned = false) => {
  let viewer: Viewer = Option.some(member);
  const viewerOf = Effect.sync(() => viewer);
  const leaf = (type: string, columns: ReadonlyArray<string>) => {
    const chain = makeInMemoryVersionChain("list-items");
    const ops = defineSubtype({
      type,
      access: ownedAccess(),
      chain,
      leaves: makeInMemoryLeafStore(chain, { columns, now: NOW }),
      viewer: viewerOf,
      policy: gardeneriaPolicy,
      followers: makeInMemoryFollowers([]),
      toResource: hideRecordedOrder("memberOrder", (row: LeafRow) => row),
    });
    return { chain, ops };
  };
  const lists = leaf("lists", ["visibility", "memberOrder"]);
  const items = leaf("items", ["visibility"]);
  const store = makeInMemoryCollectionStore();
  const mode: CollectionMode<never, never> = versioned
    ? { kind: "versioned", column: "memberOrder", chain: lists.chain }
    : { kind: "mutable" };
  const collection = defineCollection({
    type: "list-items",
    parent: lists.ops,
    members: items.ops,
    store,
    mode,
  });
  const as = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = who;
      return effect;
    });
  const create = (ops: typeof lists.ops, visibility: string) =>
    Effect.map(
      as(Option.some(member), ops.create({ id: Option.none(), state: { visibility } })),
      ({ id }) => id,
    );
  const order = (parentId: string, who: Viewer = Option.some(member)) =>
    Effect.gen(function* () {
      return (yield* as(who, collection.list(parentId, { limit: 100, offset: 0 }))).rows.map(
        (row) => row.memberId,
      );
    });
  return { lists, items, store, collection, as, create, order };
};

describe("defineCollection — mutable order (the default)", () => {
  it.effect("appends, moves and removes members in order, beside the chain", () =>
    Effect.gen(function* () {
      const { lists, items, collection, as, create, order } = setup();
      const list = yield* create(lists.ops, "public");
      const [left, right, character] = yield* Effect.all(
        [create(items.ops, "public"), create(items.ops, "public"), create(items.ops, "public")],
        { concurrency: "unbounded" },
      );
      const me = Option.some(member);
      yield* as(me, collection.append(list, left ?? ""));
      yield* as(me, collection.append(list, right ?? ""));
      yield* as(me, collection.append(list, character ?? ""));
      expect(yield* order(list)).toEqual([left, right, character]);
      yield* as(me, collection.move(list, character ?? "", 0));
      expect(yield* order(list)).toEqual([character, left, right]);
      yield* as(me, collection.move(list, character ?? "", 99));
      expect(yield* order(list)).toEqual([left, right, character]);
      yield* as(me, collection.remove(list, right ?? ""));
      expect(yield* order(list)).toEqual([left, character]);
      // The parent's chain never moved: the order lives beside it.
      expect(lists.chain.rows().filter((row) => row.id === list)).toHaveLength(1);
    }),
  );

  it.effect("refuses a duplicate, a missing member, and a member the writer can't read", () =>
    Effect.gen(function* () {
      const { lists, items, collection, as, create } = setup();
      const list = yield* create(lists.ops, "public");
      const createText = yield* create(items.ops, "public");
      const me = Option.some(member);
      yield* as(me, collection.append(list, createText));
      expect(yield* tagOf(as(me, collection.append(list, createText)))).toEqual(
        Option.some("AlreadyMember"),
      );
      expect(yield* tagOf(as(me, collection.move(list, "nope", 0)))).toEqual(
        Option.some("NotMember"),
      );
      expect(yield* tagOf(as(me, collection.remove(list, "nope")))).toEqual(
        Option.some("NotMember"),
      );
      expect(yield* tagOf(as(me, collection.append(list, "missing")))).toEqual(
        Option.some("NodeNotFound"),
      );
    }),
  );

  it.effect("gates a member's data as the collection's own reads and writes are", () =>
    Effect.gen(function* () {
      const { lists, items, collection, as, create } = setup();
      const list = yield* create(lists.ops, "public");
      const closed = yield* create(lists.ops, "private");
      const shown = yield* create(items.ops, "public");
      const hidden = yield* create(items.ops, "private");
      const me = Option.some(member);
      const stranger = Option.some(otherMember);
      const data = Option.some({ note: "ours" });
      yield* as(me, collection.append(list, shown));
      yield* as(me, collection.append(list, hidden));
      yield* as(me, collection.append(closed, shown));
      yield* as(me, collection.setData(list, shown, data));
      expect(yield* as(stranger, collection.dataOf(list, shown))).toEqual(data);
      // The same item in another list has its own.
      expect(yield* as(me, collection.dataOf(closed, shown))).toEqual(Option.none());
      const refused = [
        [as(stranger, collection.dataOf(list, hidden)), "NodeNotFound"],
        [as(stranger, collection.dataOf(closed, shown)), "NodeNotFound"],
        [as(me, collection.dataOf(list, "nope")), "NodeNotFound"],
        [as(stranger, collection.setData(list, shown, Option.none())), "Forbidden"],
        [as(me, collection.setData(list, "nope", data)), "NotMember"],
      ] as const;
      yield* Effect.forEach(
        refused,
        ([effect, tag]) =>
          Effect.map(tagOf<unknown, { readonly _tag: string }>(effect), (found) =>
            expect(found).toEqual(Option.some(tag)),
          ),
        { concurrency: 1 },
      );
    }),
  );

  it.effect("gates a write on the parent's write gate", () =>
    Effect.gen(function* () {
      const { lists, items, collection, as, create } = setup();
      const list = yield* create(lists.ops, "public");
      const createText = yield* create(items.ops, "public");
      expect(
        yield* tagOf(as(Option.some(otherMember), collection.append(list, createText))),
      ).toEqual(Option.some("Forbidden"));
      expect(yield* tagOf(as(Option.none(), collection.append(list, createText)))).toEqual(
        Option.some("Unauthorized"),
      );
    }),
  );

  it.effect(
    "reads through the parent's gate, and omits a hidden member from the page and its total",
    () =>
      Effect.gen(function* () {
        const { lists, items, collection, as, create, order } = setup();
        const open = yield* create(lists.ops, "public");
        const hiddenList = yield* create(lists.ops, "private");
        const shown = yield* create(items.ops, "public");
        const hiddenItem = yield* create(items.ops, "private");
        const me = Option.some(member);
        yield* as(me, collection.append(open, shown));
        yield* as(me, collection.append(open, hiddenItem));
        const stranger = Option.some(otherMember);
        expect(yield* order(open, stranger)).toEqual([shown]);
        const page = yield* as(stranger, collection.list(open, { limit: 10, offset: 0 }));
        expect(page.total).toBe(1);
        expect(
          yield* tagOf(as(stranger, collection.list(hiddenList, { limit: 10, offset: 0 }))),
        ).toEqual(Option.some("NodeNotFound"));
        // The owner reads both, with indexes in order.
        const owned = yield* as(me, collection.list(open, { limit: 1, offset: 1 }));
        expect([owned.total, owned.rows.map((row) => [row.memberId, row.index])]).toEqual([
          2,
          [[hiddenItem, 1]],
        ]);
        yield* Effect.forEach(
          [Number.NaN, Number.POSITIVE_INFINITY],
          (value) =>
            Effect.map(
              as(me, collection.list(open, { limit: value, offset: value })),
              (nonFinite) => {
                expect([
                  nonFinite.total,
                  nonFinite.rows.map((row) => [row.memberId, row.index]),
                ]).toEqual([
                  2,
                  [
                    [shown, 0],
                    [hiddenItem, 1],
                  ],
                ]);
              },
            ),
          { concurrency: 1, discard: true },
        );
      }),
  );

  it.effect("refuses a member past MAX_COLLECTION_SIZE", () =>
    Effect.gen(function* () {
      const { lists, items, store, collection, as, create } = setup();
      const list = yield* create(lists.ops, "public");
      const createText = yield* create(items.ops, "public");
      yield* store.replace(
        list,
        Array.from({ length: MAX_COLLECTION_SIZE }, (_, position) => ({
          memberId: `m-${position}`,
          position,
          data: Option.none(),
        })),
      );
      expect(yield* tagOf(as(Option.some(member), collection.append(list, createText)))).toEqual(
        Option.some("CollectionFull"),
      );
    }),
  );
});

describe("defineCollection — order versioned with the parent", () => {
  it.effect("records each change as a parent version, and resyncs the store after a restore", () =>
    Effect.gen(function* () {
      const { lists, items, collection, as, create, order } = setup(true);
      const list = yield* create(lists.ops, "public");
      const firstCreateText = yield* create(items.ops, "public");
      const secondCreateText = yield* create(items.ops, "public");
      const me = Option.some(member);
      yield* as(me, collection.append(list, firstCreateText));
      yield* as(me, collection.append(list, secondCreateText));
      yield* as(me, collection.move(list, secondCreateText, 0));
      const versions = lists.chain.rows().filter((row) => row.id === list);
      expect(versions.map((row) => row.version)).toEqual([0n, 1n, 2n, 3n]);
      expect(yield* order(list)).toEqual([secondCreateText, firstCreateText]);
      // Restore the version recording [a, b], then resync the store from it.
      yield* as(me, lists.ops.restoreVersion(list, 2n));
      expect(yield* order(list)).toEqual([secondCreateText, firstCreateText]);
      yield* as(me, collection.resync(list));
      expect(yield* order(list)).toEqual([firstCreateText, secondCreateText]);
    }),
  );

  it.effect(
    "a member's data is a parent version, and comes back when that version is restored",
    () =>
      Effect.gen(function* () {
        const { lists, items, collection, as, create } = setup(true);
        const me = Option.some(member);
        const list = yield* create(lists.ops, "public");
        const firstCreateText = yield* create(items.ops, "public");
        const secondCreateText = yield* create(items.ops, "public");
        yield* as(me, collection.append(list, firstCreateText));
        yield* as(me, collection.append(list, secondCreateText));
        yield* as(me, collection.setData(list, firstCreateText, Option.some({ rotate: 90 })));
        // Moving the member keeps its data, and clearing it is one more version.
        yield* as(me, collection.move(list, firstCreateText, 1));
        const kept = lists.chain.rows().findLast((row) => row.id === list);
        expect(kept?.state["memberOrder"]).toEqual([
          secondCreateText,
          { id: firstCreateText, data: { rotate: 90 } },
        ]);
        yield* as(me, collection.setData(list, firstCreateText, Option.none()));
        expect(yield* as(me, collection.dataOf(list, firstCreateText))).toEqual(Option.none());
        yield* as(me, lists.ops.restoreVersion(list, kept?.version ?? 0n));
        yield* as(me, collection.resync(list));
        const { rows } = yield* as(me, collection.list(list, { limit: 10, offset: 0 }));
        expect(rows.map(({ memberId, data }) => [memberId, data])).toEqual([
          [secondCreateText, Option.none()],
          [firstCreateText, Option.some({ rotate: 90 })],
        ]);
      }),
  );

  it.effect("resync adopts only members the writer can read (gate parity with append)", () =>
    Effect.gen(function* () {
      const { lists, items, store, collection, as, create } = setup(true);
      const me = Option.some(member);
      const list = yield* create(lists.ops, "public");
      const createText = yield* create(items.ops, "public");
      // Another account's private item, which the list's owner can't read.
      const secret = yield* Effect.map(
        as(
          Option.some(otherMember),
          items.ops.create({ id: Option.none(), state: { visibility: "private" } }),
        ),
        ({ id }) => id,
      );
      // Planted through the parent's own generic update of the order column.
      yield* as(me, lists.ops.update({ id: list, patch: { memberOrder: [createText, secret] } }));
      yield* as(me, collection.resync(list));
      expect(
        Option.map(HashMap.get(store.rows(), list), (entries) =>
          entries.map((entry) => entry.memberId),
        ),
      ).toEqual(Option.some([createText]));
    }),
  );

  it.effect("keeps the recorded order out of the parent's resource (EDGE-001)", () =>
    Effect.gen(function* () {
      const { lists, items, collection, as, create } = setup(true);
      const me = Option.some(member);
      const list = yield* create(lists.ops, "public");
      const mine = yield* create(items.ops, "private");
      yield* as(me, collection.append(list, mine));
      // The chain records the order, so resync can read it back...
      const head = lists.chain.rows().findLast((row) => row.id === list);
      expect(head?.state["memberOrder"]).toEqual([mine]);
      // ...but another reader of the public list never sees the private member's id.
      const seen = yield* as(Option.some(otherMember), lists.ops.get(list));
      expect(seen["memberOrder"]).toBeUndefined();
      expect(
        yield* as(Option.some(otherMember), collection.list(list, { limit: 10, offset: 0 })),
      ).toMatchObject({ rows: [], total: 0 });
    }),
  );

  it.effect(
    "gates resync on the parent's write gate, and leaves a mutable family's store alone",
    () =>
      Effect.gen(function* () {
        const versioned = setup(true);
        const list = yield* versioned.create(versioned.lists.ops, "public");
        expect(
          yield* tagOf(versioned.as(Option.some(otherMember), versioned.collection.resync(list))),
        ).toEqual(Option.some("Forbidden"));
        const mutable = setup();
        const other = yield* mutable.create(mutable.lists.ops, "public");
        const createText = yield* mutable.create(mutable.items.ops, "public");
        yield* mutable.as(Option.some(member), mutable.collection.append(other, createText));
        yield* mutable.as(Option.some(member), mutable.collection.resync(other));
        expect(yield* mutable.order(other)).toEqual([createText]);
      }),
  );
});
