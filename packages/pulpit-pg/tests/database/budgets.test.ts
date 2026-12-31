/**
 * The write-count store against PostgreSQL, checked against the kernel's
 * in-memory store over the same rows and windows. On a server, `limit + 1`
 * concurrent transactions spend against one key: exactly `limit` succeed and
 * commit their own rows.
 */

import { countingCounter, type BudgetRequest } from "@thomasfosterau/pulpit/Budgets";
import { makeInMemoryWriteCountStore, type RecordedWrite } from "@thomasfosterau/pulpit/testing";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { beforeAll, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeWriteCountStore } from "../../src/Budgets.ts";
import { isServer, testDatabase, truncate } from "../fixtures/database.ts";
import { budgetWrites, Db } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const store = makeWriteCountStore({
  table: budgetWrites,
  accountId: budgetWrites.accountId,
  createdAt: budgetWrites.createdAt,
  type: budgetWrites.type,
  action: budgetWrites.action,
  client: Db,
});
const familyStore = makeWriteCountStore({
  table: budgetWrites,
  accountId: budgetWrites.accountId,
  createdAt: budgetWrites.createdAt,
  client: Db,
});
const memory = makeInMemoryWriteCountStore();

const now = DateTime.toDate(DateTime.makeUnsafe("2026-11-01T12:00:00.000Z"));
const since = DateTime.toDate(DateTime.makeUnsafe(now.getTime() - 60_000));
const at = (millis: number) => DateTime.toDate(DateTime.makeUnsafe(millis));
const id = (count: number) => `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`;
const request = (accountId: string, action = "create", type = "comments"): BudgetRequest => ({
  type,
  action,
  accountId,
  since,
  now,
  limit: 2,
});

const insert = (count: number, write: RecordedWrite) =>
  Effect.gen(function* () {
    const db = yield* Db;
    yield* db.insert(budgetWrites).values({
      id: id(count),
      type: write.type,
      action: write.action,
      accountId: write.accountId,
      createdAt: write.at,
    });
  });

beforeAll(() => run(truncate));

describe("WriteCountStore over PostgreSQL agrees with the in-memory store", () => {
  it.live(
    "countSince filters the whole key and window; countingCounter locks before it counts",
    () =>
      Effect.gen(function* () {
        const writes: ReadonlyArray<readonly [number, RecordedWrite]> = [
          [1, { type: "comments", action: "create", accountId: "ana", at: now }],
          [
            2,
            {
              type: "comments",
              action: "create",
              accountId: "ana",
              at: at(now.getTime() + 1000),
            },
          ],
          [3, { type: "comments", action: "update", accountId: "ana", at: now }],
          [4, { type: "posts", action: "create", accountId: "ana", at: now }],
          [5, { type: "comments", action: "create", accountId: "ben", at: now }],
          [
            6,
            {
              type: "comments",
              action: "create",
              accountId: "ana",
              at: at(since.getTime() - 1),
            },
          ],
        ];
        yield* Effect.forEach(writes, ([count, write]) => run(insert(count, write)), {
          concurrency: 1,
        });
        Array.forEach(writes, ([, write]) => memory.record(write));

        const query = request("ana");
        yield* run(store.lock(query));
        expect(yield* run(store.countSince(query))).toBe(yield* memory.countSince(query));
        expect(yield* run(store.countSince(query))).toBe(2);
        expect(yield* run(store.countSince(request("ana", "update")))).toBe(1);
        expect(yield* run(store.countSince(request("ana", "create", "posts")))).toBe(1);
        expect(yield* run(store.countSince(request("ben")))).toBe(1);
        expect(yield* run(familyStore.countSince(query))).toBe(4);

        const counter = countingCounter(store);
        expect(yield* run(counter.take(query))).toBe(false);
        expect(yield* run(counter.take({ ...query, limit: 3 }))).toBe(true);
      }),
  );
});

describe.runIf(isServer)("concurrent spends on a server", () => {
  it.live("limit + 1 transactions admit exactly limit and commit exactly limit rows", () =>
    Effect.gen(function* () {
      const limit = 2;
      const accountId = "race";
      const counter = countingCounter(store);
      const spend = (count: number) =>
        run(
          Effect.gen(function* () {
            const within = yield* counter.take({ ...request(accountId), limit });
            const db = yield* Db;
            yield* db.sql`SELECT pg_sleep(0.1)`;
            if (within) {
              yield* db.insert(budgetWrites).values({
                id: id(count + 100),
                type: "comments",
                action: "create",
                accountId,
                createdAt: now,
              });
            }

            return within;
          }),
        );

      const outcomes = yield* Effect.all(Array.map(Array.range(1, limit + 1), spend), {
        concurrency: "unbounded",
      });
      expect(Array.filter(outcomes, (within) => within).length).toBe(limit);
      expect(yield* run(store.countSince(request(accountId)))).toBe(limit);
    }),
  );
});
