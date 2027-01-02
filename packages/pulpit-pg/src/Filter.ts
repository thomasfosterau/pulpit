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
 * - `always` is no predicate; a leaf that cannot be answered (a column the
 *   view lacks, a relation the store does not know, a `NaN` or invalid
 *   instant, a set past `MAX_SET_VALUES`) is `false`, under a `Not` too.
 * - Values bind as parameters, so a `NULL` column satisfies no leaf and
 *   every negated one: negation is pushed down to the leaves, each
 *   `(col IS NULL OR <opposite>)`. A string column compares as `text`, so a
 *   value that is no UUID never fails a comparison with a `uuid` column.
 * - An `Exists` is `col IN (<subquery>)` over a {@link FilterRelation}'s
 *   members, never a materialised array.
 * - A string orders and sorts by code point: `col::text COLLATE "C"`.
 * - An instant compares with a `Date`, and sorts, to the millisecond, as the
 *   kernel's `Date` holds it; the column may hold microseconds.
 * - The kernel's `now` is the database's `now()`.
 * - An order is `<key> ASC|DESC NULLS LAST, …, id ASC`.
 *
 * @since 0.0.0
 */

import {
  comparandOf,
  isAlways,
  MAX_SET_VALUES,
  relationshipOf,
  type ListFilter,
} from "@thomasfosterau/pulpit/Filter";
import type { ListOrder } from "@thomasfosterau/pulpit/Subtype";
import {
  and,
  asc,
  desc,
  isNotNull,
  isSubquery,
  nonNull,
  nullable,
  or,
  sql,
  type AnyExpr,
  type AnySubquery,
  type OrderTerm,
  type Predicate as SqlPredicate,
} from "@thomasfosterau/effect-orm/Expr";
import { unbound } from "@thomasfosterau/effect-orm/Query";
import * as Table from "@thomasfosterau/effect-orm/Table";
import { columnOf } from "@thomasfosterau/effect-orm-domain/VersionTree";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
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
 * A relation an `Exists` node reads (`membersWhere`'s): its columns, by the
 * key its filter names them by, and `members`, the one-column select of the
 * ids of the rows a predicate over them admits. The ids must never be
 * `NULL`: a `NOT IN` over one admits no row.
 *
 * @since 0.5.0
 */
export interface FilterRelation {
  readonly columns: FilterColumns;
  readonly members: (where: FilterPredicate) => AnySubquery | AnyExpr;
}

/**
 * The relations a store's filters may read, by name: the `relations` of the
 * social, membership and edge stores, spread together, and an application's
 * own. A filter over a relation missing here admits no row.
 *
 * @since 0.5.0
 */
export type FilterRelations = { readonly [name: string]: FilterRelation };

/**
 * A table as a {@link FilterRelation}: its columns by field key, its members
 * the ids its `key` column holds, `NULL`s left out. Throws
 * effect-orm-domain's `VersionTreeError` at module load for a key the table
 * lacks.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { tableRelation } from "@thomasfosterau/pulpit-pg/Filter";
 *
 * const follows = PgSchema.make("core").table("follows", {
 *   followerId: Column.text().named("follower_id"),
 *   ownerId: Column.text().named("owner_id"),
 * });
 * // Named by a filter as `membersWhere("follows", eq("followerId", viewerId))`.
 * const relations = { follows: tableRelation(follows, "ownerId") };
 * deepStrictEqual(Object.keys(relations.follows.columns), ["followerId", "ownerId"]);
 * ```
 *
 * @since 0.5.0
 */
export const tableRelation = (table: Table.AnyTable, key: string): FilterRelation => {
  const member = columnOf(table, key);
  return {
    columns: Table.getColumns(table),
    members: (where) =>
      unbound
        .select({ member })
        .from(table)
        .where(and(isNotNull(member), where)),
  };
};

/**
 * A rendered filter: a SQL predicate over the view's columns.
 *
 * @since 0.0.0
 */
export type FilterPredicate = SqlPredicate<string>;

/** A raw SQL condition, typed as the predicate it is. */
const condition = (expr: AnyExpr): FilterPredicate => sql`${expr}`.as(nullable(Schema.Boolean));

/** Whether a decoded type is a string: `String`, a string literal, or a union of them (`NULL` aside). */
const isStringAst = (ast: SchemaAST.AST): boolean =>
  Match.value(ast).pipe(
    Match.tag("String", "TemplateLiteral", () => true),
    Match.tag("Literal", (literal) => Predicate.isString(literal.literal)),
    Match.tag("Union", (union) => {
      const present = Array.filter(
        union.types,
        (member) => !SchemaAST.isNull(member) && !SchemaAST.isUndefined(member),
      );
      return Array.isReadonlyArrayNonEmpty(present) && Array.every(present, isStringAst);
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

const EPOCH = DateTime.toDate(DateTime.makeUnsafe(0));

/** Whether a decoded type is an instant: a `Date`, the chain's own `DateTime.Utc`, or a union of them (`NULL` aside). */
const isInstantAst = (ast: SchemaAST.AST): boolean => {
  if (SchemaAST.isUnion(ast)) {
    const present = Array.filter(ast.types, (member) => !SchemaAST.isNull(member));
    return Array.isReadonlyArrayNonEmpty(present) && Array.every(present, isInstantAst);
  }
  if (!SchemaAST.isDeclaration(ast)) return false;
  const accepts = Schema.is(Schema.make(ast));
  return accepts(EPOCH) || accepts(DateTime.fromDateUnsafe(EPOCH));
};

/** Whether a column decodes to an instant, and so compares and sorts to the millisecond. */
const isInstantColumn = (column: FilterColumn): boolean =>
  isInstantAst(SchemaAST.toType(nonNull(column.schema).ast));

const operators = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;
type Comparison = keyof typeof operators;
const opposites = { eq: "ne", ne: "eq", gt: "lte", gte: "lt", lt: "gte", lte: "gt" } as const;

/** A usable comparand, read as it binds; its kind says how the column reads against it. */
interface Bound {
  readonly isText: boolean;
  readonly isInstant?: boolean;
  readonly sql: AnyExpr;
}

/**
 * A comparand as SQL: the kernel's `now` the database's, an infinity a
 * `float8` (an integer column's parameter could not hold one), anything else
 * a parameter the database types by the column. None for one no filter may
 * hold.
 */
const bound = (
  value: Extract<ListFilter, { readonly _tag: "Compare" }>["value"],
): Option.Option<Bound> =>
  Option.map(comparandOf(value), (comparand) => {
    if (Predicate.isTagged(comparand, "Now")) return { isText: false, sql: sql`now()` };
    if (Predicate.isNumber(comparand) && !Number.isFinite(comparand)) {
      const infinity = sql.raw(comparand > 0 ? "'Infinity'" : "'-Infinity'");
      return { isText: false, sql: sql`${infinity}::float8` };
    }
    return {
      isText: Predicate.isString(comparand),
      isInstant: comparand instanceof Date,
      sql: sql`${comparand}`,
    };
  });

/**
 * `col > $v` and `col <= $v` for a `Date`, which is whole to the millisecond
 * where the column holds microseconds: the whole of `$v`'s millisecond is
 * `$v`. Moving the bound, not truncating the column, keeps an index usable;
 * `<` and `>=` read the same either way.
 */
const nextMillisecond = (value: Bound): AnyExpr =>
  sql`${value.sql}::timestamptz + interval '1 millisecond'`;

/** `col <op> $v`: an equality over {@link operand}, a string's order by code point. */
const compare = (op: Comparison, column: FilterColumn, value: Bound): FilterPredicate => {
  if (value.isInstant === true && isInstantColumn(column)) {
    if (op === "gt") return condition(sql`${column} >= ${nextMillisecond(value)}`);
    if (op === "lte") return condition(sql`${column} < ${nextMillisecond(value)}`);
  }
  const isOrder = op !== "eq" && op !== "ne";
  const left = isOrder ? (value.isText ? codePoint(column) : column) : operand(column);
  return condition(sql`${left} ${sql.raw(operators[op])} ${value.sql}`);
};

/** `(col IS NULL OR <predicate>)`: a negated leaf, which a `NULL` column satisfies. */
const orNull = (column: FilterColumn, predicate: FilterPredicate): FilterPredicate =>
  condition(sql`(${column} IS NULL OR ${predicate})`);

/** `col IN (<set>)`, or `NOT IN`, over a select or a raw subquery. */
const inSubquery = (
  column: FilterColumn,
  set: AnySubquery | AnyExpr,
  negate: boolean,
): FilterPredicate => {
  const keyword = sql.raw(negate ? "NOT IN" : "IN");
  return condition(
    isSubquery(set) ? sql`${column} ${keyword} ${set}` : sql`${column} ${keyword} (${set})`,
  );
};

/** The case-sensitive text tests, over a column's code-point form: no pattern characters. */
const textTests = {
  contains: (text: AnyExpr, value: string) => sql`strpos(${text}, ${value}::text) > 0`,
  startsWith: (text: AnyExpr, value: string) => sql`starts_with(${text}, ${value}::text)`,
  endsWith: (text: AnyExpr, value: string) =>
    sql`right(${text}, length(${value}::text)) = ${value}::text`,
} as const;

/**
 * Render a `ListFilter` over `columns` as an effect-orm `WHERE` predicate,
 * or none for `always` (no predicate). `relations` are the sets its `Exists`
 * nodes may read ({@link FilterRelations}). A leaf over a column `columns`
 * lacks, or a relation `relations` does, renders as `false`, and so does the
 * `locale` arm over a view with no `locale` column (an unlocalised view).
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
  filter: ListFilter,
  columns: FilterColumns,
  relations: FilterRelations = {},
): Option.Option<FilterPredicate> =>
  isAlways(filter) ? Option.none() : Option.some(renderWhere(filter, columns, relations));

/**
 * Render a `ListFilter` over `columns` as a `WHERE` predicate, `true` for
 * `always`: {@link renderListFilter} for a statement that always filters.
 *
 * @since 0.0.0
 */
export const renderWhere = (
  filter: ListFilter,
  columns: FilterColumns,
  relations: FilterRelations = {},
): FilterPredicate => render(filter, { columns, relations, isNegated: false, unanswerable: never });

/** How a node is being read: over which columns, under a `Not` or not, and what one that cannot be answered renders as. */
interface Reading {
  readonly columns: FilterColumns;
  readonly relations: FilterRelations;
  readonly isNegated: boolean;
  readonly unanswerable: FilterPredicate;
}

/** One node, negation pushed down to the leaves so each fails closed on its own, as the kernel's `evaluate` reads it. */
const render = (filter: ListFilter, reading: Reading): FilterPredicate => {
  const { columns, relations, isNegated, unanswerable } = reading;
  /** A leaf over a column and what it needs; unanswerable without either. */
  const leaf = <A>(
    name: string,
    needs: Option.Option<A>,
    transform: (column: FilterColumn, needed: A) => FilterPredicate,
  ): FilterPredicate =>
    Option.match(Option.zipWith(Record.get(columns, name), needs, transform), {
      onNone: () => unanswerable,
      onSome: (predicate) => predicate,
    });
  const all = (filters: ReadonlyArray<ListFilter>, conjunction: boolean): FilterPredicate => {
    const parts = Array.map(filters, (part) => render(part, reading));
    if (!Array.isReadonlyArrayNonEmpty(parts)) return conjunction ? always : never;
    return conjunction ? and(...parts) : or(...parts);
  };
  return Match.value(filter).pipe(
    Match.tagsExhaustive({
      All: () => (isNegated ? never : always),
      Compare: ({ field, op, value }) =>
        leaf(field, bound(value), (column, known) =>
          isNegated
            ? orNull(column, compare(opposites[op], column, known))
            : compare(op, column, known),
        ),
      In: ({ field, values }) =>
        leaf(
          field,
          values.length > MAX_SET_VALUES ? Option.none() : Option.all(Array.map(values, bound)),
          (column, known) => {
            if (Array.isReadonlyArrayEmpty(known)) return isNegated ? always : never;
            const set = sql.join(
              Array.map(known, (value) => value.sql),
              ", ",
            );
            return isNegated
              ? orNull(column, condition(sql`${operand(column)} NOT IN (${set})`))
              : condition(sql`${operand(column)} IN (${set})`);
          },
        ),
      Text: ({ field, op, value }) =>
        leaf(field, Option.some(value), (column, text) => {
          // No text to test, but a `NULL` still fails it, and so passes its negation.
          if (!isStringColumn(column)) {
            return isNegated
              ? or(condition(sql`${column} IS NULL`), unanswerable)
              : and(condition(sql`${column} IS NOT NULL`), unanswerable);
          }
          const test = condition(textTests[op](codePoint(column), text));
          return isNegated ? orNull(column, condition(sql`NOT (${test})`)) : test;
        }),
      Present: ({ field }) =>
        leaf(field, Option.some(sql.raw(isNegated ? "IS NULL" : "IS NOT NULL")), (column, test) =>
          condition(sql`${column} ${test}`),
        ),
      Exists: ({ relationship, filter: members }) =>
        Option.match(relationshipOf(relationship), {
          onNone: () => unanswerable,
          onSome: ({ column: field, relation }) =>
            leaf(field, Record.get(relations, relation), (column, source) => {
              const set = source.members(
                render(members, {
                  columns: source.columns,
                  relations,
                  isNegated: false,
                  // A negated set is safest too large: what it cannot answer, it holds.
                  unanswerable: isNegated ? opposite(unanswerable) : unanswerable,
                }),
              );
              return isNegated
                ? orNull(column, inSubquery(column, set, true))
                : inSubquery(column, set, false);
            }),
        }),
      And: ({ filters }) => all(filters, !isNegated),
      Or: ({ filters }) => all(filters, isNegated),
      Not: ({ filter: inner }) => render(inner, { ...reading, isNegated: !isNegated }),
    }),
  );
};

/** The other constant: `true` for {@link never}, `false` for {@link always}. */
const opposite = (constant: FilterPredicate): FilterPredicate =>
  constant === never ? always : never;

/** What a column sorts by: a string its code points, an instant its millisecond, all a keyset cursor's `Date` holds. */
const orderKey = (column: FilterColumn): AnyExpr => {
  if (isStringColumn(column)) return codePoint(column);
  return isInstantColumn(column) ? sql`date_trunc('milliseconds', ${column})` : column;
};

/**
 * Render a checked list order over `columns` as `ORDER BY` terms: each key
 * `ASC|DESC NULLS LAST` (a string key by code point, `col::text COLLATE
 * "C"`, a timestamp to the millisecond), closed by `id ASC`. `orderBy` arrives checked by the kernel (every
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
  ...Array.flatMap(orderBy, ({ column, direction }) =>
    Option.toArray(
      Option.map(Record.get(columns, column), (anyExpr) => {
        const key = orderKey(anyExpr);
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
