/**
 * The `ListFilter` → SQL renderer and the list order, as SQL text (no
 * database): every node of the kernel's contract table.
 * `database/filter-parity.test.ts` runs the same filters against the
 * database and checks them against the kernel's in-memory evaluation, row
 * by row.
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
  locale,
  lt,
  lte,
  membersWhere,
  memberValues,
  MAX_SET_VALUES,
  ne,
  never,
  noneOf,
  notPublished,
  or,
  published,
  type ListFilter,
} from "@thomasfosterau/pulpit/Filter";
import { Compiler, postgres } from "@thomasfosterau/effect-orm/Dialect";
import { type Expr, Table } from "@thomasfosterau/effect-orm";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";
import { distinctKey, renderListFilter, renderListOrder } from "../src/Filter.ts";
import { seamRelations, tables, views } from "./fixtures/tree.ts";

const columns = Table.getColumns(tables.levels.posts.version);
const all = { ...columns, id: tables.root.identity.id };
const following = membersWhere("follows", eq("followerId", "u-1"));

/** An expression's SQL (without the fixture's schema qualifier) and parameters. */
const compiled = (expr: Expr.AnyExpr) => {
  const compiler = new Compiler(postgres);
  const { sql, params } = compiler.done(compiler.node(expr.node));
  return { sql: sql.replaceAll('"pulpit_test".', ""), params };
};

/** A hand-built comparison: the constructors fold an unusable value themselves. */
const compare = (field: string, op: "eq" | "gt" | "lt", value: number | Date): ListFilter => ({
  _tag: "Compare",
  field,
  op,
  value,
});

/** The rendered predicate's SQL and parameters, or `undefined` for no predicate. */
const text = (filter: ListFilter) =>
  Option.map(renderListFilter(filter, all, seamRelations), compiled).pipe(Option.getOrUndefined);

describe("renderListFilter — the contract table", () => {
  it("always is no predicate, never is false", () => {
    expect(text(always)).toBeUndefined();
    expect(text(never)?.sql).toBe("false");
  });

  it("eq / ne bind through the column; a string column compares as text", () => {
    expect(text(eq("visibility", "public"))).toEqual({
      sql: '("posts_version"."visibility")::text = $1',
      params: ["public"],
    });
    expect(text(ne("rank", 3))?.sql).toBe('"posts_version"."rank" <> $1');
    expect(text(eq("id", "not-a-uuid"))?.sql).toBe('("node"."id")::text = $1');
  });

  it("in / notIn embed the seam's subquery, never an array", () => {
    expect(text(isIn("groupId", following))).toEqual({
      sql: '"posts_version"."group_id" IN (SELECT "follows"."owner_id" AS "c0" FROM "follows" WHERE ("follows"."owner_id" IS NOT NULL AND ("follows"."follower_id")::text = $1))',
      params: ["u-1"],
    });
    expect(text(isNotIn("groupId", following))?.sql).toBe(
      '("posts_version"."group_id" IS NULL OR "posts_version"."group_id" NOT IN (SELECT "follows"."owner_id" AS "c0" FROM "follows" WHERE ("follows"."owner_id" IS NOT NULL AND ("follows"."follower_id")::text = $1)))',
    );
  });

  it("a string compares by code point; numbers and dates through the column", () => {
    expect(text(gt("visibility", "m"))?.sql).toBe(
      '("posts_version"."visibility")::text COLLATE "C" > $1',
    );
    expect(text(gte("rank", 2))?.sql).toBe('"posts_version"."rank" >= $1');
    expect(
      text(lt("publishedAt", DateTime.toDate(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")))),
    ).toEqual({
      sql: '"posts_version"."published_at" < $1',
      params: [DateTime.toDate(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"))],
    });
    expect(
      text(lte("publishedAt", DateTime.toDate(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"))))
        ?.sql,
    ).toBe('"posts_version"."published_at" < $1::timestamptz + interval \'1 millisecond\'');
    expect(text(lte("score", Number.POSITIVE_INFINITY))?.sql).toBe(
      '"posts_version"."score" <= \'Infinity\'::float8',
    );
    expect(text(gt("score", Number.NEGATIVE_INFINITY))?.sql).toBe(
      '"posts_version"."score" > \'-Infinity\'::float8',
    );
  });

  it("a NaN or invalid Date comparand is never, negated or not", () => {
    const invalidDate = DateTime.toDate(DateTime.makeUnsafe(0));
    invalidDate.setTime(Number.NaN);
    const unusable = [
      compare("score", "gt", Number.NaN),
      compare("score", "eq", Number.NaN),
      compare("publishedAt", "lt", invalidDate),
      { _tag: "In", field: "score", values: [1, Number.NaN] },
    ] satisfies ReadonlyArray<ListFilter>;
    expect(Array.map(unusable, (filter) => text(filter)?.sql)).toEqual(
      Array.map(unusable, () => "false"),
    );
    expect(Array.map(unusable, (filter) => text({ _tag: "Not", filter })?.sql)).toEqual(
      Array.map(unusable, () => "false"),
    );
  });

  it("anyOf / noneOf: a set; empty and oversized ones fail closed", () => {
    expect(text(anyOf("visibility", ["public", "followers"]))?.sql).toBe(
      '("posts_version"."visibility")::text IN ($1, $2)',
    );
    expect(text(noneOf("visibility", ["private"]))?.sql).toBe(
      '("posts_version"."visibility" IS NOT NULL AND ("posts_version"."visibility" IS NULL OR ("posts_version"."visibility")::text NOT IN ($1)))',
    );
    const many: ListFilter = {
      _tag: "In",
      field: "visibility",
      values: Array.makeBy(MAX_SET_VALUES + 1, (index) => `v${index}`),
    };
    expect(text(many)?.sql).toBe("false");
    expect(text({ _tag: "Not", filter: many })?.sql).toBe("false");
    const none: ListFilter = { _tag: "In", field: "visibility", values: [] };
    expect(text(none)?.sql).toBe("false");
    expect(text({ _tag: "Not", filter: none })?.sql).toBe("true");
  });

  it("a text test reads the code-point form, and only a string column's", () => {
    const contains: ListFilter = { _tag: "Text", field: "visibility", op: "contains", value: "%" };
    expect(text(contains)).toEqual({
      sql: 'strpos(("posts_version"."visibility")::text COLLATE "C", $1::text) > 0',
      params: ["%"],
    });
    expect(text({ _tag: "Not", filter: contains })?.sql).toBe(
      '("posts_version"."visibility" IS NULL OR NOT (strpos(("posts_version"."visibility")::text COLLATE "C", $1::text) > 0))',
    );
    const onNumber: ListFilter = { ...contains, field: "rank" };
    // It admits no value of one; its negation still admits a NULL, as every negated leaf does.
    expect(text(onNumber)?.sql).toBe('("posts_version"."rank" IS NOT NULL AND false)');
    expect(text({ _tag: "Not", filter: onNumber })?.sql).toBe(
      '("posts_version"."rank" IS NULL OR false)',
    );
  });

  it("a negation is pushed to the leaves, each admitting NULL", () => {
    expect(text({ _tag: "Not", filter: and(eq("rank", 1), gt("score", 2)) })?.sql).toBe(
      '(("posts_version"."rank" IS NULL OR "posts_version"."rank" <> $1) OR ("posts_version"."score" IS NULL OR "posts_version"."score" <= $2))',
    );
    expect(text({ _tag: "Not", filter: always })?.sql).toBe("false");
  });

  it("a set over an unknown relation, or one it cannot answer, admits no row either way", () => {
    const unknown = membersWhere("nowhere", always);
    expect(text(isIn("groupId", unknown))?.sql).toBe("false");
    expect(text(isNotIn("groupId", unknown))?.sql).toBe("false");
    const unanswerable = membersWhere("follows", eq("missing", "u-1"));
    expect(text(isIn("groupId", unanswerable))?.sql).toContain("IS NOT NULL AND false))");
    // The set is too large rather than too small, so NOT IN hides rows and never shows one.
    expect(text(isNotIn("groupId", unanswerable))?.sql).toContain("IS NOT NULL AND true))");
    expect(text(isIn("groupId", memberValues(["g-1"])))?.sql).toBe(
      '("posts_version"."group_id")::text IN ($1)',
    );
  });

  it("isNull, published and notPublished (the database's clock, parenthesised)", () => {
    expect(text(isNull("groupId"))?.sql).toBe('"posts_version"."group_id" IS NULL');
    expect(text(published("publishedAt"))?.sql).toBe('"posts_version"."published_at" <= now()');
    expect(text(notPublished("publishedAt"))?.sql).toBe(
      '("posts_version"."published_at" IS NULL OR "posts_version"."published_at" > now())',
    );
  });

  it("locale over a view without a locale column, or an empty set, is never", () => {
    expect(text(locale(["en"]))?.sql).toBe("false");
    const localised = { ...all, locale: columns.visibility };
    const render = (filter: ListFilter) =>
      Option.map(renderListFilter(filter, localised), compiled).pipe(Option.getOrUndefined)?.sql;
    expect(render(locale([]))).toBe("false");
    expect(render(locale(["en"]))).toBe('("posts_version"."visibility")::text IN ($1)');
  });

  it("and / or combine, and a hand-built empty or always part keeps its identity", () => {
    expect(text(and(eq("rank", 1), or(isNull("groupId"), eq("draft", false))))?.sql).toBe(
      '("posts_version"."rank" = $1 AND ("posts_version"."group_id" IS NULL OR "posts_version"."draft" = $2))',
    );
    expect(text({ _tag: "And", filters: [] })?.sql).toBe("true");
    expect(text({ _tag: "Or", filters: [] })?.sql).toBe("false");
    expect(text({ _tag: "And", filters: [always, eq("rank", 1)] })?.sql).toBe(
      '(true AND "posts_version"."rank" = $1)',
    );
  });

  it("a node over a column the view lacks fails closed", () => {
    expect(text(eq("missing", "x"))?.sql).toBe("false");
    expect(text(noneOf("missing", ["x"]))?.sql).toBe("(false AND false)");
    expect(text(isNull("missing"))?.sql).toBe("false");
  });
});
const order = (orderBy: Parameters<typeof renderListOrder>[0]) =>
  Array.map(renderListOrder(orderBy, all, all.id), (term) => {
    const { sql } = compiled(term.expr);
    const nulls = term.nulls === undefined ? "" : ` NULLS ${term.nulls.toUpperCase()}`;
    return `${sql} ${term.direction}${nulls}`;
  });

describe("renderListOrder — the list order contract", () => {
  it("closes every order with id ASC, and NULLS LAST on every key", () => {
    expect(order([])).toEqual(['"node"."id" ASC']);
    expect(
      order([
        { column: "rank", direction: "desc" },
        { column: "visibility", direction: "asc" },
      ]),
    ).toEqual([
      '"posts_version"."rank" DESC NULLS LAST',
      '("posts_version"."visibility")::text COLLATE "C" ASC NULLS LAST',
      '"node"."id" ASC',
    ]);
  });

  it("sorts an instant to the millisecond", () => {
    expect(order([{ column: "publishedAt", direction: "desc" }])).toEqual([
      'date_trunc(\'milliseconds\', "posts_version"."published_at") DESC NULLS LAST',
      '"node"."id" ASC',
    ]);
  });

  it("skips a key the view lacks", () => {
    expect(order([{ column: "missing", direction: "asc" }])).toEqual(['"node"."id" ASC']);
  });
});

describe("distinctKey", () => {
  it("is the code-point form of a string column, and none of any other", () => {
    expect(Option.isSome(distinctKey(columns.visibility))).toBe(true);
    expect(Option.isNone(distinctKey(columns.rank))).toBe(true);
  });

  it("reads an aliased view expression through its column", () => {
    expect(Option.isNone(distinctKey(views.leaves.posts.createdAt))).toBe(true);
  });
});
