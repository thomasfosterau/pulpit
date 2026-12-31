/**
 * The in-memory reading of the list-filter rendering contract. `eq` and `ne`
 * are pinned against SQL's three-valued logic: a `NULL` or absent column
 * satisfies neither, because `NULL = $v` and `NULL <> $v` are both `NULL`
 * and a `WHERE` drops the row. `isIn` is pinned the same way,
 * over literal members and over a relation's, and `isNotIn` is its complement. The comparison
 * arms (`gt` / `gte` / `lt` / `lte`) and the literal sets (`anyOf` /
 * `noneOf`) follow the same rule: `NULL > $v`, `NULL = ANY(…)`
 * and `NULL <> ALL(…)` are all `NULL`. Strings order by code point (SQL's
 * `"C"` collation), `±Infinity` equals itself, and an empty `<> ALL` is true
 * even for `NULL`. Outside the contract (a column of another type than the
 * comparand, `NaN`, an invalid `Date`) `evaluate` fails closed.
 *
 * @module tests/filter
 */

import { describe, expect, it } from "vite-plus/test";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import {
  always,
  and,
  anyOf,
  type Comparable,
  eq,
  evaluate,
  gt,
  gte,
  isIn,
  isNotIn,
  isNull,
  type EvaluationContext,
  memberValues,
  membersWhere,
  noMembers,
  now,
  relationshipOf,
  type FilterRow,
  type ListFilter,
  lt,
  lte,
  MAX_SET_VALUES,
  ne,
  never,
  noneOf,
  notPublished,
  or,
  published,
  type Scalar,
} from "../src/Filter.ts";
import type { ColumnValue } from "../src/VersionChain.ts";

const NOW = DateTime.toDate(DateTime.makeUnsafe("2026-09-18T12:00:00.000Z"));
const LATER = DateTime.toDate(DateTime.makeUnsafe(NOW.getTime() + 1));

const context: EvaluationContext = { now: NOW };

const run = (filter: ListFilter, row: FilterRow) => evaluate(filter, row, context);

describe("evaluate — eq / ne against SQL's three-valued reading", () => {
  it("eq matches the value and nothing else", () => {
    expect(run(eq("action", "delete"), { action: "delete" })).toBe(true);
    expect(run(eq("action", "delete"), { action: "update" })).toBe(false);
  });

  it("ne is satisfied by a different non-null value, not by the value itself", () => {
    expect(run(ne("action", "delete"), { action: "update" })).toBe(true);
    expect(run(ne("action", "delete"), { action: "delete" })).toBe(false);
    expect(run(ne("count", 1), { count: 2 })).toBe(true);
    expect(run(ne("flag", true), { flag: false })).toBe(true);
  });

  it("a NULL column satisfies neither eq nor ne (`NULL <> $v` is NULL)", () => {
    expect(run(eq("action", "delete"), { action: null })).toBe(false);
    expect(run(ne("action", "delete"), { action: null })).toBe(false);
  });

  it("an absent column satisfies neither eq nor ne", () => {
    expect(run(eq("action", "delete"), { other: "x" })).toBe(false);
    expect(run(ne("action", "delete"), { other: "x" })).toBe(false);
  });

  it("a NULL or absent column fails or(eq, ne), as in SQL", () => {
    const filter = or(eq("action", "delete"), ne("action", "delete"));
    expect(run(filter, { action: null })).toBe(false);
    expect(run(filter, {})).toBe(false);
    expect(run(filter, { action: "update" })).toBe(true);
  });

  it("NaN is outside the contract and fails closed: a NaN value is never, a NaN column satisfies neither", () => {
    // PostgreSQL's `'NaN' = 'NaN'` is true and `'NaN' <> 'NaN'` false, which JavaScript's NaN cannot mirror.
    expect([eq("c", Number.NaN), ne("c", Number.NaN)]).toEqual([never, never]);
    const handEq: ListFilter = { _tag: "Compare", op: "eq", field: "c", value: Number.NaN };
    const handNe: ListFilter = { _tag: "Compare", op: "ne", field: "c", value: Number.NaN };
    expect(
      Array.map([handEq, handNe], (filter) => [
        run(filter, { c: Number.NaN }),
        run(filter, { c: 1 }),
      ]),
    ).toEqual([
      [false, false],
      [false, false],
    ]);
    expect([run(eq("c", 1), { c: Number.NaN }), run(ne("c", 1), { c: Number.NaN })]).toEqual([
      false,
      false,
    ]);
    expect([run(eq("c", 1), { c: 1 }), run(ne("c", 1), { c: 2 })]).toEqual([true, true]);
  });
});

const people: EvaluationContext = {
  now: NOW,
  relations: {
    follows: {
      key: "toId",
      rows: () => [
        { toId: "a", fromId: "me", at: NOW },
        { toId: "b", fromId: "you", at: NOW },
        { toId: "c", fromId: "me", at: LATER },
        { toId: null, fromId: "me", at: NOW },
      ],
    },
  },
};
const owners: ReadonlyArray<FilterRow> = [
  { owner: "a" },
  { owner: "b" },
  { owner: "c" },
  { owner: null },
  {},
];
const held = (filter: ListFilter, within = people) =>
  Array.map(owners, (row) => evaluate(filter, row, within));
const NOBODY = [false, false, false, false, false];

describe("evaluate — isIn / isNotIn over a member set", () => {
  const mine = membersWhere("follows", eq("fromId", "me"));

  it("literal members admit their rows, and a NULL or absent column is in no set", () => {
    expect(held(isIn("owner", memberValues(["a", "c"])))).toEqual([
      true,
      false,
      true,
      false,
      false,
    ]);
    expect(held(isIn("owner", noMembers))).toEqual(NOBODY);
  });

  it("a relation's members are the keys of the rows its filter admits", () => {
    expect(held(isIn("owner", mine))).toEqual([true, false, true, false, false]);
    // The relation's own filter reads the query's clock too.
    const already = membersWhere("follows", and(eq("fromId", "me"), published("at")));
    expect(held(isIn("owner", already))).toEqual([true, false, false, false, false]);
    expect(held(isIn("owner", membersWhere("follows", never)))).toEqual(NOBODY);
  });

  it("isNotIn is the exact complement over the same set, NULL and absent columns included", () => {
    const sets = [memberValues(["a", "c"]), noMembers, mine, membersWhere("follows", never)];
    Array.forEach(sets, (set) =>
      expect(held(isNotIn("owner", set))).toEqual(
        Array.map(held(isIn("owner", set)), (isMember) => !isMember),
      ),
    );
  });

  it("a relation the store does not know admits no row, in the set or out of it", () => {
    const unknown = membersWhere("strangers", always);
    expect(held(isIn("owner", unknown))).toEqual(NOBODY);
    expect(held(isNotIn("owner", unknown))).toEqual(NOBODY);
    expect(held(isNotIn("owner", mine), context)).toEqual(NOBODY);
  });

  it("an unanswerable test inside the set narrows isIn and widens what isNotIn excludes", () => {
    const vague = membersWhere("follows", {
      _tag: "Compare",
      op: "eq",
      field: "fromId",
      value: Number.NaN,
    });
    expect(held(isIn("owner", vague))).toEqual(NOBODY);
    expect(held(isNotIn("owner", vague))).toEqual([false, false, false, true, true]);
  });

  it("literal members past MAX_SET_VALUES admit no row, in the set or out of it", () => {
    const many = memberValues(Array.makeBy(MAX_SET_VALUES + 1, (index) => `v${index}`));
    expect([isIn("owner", many), isNotIn("owner", many)]).toEqual([never, never]);
  });

  it("the relationship names the column tested and the relation read", () => {
    const node = isIn("owner", mine);
    expect(node).toMatchObject({ _tag: "Exists", relationship: "owner@follows" });
    // A column may itself hold the separator; a relation's name may not.
    expect(relationshipOf("a@b@follows")).toEqual(
      Option.some({ column: "a@b", relation: "follows" }),
    );
    expect(relationshipOf("follows")).toEqual(Option.none());
  });
});

const not = (filter: ListFilter): ListFilter => ({ _tag: "Not", filter });

const text = (op: "contains" | "startsWith" | "endsWith", value: string): ListFilter => ({
  _tag: "Text",
  op,
  field: "t",
  value,
});

describe("evaluate — Not over effect-ext's own nodes", () => {
  const rows: ReadonlyArray<FilterRow> = [{ c: 1 }, { c: 2 }, { c: null }, {}];
  const over = (filter: ListFilter) => Array.map(rows, (row) => run(filter, row));

  it("a predicate is two-valued: a negated leaf admits a NULL or absent column", () => {
    expect(over(not(eq("c", 1)))).toEqual([false, true, true, true]);
    expect(over(not(gt("c", 1)))).toEqual([true, false, true, true]);
    expect(over(not(not(eq("c", 1))))).toEqual([true, false, false, false]);
  });

  it("a negated and / or is the or / and of its negated parts", () => {
    expect(over(not(and(gte("c", 1), lt("c", 2))))).toEqual([false, true, true, true]);
    expect(over(not(or(eq("c", 1), eq("c", 2))))).toEqual([false, false, true, true]);
    expect(over(not(always))).toEqual([false, false, false, false]);
    expect(over(not(never))).toEqual([true, true, true, true]);
  });

  it("an unanswerable leaf admits no row under a Not either", () => {
    const nan: ListFilter = { _tag: "Compare", op: "eq", field: "c", value: Number.NaN };
    expect(over(not(nan))).toEqual([false, false, false, false]);
    const curated: EvaluationContext = { now: NOW, columns: HashSet.make("other") };
    expect(Array.map(rows, (row) => evaluate(not(eq("c", 1)), row, curated))).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it("Text tests the text case-sensitively, and gives % and _ no meaning", () => {
    const titles: ReadonlyArray<FilterRow> = [{ t: "50%_off" }, { t: "Off 50" }, { t: null }];
    const admits = (filter: ListFilter) => Array.map(titles, (row) => run(filter, row));
    expect(admits(text("contains", "%_"))).toEqual([true, false, false]);
    expect(admits(text("startsWith", "Off"))).toEqual([false, true, false]);
    expect(admits(text("endsWith", "off"))).toEqual([true, false, false]);
    expect(admits(not(text("contains", "50")))).toEqual([false, false, true]);
  });

  it("the clock sentinel reads the context's instant", () => {
    const due: ListFilter = { _tag: "Compare", op: "lte", field: "at", value: now };
    expect([run(due, { at: NOW }), run(due, { at: LATER })]).toEqual([true, false]);
    expect(evaluate(due, { at: LATER }, { now: LATER })).toBe(true);
  });
});

describe("evaluate — the other nodes", () => {
  it("always / never", () => {
    expect(run(always, {})).toBe(true);
    expect(run(never, {})).toBe(false);
  });

  it("an absent or NULL stamp is unpublished", () => {
    const rows: ReadonlyArray<FilterRow> = [{}, { at: null }];
    expect(Array.map(rows, (row) => run(published("at"), row))).toEqual([false, false]);
    expect(Array.map(rows, (row) => run(notPublished("at"), row))).toEqual([true, true]);
    expect(run(published("at"), { at: NOW })).toBe(true);
    expect(run(notPublished("at"), { at: LATER })).toBe(true);
  });

  it("and / or combine their parts", () => {
    const row = { action: "update", kind: "page" };
    expect(run(and(ne("action", "delete"), eq("kind", "page")), row)).toBe(true);
    expect(run(and(ne("action", "delete"), eq("kind", "post")), row)).toBe(false);
    expect(run(or(eq("action", "delete"), eq("kind", "page")), row)).toBe(true);
  });
});
/** Every operator's answer for one row against one comparand, in `gt, gte, lt, lte` order. */
const answersFor = (row: FilterRow, value: Comparable) =>
  Array.map([gt, gte, lt, lte], (op) => run(op("c", value), row));

const handBuilt = (value: Comparable): ReadonlyArray<ListFilter> =>
  Array.map(["gt", "gte", "lt", "lte"] as const, (op) => ({
    _tag: "Compare",
    op,
    field: "c",
    value,
  }));
const answers = (column: ColumnValue, value: Comparable) => answersFor({ c: column }, value);

describe("evaluate — gt / gte / lt / lte against SQL's comparison", () => {
  const NONE = [false, false, false, false];

  it("orders numbers, with equality satisfying only gte / lte", () => {
    expect(answers(2, 1)).toEqual([true, true, false, false]);
    expect(answers(1, 1)).toEqual([false, true, false, true]);
    expect(answers(0, 1)).toEqual([false, false, true, true]);
    expect(answers(-0, 0)).toEqual([false, true, false, true]);
  });

  it("orders Dates by instant, so an equal instant in another Date object is equal", () => {
    const sameInstant = DateTime.toDate(DateTime.makeUnsafe(NOW.getTime()));
    expect(sameInstant).not.toBe(NOW);
    expect(answers(LATER, NOW)).toEqual([true, true, false, false]);
    expect(answers(sameInstant, NOW)).toEqual([false, true, false, true]);
    expect(answers(NOW, LATER)).toEqual([false, false, true, true]);
  });

  it('orders strings by code point, as SQL\'s "C" collation does', () => {
    expect(answers("b", "a")).toEqual([true, true, false, false]);
    expect(answers("a", "a")).toEqual([false, true, false, true]);
    expect(answers("a", "ab")).toEqual([false, false, true, true]);
    expect(answers("", "a")).toEqual([false, false, true, true]);
    // Code point, not locale: every upper-case ASCII letter sorts before every lower-case one.
    expect(answers("Z", "a")).toEqual([false, false, true, true]);
    expect(answers("x\u{1F600}", "x\u{1F600}")).toEqual([false, true, false, true]);
  });

  it("orders an astral character above U+FFFF, where JavaScript's UTF-16 `<` would not", () => {
    const [astral, bmp] = ["\u{1F600}", "\uFF5E"];
    // The lead surrogate (0xD83D) is below 0xFF5E, so code-unit order is the reverse.
    expect([astral < bmp, astral.codePointAt(0)]).toEqual([true, 0x1f600]);
    expect(answers(astral, bmp)).toEqual([true, true, false, false]);
    expect(answers(bmp, astral)).toEqual([false, false, true, true]);
  });

  it("a NULL or absent column satisfies none (`NULL > $v` is NULL)", () => {
    const values: ReadonlyArray<Comparable> = [0, "", NOW];
    const rows: ReadonlyArray<FilterRow> = [{ c: null }, { other: 1 }, {}];
    expect(
      Array.flatMap(values, (value) => Array.map(rows, (row) => answersFor(row, value))),
    ).toEqual(Array.makeBy(values.length * rows.length, () => NONE));
  });

  it("a column of another type than the comparand satisfies none", () => {
    const mismatched: ReadonlyArray<readonly [ColumnValue, Comparable]> = [
      ["2", 1],
      [2, "1"],
      [NOW.toISOString(), NOW],
      [NOW, NOW.toISOString()],
      [NOW.getTime(), NOW],
      [NOW, NOW.getTime()],
      [1n, 0],
      [true, 0],
      [["a"], "a"],
      [{ at: 1 }, 1],
    ];
    expect(Array.map(mismatched, ([column, value]) => answers(column, value))).toEqual(
      Array.map(mismatched, () => NONE),
    );
  });

  it("±Infinity equals itself: gte / lte hold at Infinity / -Infinity, as in SQL", () => {
    const [inf, negInf] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    expect(answers(inf, inf)).toEqual([false, true, false, true]);
    expect(answers(negInf, negInf)).toEqual([false, true, false, true]);
    expect(answers(inf, Number.MAX_VALUE)).toEqual([true, true, false, false]);
    expect(answers(negInf, -Number.MAX_VALUE)).toEqual([false, false, true, true]);
    expect(answers(inf, negInf)).toEqual([true, true, false, false]);
    expect(answers(1, inf)).toEqual([false, false, true, true]);
  });

  it("a NaN or invalid-Date comparand is never, and a NaN or invalid-Date column satisfies none", () => {
    // DateTime refuses to make an `Invalid Date`, so the case invalidates a valid one in place.
    const invalid = DateTime.toDate(DateTime.makeUnsafe(NOW.getTime()));
    invalid.setTime(Number.NaN);
    expect(Number.isNaN(invalid.getTime())).toBe(true);
    // PostgreSQL orders NaN above every number; outside the contract, so the constructors fail closed.
    expect(
      Array.flatMap([Number.NaN, invalid], (value) =>
        Array.map([gt, gte, lt, lte], (op) => op("c", value)),
      ),
    ).toEqual(Array.makeBy(8, () => never));
    expect(
      Array.flatMap(
        [
          [Number.NaN, Number.NaN],
          [1, Number.NaN],
          [Number.NaN, Number.POSITIVE_INFINITY],
          [invalid, NOW],
          [NOW, invalid],
        ] as const,
        ([column, value]) => Array.map(handBuilt(value), (filter) => run(filter, { c: column })),
      ),
    ).toEqual(Array.makeBy(20, () => false));
    expect([
      answers(invalid, NOW),
      answers(Number.NaN, 1),
      answers(Number.NaN, Number.NaN),
    ]).toEqual([NONE, NONE, NONE]);
  });

  it("over a non-null column of the comparand's type, gt and lte (and gte and lt) are complements", () => {
    const pairs: ReadonlyArray<readonly [ColumnValue, Comparable]> = [
      [1, 2],
      [2, 2],
      [3, 2],
      ["a", "b"],
      ["b", "b"],
      [NOW, NOW],
      [LATER, NOW],
      [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
      [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
      [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
      [Number.NEGATIVE_INFINITY, 0],
    ];
    expect(
      Array.map(pairs, ([column, value]) => {
        const [isGt, isGte, isLt, isLte] = answers(column, value);
        return [isGt === !isLte, isGte === !isLt];
      }),
    ).toEqual(Array.map(pairs, () => [true, true]));
    // …and a NULL column satisfies neither half, so `or(gt, lte)` drops it as SQL does.
    expect(run(or(gt("c", 1), lte("c", 1)), { c: null })).toBe(false);
    expect(run(or(gt("c", 1), lte("c", 1)), { c: 7 })).toBe(true);
  });

  it("a range is the and of two comparisons", () => {
    const window = and(gte("at", NOW), lt("at", LATER));
    expect(run(window, { at: NOW })).toBe(true);
    expect(run(window, { at: LATER })).toBe(false);
    expect(run(window, { at: null })).toBe(false);
  });
});

describe("evaluate — anyOf / noneOf against `= ANY(…)` / `<> ALL(…)`", () => {
  const rows: ReadonlyArray<FilterRow> = [
    { c: "a" },
    { c: "b" },
    { c: "z" },
    { c: 1 },
    { c: "1" },
    { c: true },
    { c: null },
    {},
  ];
  const over = (filter: ListFilter) => Array.map(rows, (row) => run(filter, row));

  it("anyOf matches a member of the set by eq's identity, and nothing of another type", () => {
    expect(over(anyOf("c", ["a", "b", 1]))).toEqual([
      true,
      true,
      false,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it("noneOf matches a non-null value of the set's type outside it; a NULL or absent column satisfies it no more than anyOf", () => {
    expect(over(noneOf("c", ["a", "b"]))).toEqual([
      false,
      false,
      true,
      false,
      true,
      false,
      false,
      false,
    ]);
  });

  it("a column of another type than the comparand satisfies no ne / noneOf: fail closed, where SQL coerces or raises", () => {
    expect(over(ne("c", 1))).toEqual([false, false, false, false, false, false, false, false]);
    expect(over(ne("c", "1"))).toEqual([true, true, true, false, false, false, false, false]);
    // A mixed set is itself a type mismatch for every column.
    expect(over(noneOf("c", ["a", 1]))).toEqual(Array.map(rows, () => false));
  });

  it("a one-value set reads as eq / ne over every row", () => {
    const values: ReadonlyArray<Scalar> = ["a", 1, true];
    expect(
      Array.map(values, (value) => [over(anyOf("c", [value])), over(noneOf("c", [value]))]),
    ).toEqual(Array.map(values, (value) => [over(eq("c", value)), over(ne("c", value))]));
  });

  it("an empty anyOf is never and an empty noneOf is always", () => {
    expect(anyOf("c", [])).toBe(never);
    expect(noneOf("c", [])).toBe(always);
  });

  it("and / or fold an empty set like never / always", () => {
    const kept = eq("kind", "post");
    expect(and(anyOf("c", []), kept)).toBe(never);
    expect(or(anyOf("c", []), kept)).toBe(kept);
    expect(and(noneOf("c", []), kept)).toBe(kept);
    expect(or(noneOf("c", []), kept)).toBe(always);
  });

  it("a hand-built empty set holds nothing, so its negation admits every row, NULL included", () => {
    const emptyAny: ListFilter = { _tag: "In", field: "c", values: [] };
    const emptyNone: ListFilter = { _tag: "Not", filter: emptyAny };
    expect(over(emptyAny)).toEqual(Array.map(rows, () => false));
    expect(over(emptyNone)).toEqual(Array.map(rows, () => true));
  });

  it(`a set past MAX_SET_VALUES (${MAX_SET_VALUES}) is never, from the constructor and in evaluate`, () => {
    const atCap = Array.makeBy(MAX_SET_VALUES, (index) => `v${index}`);
    const pastCap = Array.makeBy(MAX_SET_VALUES + 1, (index) => `v${index}`);
    expect(run(anyOf("c", atCap), { c: "v0" })).toBe(true);
    expect(run(noneOf("c", atCap), { c: "x" })).toBe(true);
    expect(anyOf("c", pastCap)).toBe(never);
    // Fail closed: dropping some exclusions would widen the result.
    expect(noneOf("c", pastCap)).toBe(never);
    const handAny: ListFilter = { _tag: "In", field: "c", values: pastCap };
    const handNone: ListFilter = { _tag: "Not", filter: handAny };
    expect(run(handAny, { c: "v0" })).toBe(false);
    expect(run(handNone, { c: "x" })).toBe(false);
  });

  it("MAX_SET_VALUES counts duplicates", () => {
    const repeated = Array.makeBy(MAX_SET_VALUES + 1, () => "a");
    expect([anyOf("c", repeated), noneOf("c", repeated)]).toEqual([never, never]);
  });

  it("a set holding NaN is never, and a NaN column satisfies neither arm", () => {
    // PostgreSQL's `'NaN' <> ALL('{NaN}')` is false where JavaScript's `NaN !== NaN` is true: fail closed.
    expect([anyOf("c", [1, Number.NaN]), noneOf("c", [1, Number.NaN])]).toEqual([never, never]);
    const handAny: ListFilter = { _tag: "In", field: "c", values: [1, Number.NaN] };
    const handNone: ListFilter = { _tag: "Not", filter: handAny };
    const nanRows: ReadonlyArray<FilterRow> = [{ c: Number.NaN }, { c: 1 }, { c: 2 }];
    expect(
      Array.map([handAny, handNone], (filter) => Array.map(nanRows, (row) => run(filter, row))),
    ).toEqual([
      [false, false, false],
      [false, false, false],
    ]);
    expect([
      run(anyOf("c", [1]), { c: Number.NaN }),
      run(noneOf("c", [1]), { c: Number.NaN }),
    ]).toEqual([false, false]);
  });

  it("the node keeps its own copy of the values", () => {
    const values: Array<Scalar> = ["a"];
    const filter = anyOf("c", values);
    values.push("b");
    expect(run(filter, { c: "b" })).toBe(false);
  });

  it("a NULL or absent column fails or(anyOf, noneOf), as in SQL", () => {
    const filter = or(anyOf("c", ["a"]), noneOf("c", ["a"]));
    expect(run(filter, { c: null })).toBe(false);
    expect(run(filter, {})).toBe(false);
    expect(run(filter, { c: "q" })).toBe(true);
  });
});

describe("evaluate — isNull against `col IS NULL`", () => {
  it("a NULL or absent column satisfies it; any value, falsy ones included, does not", () => {
    expect(run(isNull("parent"), { parent: null })).toBe(true);
    expect(run(isNull("parent"), { other: "x" })).toBe(true);
    const values: ReadonlyArray<ColumnValue> = ["", "p", 0, false, NOW];
    expect(Array.map(values, (value) => run(isNull("parent"), { parent: value }))).toEqual(
      Array.map(values, () => false),
    );
  });

  it("or(isNull, noneOf) keeps an unset column that a bare noneOf drops", () => {
    const excluding = or(isNull("parent"), noneOf("parent", ["a"]));
    const rows: ReadonlyArray<FilterRow> = [{ parent: null }, {}, { parent: "a" }, { parent: "b" }];
    expect(Array.map(rows, (row) => run(noneOf("parent", ["a"]), row))).toEqual([
      false,
      false,
      false,
      true,
    ]);
    expect(Array.map(rows, (row) => run(excluding, row))).toEqual([true, true, false, true]);
  });
});
