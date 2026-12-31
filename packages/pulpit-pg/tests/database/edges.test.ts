/**
 * The edge store against the database, checked against the
 * kernel's `makeInMemoryEdgeStore` over the same writes. Edge ids differ
 * between the two (a random UUID, `edge-000n`), so edges are compared by
 * their columns, in the list's order (both insert-ordered here).
 *
 * - `list`, `countAt` and `countBy` under filters over the edge's columns and
 *   each end's (`subject.ownerId`, `object.action`), each end's view INNER
 *   JOINed: an edge whose end has no view row is never read.
 * - `members` as a subquery a leaf store's list renders (`memberFilter` /
 *   `nonMemberFilter`'s `in` / `not in`), against the in-memory set.
 * - The unique key (`NULLS NOT DISTINCT`), `existing`, `delete` and
 *   `closeValidity` (`EDGE-002`).
 * - `countAt`'s `FOR NO KEY UPDATE`: a second lock on the node waits, an
 *   insert keyed to it does not (on a server: it takes two connections).
 */

import type { EdgeRow, EdgeValues } from "@thomasfosterau/pulpit/Edges";
import {
  always,
  and,
  eq,
  isIn,
  isNotIn,
  isNull,
  lt,
  type ListFilter,
} from "@thomasfosterau/pulpit/Filter";
import { ownedAccess } from "@thomasfosterau/pulpit/Access";
import type { ColumnValue } from "@thomasfosterau/pulpit/VersionChain";
import {
  makeInMemoryEdgeStore,
  makeInMemoryLeafStore,
  makeInMemoryVersionChain,
} from "@thomasfosterau/pulpit/testing";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as String from "effect/String";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeEdgeStore } from "../../src/Edges.ts";
import { makeLeafStores } from "../../src/LeafStore.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { isServer, testDatabase, truncate } from "../fixtures/database.ts";
import { Db, owners, relations, tables, tree, views } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const uniqueKey = ["subjectId", "objectId", "role"];
const store = makeEdgeStore({
  table: relations,
  ends: {
    subject: { column: "subjectId", view: views.leaves.posts },
    object: { column: "objectId", view: views.leaves.posts },
  },
  uniqueKey,
  identity: tables.root.identity,
  owners,
  client: Db,
});
const stores = makeLeafStores({
  tree,
  tables,
  views,
  owners,
  relations: store.relations,
  client: Db,
});

let memoryChain = makeInMemoryVersionChain("posts");
let memoryPosts = makeInMemoryLeafStore(memoryChain, {
  columns: ["title", "visibility", "draft", "groupId", "rank", "score", "publishedAt"],
});
const end = (column: string) => ({
  column,
  type: "posts",
  access: ownedAccess({ draft: true }),
  nodes: memoryPosts,
});
let memory = makeInMemoryEdgeStore({
  ends: { subject: end("subjectId"), object: end("objectId") },
  uniqueKey,
});
const resetMemory = () => {
  memoryChain = makeInMemoryVersionChain("posts");
  memoryPosts = makeInMemoryLeafStore(memoryChain, {
    columns: ["title", "visibility", "draft", "groupId", "rank", "score", "publishedAt"],
  });
  memory = makeInMemoryEdgeStore({
    ends: { subject: end("subjectId"), object: end("objectId") },
    uniqueKey,
  });
};

const node = (count: number) =>
  `00000000-0000-4000-8000-${globalThis.String(count).padStart(12, "0")}`;
const instant = (iso: string) => DateTime.toDate(DateTime.makeUnsafe(iso));
const EARLY = instant("2020-01-01T00:00:00.000Z");
const LATE = instant("2024-01-01T00:00:00.000Z");
const CLOSE = instant("2025-06-01T00:00:00.000Z");
/** The nth edge's creation instant. */
const createdAt = (index: number) =>
  DateTime.toDate(
    DateTime.add(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"), { seconds: index }),
  );
/** A note: a node in the identity table with no row in the posts view. */
const NOTE = node(90);

const postState = {
  title: "post",
  visibility: "public",
  draft: false,
  groupId: null,
  rank: null,
  score: null,
  publishedAt: null,
};

/** One edge's columns. */
const edge = (
  subject: string,
  object: string,
  role: ColumnValue,
  validFrom: ColumnValue = null,
): EdgeValues => ({ subjectId: subject, objectId: object, role, validFrom, validTo: null });

const edges: ReadonlyArray<EdgeValues> = [
  edge(node(1), node(2), "cites", EARLY),
  edge(node(1), node(3), null),
  edge(node(2), node(3), "cites", LATE),
  edge(node(3), node(1), "replies"),
  edge(node(4), node(1), null),
  edge(node(1), node(4), "cites"),
  // Its object is tombstoned: listed, with `object.action = 'delete'`.
  edge(node(2), node(5), "cites"),
  // Its object has no posts-view row: never read.
  edge(node(1), NOTE, "cites"),
];

beforeEach(() =>
  Effect.gen(function* () {
    resetMemory();
    yield* run(truncate);
    yield* run(
      Effect.forEach(
        [
          [1, "u-1"],
          [2, "u-1"],
          [3, "u-2"],
          [4, "u-3"],
          [5, "u-2"],
        ] as const,
        ([count, owner]) =>
          Effect.gen(function* () {
            const create = {
              id: Option.some(node(count)),
              state: postState,
              actorId: Option.some(owner),
            };
            yield* chains.posts.create(create);
            yield* memoryChain.create(create);
            yield* stores.posts.stampOwner(node(count), owner);
            yield* memoryPosts.stampOwner(node(count), owner);
            if (count === 5) {
              yield* chains.posts.delete(node(count), Option.some(owner));
              yield* memoryChain.delete(node(count), Option.some(owner));
            }
          }),
        { concurrency: 1 },
      ),
    );
    yield* run(
      chains.notes.create({
        id: Option.some(NOTE),
        state: { title: "a note", body: null, summary: null },
        actorId: Option.none(),
      }),
    );
    // A `created_at` a second apart: PGlite's clock can repeat between two
    // transactions, and a tie lists by random id.
    yield* Effect.forEach(
      edges,
      (values, index) =>
        Effect.andThen(
          run(store.insert({ ...values, createdAt: createdAt(index) })),
          memory.insert(values),
        ),
      { concurrency: 1 },
    );
  }),
);

/** An edge's columns, the id and creation instant left out (they differ by store). */
const columnsOf = (row: EdgeRow) => ({
  subjectId: row["subjectId"],
  objectId: row["objectId"],
  role: row["role"] ?? null,
  validFrom: row["validFrom"] ?? null,
  validTo: row["validTo"] ?? null,
});

const filters: ReadonlyArray<readonly [string, ListFilter]> = [
  ["every edge", always],
  ["a role", eq("role", "cites")],
  ["no role", isNull("role")],
  ["a validity bound", lt("validFrom", LATE)],
  ["a subject's owner", eq("subject.ownerId", "u-1")],
  ["an end's liveness", eq("object.action", "delete")],
  ["a conjunction", and(eq("subject.ownerId", "u-1"), eq("role", "cites"))],
];
const ids = (page: { readonly rows: ReadonlyArray<{ readonly id: string }> }) =>
  Array.map(page.rows, (row) => row.id);

describe("EdgeStore over PostgreSQL agrees with the in-memory store", () => {
  it.live.each(filters)("list, in order with the window total: %s", ([_name, where]) =>
    Effect.gen(function* () {
      const query = { where, limit: 100, offset: 0 };
      const fromSql = yield* run(store.list(query));
      const fromMemory = yield* memory.list(query);
      expect({ total: fromSql.total, rows: Array.map(fromSql.rows, columnsOf) }).toEqual({
        total: fromMemory.total,
        rows: Array.map(fromMemory.rows, columnsOf),
      });
    }),
  );

  it.live("list pages, and an empty page reports 0 (so agreement is not vacuous)", () =>
    Effect.gen(function* () {
      const page = yield* run(store.list({ where: always, limit: 2, offset: 1 }));
      expect(page.total).toBe(7);
      expect(Array.map(page.rows, columnsOf)).toEqual(
        Array.map(edges.slice(1, 3), (values) =>
          columnsOf({ id: "", createdAt: EARLY, ...values }),
        ),
      );
      expect(yield* run(store.list({ where: always, limit: 5, offset: 50 }))).toEqual({
        rows: [],
        total: 0,
      });
    }),
  );

  it.live("list can omit the window total and report more", () =>
    Effect.gen(function* () {
      const query = { where: always, limit: 2, offset: 1, total: false } as const;
      const fromSql = yield* run(store.list(query));
      const fromMemory = yield* memory.list(query);
      expect({
        rows: Array.map(fromSql.rows, columnsOf),
        total: fromSql.total,
        more: fromSql.more,
      }).toEqual({
        rows: Array.map(fromMemory.rows, columnsOf),
        total: fromMemory.total,
        more: fromMemory.more,
      });
      expect(fromSql.more).toBe(true);
      expect(fromSql.total).toBeUndefined();
      const past = { ...query, offset: 50 };
      expect(yield* run(store.list(past))).toEqual({ rows: [], more: false });
      expect(yield* memory.list(past)).toEqual({ rows: [], more: false });
    }),
  );

  it.live.each(filters)("countAt at each node: %s", (filter) =>
    Effect.gen(function* () {
      const [, where] = filter;
      const nodes = Array.map([1, 2, 3, 4], node);
      const count = (column: string, nodeId: string) => ({ column, nodeId, where });
      const queries = Array.flatMap(nodes, (id) => [count("subjectId", id), count("objectId", id)]);
      expect(yield* run(Effect.forEach(queries, store.countAt, { concurrency: 1 }))).toEqual(
        yield* Effect.forEach(queries, memory.countAt, { concurrency: 1 }),
      );
    }),
  );

  it.live.each(filters)("countBy, one grouped read: %s", ([_name, where]) =>
    Effect.gen(function* () {
      const query = { column: "subjectId", ids: Array.map([1, 2, 3, 4, 9], node), where };
      const fromSql = yield* run(store.countBy(query));
      const fromMemory = yield* memory.countBy(query);
      const byNode = Order.mapInput(String.Order, ([id]: readonly [string, number]) => id);
      expect(Array.sort(HashMap.toEntries(fromSql), byNode)).toEqual(
        Array.sort(HashMap.toEntries(fromMemory), byNode),
      );
    }),
  );

  it.live.each(filters)(
    "members renders through a leaf store's list as memberFilter / nonMemberFilter do: %s",
    ([_name, where]) =>
      Effect.gen(function* () {
        const query = {
          column: "objectId",
          otherColumn: "subjectId",
          ids: [node(1), node(2)],
          where,
        };
        const sqlSet = yield* run(store.members(query));
        const memorySet = yield* memory.members(query);
        const page = { orderBy: [], limit: 100, offset: 0 };
        const sqlPages = yield* run(
          Effect.forEach(
            [isIn("id", sqlSet), isNotIn("id", sqlSet)],
            (filter) => stores.posts.list({ ...page, where: filter }),
            { concurrency: 1 },
          ),
        );
        const memoryPages = yield* Effect.forEach(
          [isIn("id", memorySet), isNotIn("id", memorySet)],
          (filter) => memoryPosts.list({ ...page, where: filter }),
          { concurrency: 1 },
        );
        expect(Array.map(sqlPages, ids)).toEqual(Array.map(memoryPages, ids));
      }),
  );
});

describe("the unique key, delete and closeValidity", () => {
  it.live(
    "a re-assertion (NULL role included) is refused, and existing names the stored edge",
    () =>
      Effect.gen(function* () {
        const again = edge(node(1), node(3), null);
        expect(yield* run(store.insert(again))).toEqual(Option.none());
        expect(yield* memory.insert(again)).toEqual(Option.none());
        const sqlExisting = yield* run(store.existing(again));
        expect(Option.isSome(sqlExisting)).toBe(true);
        expect(Option.isSome(yield* memory.existing(again))).toBe(true);
        expect(yield* run(store.existing(edge(node(3), node(3), null)))).toEqual(Option.none());
        expect(
          Option.map(
            yield* run(Effect.flatMap(Effect.fromOption(sqlExisting), store.get)),
            columnsOf,
          ),
        ).toEqual(Option.some(columnsOf({ id: "", createdAt: EARLY, ...again })));
      }),
  );

  it.live("closeValidity sets the end column alone; delete removes the edge", () =>
    Effect.gen(function* () {
      const outcome = yield* run(
        Effect.gen(function* () {
          const id = yield* Effect.flatMap(
            store.existing(edge(node(1), node(2), "cites")),
            Effect.fromOption,
          );
          const closed = yield* store.closeValidity(id, "validTo", CLOSE);
          const after = yield* store.get(id);
          const refused = [
            yield* store.closeValidity("not-a-uuid", "validTo", CLOSE),
            yield* store.closeValidity(id, "nope", CLOSE),
          ];
          const deleted = [yield* store.delete(id), yield* store.delete(id)];

          return { closed, after, refused, deleted, gone: yield* store.get(id) };
        }),
      );
      expect(outcome.closed).toBe(true);
      expect(Option.map(outcome.after, columnsOf)).toEqual(
        Option.some({
          ...columnsOf({ id: "", createdAt: EARLY, ...edge(node(1), node(2), "cites", EARLY) }),
          validTo: CLOSE,
        }),
      );
      expect(outcome.refused).toEqual([false, false]);
      expect(outcome.deleted).toEqual([true, false]);
      expect(outcome.gone).toEqual(Option.none());
    }),
  );
});

// Two connections at once: a server only (PGlite has one).
describe.runIf(isServer)("countAt locks the node FOR NO KEY UPDATE", () => {
  it.live("a second lock on the node waits; an insert keyed to it does not", () =>
    Effect.gen(function* () {
      /** A statement on a connection of its own, outside the test's transaction. */
      const elsewhere = <A, E>(statement: Effect.Effect<A, E, Db>) =>
        Effect.exit(run(statement)).pipe(
          // A fresh context: no open transaction, so `run` takes a second connection.
          Effect.updateContext((_: Context.Context<never>) => Context.empty()),
        );
      const lockAgain = Effect.fn("lockAgain")(function* () {
        const db = yield* Db;
        yield* db.sql`SELECT 1 FROM ${db.sql(Table.qualifiedName(tables.root.identity))} WHERE id = ${node(4)} FOR NO KEY UPDATE NOWAIT`;
      });
      const outcome = yield* run(
        Effect.gen(function* () {
          yield* store.countAt({ column: "subjectId", nodeId: node(4), where: always });

          return {
            lock: yield* elsewhere(lockAgain()),
            insert: yield* elsewhere(store.insert(edge(node(4), node(2), "cites"))),
          };
        }),
      );
      expect(Exit.isFailure(outcome.lock)).toBe(true);
      expect(Exit.isSuccess(outcome.insert)).toBe(true);
    }),
  );
});
