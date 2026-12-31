/**
 * The social store against PostgreSQL, checked against the
 * kernel's `makeInMemorySocialStore` over the same calls: `add`,
 * `addFollow`'s `added` / `present` / `blocked`, pending requests granting no
 * follow until `approveFollow`, `addBlock` dropping follows and requests,
 * `remove`, `has`, `anyOf`, `isFollowing`, `list` by either side with its
 * total, the `followingOf` / `silencedBy` subqueries and `eraseAccount` in
 * bounded batches. Beyond the fake, a block racing a follow in two real
 * transactions never leaves the follow standing (the pair lock), and
 * deleting an account cascades.
 */

import { evaluate, isIn, type MemberSet } from "@thomasfosterau/pulpit/Filter";
import { socialSuppression } from "@thomasfosterau/pulpit/Notifications";
import {
  defineSocial,
  hasAny,
  type Relationship,
  type RelationshipKey,
} from "@thomasfosterau/pulpit/Social";
import { makeInMemorySocialStore } from "@thomasfosterau/pulpit/testing";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Order from "effect/Order";
import * as SqlError from "effect/sql/SqlError";
import * as String from "effect/String";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeSocialStore } from "../../src/Social.ts";
import { renderWhere } from "../../src/Filter.ts";
import { loose, type StoreError } from "../../src/internal/client.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, accounts, relationships } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const store = makeSocialStore({ table: relationships, client: Db });
let memory = makeInMemorySocialStore();

const at = (minute: number) =>
  DateTime.toDate(
    DateTime.makeUnsafe(`2026-11-01T12:${globalThis.String(minute).padStart(2, "0")}:00.000Z`),
  );
const rel = <Kind extends Relationship["kind"]>(
  kind: Kind,
  from: string,
  to: string,
  minute: number,
): Relationship & { readonly kind: Kind } => ({
  kind,
  from,
  to,
  at: at(minute),
});

beforeEach(() =>
  run(
    Effect.gen(function* () {
      memory = makeInMemorySocialStore();
      yield* truncate;
      const db = yield* Db;
      yield* db
        .insert(accounts)
        .values(Array.map(["ana", "ben", "cy", "dee", "eve", "fay", "gus"], (id) => ({ id })));
    }),
  ),
);

const both = <A, E>(fromSql: Effect.Effect<A, E, Db>, fromMemory: Effect.Effect<A>) =>
  Effect.gen(function* () {
    return { sql: yield* run(fromSql), memory: yield* fromMemory };
  });

/** Each call in turn against both stores, every answer kept. */
const sequence = <A, E = StoreError>(
  calls: ReadonlyArray<{
    readonly sql: Effect.Effect<A, E, Db>;
    readonly memory: Effect.Effect<A>;
  }>,
) => Effect.forEach(calls, (call) => both(call.sql, call.memory), { concurrency: 1 });

const byKey = Order.combine(
  Order.combine(
    Order.mapInput(String.Order, (row: Relationship) => row.kind),
    Order.mapInput(String.Order, (row: Relationship) => row.from),
  ),
  Order.mapInput(String.Order, (row: Relationship) => row.to),
);
const stored = () =>
  run(
    Effect.gen(function* () {
      const db = yield* Db;
      return yield* db
        .select({
          kind: relationships.kind,
          from: relationships.fromId,
          to: relationships.toId,
          at: relationships.at,
        })
        .from(relationships);
    }),
  );
/** The accounts `set` holds: every account is a row of `accounts`, so none is missed. */
const ids = (set: MemberSet) =>
  run(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* loose(db)
        .select({ id: accounts.id })
        .from(accounts)
        .where(renderWhere(isIn("id", set), { id: accounts.id }, store.relations))
        .orderBy(accounts.id);

      return Array.map(rows, (row) => row.id);
    }),
  );
const sorted = (set: MemberSet) =>
  Array.filter(["ana", "ben", "cy", "dee", "eve", "fay", "gus"], (id) =>
    evaluate(isIn("id", set), { id }, { now: at(0) }),
  );

describe("SocialStore over PostgreSQL agrees with the in-memory store", () => {
  it.live("add, addFollow and addBlock answer alike; a block drops both follows", () =>
    Effect.gen(function* () {
      const writes = [
        rel("follow", "ana", "ben", 1),
        rel("follow", "ben", "ana", 2),
        rel("follow", "cy", "ana", 3),
        rel("follow", "dee", "ana", 3),
        rel("follow", "ana", "cy", 4),
      ];
      const follows = yield* sequence(
        Array.map([...writes, rel("follow", "ana", "ben", 9)], (row) => ({
          sql: store.addFollow(row),
          memory: memory.addFollow(row),
        })),
      );
      expect(Array.map(follows, (follow) => follow.sql)).toEqual(
        Array.map(follows, (follow) => follow.memory),
      );
      expect(follows.at(-1)?.sql).toBe("present");

      const block = rel("block", "ben", "ana", 5);
      const blocks = yield* sequence([
        { sql: store.addBlock(block), memory: memory.addBlock(block) },
        { sql: store.addBlock(block), memory: memory.addBlock(block) },
      ]);
      expect(Array.map(blocks, (value) => value.sql)).toEqual([true, false]);
      expect(Array.map(blocks, (value) => value.memory)).toEqual([true, false]);

      const after = yield* sequence([
        {
          sql: store.addFollow(rel("follow", "ana", "ben", 6)),
          memory: memory.addFollow(rel("follow", "ana", "ben", 6)),
        },
        {
          sql: store.addFollow(rel("follow", "ben", "ana", 6)),
          memory: memory.addFollow(rel("follow", "ben", "ana", 6)),
        },
      ]);
      expect(Array.map(after, (value) => value.sql)).toEqual(["blocked", "blocked"]);
      expect(Array.map(after, (value) => value.memory)).toEqual(["blocked", "blocked"]);

      const mutes = yield* sequence([
        {
          sql: store.add(rel("mute", "ana", "eve", 7)),
          memory: memory.add(rel("mute", "ana", "eve", 7)),
        },
        {
          sql: store.add(rel("mute", "ana", "eve", 8)),
          memory: memory.add(rel("mute", "ana", "eve", 8)),
        },
      ]);
      expect(Array.map(mutes, (mute) => mute.sql)).toEqual([true, false]);
      expect(Array.map(mutes, (mute) => mute.memory)).toEqual([true, false]);
      expect(Array.sort(yield* stored(), byKey)).toEqual(Array.sort(memory.rows(), byKey));
    }),
  );

  it.live("has, isFollowing and remove", () =>
    Effect.gen(function* () {
      yield* sequence([
        {
          sql: store.addFollow(rel("follow", "cy", "ana", 1)),
          memory: memory.addFollow(rel("follow", "cy", "ana", 1)),
        },
        {
          sql: store.addFollow(rel("follow", "ana", "cy", 2)),
          memory: memory.addFollow(rel("follow", "ana", "cy", 2)),
        },
      ]);
      const answers = yield* sequence([
        { sql: store.has("follow", "cy", "ana"), memory: memory.has("follow", "cy", "ana") },
        { sql: store.has("follow", "ana", "ben"), memory: memory.has("follow", "ana", "ben") },
        { sql: store.isFollowing("ana", "cy"), memory: memory.isFollowing("ana", "cy") },
        { sql: store.isFollowing("cy", "ana"), memory: memory.isFollowing("cy", "ana") },
        { sql: store.isFollowing("eve", "ana"), memory: memory.isFollowing("eve", "ana") },
      ]);
      expect(Array.map(answers, (answer) => answer.sql)).toEqual(
        Array.map(answers, (answer) => answer.memory),
      );
      expect(Array.map(answers, (answer) => answer.sql)).toEqual([true, false, true, true, false]);
      const removed = yield* sequence([
        {
          sql: store.remove("follow", "ana", "cy"),
          memory: memory.remove("follow", "ana", "cy"),
        },
        {
          sql: store.remove("follow", "ana", "cy"),
          memory: memory.remove("follow", "ana", "cy"),
        },
      ]);
      expect(Array.map(removed, (value) => value.sql)).toEqual([true, false]);
      expect(Array.map(removed, (value) => value.memory)).toEqual([true, false]);
    }),
  );

  it.live("anyOf answers whether any key is stored, including an empty batch", () =>
    Effect.gen(function* () {
      yield* both(
        store.addFollow(rel("follow", "cy", "ana", 1)),
        memory.addFollow(rel("follow", "cy", "ana", 1)),
      );
      expect(store.anyOf).toBeDefined();
      const batches: ReadonlyArray<ReadonlyArray<RelationshipKey>> = [
        [
          { kind: "follow", from: "cy", to: "ana" },
          { kind: "block", from: "ana", to: "ben" },
          { kind: "mute", from: "nobody", to: "ana" },
        ],
        [
          { kind: "block", from: "ana", to: "ben" },
          { kind: "mute", from: "nobody", to: "ana" },
        ],
        [],
      ];
      const answers = yield* sequence(
        Array.map(batches, (keys) => ({ sql: hasAny(store, keys), memory: memory.anyOf(keys) })),
      );
      expect(Array.map(answers, (answer) => answer.sql)).toEqual([true, false, false]);
      expect(Array.map(answers, (answer) => answer.sql)).toEqual(
        Array.map(answers, (answer) => answer.memory),
      );
    }),
  );

  it.live("notification and interaction checks use the real batch read", () =>
    Effect.gen(function* () {
      yield* both(
        store.addFollow(rel("follow", "cy", "ana", 1)),
        memory.addFollow(rel("follow", "cy", "ana", 1)),
      );
      yield* both(
        store.addBlock(rel("block", "ben", "ana", 2)),
        memory.addBlock(rel("block", "ben", "ana", 2)),
      );
      let batches = 0;
      let singles = 0;
      const counted = {
        ...store,
        has: (kind: RelationshipKey["kind"], from: string, to: string) =>
          Effect.suspend(() => {
            singles += 1;
            return store.has(kind, from, to);
          }),
        anyOf: (keys: ReadonlyArray<RelationshipKey>) =>
          Effect.suspend(() => {
            batches += 1;
            return hasAny(store, keys);
          }),
      };
      const social = defineSocial({ store: counted, viewer: Effect.succeedNone });
      expect(yield* run(social.interactionAllowed("cy", "ana"))).toBe(true);
      expect(yield* run(social.interactionAllowed("ana", "ben"))).toBe(false);
      expect(yield* run(socialSuppression(counted).suppressed("ana", "ben"))).toBe(true);
      expect(batches).toBe(3);
      expect(singles).toBe(0);
    }),
  );

  it.live("list is one page by either side, newest first then by account, with the total", () =>
    Effect.gen(function* () {
      yield* sequence<string | boolean>([
        {
          sql: store.addFollow(rel("follow", "cy", "ana", 3)),
          memory: memory.addFollow(rel("follow", "cy", "ana", 3)),
        },
        {
          sql: store.addFollow(rel("follow", "dee", "ana", 3)),
          memory: memory.addFollow(rel("follow", "dee", "ana", 3)),
        },
        {
          sql: store.addBlock(rel("block", "ben", "ana", 5)),
          memory: memory.addBlock(rel("block", "ben", "ana", 5)),
        },
      ]);
      const queries = [
        { kind: "follow", side: "to", accountId: "ana", limit: 10, offset: 0 },
        { kind: "follow", side: "to", accountId: "ana", limit: 1, offset: 0 },
        { kind: "follow", side: "to", accountId: "ana", limit: 1, offset: 1 },
        { kind: "follow", side: "to", accountId: "ana", limit: 5, offset: 7 },
        { kind: "follow", side: "from", accountId: "cy", limit: 5, offset: 0 },
        { kind: "block", side: "from", accountId: "ben", limit: 5, offset: 0 },
        { kind: "mute", side: "to", accountId: "nobody", limit: 5, offset: 0 },
        { kind: "follow", side: "to", accountId: "ana", limit: 1, offset: 0, total: false },
        { kind: "follow", side: "to", accountId: "ana", limit: 1, offset: 1, total: false },
        { kind: "follow", side: "to", accountId: "ana", limit: 5, offset: 7, total: false },
      ] as const;
      const pages = yield* sequence(
        Array.map(queries, (query) => ({ sql: store.list(query), memory: memory.list(query) })),
      );
      expect(Array.map(pages, (page) => page.sql)).toEqual(Array.map(pages, (page) => page.memory));
      expect(pages[0]?.sql.rows.map((row) => row.accountId)).toEqual(["cy", "dee"]);
      expect(pages[3]?.sql).toEqual({ rows: [], total: 2 });
      expect(pages[7]?.sql.more).toBe(true);
      expect(pages[7]?.sql.total).toBeUndefined();
      expect(pages[8]?.sql.more).toBe(false);
      expect(pages[8]?.sql.total).toBeUndefined();
      expect(pages[9]?.sql).toEqual({ rows: [], more: false });
    }),
  );

  it.live("followingOf and silencedBy are subqueries over the same sets", () =>
    Effect.gen(function* () {
      yield* both(
        store.addFollow(rel("follow", "cy", "ana", 3)),
        memory.addFollow(rel("follow", "cy", "ana", 3)),
      );
      yield* both(
        store.add(rel("mute", "cy", "gus", 10)),
        memory.add(rel("mute", "cy", "gus", 10)),
      );
      yield* both(
        store.addBlock(rel("block", "cy", "fay", 11)),
        memory.addBlock(rel("block", "cy", "fay", 11)),
      );
      expect(yield* ids(store.followingOf("cy"))).toEqual(sorted(memory.followingOf("cy")));
      expect(yield* ids(store.followingOf("cy"))).toEqual(["ana"]);
      expect(yield* ids(store.silencedBy("cy"))).toEqual(sorted(memory.silencedBy("cy")));
      expect(yield* ids(store.silencedBy("cy"))).toEqual(["fay", "gus"]);
    }),
  );

  it.live(
    "eraseAccount deletes at most limit of the rows from or to the account, until none is left",
    () =>
      Effect.gen(function* () {
        yield* sequence<string | boolean>([
          {
            sql: store.addFollow(rel("follow", "cy", "ana", 3)),
            memory: memory.addFollow(rel("follow", "cy", "ana", 3)),
          },
          {
            sql: store.add(rel("mute", "cy", "gus", 10)),
            memory: memory.add(rel("mute", "cy", "gus", 10)),
          },
          {
            sql: store.addBlock(rel("block", "cy", "fay", 11)),
            memory: memory.addBlock(rel("block", "cy", "fay", 11)),
          },
        ]);
        const counts = yield* sequence([
          { sql: store.eraseAccount("cy", 2), memory: memory.eraseAccount("cy", 2) },
          { sql: store.eraseAccount("cy", 2), memory: memory.eraseAccount("cy", 2) },
          { sql: store.eraseAccount("cy", 2), memory: memory.eraseAccount("cy", 2) },
        ]);
        expect(Array.map(counts, (count) => count.sql)).toEqual(
          Array.map(counts, (count) => count.memory),
        );
        expect(Array.map(counts, (count) => count.sql)).toEqual([2, 1, 0]);
        expect(Array.sort(yield* stored(), byKey)).toEqual(Array.sort(memory.rows(), byKey));
        expect(yield* run(store.eraseAccount("ana", 0))).toBe(0);
      }),
  );

  it.live("a pending request grants no follow until approved, and a block deletes requests", () =>
    Effect.gen(function* () {
      const request = rel("follow_request", "dee", "eve", 12);
      const pending = yield* sequence([
        { sql: store.addFollow(request), memory: memory.addFollow(request) },
        { sql: store.addFollow(request), memory: memory.addFollow(request) },
      ]);
      expect(Array.map(pending, (answer) => answer.sql)).toEqual(["added", "present"]);
      expect(Array.map(pending, (answer) => answer.sql)).toEqual(
        Array.map(pending, (answer) => answer.memory),
      );
      const access = yield* both(store.isFollowing("dee", "eve"), memory.isFollowing("dee", "eve"));
      expect(access).toEqual({ sql: false, memory: false });
      const page = yield* both(
        store.list({
          kind: "follow_request",
          side: "to",
          accountId: "eve",
          limit: 10,
          offset: 0,
        }),
        memory.list({
          kind: "follow_request",
          side: "to",
          accountId: "eve",
          limit: 10,
          offset: 0,
        }),
      );
      expect(page.sql).toEqual(page.memory);
      expect(page.sql.rows.map((row) => row.accountId)).toEqual(["dee"]);
      expect(page.sql.total).toBe(1);

      const approved = yield* sequence<string | boolean>([
        {
          sql: store.approveFollow(rel("follow", "dee", "eve", 13)),
          memory: memory.approveFollow(rel("follow", "dee", "eve", 13)),
        },
        {
          sql: store.isFollowing("dee", "eve"),
          memory: memory.isFollowing("dee", "eve"),
        },
        {
          sql: store.has("follow_request", "dee", "eve"),
          memory: memory.has("follow_request", "dee", "eve"),
        },
        {
          sql: store.approveFollow(rel("follow", "dee", "eve", 14)),
          memory: memory.approveFollow(rel("follow", "dee", "eve", 14)),
        },
        {
          sql: store.addFollow(rel("follow_request", "eve", "dee", 15)),
          memory: memory.addFollow(rel("follow_request", "eve", "dee", 15)),
        },
        {
          sql: store.addBlock(rel("block", "dee", "eve", 16)),
          memory: memory.addBlock(rel("block", "dee", "eve", 16)),
        },
        {
          sql: store.isFollowing("dee", "eve"),
          memory: memory.isFollowing("dee", "eve"),
        },
        {
          sql: store.has("follow_request", "eve", "dee"),
          memory: memory.has("follow_request", "eve", "dee"),
        },
        {
          sql: store.addFollow(rel("follow_request", "ana", "dee", 17)),
          memory: memory.addFollow(rel("follow_request", "ana", "dee", 17)),
        },
        {
          sql: store.addFollow(rel("follow", "ana", "dee", 18)),
          memory: memory.addFollow(rel("follow", "ana", "dee", 18)),
        },
        {
          sql: store.has("follow_request", "ana", "dee"),
          memory: memory.has("follow_request", "ana", "dee"),
        },
      ]);
      expect(Array.map(approved, (answer) => answer.sql)).toEqual(
        Array.map(approved, (answer) => answer.memory),
      );
      expect(Array.map(approved, (answer) => answer.sql)).toEqual([
        "approved",
        true,
        false,
        "missing",
        "added",
        true,
        false,
        false,
        "added",
        "added",
        false,
      ]);
      expect(Array.sort(yield* stored(), byKey)).toEqual(Array.sort(memory.rows(), byKey));
    }),
  );
});

describe("beyond the in-memory fake", () => {
  it.live("a block racing a follow never leaves the follow standing (the pair lock)", () =>
    Effect.gen(function* () {
      // The block's transaction holds the pair lock while it sleeps; the
      // follow's waits on it, then sees the block.
      const blocking = run(
        Effect.gen(function* () {
          const written = yield* store.addBlock(rel("block", "fay", "gus", 20));
          const db = yield* Db;
          yield* db.sql`SELECT pg_sleep(0.3)`;

          return written;
        }),
      );
      yield* Effect.sleep("50 millis");
      const following = run(store.addFollow(rel("follow", "gus", "fay", 21)));
      expect(yield* Effect.all([blocking, following], { concurrency: "unbounded" })).toEqual([
        true,
        "blocked",
      ]);
      expect(yield* run(store.has("follow", "gus", "fay"))).toBe(false);
    }),
  );

  it.live("deleting an account takes its relationships (the foreign keys cascade)", () =>
    Effect.gen(function* () {
      yield* run(store.addFollow(rel("follow", "ana", "ben", 30)));
      yield* run(
        Effect.gen(function* () {
          const db = yield* Db;
          yield* db.deleteFrom(accounts).all();
        }),
      );
      expect(yield* stored()).toEqual([]);
    }),
  );

  it.live("isFollowing propagates a database failure", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        run(
          Effect.gen(function* () {
            const db = yield* Db;
            yield* db.sql`DROP TABLE pulpit_test.relationship CASCADE`;
            return yield* store.isFollowing("ana", "ben");
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(SqlError.isSqlError(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined)).toBe(
        true,
      );
    }),
  );
});
