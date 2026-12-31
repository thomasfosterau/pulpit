/**
 * The leaf store against PostgreSQL, checked row by row against the
 * kernel's in-memory `makeInMemoryLeafStore` over the same writes: every
 * row × viewer through the kernel's own read scope (`searchScopeFilter`:
 * the soft-delete arm with and without the view-deleted rung, the owned
 * visibility / draft arms, and the follower and group arms over SQL
 * subqueries), every node of the filter contract, the list order (`NULLS
 * LAST`, code-point strings, the closing `id`), `distinct`, and the
 * id-keyed reads and the owner stamp.
 */

import {
  always,
  and,
  anyOf,
  eq,
  gt,
  gte,
  isIn,
  isNotIn,
  isNull,
  lt,
  lte,
  membersWhere,
  memberValues,
  ne,
  noMembers,
  noneOf,
  notPublished,
  or,
  published,
  type ListFilter,
} from "@thomasfosterau/pulpit/Filter";
import { ownedAccess } from "@thomasfosterau/pulpit/Access";
import { searchScopeFilter } from "@thomasfosterau/pulpit/Search";
import type { ListOrder } from "@thomasfosterau/pulpit/Subtype";
import type { AccessPolicy, FollowerSeam, Viewer } from "@thomasfosterau/pulpit/Viewer";
import { makeInMemoryLeafStore, makeInMemoryVersionChain } from "@thomasfosterau/pulpit/testing";
import type { ChainState } from "@thomasfosterau/pulpit/VersionChain";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as String from "effect/String";
import { beforeAll, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeLeafStores } from "../../src/LeafStore.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate, withDb } from "../fixtures/database.ts";
import {
  Db,
  follows,
  groupMembers,
  owners,
  seamRelations,
  tables,
  tree,
  views,
} from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const stores = makeLeafStores({
  tree,
  tables,
  views,
  owners,
  relations: seamRelations,
  client: Db,
});
const store = stores.posts;

const memoryChain = makeInMemoryVersionChain("posts");
const memory = makeInMemoryLeafStore(memoryChain, {
  columns: ["title", "visibility", "draft", "groupId", "rank", "score", "publishedAt"],
});

const id = (count: number) =>
  `00000000-0000-4000-8000-${globalThis.String(count).padStart(12, "0")}`;
const instant = (iso: string) => DateTime.toDate(DateTime.makeUnsafe(iso));
const PAST = instant("2020-01-01T00:00:00.000Z");
const LATER = instant("2024-06-01T12:00:00.000Z");
const FUTURE = instant("2100-01-01T00:00:00.000Z");

/** One fixture post: its full state (every column, `null` when unset), owner and fate. */
interface Seed {
  readonly n: number;
  readonly state: ChainState;
  readonly owner: Option.Option<string>;
  readonly deleted: boolean;
}

/** A post's columns beside `visibility`; every one it leaves out is `null` (`draft`: `false`). */
const post = (
  count: number,
  owner: Option.Option<string>,
  state: ChainState,
  deleted = false,
): Seed => ({
  n: count,
  owner,
  state: {
    title: null,
    visibility: null,
    draft: false,
    groupId: null,
    rank: null,
    score: null,
    publishedAt: null,
    ...state,
  },
  deleted,
});
const some = Option.some;

const seeds: ReadonlyArray<Seed> = [
  post(1, some("u-1"), {
    visibility: "public",
    title: "apple",
    rank: 3,
    score: 1.5,
    publishedAt: PAST,
  }),
  post(2, some("u-1"), { visibility: "public", title: "Apple", rank: 1, draft: true }),
  post(3, some("u-2"), { visibility: "followers", title: "éclair", rank: 2, publishedAt: FUTURE }),
  post(4, some("u-2"), { visibility: "followers", title: "zebra", rank: null, draft: true }),
  post(5, some("u-2"), { visibility: "private", title: "Zebra", rank: 2, score: -2 }),
  post(6, some("u-3"), {
    visibility: "group",
    title: "a b",
    groupId: "g-1",
    rank: 5,
    publishedAt: LATER,
  }),
  post(7, some("u-3"), { visibility: "group", title: "a", groupId: "g-2", score: 0 }),
  post(8, some("u-3"), { visibility: "group", title: null, groupId: null, rank: 4 }),
  post(9, some("u-2"), { visibility: "PUBLIC", title: "ab" }),
  post(10, Option.none(), { visibility: "public", title: "orphan", rank: 3, draft: null }),
  post(11, some("u-1"), { visibility: null, title: "nothing" }),
  post(12, some("u-1"), { visibility: "public", title: "gone", rank: 9 }, true),
  post(13, some("u-2"), { visibility: "private", title: "gone private" }, true),
  post(14, some("u-3"), { visibility: "group", title: "g1 draft", groupId: "g-1", draft: true }),
];

/** The follower and membership seams, in their SQL and in-memory readings. */
const followsOf = {
  "u-1": ["u-2"],
  "u-3": ["u-1"],
} satisfies Readonly<Record<string, ReadonlyArray<string>>>;
const groupsOf = {
  "u-1": ["g-1"],
  "u-3": ["g-2"],
} satisfies Readonly<Record<string, ReadonlyArray<string>>>;

/** The accounts or groups `key` maps to in one of the tables above, none for an unknown key. */
const lookup = (
  table: Readonly<Record<string, ReadonlyArray<string>>>,
  key: string,
): ReadonlyArray<string> => Record.get(table, key).pipe(Option.getOrElse(() => []));

const sqlSeam: FollowerSeam<never, unknown> = {
  isFollower: (follower, owner) =>
    Effect.succeed(Array.contains(lookup(followsOf, follower), owner)),
  following: (follower) => membersWhere("follows", eq("followerId", follower)),
  isMember: (account, group) => Effect.succeed(Array.contains(lookup(groupsOf, account), group)),
  groups: (account) => membersWhere("groupMembers", eq("accountId", account)),
};
const memorySeam: FollowerSeam<never, unknown> = {
  isFollower: sqlSeam.isFollower,
  following: (follower) => memberValues(lookup(followsOf, follower)),
  isMember: (account, group) => Effect.succeed(Array.contains(lookup(groupsOf, account), group)),
  groups: (account) => memberValues(lookup(groupsOf, account)),
};

const policy: AccessPolicy = {
  canViewPrivate: (account) => account.role === "admin",
  canViewDeleted: (account) => account.role === "admin",
  canModerate: (account) => account.role === "admin",
  canWriteCorpus: (account) => account.role === "admin",
};
const viewers: ReadonlyArray<readonly [string, Viewer]> = [
  ["anonymous", Option.none()],
  ["u-1", Option.some({ id: "u-1", role: "member" })],
  ["u-2", Option.some({ id: "u-2", role: "member" })],
  ["u-3", Option.some({ id: "u-3", role: "member" })],
  ["admin", Option.some({ id: "u-9", role: "admin" })],
];
const access = ownedAccess({ draft: true, group: true });

beforeAll(() =>
  Effect.gen(function* () {
    yield* run(
      Effect.gen(function* () {
        yield* truncate;
        yield* Effect.forEach(
          Record.toEntries(followsOf),
          ([follower, followed]) =>
            Effect.forEach(
              followed,
              (owner) =>
                withDb((db) => db.insert(follows).values({ followerId: follower, ownerId: owner })),
              { concurrency: 1 },
            ),
          { concurrency: 1 },
        );
        yield* Effect.forEach(
          Record.toEntries(groupsOf),
          ([account, groups]) =>
            Effect.forEach(
              groups,
              (group) =>
                withDb((db) =>
                  db.insert(groupMembers).values({ accountId: account, groupId: group }),
                ),
              { concurrency: 1 },
            ),
          { concurrency: 1 },
        );
      }),
    );
    yield* run(
      Effect.forEach(
        seeds,
        (seed) =>
          Effect.gen(function* () {
            const input = { id: Option.some(id(seed.n)), state: seed.state, actorId: seed.owner };
            yield* chains.posts.create(input);
            yield* memoryChain.create(input);
            if (Option.isSome(seed.owner)) {
              yield* store.stampOwner(id(seed.n), seed.owner.value);
              yield* memory.stampOwner(id(seed.n), seed.owner.value);
            }
            if (seed.deleted) {
              yield* chains.posts.delete(id(seed.n), seed.owner);
              yield* memoryChain.delete(id(seed.n), seed.owner);
            }
          }),
        { concurrency: 1 },
      ),
    );
  }),
);

/** The ids `list` reads in both stores, under `where` and `orderBy`, and their totals. */
const listBoth = (
  sqlWhere: ListFilter,
  memoryWhere: ListFilter,
  orderBy: ReadonlyArray<ListOrder> = [],
  page: { readonly limit: number; readonly offset: number } = { limit: 100, offset: 0 },
) =>
  Effect.gen(function* () {
    const fromSql = yield* run(store.list({ where: sqlWhere, orderBy, ...page }));
    const fromMemory = yield* memory.list({ where: memoryWhere, orderBy, ...page });

    return {
      sql: { ids: Array.map(fromSql.rows, (row) => row.id), total: fromSql.total },
      memory: { ids: Array.map(fromMemory.rows, (row) => row.id), total: fromMemory.total },
    };
  });

/** A filter that names no seam set, in both readings at once. */
const plain = (filter: ListFilter) => listBoth(filter, filter);

describe("LeafStore over PostgreSQL agrees with the in-memory store", () => {
  describe("every row × viewer through the kernel's read scope", () => {
    const matrix = Array.flatMap(viewers, ([name, viewer]) =>
      Array.map([false, true], (includeDeleted) => [name, includeDeleted, viewer] as const),
    );
    it.live.each(matrix)("%s, includeDeleted %s", (cell) =>
      Effect.gen(function* () {
        const [, includeDeleted, viewer] = cell;
        const searchScope = (
          columns: HashSet.HashSet<string>,
          followers: FollowerSeam<never, unknown>,
        ) =>
          searchScopeFilter({ access, columns, policy, followers }, viewer, {
            includeDeleted,
            where: always,
          });
        const result = yield* listBoth(
          searchScope(store.columns, sqlSeam),
          searchScope(memory.columns, memorySeam),
        );
        expect(result.sql).toEqual(result.memory);
      }),
    );

    it.live("reads the expected rows at the extremes (so agreement is not vacuous)", () =>
      Effect.gen(function* () {
        const scope = (viewer: Viewer, includeDeleted: boolean) =>
          searchScopeFilter(
            { access, columns: store.columns, policy, followers: sqlSeam },
            viewer,
            {
              includeDeleted,
              where: always,
            },
          );
        const anonymous = yield* run(
          store.list({ where: scope(Option.none(), false), orderBy: [], limit: 100, offset: 0 }),
        );
        expect(Array.map(anonymous.rows, (row) => row.id)).toEqual([id(1)]);
        const admin = yield* run(
          store.list({
            where: scope(Option.some({ id: "u-9", role: "admin" }), true),
            orderBy: [],
            limit: 100,
            offset: 0,
          }),
        );
        expect(admin.total).toBe(seeds.length);
        const member = yield* run(
          store.list({
            where: scope(Option.some({ id: "u-1", role: "member" }), false),
            orderBy: [],
            limit: 100,
            offset: 0,
          }),
        );
        // Own rows (1, 2, 11), u-2's published followers row (3), g-1's group row (6).
        expect(Array.map(member.rows, (row) => row.id)).toEqual([
          id(1),
          id(2),
          id(3),
          id(6),
          id(11),
        ]);
      }),
    );

    it.live("fails closed without the group seam: no group row lists by membership", () =>
      Effect.gen(function* () {
        const { groups: _sqlGroups, isMember: _sqlMember, ...noGroupsSql } = sqlSeam;
        const { groups: _memGroups, isMember: _memMember, ...noGroupsMemory } = memorySeam;
        const viewer: Viewer = Option.some({ id: "u-1", role: "member" });
        const result = yield* listBoth(
          searchScopeFilter(
            { access, columns: store.columns, policy, followers: noGroupsSql },
            viewer,
            {
              includeDeleted: false,
              where: always,
            },
          ),
          searchScopeFilter(
            { access, columns: memory.columns, policy, followers: noGroupsMemory },
            viewer,
            { includeDeleted: false, where: always },
          ),
        );
        expect(result.sql).toEqual(result.memory);
        expect(result.sql.ids).not.toContain(id(6));
      }),
    );
  });

  describe("every node of the filter contract", () => {
    const cases: ReadonlyArray<readonly [string, ListFilter]> = [
      ["eq", eq("visibility", "public")],
      ["eq boolean", eq("draft", false)],
      ["eq number", eq("rank", 2)],
      ["ne (a NULL satisfies neither)", ne("visibility", "public")],
      ["ne number", ne("rank", 3)],
      ["gt string by code point", gt("title", "Zebra")],
      ["gte string", gte("title", "a")],
      ["lt string (é after z)", lt("title", "é")],
      ["lte number", lte("rank", 2)],
      ["gt float", gt("score", -1)],
      ["lt Infinity", lt("score", Number.POSITIVE_INFINITY)],
      ["gt -Infinity", gt("score", Number.NEGATIVE_INFINITY)],
      ["gt date", gt("publishedAt", PAST)],
      ["lte date", lte("publishedAt", LATER)],
      ["anyOf", anyOf("visibility", ["public", "group"])],
      ["anyOf numbers", anyOf("rank", [1, 2, 9])],
      ["noneOf (NULL satisfies none)", noneOf("visibility", ["public"])],
      ["noneOf empty is always", noneOf("visibility", [])],
      ["anyOf empty is never", anyOf("visibility", [])],
      ["isNull", isNull("groupId")],
      ["isNull of a boolean", isNull("draft")],
      ["published", published("publishedAt")],
      ["notPublished", notPublished("publishedAt")],
      ["eq id", eq("id", id(3))],
      ["eq id that is no uuid", eq("id", "not-a-uuid")],
      ["anyOf ids", anyOf("id", [id(1), id(2), "nope"])],
      ["eq ownerId", eq("ownerId", "u-2")],
      ["isNull ownerId (an ownerless node)", isNull("ownerId")],
      ["a column the view lacks", eq("missing", "x")],
      ["isNull of a column the view lacks", isNull("missing")],
      ["notPublished of a column the view lacks", notPublished("missing")],
      ["and / or", or(and(eq("visibility", "group"), isNull("groupId")), eq("rank", 9))],
      ["the tombstones", eq("action", "delete")],
    ];
    it.live.each(cases)("%s", ([_name, filter]) =>
      Effect.gen(function* () {
        const result = yield* plain(filter);
        expect(result.sql).toEqual(result.memory);
      }),
    );

    it.live("in / notIn over a subquery partition every row, a NULL column included", () =>
      Effect.gen(function* () {
        const both = yield* listBoth(
          isIn("groupId", sqlSeam.groups?.("u-1") ?? noMembers),
          isIn("groupId", memorySeam.groups?.("u-1") ?? noMembers),
        );
        const complement = yield* listBoth(
          isNotIn("groupId", sqlSeam.groups?.("u-1") ?? noMembers),
          isNotIn("groupId", memorySeam.groups?.("u-1") ?? noMembers),
        );
        expect(both.sql).toEqual(both.memory);
        expect(complement.sql).toEqual(complement.memory);
        expect((both.sql.total ?? 0) + (complement.sql.total ?? 0)).toBe(seeds.length);
      }),
    );
  });

  describe("the list order contract", () => {
    const orders: ReadonlyArray<readonly [string, ReadonlyArray<ListOrder>]> = [
      ["no key: id alone", []],
      ["a string ascending, by code point", [{ column: "title", direction: "asc" }]],
      ["a string descending", [{ column: "title", direction: "desc" }]],
      ["a nullable integer descending", [{ column: "rank", direction: "desc" }]],
      [
        "two keys",
        [
          { column: "rank", direction: "asc" },
          { column: "title", direction: "desc" },
        ],
      ],
      ["a timestamp", [{ column: "publishedAt", direction: "asc" }]],
      ["a float", [{ column: "score", direction: "desc" }]],
      ["a boolean", [{ column: "draft", direction: "asc" }]],
      ["the joined owner", [{ column: "ownerId", direction: "desc" }]],
    ];
    it.live.each(orders)("%s, NULLS LAST and the closing id", ([_name, orderBy]) =>
      Effect.gen(function* () {
        const result = yield* listBoth(always, always, orderBy);
        expect(result.sql).toEqual(result.memory);
      }),
    );

    it.live("pages by LIMIT / OFFSET over the same order, with the unpaged total", () =>
      Effect.gen(function* () {
        const orderBy: ReadonlyArray<ListOrder> = [{ column: "rank", direction: "desc" }];
        const page = yield* listBoth(always, always, orderBy, {
          limit: 4,
          offset: 3,
        });
        expect(page.sql).toEqual(page.memory);
        expect(page.sql.total).toBe(seeds.length);
      }),
    );

    it.live("omits the total and reads one row past the requested page", () =>
      Effect.gen(function* () {
        const cases = [
          { offset: 3, limit: 4, rows: 4, more: true },
          { offset: seeds.length - 2, limit: 4, rows: 2, more: false },
          { offset: seeds.length + 1, limit: 4, rows: 0, more: false },
        ];
        yield* Effect.forEach(
          cases,
          ({ offset, limit, rows, more }) =>
            Effect.gen(function* () {
              const query = { where: always, orderBy: [], limit, offset, total: false } as const;
              const fromSql = yield* run(store.list(query));
              const fromMemory = yield* memory.list(query);
              expect({
                ids: Array.map(fromSql.rows, (row) => row.id),
                total: fromSql.total,
                more: fromSql.more,
              }).toEqual({
                ids: Array.map(fromMemory.rows, (row) => row.id),
                total: fromMemory.total,
                more: fromMemory.more,
              });
              expect(fromSql.rows).toHaveLength(rows);
              expect(fromSql.more).toBe(more);
              expect(fromSql.total).toBeUndefined();
            }),
          { concurrency: 1 },
        );
      }),
    );
  });

  describe("distinct", () => {
    it.live.each(["title", "visibility", "groupId", "ownerId", "rank", "missing"])(
      "over %s",
      (column) =>
        Effect.gen(function* () {
          const query = { column, where: ne("action", "delete"), limit: 100, offset: 0 } as const;
          const fromSql = yield* run(store.distinct(query));
          const fromMemory = yield* memory.distinct(query);
          expect(fromSql).toEqual(fromMemory);
        }),
    );

    it.live("over the ids a rule through a relation admits, as a read by id asks", () =>
      Effect.gen(function* () {
        const among = anyOf("id", [id(3), id(1), id(4)]);
        const query = { column: "id", limit: 3, offset: 0, total: false } as const;
        const fromSql = yield* run(
          store.distinct({
            ...query,
            where: and(among, isIn("ownerId", sqlSeam.following("u-1"))),
          }),
        );
        expect(fromSql).toEqual(
          yield* memory.distinct({
            ...query,
            where: and(among, isIn("ownerId", memorySeam.following("u-1"))),
          }),
        );
        expect(fromSql.rows).toEqual([id(3), id(4)]);
      }),
    );

    it.live("pages the distinct values", () =>
      Effect.gen(function* () {
        const query = { column: "title", where: always, limit: 3, offset: 2 } as const;
        expect(yield* run(store.distinct(query))).toEqual(yield* memory.distinct(query));
      }),
    );

    it.live("omits the distinct total and reports only whether more values exist", () =>
      Effect.gen(function* () {
        const firstQuery = {
          column: "title",
          where: always,
          limit: 2,
          offset: 1,
          total: false,
        } as const;
        const firstSql = yield* run(store.distinct(firstQuery));
        expect(firstSql).toEqual(yield* memory.distinct(firstQuery));
        expect(firstSql.rows).toHaveLength(2);
        expect(firstSql.more).toBe(true);
        expect(firstSql.total).toBeUndefined();
        const pastQuery = { ...firstQuery, offset: 100 };
        expect(yield* run(store.distinct(pastQuery))).toEqual({ rows: [], more: false });
        expect(yield* memory.distinct(pastQuery)).toEqual({ rows: [], more: false });
      }),
    );
  });

  describe("the id-keyed reads and the owner stamp", () => {
    it.live("get reads one row with its owner, head version and action", () =>
      Effect.gen(function* () {
        const row = Option.getOrUndefined(yield* run(store.get(id(12))));
        expect(row).toMatchObject({
          id: id(12),
          version: 1n,
          action: "delete",
          ownerId: "u-1",
          rank: 9,
        });
        expect(Option.isNone(yield* run(store.get(id(99))))).toBe(true);
        expect(Option.isNone(yield* run(store.get("not-a-uuid")))).toBe(true);
      }),
    );

    it.live("getMany reads each node once, skipping unknown and malformed ids", () =>
      Effect.gen(function* () {
        const rows = yield* run(store.getMany([id(1), id(2), id(1), "nope", id(99)]));
        expect(
          Array.sort(
            Array.map(rows, (row) => row.id),
            String.Order,
          ),
        ).toEqual([id(1), id(2)]);
        expect(yield* run(store.getMany([]))).toEqual([]);
      }),
    );

    it.live("ownerOf reads the stamp; an ownerless or malformed id has none", () =>
      Effect.gen(function* () {
        expect(yield* run(store.ownerOf(id(3)))).toEqual(Option.some("u-2"));
        expect(yield* run(store.ownerOf(id(10)))).toEqual(Option.none());
        expect(yield* run(store.ownerOf("x"))).toEqual(Option.none());
      }),
    );

    it.live("a store reads only its own leaf's nodes", () =>
      Effect.gen(function* () {
        expect(Option.isNone(yield* run(stores.notes.get(id(1))))).toBe(true);
      }),
    );

    it.live("listLocalised over an unlocalised view reads none", () =>
      Effect.gen(function* () {
        expect(
          yield* run(
            store.listLocalised({
              where: always,
              orderBy: [],
              limit: 10,
              offset: 0,
              locales: ["en"],
            }),
          ),
        ).toEqual({ rows: [], total: 0 });
      }),
    );
  });
});
