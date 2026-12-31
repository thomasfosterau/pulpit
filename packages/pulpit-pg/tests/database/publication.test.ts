/**
 * The live pointer against PostgreSQL, checked against the kernel's
 * `makeInMemoryPublication` over the same writes: the publication log
 * (`effective`, `facts`), the live view (`get` / `getMany`, and `list` /
 * `distinct` choosing the head for `headFor` and the live row for every
 * other node), the gated current-version store (`draft` as "no live
 * row"), and `scheduled` against the facts' own rule.
 */

import { always, eq, isNull, never, ne, type ListFilter } from "@thomasfosterau/pulpit/Filter";
import type { PublicationFact } from "@thomasfosterau/pulpit/Publication";
import type { LeafRow, ListOrder } from "@thomasfosterau/pulpit/Subtype";
import {
  makeInMemoryLeafStore,
  makeInMemoryPublication,
  makeInMemoryVersionChain,
} from "@thomasfosterau/pulpit/testing";
import type { ChainState } from "@thomasfosterau/pulpit/VersionChain";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as String from "effect/String";
import { beforeAll, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeLeafStores } from "../../src/LeafStore.ts";
import { makePublications } from "../../src/Publication.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, owners, tables, tree, views } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const stores = makeLeafStores({ tree, tables, views, owners, client: Db });
const gated = makePublications({
  views,
  pointer: "live",
  log: tables.pointers.live,
  live: views.pointers.live.leaves,
  owners,
  client: Db,
}).posts;

const memoryChain = makeInMemoryVersionChain("posts");
const memoryLeaves = makeInMemoryLeafStore(memoryChain, {
  columns: ["title", "visibility", "draft", "groupId", "rank", "score", "publishedAt"],
});
const memory = makeInMemoryPublication({ chain: memoryChain, leaves: memoryLeaves });

const id = (count: number) =>
  `00000000-0000-4000-8000-${globalThis.String(count).padStart(12, "0")}`;
const instant = (iso: string) => DateTime.toDate(DateTime.makeUnsafe(iso));
const PAST = instant("2020-01-01T00:00:00.000Z");
const LATER_PAST = instant("2021-01-01T00:00:00.000Z");
const FUTURE = instant("2100-01-01T00:00:00.000Z");
const FURTHER = instant("2200-01-01T00:00:00.000Z");
const RECORDED = instant("2019-06-01T00:00:00.000Z");

/** What a node goes through: its owner, its versions' titles, its facts, and its fate. */
interface Story {
  readonly n: number;
  readonly owner: string;
  readonly titles: ReadonlyArray<string>;
  readonly facts: ReadonlyArray<readonly [version: Option.Option<bigint>, at: Date]>;
  readonly deleted: boolean;
}

const story = (
  count: number,
  owner: string,
  titles: ReadonlyArray<string>,
  facts: Story["facts"],
  deleted = false,
): Story => ({ n: count, owner, titles, facts, deleted });
const callback = (version: bigint) => Option.some(version);
const unpublish = Option.none<bigint>();

const stories: ReadonlyArray<Story> = [
  story(1, "u-1", ["one", "one edited"], [[callback(0n), PAST]]),
  story(
    2,
    "u-1",
    ["two", "two edited"],
    [
      [callback(1n), PAST],
      [unpublish, LATER_PAST],
    ],
  ),
  story(3, "u-2", ["three"], [[callback(0n), FUTURE]]),
  story(
    4,
    "u-2",
    ["four", "four next"],
    [
      [callback(0n), PAST],
      [callback(1n), FUTURE],
    ],
  ),
  story(5, "u-2", ["five"], []),
  story(6, "u-3", ["six"], [[callback(0n), PAST]], true),
  story(
    7,
    "u-3",
    ["seven"],
    [
      [callback(0n), FUTURE],
      [callback(0n), PAST],
    ],
  ),
  story(
    8,
    "u-3",
    ["eight"],
    [
      [callback(0n), FURTHER],
      [unpublish, FUTURE],
    ],
  ),
];

/** A post's full state at one of its versions. */
const stateOf = (title: string): ChainState => ({
  title,
  visibility: "public",
  draft: false,
  groupId: null,
  rank: null,
  score: null,
  publishedAt: null,
});

beforeAll(() =>
  run(
    Effect.gen(function* () {
      yield* truncate;
      yield* Effect.forEach(
        stories,
        (node) =>
          Effect.gen(function* () {
            const actorId = Option.some(node.owner);
            const [first = "", ...rest] = node.titles;
            const input = { id: Option.some(id(node.n)), state: stateOf(first), actorId };
            yield* chains.posts.create(input);
            yield* memoryChain.create(input);
            yield* stores.posts.stampOwner(id(node.n), node.owner);
            yield* memoryLeaves.stampOwner(id(node.n), node.owner);
            yield* Effect.forEach(
              rest,
              (title) => {
                const update = { id: id(node.n), patch: { title }, actorId };
                return Effect.andThen(chains.posts.update(update), memoryChain.update(update));
              },
              { concurrency: 1 },
            );
            yield* Effect.forEach(
              node.facts,
              ([version, at]) => {
                const fact: PublicationFact = {
                  id: id(node.n),
                  version,
                  at,
                  actorId,
                  recordedAt: RECORDED,
                };
                return Effect.andThen(gated.facts.record(fact), memory.facts.record(fact));
              },
              { concurrency: 1 },
            );
            if (node.deleted) {
              yield* chains.posts.delete(id(node.n), actorId);
              yield* memoryChain.delete(id(node.n), actorId);
            }
          }),
        { concurrency: 1 },
      );
    }),
  ),
);

const ids = Array.map(stories, (node) => id(node.n));

/** The fields a live or gated row carries that the two stores must agree on. */
const agreed = (row: LeafRow) => ({
  id: row["id"],
  version: row["version"],
  action: row["action"],
  title: row["title"],
  draft: row["draft"],
  publishedAt: row["publishedAt"] ?? null,
  ownerId: row["ownerId"],
});

describe("the publication log", () => {
  it.live.each(ids)("effective and facts agree for %s", (node) =>
    Effect.gen(function* () {
      expect(yield* run(gated.facts.effective(node))).toEqual(yield* memory.facts.effective(node));
      expect(yield* run(gated.facts.facts(node, 100))).toEqual(
        yield* memory.facts.facts(node, 100),
      );
    }),
  );

  it.live("an id that is no UUID has no facts", () =>
    Effect.gen(function* () {
      expect(yield* run(gated.facts.effective("x"))).toEqual(Option.none());
      expect(yield* run(gated.facts.facts("x", 10))).toEqual([]);
    }),
  );

  it.live("scheduled is the latest pending publish no later record overtakes, in one read", () =>
    Effect.gen(function* () {
      const pending = yield* run(gated.facts.scheduled([...ids, ids[0] ?? "", "x"]));
      expect(
        Array.map(
          Array.sort(
            pending,
            Order.mapInput(String.Order, (fact: PublicationFact) => fact.id),
          ),
          (fact) => [fact.id, fact.version, fact.at],
        ),
      ).toEqual([
        [id(3), callback(0n), FUTURE],
        [id(4), callback(1n), FUTURE],
      ]);
      expect(yield* run(gated.facts.scheduled([]))).toEqual([]);
    }),
  );
});
const byId = (rows: ReadonlyArray<{ readonly id: string }>) =>
  Array.sort(
    Array.map(rows, (row) => row.id),
    String.Order,
  );

describe("the live view agrees with the in-memory one", () => {
  it.live("get / getMany read each node's live row, if it has one", () =>
    Effect.gen(function* () {
      const fromSql = yield* run(
        Effect.forEach(ids, (node) => Effect.map(gated.live.get(node), Option.map(agreed)), {
          concurrency: 1,
        }),
      );
      const fromMemory = yield* Effect.forEach(
        ids,
        (node) => Effect.map(memory.live.get(node), Option.map(agreed)),
        {
          concurrency: 1,
        },
      );
      expect(fromSql).toEqual(fromMemory);
      const many = yield* run(gated.live.getMany([...ids, "x"]));
      const memoryMany = yield* memory.live.getMany(ids);
      expect(byId(many)).toEqual(byId(memoryMany));
    }),
  );

  const cases: ReadonlyArray<readonly [string, ListFilter, ListFilter, ReadonlyArray<ListOrder>]> =
    [
      ["the anonymous: live rows only", never, always, []],
      ["u-1's own heads, everyone else live", eq("ownerId", "u-1"), always, []],
      ["every head", always, always, [{ column: "title", direction: "desc" }]],
      ["u-2's heads, live tombstones hidden", eq("ownerId", "u-2"), ne("action", "delete"), []],
      ["a filter over the chosen rows' draft", eq("ownerId", "u-3"), eq("draft", true), []],
      [
        "ordered by the publication stamp",
        never,
        always,
        [{ column: "publishedAt", direction: "desc" }],
      ],
      ["the unpublished heads by stamp", always, isNull("publishedAt"), []],
    ];
  it.live.each(cases)("list: %s", ([_name, headFor, where, orderBy]) =>
    Effect.gen(function* () {
      const query = { headFor, where, orderBy, limit: 100, offset: 0 };
      const fromSql = yield* run(gated.live.list(query));
      const fromMemory = yield* memory.live.list(query);
      expect({ total: fromSql.total, rows: Array.map(fromSql.rows, agreed) }).toEqual({
        total: fromMemory.total,
        rows: Array.map(fromMemory.rows, agreed),
      });
    }),
  );

  it.live("list omits the total and reports whether another live row exists", () =>
    Effect.gen(function* () {
      const query = {
        headFor: never,
        where: always,
        orderBy: [],
        limit: 1,
        offset: 0,
        total: false,
      } as const;
      const fromSql = yield* run(gated.live.list(query));
      const fromMemory = yield* memory.live.list(query);
      expect({
        ids: Array.map(fromSql.rows, (row) => row.id),
        total: fromSql.total,
        more: fromSql.more,
      }).toEqual({
        ids: Array.map(fromMemory.rows, (row) => row.id),
        total: fromMemory.total,
        more: fromMemory.more,
      });
      expect(fromSql.rows).toHaveLength(1);
      expect(fromSql.more).toBe(true);
      expect(fromSql.total).toBeUndefined();
      const past = { ...query, offset: 100 };
      expect(yield* run(gated.live.list(past))).toEqual({ rows: [], more: false });
      expect(yield* memory.live.list(past)).toEqual({ rows: [], more: false });
    }),
  );

  it.live.each([
    ["the anonymous", never],
    ["u-1", eq("ownerId", "u-1")],
  ] as const)("distinct counts a node through the row %s would list", ([_name, headFor]) =>
    Effect.gen(function* () {
      const query = { column: "title", where: always, limit: 100, offset: 0, headFor };
      expect(yield* run(gated.live.distinct(query))).toEqual(yield* memory.live.distinct(query));
    }),
  );
});

describe("the gated current-version store", () => {
  it.live("computes draft as 'no live row', ignoring the stored column", () =>
    Effect.gen(function* () {
      const query = { where: always, orderBy: [], limit: 100, offset: 0 };
      const fromSql = yield* run(gated.leaves.list(query));
      const fromMemory = yield* memory.leaves.list(query);
      expect(Array.map(fromSql.rows, agreed)).toEqual(Array.map(fromMemory.rows, agreed));
      expect(
        Array.map(
          Array.filter(fromSql.rows, (row) => row["draft"] === false),
          (row) => row.id,
        ),
      ).toEqual([id(1), id(4), id(6), id(7)]);
    }),
  );

  it.live("get reads the head with the computed draft", () =>
    Effect.gen(function* () {
      expect(Option.map(yield* run(gated.leaves.get(id(3))), agreed)).toEqual(
        Option.map(yield* memory.leaves.get(id(3)), agreed),
      );
    }),
  );
});
