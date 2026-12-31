/**
 * **The list-filter vocabulary** — the kernel's read predicates as data.
 *
 * Every visibility, soft-delete and publication rule the kernel owns has two
 * readings: a per-row answer (may this viewer see this row?) and a set-shaped
 * answer a LIST turns into its `WHERE`. The set-shaped answer is a
 * {@link ListFilter}, an expression of `@thomasfosterau/effect-ext/Query`: a
 * SQL renderer (pulpit-pg's, see docs/seams.md) turns it into SQL, and
 * {@link evaluate} runs it against an in-memory row, which is what lets the
 * unit suite prove the list filter and the row predicate never disagree.
 *
 * The page a list answers ({@link Page}) and the bound on its size
 * ({@link pageWindow}) are here too.
 *
 * The constructors here build every expression the kernel uses, and fold a
 * value SQL and JavaScript would read differently to {@link never}. Two
 * conventions sit on top of `Query`:
 *
 * - **The query's clock** is the value {@link now}, not an instant, so SQL
 *   reads the database's `now()` and `evaluate` its context's.
 * - **A set of ids** (whom a viewer follows, an edge family's members) is a
 *   {@link MemberSet}: literal values, or the rows of a named relation. A
 *   relation is an `Exists` whose relationship names the column tested and
 *   the relation read (see {@link relationshipOf}), so the filter carries no
 *   subquery and stays plain data; the store resolves the name.
 *
 * Rendering contract a SQL renderer must honour. A predicate is two-valued: a
 * `NULL` column satisfies no leaf node, so it satisfies every negated one.
 *
 * | expression | SQL | under a `Not` |
 * | --- | --- | --- |
 * | `All` | no predicate (no `WHERE` term) | `false` |
 * | `Compare` | `col <op> $v`: a string ordered with `COLLATE "C"` (code-point order), an instant as a timestamp, {@link now} as `now()` | `(col IS NULL OR col <opposite op> $v)` |
 * | `In` | `col IN ($values)`; no values is `false` | `(col IS NULL OR col NOT IN ($values))`; no values is `true` |
 * | `Text` | a case-sensitive test of the column's text, no pattern characters | `(col IS NULL OR NOT …)` |
 * | `Present` | `col IS NOT NULL` | `col IS NULL` |
 * | `Exists` | `col IN (SELECT key FROM relation WHERE …)`, a subquery, never a materialised array | `(col IS NULL OR col NOT IN (SELECT …))`; the key must never be `NULL` |
 * | `And` / `Or` | `AND` / `OR` over the parts; no parts is `true` / `false` | `OR` / `AND` over the negated parts |
 *
 * **Failing closed.** A leaf the renderer cannot answer admits no row, under
 * a `Not` as much as outside one: a column the view lacks, a relation the
 * store does not know, a `NaN` or invalid instant, and a literal set of more
 * than {@link MAX_SET_VALUES} values, duplicates counted (`SEC-INPUT-003`).
 * Inside a negated `Exists` it widens the set instead, which excludes more
 * rows, not fewer.
 *
 * Outside the contract, where SQL and {@link evaluate} cannot be made to
 * agree, `evaluate` fails closed too:
 *
 * - **A column of another type than the comparand** is a caller or schema
 *   error. SQL may coerce the parameter (an `integer` column against `'1'`)
 *   or raise (against `'abc'`); `evaluate` admits no such row.
 * - **A `NaN` or invalid `Date` column.** PostgreSQL's `float8` / `numeric`
 *   hold `NaN` equal to itself and above every number, an order JavaScript's
 *   `NaN` does not have; `evaluate` admits no such row.
 * - **Sub-millisecond instants.** A PostgreSQL timestamp keeps microseconds,
 *   a JavaScript `Date` milliseconds, so two instants within one millisecond
 *   can compare unequal in SQL and equal in `evaluate`.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/content-model.md#filter.
 *
 * @copyright Thomas Foster
 * @module pulpit/filter
 * @since 0.1.0
 */

import type * as Query from "@thomasfosterau/effect-ext/Query";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import { byCodePoint } from "./internal/list-order.ts";
import type { ColumnValue } from "./VersionChain.ts";

/**
 * A value {@link eq} / {@link ne} compare against. No `null`: `col = NULL` is
 * never true in SQL, so a null comparison would read differently in the
 * renderer and the evaluator.
 *
 * @since 0.1.0
 */
export type Scalar = string | number | boolean;

/**
 * A value {@link gt} / {@link gte} / {@link lt} / {@link lte} compare against. A `string`
 * orders by code point (SQL's `"C"` collation), a `number` numerically and a
 * `Date` by its instant. Kept apart from {@link Scalar}, which `eq` / `ne`
 * test by identity and so cannot hold a `Date`; a `boolean` has no order a
 * filter needs.
 *
 * @since 0.1.0
 */
export type Comparable = string | number | Date;

/**
 * The most values a literal set carries (`SEC-INPUT-003`): one past it admits
 * no row, so no request drives an unbounded
 * `= ANY($values)` parameter. An application's own bound sits below it:
 * `@thomasfosterau/pulpit-wordpress` caps each list parameter at 100, a cap
 * WordPress core itself doesn't set.
 *
 * @since 0.1.0
 */
export const MAX_SET_VALUES = 1000;

/**
 * A row as {@link evaluate} reads it: the view's columns by name.
 *
 * @since 0.1.0
 */
export type FilterRow = { readonly [column: string]: ColumnValue };

/**
 * A read predicate over a current-version view's columns: an effect-ext
 * `Query` expression. Build one with this module's constructors.
 *
 * @since 0.1.0
 */
export type ListFilter = Query.Expr;

/**
 * No predicate: every row.
 *
 * @since 0.1.0
 */
export const always: ListFilter = { _tag: "All" };

/**
 * Fail closed: no row.
 *
 * @since 0.1.0
 */
export const never: ListFilter = { _tag: "Or", filters: [] };

/**
 * Whether `filter` is {@link always}, so a statement needs no `WHERE`.
 *
 * @since 0.5.0
 */
export const isAlways = (filter: ListFilter): boolean => Predicate.isTagged(filter, "All");

/**
 * Whether `filter` is {@link never}, so a list can answer without a query.
 *
 * @since 0.5.0
 */
export const isNever = (filter: ListFilter): boolean =>
  Predicate.isTagged(filter, "Or") && Array.isReadonlyArrayEmpty(filter.filters);

/**
 * The query's own clock, as a comparand: SQL's `now()`, one instant per
 * statement, and {@link evaluate}'s `context.now`.
 *
 * @since 0.5.0
 */
export const now = { _tag: "Now" } as const;

/**
 * A comparand as {@link evaluate} and a renderer read it, with {@link now}
 * still symbolic: none for a value no filter may hold (a `NaN`, an invalid
 * `Date`, a `null`, an object), which fails closed.
 *
 * @since 0.5.0
 */
export const comparandOf = (
  value: Query.Compare["value"],
): Option.Option<string | number | bigint | boolean | Date | typeof now> => {
  if (Predicate.isTagged(value, "Now")) return Option.some(now);
  if (DateTime.isDateTime(value)) return Option.some(DateTime.toDateUtc(value));
  if (Predicate.isDate(value))
    return Number.isNaN(value.getTime()) ? Option.none() : Option.some(value);
  if (Predicate.isNumber(value)) return Number.isNaN(value) ? Option.none() : Option.some(value);
  return Predicate.isString(value) || Predicate.isBoolean(value) || Predicate.isBigInt(value)
    ? Option.some(value)
    : Option.none();
};

/** Whether a usable comparand is {@link now}. */
const isNow = (
  value: string | number | bigint | boolean | Date | typeof now,
): value is typeof now => Predicate.isTagged(value, "Now");

/** `column <op> value`, or {@link never} for a value with no place in the order SQL and {@link evaluate} share. */
const comparison = (op: Query.CompareOp, column: string, value: Scalar | Comparable): ListFilter =>
  Option.match(comparandOf(value), {
    onNone: () => never,
    onSome: (comparand): ListFilter => ({
      _tag: "Compare",
      field: column,
      op,
      value: Predicate.isDate(comparand) ? DateTime.makeUnsafe(comparand) : comparand,
    }),
  });

/** `column IS NOT NULL`. */
const present = (column: string): ListFilter => ({ _tag: "Present", field: column });

/** The complement of `filter`, over every row. */
const not = (filter: ListFilter): ListFilter => ({ _tag: "Not", filter });

/**
 * `column = value`. A `NaN` value is {@link never}: PostgreSQL's `NaN = NaN`
 * is true where JavaScript's is not, so it fails closed.
 *
 * @since 0.1.0
 */
export const eq = (column: string, value: Scalar): ListFilter => comparison("eq", column, value);

/**
 * `column <> value`. A `NULL` or absent column satisfies it no more than it
 * satisfies {@link eq}: SQL's `NULL <> $v` is `NULL`, not true. A `NaN`
 * value is {@link never}, failing closed.
 *
 * @since 0.1.0
 */
export const ne = (column: string, value: Scalar): ListFilter => comparison("ne", column, value);

/**
 * `column > value`. A `NULL` or absent column satisfies it no more than SQL's
 * `NULL > $v` (which is `NULL`); `evaluate` admits no column holding another
 * type than `value`, either. A `NaN` or invalid-`Date` value is {@link never}.
 * See {@link Comparable} for the orders.
 *
 * @since 0.1.0
 */
export const gt = (column: string, value: Comparable): ListFilter =>
  comparison("gt", column, value);

/**
 * `column >= value`, as {@link gt} reads its column and value; equality
 * satisfies it, `Infinity` against `Infinity` included.
 *
 * @since 0.1.0
 */
export const gte = (column: string, value: Comparable): ListFilter =>
  comparison("gte", column, value);

/**
 * `column < value`, as {@link gt} reads its column and value.
 *
 * @since 0.1.0
 */
export const lt = (column: string, value: Comparable): ListFilter =>
  comparison("lt", column, value);

/**
 * `column <= value`, as {@link gt} reads its column and value; equality
 * satisfies it, `-Infinity` against `-Infinity` included.
 *
 * @since 0.1.0
 */
export const lte = (column: string, value: Comparable): ListFilter =>
  comparison("lte", column, value);

/** Whether a literal set is one no filter may hold: past {@link MAX_SET_VALUES}, or holding an unusable value. */
const isOutOfBounds = (values: ReadonlyArray<Scalar>): boolean =>
  values.length > MAX_SET_VALUES ||
  Array.some(values, (value) => Option.isNone(comparandOf(value)));

/**
 * `column IN (values)`: the column equals one of a literal set, each tested
 * as {@link eq} tests its value. A `NULL` or absent column is in no set. No
 * values is {@link never}, and so are more than {@link MAX_SET_VALUES}
 * (duplicates counted, `SEC-INPUT-003`) and a set holding a `NaN`, so
 * {@link and} / {@link or} fold each.
 *
 * @since 0.1.0
 */
export const anyOf = (column: string, values: ReadonlyArray<Scalar>): ListFilter =>
  Array.isReadonlyArrayEmpty(values) || isOutOfBounds(values)
    ? never
    : { _tag: "In", field: column, values: [...values] };

/**
 * `column NOT IN (values)`: the column equals none of a literal set, each
 * tested as {@link ne} tests its value. A `NULL` or absent column satisfies it
 * no more than it satisfies `ne`; {@link isNotIn} is the exclusion that keeps
 * one. No values is {@link always}; more than {@link MAX_SET_VALUES}
 * (duplicates counted) is {@link never}, failing closed rather than excluding
 * only some (`SEC-INPUT-003`), and so is a set holding a `NaN`.
 *
 * @since 0.1.0
 */
export const noneOf = (column: string, values: ReadonlyArray<Scalar>): ListFilter =>
  Array.isReadonlyArrayEmpty(values)
    ? always
    : isOutOfBounds(values)
      ? never
      : and(present(column), not(anyOf(column, values)));

/**
 * `column IS NULL`: the column holds no value (`evaluate` reads an absent
 * column so, too).
 *
 * @since 0.1.0
 */
export const isNull = (column: string): ListFilter => not(present(column));

/**
 * Stamped, and the stamp has arrived.
 *
 * @since 0.1.0
 */
export const published = (column: string): ListFilter => ({
  _tag: "Compare",
  field: column,
  op: "lte",
  value: now,
});

/**
 * Not out: unstamped, or stamped in the future — the exact complement of {@link published}.
 *
 * @since 0.1.0
 */
export const notPublished = (column: string): ListFilter => not(published(column));

/**
 * A set of ids {@link isIn} / {@link isNotIn} test a column against: what a
 * follower seam's `following`, a membership store's `groupsOf` and an edge
 * store's `members` answer. Literal `values`, bounded as {@link anyOf}'s are,
 * or the rows of a named `relation` its `filter` admits, over the relation's
 * own columns: a subquery in SQL, however many rows it holds.
 *
 * @since 0.5.0
 */
export type MemberSet =
  | { readonly _tag: "Values"; readonly values: ReadonlyArray<string> }
  | { readonly _tag: "Relation"; readonly relation: string; readonly filter: ListFilter };

/**
 * A literal {@link MemberSet}.
 *
 * @since 0.5.0
 */
export const memberValues = (values: Iterable<string>): MemberSet => ({
  _tag: "Values",
  values: Array.fromIterable(values),
});

/**
 * The {@link MemberSet} of a named relation's rows that `filter` admits. The
 * store that renders the filter resolves the name; one it does not know admits
 * no row. The name may not contain `@`, which separates it from the column in
 * an `Exists` node.
 *
 * @since 0.5.0
 */
export const membersWhere = (relation: string, filter: ListFilter): MemberSet => ({
  _tag: "Relation",
  relation,
  filter,
});

/**
 * The empty {@link MemberSet}: {@link isIn} over it is {@link never}, and
 * {@link isNotIn} {@link always}.
 *
 * @since 0.5.0
 */
export const noMembers: MemberSet = memberValues([]);

/** Separates an `Exists` node's column from its relation; a relation's name holds none. */
const RELATION_SEPARATOR = "@";

/**
 * The column an `Exists` node tests and the relation it reads, from its
 * `relationship` (`<column>@<relation>`); none for one this module did not
 * name, which fails closed.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { relationshipOf } from "@thomasfosterau/pulpit/Filter";
 *
 * deepStrictEqual(
 *   relationshipOf("ownerId@relationships"),
 *   Option.some({ column: "ownerId", relation: "relationships" }),
 * );
 * ```
 *
 * @since 0.5.0
 */
export const relationshipOf = (
  relationship: string,
): Option.Option<{ readonly column: string; readonly relation: string }> => {
  const at = relationship.lastIndexOf(RELATION_SEPARATOR);
  return at === -1
    ? Option.none()
    : Option.some({ column: relationship.slice(0, at), relation: relationship.slice(at + 1) });
};

/**
 * `column IN (set)`. A `NULL` or absent column satisfies none, whatever the
 * set holds: SQL's `NULL IN (…)` is `NULL`, not true. An empty set, or one
 * whose filter is {@link never}, is {@link never}.
 *
 * @since 0.1.0
 */
export const isIn = (column: string, set: MemberSet): ListFilter => {
  if (Predicate.isTagged(set, "Values")) return anyOf(column, set.values);
  return isNever(set.filter)
    ? never
    : {
        _tag: "Exists",
        relationship: `${column}${RELATION_SEPARATOR}${set.relation}`,
        filter: set.filter,
      };
};

/**
 * `(column IS NULL OR column NOT IN (set))`: the exact complement of
 * {@link isIn} over the same set, so `isIn(c, s)` and `isNotIn(c, s)`
 * partition every row. A `NULL` or absent column satisfies it, whatever the
 * set holds. A literal set past {@link MAX_SET_VALUES} is {@link never}.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { evaluate, isNotIn, memberValues } from "@thomasfosterau/pulpit/Filter";
 *
 * const excluded = isNotIn("id", memberValues(["a"]));
 * const context = { now: new Date(0) };
 * strictEqual(evaluate(excluded, { id: "a" }, context), false);
 * strictEqual(evaluate(excluded, { id: "b" }, context), true);
 * strictEqual(evaluate(excluded, { id: null }, context), true);
 * ```
 *
 * @since 0.1.0
 */
export const isNotIn = (column: string, set: MemberSet): ListFilter => {
  if (Predicate.isTagged(set, "Values") && isOutOfBounds(set.values)) return never;
  const member = isIn(column, set);
  return isNever(member) ? always : not(member);
};

/**
 * The column a localised leaf's current-version view keys its locale level
 * by: one view row per `(id, locale)` the head carries, the
 * shared columns joined in, and a node carrying no locale as one row whose
 * `locale` is `NULL`. No leaf column may take the name.
 *
 * @since 0.1.0
 */
export const LOCALE_COLUMN = "locale";

/**
 * The locale arm: the view rows in one of `locales`, read from
 * the view's {@link LOCALE_COLUMN} as {@link anyOf} reads its column. A row
 * carrying no locale (a `NULL` locale), and every row of a view with no
 * locale level, is in none. No locales is {@link never}, and so are more than
 * {@link MAX_SET_VALUES} (`SEC-INPUT-003`).
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { evaluate, locale } from "@thomasfosterau/pulpit/Filter";
 *
 * const context = { now: new Date(0) };
 * strictEqual(evaluate(locale(["fr", "en"]), { id: "a", locale: "fr" }, context), true);
 * strictEqual(evaluate(locale(["fr", "en"]), { id: "a", locale: "de" }, context), false);
 * strictEqual(evaluate(locale(["fr"]), { id: "a" }, context), false);
 * ```
 *
 * @since 0.1.0
 */
export const locale = (locales: ReadonlyArray<string>): ListFilter => anyOf(LOCALE_COLUMN, locales);

/** No parts → the identity; one part → that part, bare; more → the combined node. */
const collapse = (
  parts: ReadonlyArray<ListFilter>,
  identity: ListFilter,
  combine: (parts: ReadonlyArray<ListFilter>) => ListFilter,
): ListFilter =>
  Array.match(parts, {
    onEmpty: () => identity,
    onNonEmpty: (nonEmpty) =>
      Array.isReadonlyArrayNonEmpty(Array.tailNonEmpty(nonEmpty))
        ? combine(nonEmpty)
        : Array.headNonEmpty(nonEmpty),
  });

/**
 * Conjunction. `always` parts drop out, a `never` part makes the whole
 * `never`, and a single remaining part is returned bare — so composing
 * optional filters reads as one call, the shape the apps' `combine` had.
 *
 * @since 0.1.0
 */
export const and = (...filters: ReadonlyArray<ListFilter>): ListFilter =>
  Array.some(filters, isNever)
    ? never
    : collapse(
        Array.filter(filters, (filter) => !isAlways(filter)),
        always,
        (parts) => ({ _tag: "And", filters: parts }),
      );

/**
 * Disjunction. `never` parts drop out, an `always` part makes the whole
 * `always`, and a single remaining part is returned bare.
 *
 * @since 0.1.0
 */
export const or = (...filters: ReadonlyArray<ListFilter>): ListFilter =>
  Array.some(filters, isAlways)
    ? always
    : collapse(
        Array.filter(filters, (filter) => !isNever(filter)),
        never,
        (parts) => ({ _tag: "Or", filters: parts }),
      );

/**
 * A relation {@link evaluate} reads an `Exists` node over: its rows, and the
 * column holding the ids.
 *
 * @since 0.5.0
 */
export interface EvaluationRelation {
  readonly key: string;
  /** The relation's columns, as {@link EvaluationContext}'s `columns` are the view's. */
  readonly columns?: HashSet.HashSet<string>;
  readonly rows: () => ReadonlyArray<FilterRow>;
}

/**
 * What {@link evaluate} needs besides the row.
 *
 * @since 0.1.0
 */
export interface EvaluationContext {
  /** The instant {@link now} reads as: the query's `now()`. */
  readonly now: Date;
  /**
   * The view's columns, so a node over any other fails closed, as SQL's does;
   * without them a column the row lacks reads as `NULL`.
   *
   * @since 0.5.0
   */
  readonly columns?: HashSet.HashSet<string>;
  /**
   * The relations `Exists` nodes read, by name; one absent fails closed.
   *
   * @since 0.5.0
   */
  readonly relations?: { readonly [relation: string]: EvaluationRelation };
}

/**
 * A column compared with a comparand: negative, zero or positive, or none
 * when the two are of different types or the column is unordered (`NaN`, an
 * invalid `Date`). Numbers go by `<` / `>`, never by subtraction:
 * `Infinity - Infinity` is `NaN`.
 */
const compareWith = (
  column: NonNullable<ColumnValue>,
  value: string | number | bigint | boolean | Date,
): Option.Option<number> => {
  if (Predicate.isString(column) && Predicate.isString(value))
    return Option.some(byCodePoint(column, value));
  if (Predicate.isBoolean(column) && Predicate.isBoolean(value))
    return Option.some(Order.Boolean(column, value));
  if (Predicate.isBigInt(column) && Predicate.isBigInt(value))
    return Option.some(Order.BigInt(column, value));
  if (Predicate.isNumber(column) && Predicate.isNumber(value)) {
    return Number.isNaN(column) ? Option.none() : Option.some(Order.Number(column, value));
  }
  return Predicate.isDate(column) && Predicate.isDate(value) && !Number.isNaN(column.getTime())
    ? Option.some(Order.Date(column, value))
    : Option.none();
};

const holds = {
  eq: (order) => order === 0,
  ne: (order) => order !== 0,
  gt: (order) => order > 0,
  gte: (order) => order >= 0,
  lt: (order) => order < 0,
  lte: (order) => order <= 0,
} satisfies { readonly [Op in Query.CompareOp]: (order: number) => boolean };

const textTests = {
  contains: (column, value) => column.includes(value),
  startsWith: (column, value) => column.startsWith(value),
  endsWith: (column, value) => column.endsWith(value),
} satisfies { readonly [Op in Query.TextOp]: (column: string, value: string) => boolean };

/** Whether `column` is one of `comparands`; none when one of them has another type and none matches. */
const isAmong = (
  column: NonNullable<ColumnValue>,
  comparands: ReadonlyArray<string | number | bigint | boolean | Date>,
): Option.Option<boolean> => {
  const orders = Array.map(comparands, (value) => compareWith(column, value));
  return Array.some(orders, Option.exists(holds.eq))
    ? Option.some(true)
    : Option.map(Option.all(orders), () => false);
};

/** How a node is being read: under a `Not` or not, and what one that cannot be answered reads as. */
interface Reading {
  readonly isNegated: boolean;
  readonly unanswerable: boolean;
}

/** One expression against one row, negation pushed down to the leaves so each fails closed on its own. */
const holdsFor = (
  filter: ListFilter,
  row: FilterRow,
  context: EvaluationContext,
  reading: Reading,
): boolean => {
  const { isNegated, unanswerable } = reading;
  const { relations = {} } = context;
  const settle = Option.match<boolean, boolean, boolean>({
    onNone: () => unanswerable,
    onSome: (answer) => answer !== isNegated,
  });
  /** A leaf over `column`: unanswerable over one the view lacks, false over a `NULL`. */
  const leaf = (
    column: string,
    test: (value: NonNullable<ColumnValue>) => Option.Option<boolean>,
  ): boolean => {
    if (context.columns !== undefined && !HashSet.has(context.columns, column)) return unanswerable;
    const value = row[column] ?? null;
    return settle(value === null ? Option.some(false) : test(value));
  };
  /** A usable comparand, the clock read; none, whatever the row holds, for a `NaN` or invalid `Date`. */
  const comparand = (value: Query.Compare["value"]) =>
    Option.map(comparandOf(value), (known) => (isNow(known) ? context.now : known));
  const all = (filters: ReadonlyArray<ListFilter>, conjunction: boolean): boolean =>
    conjunction
      ? filters.every((part) => holdsFor(part, row, context, reading))
      : filters.some((part) => holdsFor(part, row, context, reading));
  return Match.value(filter).pipe(
    Match.tagsExhaustive({
      All: () => !isNegated,
      Compare: ({ field, op, value }) =>
        Option.match(comparand(value), {
          onNone: () => unanswerable,
          onSome: (known) =>
            leaf(field, (column) => Option.map(compareWith(column, known), holds[op])),
        }),
      In: ({ field, values }) =>
        Option.match(
          values.length > MAX_SET_VALUES ? Option.none() : Option.all(Array.map(values, comparand)),
          {
            onNone: () => unanswerable,
            onSome: (known) => leaf(field, (column) => isAmong(column, known)),
          },
        ),
      Text: ({ field, op, value }) =>
        leaf(field, (column) =>
          Predicate.isString(column) ? Option.some(textTests[op](column, value)) : Option.none(),
        ),
      Present: ({ field }) => leaf(field, () => Option.some(true)),
      Exists: ({ relationship, filter: members }) =>
        Option.match(
          Option.flatMap(relationshipOf(relationship), ({ column, relation }) =>
            Option.map(Record.get(relations, relation), (source) => ({ column, source })),
          ),
          {
            onNone: () => unanswerable,
            onSome: ({ column, source }) =>
              leaf(column, (value) =>
                Option.some(
                  source.rows().some(
                    (member) =>
                      member[source.key] === value &&
                      holdsFor(
                        members,
                        member,
                        {
                          now: context.now,
                          relations,
                          ...(source.columns !== undefined && { columns: source.columns }),
                        },
                        // A negated set is safest too large: what it cannot answer, it holds.
                        { isNegated: false, unanswerable: unanswerable !== isNegated },
                      ),
                  ),
                ),
              ),
          },
        ),
      And: ({ filters }) => all(filters, !isNegated),
      Or: ({ filters }) => all(filters, isNegated),
      Not: ({ filter: inner }) =>
        holdsFor(inner, row, context, { isNegated: !isNegated, unanswerable }),
    }),
  );
};

/**
 * Run a filter against one row: the in-memory reading of the rendering
 * contract above. A column that is `null` or that the row lacks satisfies no
 * leaf node and every negated one, as the module doc's SQL reads it, so `ne`
 * is not the complement of `eq`, nor `noneOf` of `anyOf`, over a nullable
 * column, while `isNotIn` is `isIn`'s and `notPublished` `published`'s. What
 * it cannot answer admits no row, negated or not.
 *
 * @since 0.1.0
 */
export const evaluate = (filter: ListFilter, row: FilterRow, context: EvaluationContext): boolean =>
  holdsFor(filter, row, context, { isNegated: false, unanswerable: false });

// ── A list page ───────────────────────────────────────────────────────

/**
 * One list page. Unless the request sets `total: false`, `total` is the
 * unpaged number of rows matching the filter. With `total: false`, `more`
 * reports whether a row exists past the page instead.
 *
 * @since 0.1.0
 */
export interface Page<A> {
  readonly rows: ReadonlyArray<A>;
  readonly total?: number;
  readonly more?: boolean;
}

/**
 * The hard cap on a page (`SEC-INPUT-003`): no request drives an unbounded `LIMIT`.
 *
 * @since 0.1.0
 */
export const MAX_PAGE_LIMIT = 1000;

interface PageWindow {
  readonly limit: number;
  readonly offset: number;
  readonly total?: boolean;
}

/**
 * SEC-INPUT-003: a page window clamped to [1, MAX_PAGE_LIMIT] and offset >= 0; a non-finite limit reads as MAX_PAGE_LIMIT, a non-finite offset as 0. Forwards `total: false` so the store reports `more` instead of `total`.
 *
 * @since 0.4.0
 */
export const pageWindow = (request: PageWindow): PageWindow => {
  const query = {
    limit: Number.isFinite(request.limit)
      ? Math.max(1, Math.min(Math.trunc(request.limit), MAX_PAGE_LIMIT))
      : MAX_PAGE_LIMIT,
    offset: Number.isFinite(request.offset) ? Math.max(0, Math.trunc(request.offset)) : 0,
  } satisfies PageWindow;
  if (request.total === false) {
    Object.assign(query, { total: false });
  }
  return query;
};
