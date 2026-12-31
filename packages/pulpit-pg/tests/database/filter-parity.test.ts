/**
 * The SQL-rendered `ListFilter` and the kernel's `evaluate` agree on
 * generated rows and filters: each run writes a generated set of posts to
 * PostgreSQL and to `makeInMemoryLeafStore`, then lists both under generated
 * filters. Values stay inside the rendering contract (`./Filter`): a
 * comparand of its column's type, millisecond instants, no `NaN`.
 */

import {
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
  ne,
  noneOf,
  notPublished,
  or,
  published,
  type ListFilter,
} from "@thomasfosterau/pulpit/Filter";
import { makeInMemoryLeafStore, makeInMemoryVersionChain } from "@thomasfosterau/pulpit/testing";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeLeafStores } from "../../src/LeafStore.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate, withDb } from "../fixtures/database.ts";
import { Db, follows, owners, seamRelations, tables, tree, views } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const store = makeLeafStores({
  tree,
  tables,
  views,
  owners,
  relations: seamRelations,
  client: Db,
}).posts;
const COLUMNS = ["title", "visibility", "draft", "groupId", "rank", "score", "publishedAt"];

const id = (count: number) => `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`;

// Small domains, so generated rows and comparands collide. The strings stay
// in the BMP, where JavaScript's code-unit order is `COLLATE "C"`'s order.
const Text = Schema.Literals(["", "a", "A", "ab", "b", "z", "é"]);
const Rank = Schema.Int.check(Schema.isBetween({ minimum: -3, maximum: 3 }));
const Score = Schema.Literals([-2, -0.5, 0, 1.5, 3]);
// Far from now, so `published` cannot race the clock; two a millisecond apart.
const Instant = Schema.Literals([
  "2020-01-01T00:00:00.000Z",
  "2024-06-01T12:00:00.000Z",
  "2024-06-01T12:00:00.001Z",
  "2100-01-01T00:00:00.000Z",
]);
const instant = (iso: string) => DateTime.toDate(DateTime.makeUnsafe(iso));

const Row = Schema.Struct({
  title: Schema.NullOr(Text),
  visibility: Schema.NullOr(Text),
  draft: Schema.NullOr(Schema.Boolean),
  groupId: Schema.NullOr(Text),
  rank: Schema.NullOr(Rank),
  score: Schema.NullOr(Score),
  publishedAt: Schema.NullOr(Instant),
});
const Rows = Schema.Array(Row).check(Schema.isMinLength(3), Schema.isMaxLength(10));

const TextColumn = Schema.Literals(["title", "visibility", "groupId"]);
const Comparison = Schema.Literals(["eq", "ne", "gt", "gte", "lt", "lte"]);
const SetOp = Schema.Literals(["anyOf", "noneOf"]);
const set = <S extends Schema.Top>(value: S) => Schema.Array(value).check(Schema.isMaxLength(3));

const Leaf = Schema.Union([
  Schema.TaggedStruct("text", { column: TextColumn, op: Comparison, value: Text }),
  Schema.TaggedStruct("textSet", { column: TextColumn, op: SetOp, values: set(Text) }),
  // A text test, over a column that is no string too: unanswerable there.
  Schema.TaggedStruct("textTest", {
    column: Schema.Literals([...TextColumn.literals, "rank"]),
    op: Schema.Literals(["contains", "startsWith", "endsWith"]),
    value: Schema.Literals(["", "a", "b", "%", "é"]),
  }),
  Schema.TaggedStruct("rank", { op: Comparison, value: Rank }),
  Schema.TaggedStruct("rankSet", { op: SetOp, values: set(Rank) }),
  Schema.TaggedStruct("score", { op: Comparison, value: Score }),
  Schema.TaggedStruct("scoreSet", { op: SetOp, values: set(Score) }),
  Schema.TaggedStruct("draft", { op: Schema.Literals(["eq", "ne"]), value: Schema.Boolean }),
  Schema.TaggedStruct("draftSet", { op: SetOp, values: set(Schema.Boolean) }),
  Schema.TaggedStruct("instant", {
    op: Schema.Literals(["gt", "gte", "lt", "lte"]),
    value: Instant,
  }),
  Schema.TaggedStruct("publication", { op: Schema.Literals(["published", "notPublished"]) }),
  Schema.TaggedStruct("isNull", {
    column: Schema.Literals([...COLUMNS, "missing"]),
  }),
  // A column the view lacks is false, whatever the node.
  Schema.TaggedStruct("missing", { op: Comparison, value: Text }),
  Schema.TaggedStruct("id", { n: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 })) }),
]);
type Leaf = typeof Leaf.Type;

/** What a member set asks of its relation: a comparison, over a column it lacks too, negated or not. */
const FollowSpec = Schema.Struct({
  column: Schema.Literals(["followerId", "ownerId", "missing"]),
  op: Comparison,
  value: Text,
  isNegated: Schema.Boolean,
});
type FollowSpec = typeof FollowSpec.Type;
const Follows = Schema.Array(Schema.Struct({ followerId: Text, ownerId: Text })).check(
  Schema.isMaxLength(5),
);

/** A generated filter: a leaf, or an `and` / `or` of up to three filters. */
type Spec =
  | Leaf
  | { readonly _tag: "not"; readonly part: Spec }
  | {
      readonly _tag: "follows";
      readonly column: string;
      readonly isMember: boolean;
      readonly where: FollowSpec;
    }
  | { readonly _tag: "and"; readonly parts: ReadonlyArray<Spec> }
  | { readonly _tag: "or"; readonly parts: ReadonlyArray<Spec> };
const Parts = Schema.Array(Schema.suspend((): Schema.Codec<Spec> => Spec)).check(
  Schema.isMaxLength(3),
);
const Spec: Schema.Codec<Spec> = Schema.Union([
  Leaf,
  Schema.TaggedStruct("not", { part: Schema.suspend((): Schema.Codec<Spec> => Spec) }),
  Schema.TaggedStruct("follows", {
    column: Schema.Literals([...TextColumn.literals, "missing"]),
    isMember: Schema.Boolean,
    where: FollowSpec,
  }),
  Schema.TaggedStruct("and", { parts: Parts }),
  Schema.TaggedStruct("or", { parts: Parts }),
]);

const compare = {
  eq: (column: string, value: string | number) => eq(column, value),
  ne: (column: string, value: string | number) => ne(column, value),
  gt,
  gte,
  lt,
  lte,
} as const;
const setOf = { anyOf, noneOf } as const;

/** The spec as the kernel's filter, built by its constructors. */
const toFilter = (spec: Spec): ListFilter =>
  Match.valueTags(spec, {
    and: ({ parts }) => and(...Array.map(parts, toFilter)),
    or: ({ parts }) => or(...Array.map(parts, toFilter)),
    not: ({ part }): ListFilter => ({ _tag: "Not", filter: toFilter(part) }),
    follows: ({ column, isMember, where }) => {
      const compared = compare[where.op](where.column, where.value);
      const members = membersWhere(
        "follows",
        where.isNegated ? { _tag: "Not", filter: compared } : compared,
      );
      return (isMember ? isIn : isNotIn)(column, members);
    },
    textTest: ({ column, op, value }): ListFilter => ({ _tag: "Text", field: column, op, value }),
    text: ({ column, op, value }) => compare[op](column, value),
    textSet: ({ column, op, values }) => setOf[op](column, values),
    rank: ({ op, value }) => compare[op]("rank", value),
    rankSet: ({ op, values }) => setOf[op]("rank", values),
    score: ({ op, value }) => compare[op]("score", value),
    scoreSet: ({ op, values }) => setOf[op]("score", values),
    draft: ({ op, value }) => (op === "eq" ? eq : ne)("draft", value),
    draftSet: ({ op, values }) => setOf[op]("draft", values),
    instant: ({ op, value }) => compare[op]("publishedAt", instant(value)),
    publication: ({ op }) => (op === "published" ? published : notPublished)("publishedAt"),
    isNull: ({ column }) => isNull(column),
    missing: ({ op, value }) => compare[op]("missing", value),
    id: ({ n: count }) => eq("id", id(count)),
  });

describe("the SQL filter agrees with the kernel's evaluate, by property", () => {
  it.live.prop(
    "every generated filter lists the same rows, in the same order, over the same generated rows",
    {
      rows: Rows,
      followed: Follows,
      specs: Schema.Array(Spec).check(Schema.isMinLength(4), Schema.isMaxLength(10)),
    },
    ({ rows, followed, specs }) =>
      Effect.gen(function* () {
        const memoryChain = makeInMemoryVersionChain("posts");
        const memory = makeInMemoryLeafStore(memoryChain, {
          columns: COLUMNS,
          relations: {
            follows: {
              key: "ownerId",
              columns: HashSet.make("followerId", "ownerId"),
              rows: () => followed,
            },
          },
        });
        yield* run(truncate);
        yield* Effect.forEach(
          followed,
          (follow) => run(withDb((db) => db.insert(follows).values(follow))),
          { concurrency: 1 },
        );
        yield* Effect.forEach(
          rows,
          (row, index) => {
            const input = {
              id: Option.some(id(index)),
              state: {
                ...row,
                publishedAt: row.publishedAt === null ? null : instant(row.publishedAt),
              },
              actorId: Option.none(),
            };
            return Effect.andThen(run(chains.posts.create(input)), memoryChain.create(input));
          },
          { concurrency: 1 },
        );
        yield* Effect.forEach(
          specs,
          (spec) =>
            Effect.gen(function* () {
              const page = { where: toFilter(spec), orderBy: [], limit: 100, offset: 0 };
              const fromSql = yield* run(store.list(page));
              const fromMemory = yield* memory.list(page);
              expect({
                ids: Array.map(fromSql.rows, (row) => row.id),
                total: fromSql.total,
              }).toStrictEqual({
                ids: Array.map(fromMemory.rows, (row) => row.id),
                total: fromMemory.total,
              });
            }),
          { concurrency: 1, discard: true },
        );
      }),
    { timeout: 120_000, arbitrary: { runs: 100 } },
  );
});
