/**
 * The reaction store against PostgreSQL, checked against the
 * kernel's `makeInMemoryReactionStore` over the same calls: `upsert`
 * answering the kind it replaced, `delete`, `tally` per node and kind,
 * `byAccount` newest first then by node, one page, and `eraseAccount` in
 * bounded batches. Beyond the fake, a malformed node id names no node, and
 * purging a node or deleting an account cascades.
 */

import type { ReactionRow } from "@thomasfosterau/pulpit/Reactions";
import { makeInMemoryReactionStore } from "@thomasfosterau/pulpit/testing";
import { inArray } from "@thomasfosterau/effect-orm/Expr";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as String from "effect/String";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeReactionStore } from "../../src/Reactions.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, accounts, reactions, tables, tree } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const store = makeReactionStore({ table: reactions, client: Db });
let memory = makeInMemoryReactionStore();

const node = (count: number) =>
  `00000000-0000-4000-8000-${globalThis.String(count).padStart(12, "0")}`;
const [n1 = "", n2 = "", n3 = "", n4 = ""] = Array.map([1, 2, 3, 4], node);
const at = (minute: number) =>
  DateTime.toDate(
    DateTime.makeUnsafe(`2026-11-01T12:${globalThis.String(minute).padStart(2, "0")}:00.000Z`),
  );

beforeEach(() =>
  run(
    Effect.gen(function* () {
      memory = makeInMemoryReactionStore();
      yield* truncate;
      const db = yield* Db;
      yield* db.insert(accounts).values([{ id: "ana" }, { id: "ben" }, { id: "cy" }]);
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

const upsertBoth = (row: ReactionRow) => both(store.upsert(row), memory.upsert(row));

const byKey = Order.combine(
  Order.mapInput(String.Order, (row: ReactionRow) => row.nodeId),
  Order.mapInput(String.Order, (row: ReactionRow) => row.accountId),
);
const stored = () =>
  run(
    Effect.gen(function* () {
      const db = yield* Db;
      return yield* db
        .select({
          nodeId: reactions.nodeId,
          accountId: reactions.accountId,
          kind: reactions.kind,
          reactedAt: reactions.reactedAt,
        })
        .from(reactions);
    }),
  );
const tallies = (map: HashMap.HashMap<string, { readonly [kind: string]: number }>) =>
  Array.sort(
    HashMap.toEntries(map),
    Order.mapInput(String.Order, ([id]: readonly [string, unknown]) => id),
  );

const calls: ReadonlyArray<ReactionRow> = [
  { nodeId: n1, accountId: "ana", kind: "like", reactedAt: at(1) },
  { nodeId: n1, accountId: "ben", kind: "love", reactedAt: at(2) },
  { nodeId: n2, accountId: "ana", kind: "like", reactedAt: at(3) },
  { nodeId: n1, accountId: "ana", kind: "love", reactedAt: at(4) },
  { nodeId: n3, accountId: "ana", kind: "like", reactedAt: at(4) },
  { nodeId: n4, accountId: "ben", kind: "like", reactedAt: at(5) },
];
const seedReactions = () => Effect.forEach(calls, (row) => upsertBoth(row), { concurrency: 1 });

describe("ReactionStore over PostgreSQL agrees with the in-memory store", () => {
  it.live("upsert answers none for a first reaction and the replaced kind after", () =>
    Effect.gen(function* () {
      const answers = yield* seedReactions();
      expect(Array.map(answers, (answer) => answer.sql)).toEqual(
        Array.map(answers, (answer) => answer.memory),
      );
      expect(answers[3]?.sql).toEqual(Option.some("like"));
      expect(Array.sort(yield* stored(), byKey)).toEqual(Array.sort(memory.rows(), byKey));
    }),
  );

  it.live("tally counts each node's reactions per kind; a node with none has no key", () =>
    Effect.gen(function* () {
      yield* seedReactions();
      const tally = yield* both(store.tally([n1, n2, n3, n4]), memory.tally([n1, n2, n3, n4]));
      expect(tallies(tally.sql)).toEqual(tallies(tally.memory));
      expect(HashMap.get(tally.sql, n1)).toEqual(Option.some({ love: 2 }));
      const none = yield* both(store.tally([node(99)]), memory.tally([node(99)]));
      expect(HashMap.size(none.sql)).toBe(0);
      expect(HashMap.size(none.memory)).toBe(0);
    }),
  );

  it.live("byAccount is newest first, then by node, one page", () =>
    Effect.gen(function* () {
      yield* seedReactions();
      const pages = [
        { limit: 10, offset: 0 },
        { limit: 1, offset: 0 },
        { limit: 2, offset: 1 },
        { limit: 5, offset: 9 },
      ];
      const reads = yield* Effect.forEach(
        pages,
        (page) => {
          const query = { accountId: "ana", ...page };
          return both(store.byAccount(query), memory.byAccount(query));
        },
        { concurrency: 1 },
      );
      expect(Array.map(reads, (read) => read.sql)).toEqual(Array.map(reads, (read) => read.memory));
      const all = yield* run(store.byAccount({ accountId: "ana", limit: 10, offset: 0 }));
      expect(Array.map(all, (row) => row.nodeId)).toEqual([n1, n3, n2]);
    }),
  );

  it.live("delete answers whether a row went", () =>
    Effect.gen(function* () {
      yield* seedReactions();
      expect(yield* both(store.delete(n2, "ana"), memory.delete(n2, "ana"))).toEqual({
        sql: true,
        memory: true,
      });
      expect(yield* both(store.delete(n2, "ana"), memory.delete(n2, "ana"))).toEqual({
        sql: false,
        memory: false,
      });
    }),
  );

  it.live("eraseAccount deletes at most limit of the account's rows, until none is left", () =>
    Effect.gen(function* () {
      yield* seedReactions();
      expect(yield* both(store.eraseAccount("ana", 1), memory.eraseAccount("ana", 1))).toEqual({
        sql: 1,
        memory: 1,
      });
      expect(yield* both(store.eraseAccount("ana", 5), memory.eraseAccount("ana", 5))).toEqual({
        sql: 2,
        memory: 2,
      });
      expect(yield* both(store.eraseAccount("ana", 5), memory.eraseAccount("ana", 5))).toEqual({
        sql: 0,
        memory: 0,
      });
      expect(Array.sort(yield* stored(), byKey)).toEqual(Array.sort(memory.rows(), byKey));
    }),
  );
});

describe("beyond the in-memory fake", () => {
  it.live("a malformed node id names no node; a limit below one reads and deletes nothing", () =>
    Effect.gen(function* () {
      const row = { nodeId: "nope", accountId: "cy", kind: "like", reactedAt: at(9) };
      expect(yield* run(store.upsert(row))).toEqual(Option.none());
      expect(yield* run(store.delete("nope", "cy"))).toBe(false);
      expect(HashMap.size(yield* run(store.tally(["nope"])))).toBe(0);
      expect(yield* run(store.byAccount({ accountId: "ben", limit: 0, offset: 0 }))).toEqual([]);
      expect(yield* run(store.eraseAccount("ben", 0))).toBe(0);
    }),
  );

  it.live(
    "purging a node or deleting an account takes its reactions (the foreign keys cascade)",
    () =>
      Effect.gen(function* () {
        yield* run(store.upsert({ nodeId: n1, accountId: "ana", kind: "like", reactedAt: at(9) }));
        yield* run(store.upsert({ nodeId: n2, accountId: "cy", kind: "like", reactedAt: at(10) }));
        yield* run(chains.links.purge(n1));
        expect(Array.map(yield* stored(), (row) => row.nodeId)).not.toContain(n1);
        yield* run(
          Effect.gen(function* () {
            const db = yield* Db;
            yield* db.deleteFrom(accounts).where(inArray(accounts.id, ["ben", "cy"]));
          }),
        );
        expect(yield* stored()).toEqual([]);
      }),
  );
});
