/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#filter.
 *
 * @copyright Thomas Foster
 *
 * The kernel's read predicates and list order, rendered to SQL:
 * a `ListFilter` as an effect-orm `WHERE` predicate, and a checked
 * `ListOrder` as `ORDER BY` terms, over the columns of a view. The contract
 * is the kernel's (docs/content-model.md → `./Filter`, and docs/seams.md →
 * `LeafStore`), which its in-memory `evaluate` and `makeInMemoryLeafStore`
 * read too, so a SQL store and the fakes agree row for row:
 *
 * - `always` is no predicate; `never`, and any node over a column the view
 *   lacks, is `false` (fail closed).
 * - `eq` / `ne` / `anyOf` / `noneOf` / the comparisons bind their values as
 *   parameters, so a `NULL` column satisfies none of them; a `NaN` or
 *   invalid `Date` comparand, and a set past `MAX_SET_VALUES`, is `never`.
 *   A string column compares as `text`, so a value that is no UUID never
 *   fails a comparison with a `uuid` column.
 * - `in` is `col IN (<subquery>)` over the follower or edge seam's
 *   subquery, never a materialised array; `notIn` its exact complement,
 *   `(col IS NULL OR col NOT IN (<subquery>))`.
 * - A string compares and sorts by code point: `col::text COLLATE "C"`.
 * - `published` / `notPublished` use the database's `now()`, parenthesised.
 * - An order is `<key> ASC|DESC NULLS LAST, …, id ASC`.
 *
 * @since 0.0.0
 */

import { MAX_SET_VALUES, type ListFilter } from "@thomasfosterau/pulpit/Filter";
import type { ListOrder } from "@thomasfosterau/pulpit/Subtype";
import {
  and,
  asc,
  desc,
  isSubquery,
  nonNull,
  nullable,
  or,
  sql,
  type AnyExpr,
  type AnySubquery,
  type OrderTerm,
  type Predicate,
} from "@thomasfosterau/effect-orm/Expr";
import * as Arr from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

/**
 * A view column as a filter or order reads it: a column of a view or of a
 * row source, or an expression a source projects.
 *
 * @since 0.0.0
 */
export type FilterColumn = AnyExpr;

/**
 * The columns a filter renders over, by the view's field key.
 *
 * @since 0.0.0
 */
export type FilterColumns = { readonly [column: string]: FilterColumn };

/**
 * The set an `in` / `notIn` node reads, the kernel's `Following`: a
 * one-column select (the follower seam's `following`, an edge family's
 * members), or a raw `sql` subquery.
 *
 * @since 0.0.0
 */
export type FilterSet = AnySubquery | AnyExpr;

/**
 * A rendered filter: a SQL predicate over the view's columns.
 *
 * @since 0.0.0
 */
export type FilterPredicate = Predicate<string>;

/** A raw SQL condition, typed as the predicate it is. */
const condition = (expr: AnyExpr): FilterPredicate => sql`${expr}`.as(nullable(Schema.Boolean));

/** A value a filter node compares a column with. */
type Operand = string | number | boolean | Date;

/** Whether a decoded type is a string: `String`, a string literal, or a union of them (`NULL` aside). */
const isStringAst = (ast: SchemaAST.AST): boolean =>
  Match.value(ast).pipe(
    Match.tag("String", "TemplateLiteral", () => true),
    Match.tag("Literal", (literal) => P.isString(literal.literal)),
    Match.tag("Union", (union) => {
      const present = Arr.filter(
        union.types,
        (member) => !SchemaAST.isNull(member) && !SchemaAST.isUndefined(member),
      );
      return Arr.isReadonlyArrayNonEmpty(present) && Arr.every(present, isStringAst);
    }),
    Match.orElse(() => false),
  );

/** Whether a column decodes to a string (or, when nullable, an `Option` of one), and so compares and sorts by code point. */
const isStringColumn = (column: FilterColumn): boolean =>
  isStringAst(SchemaAST.toType(nonNull(column.schema).ast));

/**
 * The operand an equality or set test reads: a string column as its text,
 * so a value that is no UUID compares unequal with a `uuid` column instead
 * of failing the query (the kernel's ids are strings; a wire id may be
 * anything).
 */
const operand = (column: FilterColumn): AnyExpr =>
  isStringColumn(column) ? sql`(${column})::text` : column;

/** A column's code-point form: `col::text COLLATE "C"`. */
const codePoint = (column: FilterColumn): AnyExpr => sql`(${column})::text COLLATE "C"`;

/** The predicate no row satisfies. */
const never: FilterPredicate = condition(sql`false`);

/** The predicate every row satisfies, inside a combinator. */
const always: FilterPredicate = condition(sql`true`);

/** A comparand outside the contract: `NaN`, or an invalid `Date`. */
const isUnorderable = (value: Operand): boolean =>
  (P.isNumber(value) && Number.isNaN(value)) || (P.isDate(value) && Number.isNaN(value.getTime()));

type Comparison = "eq" | "ne" | "gt" | "gte" | "lt" | "lte";

const operators = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;

/** `left <op> $v`, the value bound as a parameter the database types by `left`. */
const binary = (op: Comparison, left: AnyExpr, value: Operand): FilterPredicate =>
  condition(sql`${left} ${sql.raw(operators[op])} ${value}`);

/** `col <op> $v`: a string by code point, an infinity as `float8`, anything else as bound. */
const compare = (
  op: "gt" | "gte" | "lt" | "lte",
  column: FilterColumn,
  value: string | number | Date,
): FilterPredicate => {
  if (isUnorderable(value)) return never;
  if (P.isString(value)) return binary(op, codePoint(column), value);
  if (P.isNumber(value) && !Number.isFinite(value)) {
    return condition(
      sql`${column} ${sql.raw(operators[op])} ${sql.raw(value > 0 ? "'Infinity'" : "'-Infinity'")}::float8`,
    );
  }
  return binary(op, column, value);
};

/** `left IN (…values)`, or `NOT IN` when `negate`. */
const inSet = (
  left: AnyExpr,
  values: Arr.NonEmptyReadonlyArray<Operand>,
  negate: boolean,
): FilterPredicate =>
  condition(sql`${left} ${sql.raw(negate ? "NOT IN" : "IN")} (${sql.join(values, ", ")})`);

/** `col IN (<set>)`, or `NOT IN`, over a select or a raw subquery. */
const inSubquery = (column: FilterColumn, set: FilterSet, negate: boolean): FilterPredicate => {
  const keyword = sql.raw(negate ? "NOT IN" : "IN");
  return condition(
    isSubquery(set) ? sql`${column} ${keyword} ${set}` : sql`${column} ${keyword} (${set})`,
  );
};

/** A literal set's values, or none when the set is outside the contract (too large, or holding a `NaN`). */
const boundedSet = <A extends Operand>(values: ReadonlyArray<A>): Option.Option<ReadonlyArray<A>> =>
  values.length > MAX_SET_VALUES || Arr.some(values, isUnorderable)
    ? Option.none()
    : Option.some(values);

/**
 * `left IN (…values)`, or `NOT IN` when `negate`, over a literal set: `false`
 * for a set outside the contract. Over no values `IN` holds for no row and
 * `NOT IN` for every row; `NULL NOT IN (…)` is `NULL`, so a `NULL` column
 * satisfies no non-empty `noneOf`.
 */
const inBoundedSet = (
  left: AnyExpr,
  values: ReadonlyArray<Operand>,
  negate: boolean,
): FilterPredicate =>
  Option.match(boundedSet(values), {
    onNone: () => never,
    onSome: (bounded) =>
      Arr.isReadonlyArrayNonEmpty(bounded) ? inSet(left, bounded, negate) : negate ? always : never,
  });

/**
 * Render a `ListFilter` over `columns` as an effect-orm `WHERE` predicate,
 * or none for `always` (no predicate).
 * `Following` is a subquery ({@link FilterSet}): the follower seam's
 * `following`, or an edge family's members. A node over a column `columns`
 * lacks renders as `false`, and so does a `locale` node over a view with no
 * `locale` column (an unlocalised view).
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { and, eq } from "@thomasfosterau/pulpit/Filter";
 * import { renderListFilter } from "@thomasfosterau/pulpit-pg/Filter";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import * as Option from "effect/Option";
 *
 * const posts = PgSchema.make("app").table("posts", {
 *   visibility: Column.text(),
 *   ownerId: Column.text(),
 * });
 * const where = renderListFilter(
 *   and(eq("visibility", "public"), eq("ownerId", "u-1")),
 *   Table.getColumns(posts),
 * );
 * strictEqual(Option.isSome(where), true);
 * ```
 *
 * @since 0.0.0
 */
export const renderListFilter = (
  filter: ListFilter<FilterSet>,
  columns: FilterColumns,
): Option.Option<FilterPredicate> =>
  filter.kind === "always" ? Option.none() : Option.some(render(filter, columns));

/**
 * Render a `ListFilter` over `columns` as a `WHERE` predicate, `true` for
 * `always`: {@link renderListFilter} for a statement that always filters.
 *
 * @since 0.0.0
 */
export const renderWhere = (
  filter: ListFilter<FilterSet>,
  columns: FilterColumns,
): FilterPredicate => render(filter, columns);

/** One node, `always` included (as `true`, inside a combinator). */
const render = (filter: ListFilter<FilterSet>, columns: FilterColumns): FilterPredicate => {
  const withColumn = (
    name: string,
    f: (column: FilterColumn) => FilterPredicate,
  ): FilterPredicate => Option.match(R.get(columns, name), { onNone: () => never, onSome: f });
  return Match.value(filter).pipe(
    Match.discriminatorsExhaustive("kind")({
      always: () => always,
      never: () => never,
      eq: ({ column, value }) =>
        withColumn(column, (c) => (isUnorderable(value) ? never : binary("eq", operand(c), value))),
      ne: ({ column, value }) =>
        withColumn(column, (c) => (isUnorderable(value) ? never : binary("ne", operand(c), value))),
      in: ({ column, set }) => withColumn(column, (c) => inSubquery(c, set, false)),
      notIn: ({ column, set }) =>
        withColumn(column, (c) => condition(sql`(${c} IS NULL OR ${inSubquery(c, set, true)})`)),
      gt: ({ column, value }) => withColumn(column, (c) => compare("gt", c, value)),
      gte: ({ column, value }) => withColumn(column, (c) => compare("gte", c, value)),
      lt: ({ column, value }) => withColumn(column, (c) => compare("lt", c, value)),
      lte: ({ column, value }) => withColumn(column, (c) => compare("lte", c, value)),
      anyOf: ({ column, values }) =>
        withColumn(column, (c) => inBoundedSet(operand(c), values, false)),
      noneOf: ({ column, values }) =>
        withColumn(column, (c) => inBoundedSet(operand(c), values, true)),
      isNull: ({ column }) => withColumn(column, (c) => condition(sql`${c} IS NULL`)),
      published: ({ column }) =>
        withColumn(column, (c) => condition(sql`(${c} IS NOT NULL AND ${c} <= now())`)),
      notPublished: ({ column }) =>
        withColumn(column, (c) => condition(sql`(${c} IS NULL OR ${c} > now())`)),
      locale: ({ column, locales }) =>
        withColumn(column, (c) =>
          Arr.isReadonlyArrayNonEmpty(locales) && locales.length <= MAX_SET_VALUES
            ? inSet(c, locales, false)
            : never,
        ),
      and: ({ filters }) =>
        Arr.isReadonlyArrayNonEmpty(filters)
          ? and(...Arr.map(filters, (f) => render(f, columns)))
          : always,
      or: ({ filters }) =>
        Arr.isReadonlyArrayNonEmpty(filters)
          ? or(...Arr.map(filters, (f) => render(f, columns)))
          : never,
    }),
  );
};

/**
 * Render a checked list order over `columns` as `ORDER BY` terms: each key
 * `ASC|DESC NULLS LAST` (a string key by code point, `col::text COLLATE
 * "C"`), closed by `id ASC`. `orderBy` arrives checked by the kernel (every
 * column sortable, no column twice); a key `columns` lacks is skipped, which
 * never changes which rows a list reads.
 *
 * @since 0.0.0
 */
export const renderListOrder = (
  orderBy: ReadonlyArray<ListOrder>,
  columns: FilterColumns,
  id: FilterColumn,
): ReadonlyArray<OrderTerm<string>> => [
  ...Arr.flatMap(orderBy, ({ column, direction }) =>
    Option.toArray(
      Option.map(R.get(columns, column), (c) => {
        const key = isStringColumn(c) ? codePoint(c) : c;
        return direction === "asc" ? asc(key, { nulls: "last" }) : desc(key, { nulls: "last" });
      }),
    ),
  ),
  asc(id),
];

/**
 * A column's distinct-value key: its code-point form when it decodes to a
 * string, none otherwise (only a string is a distinct value, so a column of
 * any other type has none).
 *
 * @since 0.0.0
 */
export const distinctKey = (column: FilterColumn): Option.Option<AnyExpr> =>
  isStringColumn(column) ? Option.some(codePoint(column)) : Option.none();
