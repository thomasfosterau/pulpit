/**
 * The collection store against PostgreSQL, checked against
 * the kernel's `makeInMemoryCollectionStore` over the same calls: `replace`
 * rewriting a parent's whole order (a reorder, an append, a removal, an
 * emptying), `entries` by position then member id and at most `limit`, and
 * parents independent of each other. Beyond the fake, a member named twice
 * keeps its first entry, a malformed id names no node, and purging a member
 * or a parent cascades.
 */

import type { CollectionEntry } from "@thomasfosterau/pulpit/Collections";
import { makeInMemoryCollectionStore } from "@thomasfosterau/pulpit/testing";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeCollectionStore } from "../../src/Collections.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, collection, tables, tree } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const store = makeCollectionStore({ table: collection, client: Db });
let memory = makeInMemoryCollectionStore();

const node = (count: number) => `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`;
const [listA = "", listB = "", m1 = "", m2 = "", m3 = "", m4 = "", m5 = ""] = Array.map(
  [1, 2, 3, 4, 5, 6, 7],
  node,
);

beforeEach(() =>
  run(
    Effect.gen(function* () {
      memory = makeInMemoryCollectionStore();
      yield* truncate;
      yield* Effect.forEach(
        [1, 2, 3, 4, 5, 6, 7],
        (count) =>
          chains.links.create({
            id: Option.some(node(count)),
            state: { title: `link ${String(count)}`, href: null },
            actorId: Option.none(),
          }),
        { concurrency: 1 },
      );
    }),
  ),
);

const order = (...members: ReadonlyArray<string>): ReadonlyArray<CollectionEntry> =>
  Array.map(members, (memberId, position) => ({ memberId, position, data: Option.none() }));

const replaceBoth = (parentId: string, entries: ReadonlyArray<CollectionEntry>) =>
  Effect.gen(function* () {
    yield* run(store.replace(parentId, entries));
    yield* memory.replace(parentId, entries);
  });
const entriesBoth = (parentId: string, limit: number) =>
  Effect.gen(function* () {
    return {
      sql: yield* run(store.entries(parentId, limit)),
      memory: yield* memory.entries(parentId, limit),
    };
  });

describe("CollectionStore over PostgreSQL agrees with the in-memory store", () => {
  it.live("replace rewrites the whole order through reorders, removals and a refill", () =>
    Effect.forEach(
      [
        { entries: order(m1, m2, m3) },
        { entries: order(m3, m1, m2) },
        { entries: order(m1, m2, m4, m5) },
        {
          entries: [
            { memberId: m4, position: 0, data: Option.none() },
            { memberId: m2, position: 0, data: Option.none() },
            { memberId: m1, position: 1, data: Option.some({ crop: { x: 0.25 }, tags: [null] }) },
          ],
        },
        // The same members with one's data changed and the other's cleared.
        {
          entries: [
            { memberId: m4, position: 0, data: Option.some({ rotate: 90 }) },
            { memberId: m1, position: 1, data: Option.none() },
          ],
        },
        { entries: order() },
        { entries: order(m5, m4) },
      ],
      ({ entries }) =>
        Effect.gen(function* () {
          yield* replaceBoth(listA, entries);
          const read = yield* entriesBoth(listA, 10);
          expect(read.sql).toEqual(read.memory);
          expect(read.sql).toHaveLength(entries.length);
        }),
      { concurrency: 1 },
    ),
  );

  it.live("entries is at most limit, and none for a limit below one or an unknown parent", () =>
    Effect.gen(function* () {
      yield* replaceBoth(listA, order(m1, m2, m3, m4));
      const two = yield* entriesBoth(listA, 2);
      expect(two.sql).toEqual(two.memory);
      expect(two.sql).toEqual(order(m1, m2));
      expect(yield* entriesBoth(listA, 0)).toEqual({ sql: [], memory: [] });
      expect(yield* entriesBoth(node(99), 5)).toEqual({ sql: [], memory: [] });
    }),
  );

  it.live("parents are independent: one member in two lists, each its own position", () =>
    Effect.gen(function* () {
      yield* replaceBoth(listB, order(m3, m5));
      yield* replaceBoth(listA, order(m5, m3));
      const [first, second] = [yield* entriesBoth(listA, 10), yield* entriesBoth(listB, 10)];
      expect(first.sql).toEqual(first.memory);
      expect(second.sql).toEqual(second.memory);
      expect(second.sql).toEqual(order(m3, m5));
    }),
  );
});

describe("beyond the in-memory fake", () => {
  it.live("a member named twice keeps its first entry; a malformed id names no node", () =>
    Effect.gen(function* () {
      yield* run(
        store.replace(listA, [
          { memberId: m2, position: 0, data: Option.none() },
          { memberId: "nope", position: 1, data: Option.none() },
          { memberId: m2, position: 2, data: Option.none() },
          { memberId: m1, position: 3, data: Option.none() },
        ]),
      );
      expect(yield* run(store.entries(listA, 10))).toEqual([
        { memberId: m2, position: 0, data: Option.none() },
        { memberId: m1, position: 3, data: Option.none() },
      ]);
      yield* run(store.replace("nope", order(m1)));
      expect(yield* run(store.entries("nope", 10))).toEqual([]);
    }),
  );

  it.live("purging a member or a parent takes its rows (the foreign keys cascade)", () =>
    Effect.gen(function* () {
      yield* run(store.replace(listA, order(m1, m2)));
      yield* run(store.replace(listB, order(m1)));
      yield* run(chains.links.purge(m1));
      expect(yield* run(store.entries(listA, 10))).toEqual([
        { memberId: m2, position: 1, data: Option.none() },
      ]);
      expect(yield* run(store.entries(listB, 10))).toEqual([]);
      yield* run(chains.links.purge(listA));
      const rows = yield* run(
        Effect.gen(function* () {
          const db = yield* Db;
          return yield* db.select({ member: collection.memberId }).from(collection);
        }),
      );
      expect(rows).toEqual([]);
    }),
  );
});
