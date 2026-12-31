/**
 * The working copy store against PostgreSQL, checked against the kernel's
 * in-memory store over the same calls: `put` / `get` / `discard`, and
 * `eraseAccount` in bounded batches. Beyond the fake, a malformed node id
 * names no node, and purging a node or deleting an account cascades.
 */

import { eq } from "@thomasfosterau/effect-orm/Expr";
import type { WorkingCopy, WorkingCopyKey } from "@thomasfosterau/pulpit/WorkingCopy";
import { makeInMemoryWorkingCopyStore } from "@thomasfosterau/pulpit/testing";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as String from "effect/String";
import * as Order from "effect/Order";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { makeWorkingCopyStore } from "../../src/WorkingCopy.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { accounts, Db, tables, tree, workingCopies } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const store = makeWorkingCopyStore({ table: workingCopies, client: Db });
let memory = makeInMemoryWorkingCopyStore();

const node = (count: number) =>
  `00000000-0000-4000-8000-${globalThis.String(count).padStart(12, "0")}`;
const [n1 = "", n2 = "", n3 = ""] = Array.map([1, 2, 3], node);
const at = (minute: number) =>
  DateTime.toDate(
    DateTime.makeUnsafe(`2026-11-01T12:${globalThis.String(minute).padStart(2, "0")}:00.000Z`),
  );

const copy = (title: string, baseVersion: bigint, minute: number): WorkingCopy => ({
  patch: { title },
  baseVersion,
  savedAt: at(minute),
});

beforeEach(() =>
  run(
    Effect.gen(function* () {
      memory = makeInMemoryWorkingCopyStore();
      yield* truncate;
      const db = yield* Db;
      yield* db.insert(accounts).values([{ id: "ana" }, { id: "ben" }]);
      yield* Effect.forEach(
        [1, 2, 3, 4],
        (count) =>
          chains.links.create({
            id: Option.some(node(count)),
            state: { title: `link ${globalThis.String(count)}`, href: null },
            actorId: Option.none(),
          }),
        { concurrency: 1 },
      );
    }),
  ),
);

const both = <A, E>(fromSql: Effect.Effect<A, E, Db>, fromMemory: Effect.Effect<A>) =>
  Effect.gen(function* () {
    return { sql: yield* run(fromSql), memory: yield* fromMemory };
  });

const putBoth = (key: WorkingCopyKey, value: WorkingCopy) =>
  Effect.andThen(run(store.put(key, value)), memory.put(key, value));

/** Every stored copy, keyed `id:userId` like the fake's. */
const stored = () =>
  run(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* db
        .select({
          nodeId: workingCopies.nodeId,
          userId: workingCopies.userId,
          patch: workingCopies.patch,
          baseVersion: workingCopies.baseVersion,
          savedAt: workingCopies.savedAt,
        })
        .from(workingCopies);

      return Array.map(
        rows,
        (row) =>
          [
            `${row.nodeId}:${row.userId}`,
            { patch: row.patch, baseVersion: row.baseVersion, savedAt: row.savedAt },
          ] as const,
      );
    }),
  );

const byKey = Order.mapInput(String.Order, ([entry]: readonly [string, unknown]) => entry);

describe("WorkingCopyStore over PostgreSQL agrees with the in-memory store", () => {
  it.live("put writes the copy and get reads it back; an absent key has none", () =>
    Effect.gen(function* () {
      const key = { id: n1, userId: "ana" };
      expect(yield* both(store.get(key), memory.get(key))).toEqual({
        sql: Option.none(),
        memory: Option.none(),
      });
      yield* putBoth(key, copy("first", 1n, 1));
      expect(yield* both(store.get(key), memory.get(key))).toEqual({
        sql: Option.some(copy("first", 1n, 1)),
        memory: Option.some(copy("first", 1n, 1)),
      });
      // One copy per (node, editor): a second put replaces it.
      yield* putBoth(key, copy("second", 1n, 2));
      expect(yield* both(store.get(key), memory.get(key))).toEqual({
        sql: Option.some(copy("second", 1n, 2)),
        memory: Option.some(copy("second", 1n, 2)),
      });
      // Another editor's copy of the same node is untouched.
      yield* putBoth({ id: n1, userId: "ben" }, copy("ben's", 1n, 3));
      expect(Array.sort(yield* stored(), byKey)).toEqual(
        Array.sort(
          HashMap.toEntries(memory.copies()),
          Order.mapInput(String.Order, ([entry]: readonly [string, unknown]) => entry),
        ),
      );
    }),
  );

  it.live("discard removes the copy, idempotently", () =>
    Effect.gen(function* () {
      const key = { id: n2, userId: "ana" };
      yield* putBoth(key, copy("draft", 4n, 1));
      yield* Effect.andThen(run(store.discard(key)), memory.discard(key));
      expect(yield* both(store.get(key), memory.get(key))).toEqual({
        sql: Option.none(),
        memory: Option.none(),
      });
      yield* Effect.andThen(run(store.discard(key)), memory.discard(key));
      expect(HashMap.size(memory.copies())).toBe(0);
    }),
  );

  it.live("eraseAccount deletes at most limit of the account's copies, until none is left", () =>
    Effect.gen(function* () {
      yield* putBoth({ id: n1, userId: "ana" }, copy("a", 1n, 1));
      yield* putBoth({ id: n2, userId: "ana" }, copy("b", 2n, 2));
      yield* putBoth({ id: n3, userId: "ana" }, copy("c", 1n, 3));
      yield* putBoth({ id: n1, userId: "ben" }, copy("d", 1n, 4));
      expect(yield* both(store.eraseAccount("ana", 2), memory.eraseAccount("ana", 2))).toEqual({
        sql: 2,
        memory: 2,
      });
      expect(yield* both(store.eraseAccount("ana", 5), memory.eraseAccount("ana", 5))).toEqual({
        sql: 1,
        memory: 1,
      });
      expect(yield* both(store.eraseAccount("ana", 5), memory.eraseAccount("ana", 5))).toEqual({
        sql: 0,
        memory: 0,
      });
      // Ben's copy went untouched.
      expect(Array.sort(yield* stored(), byKey)).toEqual(
        Array.sort(
          HashMap.toEntries(memory.copies()),
          Order.mapInput(String.Order, ([entry]: readonly [string, unknown]) => entry),
        ),
      );
    }),
  );
});

describe("beyond the in-memory fake", () => {
  it.live("a malformed node id names no node", () =>
    Effect.gen(function* () {
      const key = { id: "nope", userId: "ana" };
      expect(yield* run(store.get(key))).toEqual(Option.none());
      yield* run(store.put(key, copy("draft", 1n, 1)));
      yield* run(store.discard(key));
      expect(yield* stored()).toEqual([]);
    }),
  );

  it.live("purging a node or deleting an account takes its copies (the foreign keys cascade)", () =>
    Effect.gen(function* () {
      yield* run(store.put({ id: n1, userId: "ana" }, copy("a", 1n, 1)));
      yield* run(store.put({ id: n2, userId: "ben" }, copy("b", 1n, 2)));
      yield* run(chains.links.purge(n1));
      expect(yield* run(store.get({ id: n1, userId: "ana" }))).toEqual(Option.none());
      expect(yield* run(store.get({ id: n2, userId: "ben" }))).toEqual(
        Option.some(copy("b", 1n, 2)),
      );
      yield* run(
        Effect.gen(function* () {
          const db = yield* Db;
          yield* db.deleteFrom(accounts).where(eq(accounts.id, "ben"));
        }),
      );
      expect(yield* stored()).toEqual([]);
    }),
  );
});
