/**
 * @copyright Thomas Foster
 *
 * The kernel's `EdgeStore` (docs/seams.md → `EdgeStore`) on
 * PostgreSQL: one table per edge family, each end a node id
 * referencing the tree's identity table. Every read joins each end's
 * current-version view, with the owner joined in, under the end's alias, so
 * an edge whose end has no view row is never read and the family's
 * `ListFilter` reads `alias.column` as the end's column (`./Filter`
 * renders it). `members` names that join's ids as a relation (the store's
 * `relations`), which a leaf store's list reads as a subquery, and
 * `closeValidity` sets an interval's end column alone (`EDGE-002`). Every
 * call runs in the caller's transaction.
 *
 * @since 0.0.0
 */

import type { AnyColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, asc, isNotNull, sql, type AnyExpr } from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import { columnOf, VersionTreeError } from "@thomasfosterau/effect-orm-domain/VersionTree";
import type { CloseValidity, EdgeRow, EdgeStore, EdgeValues } from "@thomasfosterau/pulpit/Edges";
import type { Page } from "@thomasfosterau/pulpit/Filter";
import * as Filter from "@thomasfosterau/pulpit/Filter";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  renderWhere,
  type FilterColumn,
  type FilterColumns,
  type FilterRelations,
} from "./Filter.ts";
import {
  loose,
  unboundClient,
  type ClientKey,
  type StoreClient,
  type StoreError,
} from "./internal/client.ts";
import { storeTable } from "./internal/family.ts";
import { isNodeId } from "./internal/node-id.ts";
import { fromOptions, toOptions } from "./internal/nulls.ts";
import type { NodeOwnerTable } from "./internal/owners.ts";
import { equal, leafRows, pageTotal, type Source } from "./internal/rows.ts";
import { identityId, timestamptz } from "./internal/tree.ts";

/**
 * Build one edge family's table (`name`): `id` (a random UUID) and
 * `createdAt` (`created_at`, `DEFAULT now()`), one indexed `uuid` column per
 * end in `ends` (field key → column name), each referencing the identity
 * row and cascading, the family's own `columns`, and, for a family that
 * resolves re-assertions, a unique key over `uniqueKey`'s field keys,
 * `NULLS NOT DISTINCT`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeEdgeTable } from "@thomasfosterau/pulpit-pg/Edges";
 *
 * const tree = VersionTree.define({ work: { leaf: { title: Column.text().nullable() } } });
 * const schema = PgSchema.make("core");
 * const tables = VersionTree.tables(tree, { schema });
 * const derivedFrom = makeEdgeTable({
 *   schema,
 *   name: "derived_from",
 *   identity: tables.root.identity,
 *   ends: { workId: "work_id", sourceId: "source_id" },
 *   columns: { role: Column.text().nullable() },
 *   uniqueKey: ["workId", "sourceId", "role"],
 * });
 * strictEqual(Table.getName(derivedFrom.table), "derived_from");
 * ```
 *
 * @since 0.0.0
 */
export const makeEdgeTable = (options: {
  readonly schema: PgSchema;
  readonly name: string;
  readonly identity: Table.AnyTable;
  readonly ends: { readonly [field: string]: string };
  readonly columns?: { readonly [field: string]: AnyColumnBuilder };
  readonly uniqueKey?: ReadonlyArray<string>;
}) => {
  const endColumns = Record.map(options.ends, (column) =>
    Column.uuid().named(column).references(identityId(options.identity), { onDelete: "cascade" }),
  );
  const column = (table: Table.AnyTable, field: string) => {
    if (!Record.has(Table.getColumns(table), field)) {
      throw new VersionTreeError({
        message: `makeEdgeTable: "${options.name}" has no column "${field}"`,
      });
    }
    return columnOf(table, field);
  };
  const key = options.uniqueKey ?? [];
  const table: Table.AnyTable = options.schema.table(
    options.name,
    {
      id: Column.uuid().primaryKey().defaultSql("gen_random_uuid()"),
      createdAt: timestamptz().named("created_at").defaultSql("now()"),
      ...endColumns,
      ...options.columns,
    },
    (target) =>
      Array.isReadonlyArrayNonEmpty(key)
        ? [
            Constraint.unique(`${options.name}_unique`)
              .on(...Array.map(key, (field) => column(target, field)))
              .nullsNotDistinct(),
          ]
        : [],
  );
  return storeTable(
    table,
    ...Array.map(Record.toEntries(options.ends), ([field, name]) =>
      Index.make(`${options.name}_${name}`, table, [column(table, field)]),
    ),
  );
};

/**
 * One end of an edge family, as the store joins it: the edge column (field
 * key) holding the node id, and the endpoint leaf's current-version view.
 *
 * @since 0.0.0
 */
export interface EdgeStoreEnd {
  readonly column: string;
  readonly view: Table.AnyTable;
}

/** A stored edge as the kernel's `EdgeRow`: an id, a creation instant, column values. */
const StoredEdge = Schema.StructWithRest(
  Schema.Struct({ id: Schema.String, createdAt: Schema.Date }),
  [Schema.Record(Schema.String, Schema.Union([Schema.Json, Schema.Date, Schema.BigInt]))],
);
const isEdgeRow = Schema.is(StoredEdge);

/** Node ids as the `IN` list a `uuid` column compares as text. */
const textIn = (field: FilterColumn, ids: Array.NonEmptyReadonlyArray<string>) =>
  sql`${field}::text IN (${sql.join(ids, ", ")})`.as(Schema.Boolean);

/** The distinct ids a set read names: none for no id, or more than `MAX_SET_VALUES`. */
const namedIds = (ids: ReadonlyArray<string>): Option.Option<Array.NonEmptyReadonlyArray<string>> =>
  Option.filter(
    Option.liftPredicate(Array.dedupe(ids), (named): named is Array.NonEmptyArray<string> =>
      Array.isArrayNonEmpty(named),
    ),
    (named) => named.length <= Filter.MAX_SET_VALUES,
  );

/** The rows as the kernel's `EdgeRow`s, or a defect (a column type `ColumnValue` cannot hold). */
const asEdgeRows = <A>(
  selected: ReadonlyArray<{ readonly [column: string]: A | Option.Option<A> }>,
) => {
  const rows = Array.map(selected, fromOptions);
  return Array.every(rows, isEdgeRow)
    ? Effect.succeed<ReadonlyArray<EdgeRow>>(rows)
    : Effect.die(
        new VersionTreeError({
          message: "pulpit-pg: an edge row holds a column outside the kernel's ColumnValue",
        }),
      );
};

/** Whether a statement's `RETURNING` names a row. */
const touchedOne = <A, E, R>(rows: Effect.Effect<ReadonlyArray<A>, E, R>) =>
  Effect.map(rows, Array.isReadonlyArrayNonEmpty);

/**
 * Bind the kernel's `EdgeStore` to one edge family's table, in the caller's
 * transaction. `ends` is the family's ends by alias (the alias its
 * `ListFilter` prefixes, `alias.column`), each the edge column and the
 * endpoint leaf's view (`views.leaves[leaf]`); `uniqueKey` the family's
 * unique key (field keys), as `makeEdgeTable` was given it; `identity` the
 * tree's identity table, which `countAt` locks; `owners` the owner table,
 * joined into each end.
 *
 * - `get` / `delete` are by `id`; `insert` is `INSERT … ON CONFLICT DO
 *   NOTHING RETURNING id`; `existing` matches the unique key `IS NOT
 *   DISTINCT FROM` (always none without one).
 * - `list`, `countAt`, `members` and `countBy` read the edge table INNER
 *   JOINed with each end's rows on `alias.id = edge.<end column>`, the
 *   filter rendered over the edge's columns (bare) and each end's
 *   (`alias.column`). `list` orders `created_at, id` with the window total by
 *   default, or one extra row and `more` with `total: false`.
 * - `countAt` first locks the node: `SELECT 1 FROM <identity> WHERE id =
 *   $node FOR NO KEY UPDATE` (docs/seams.md: not `FOR UPDATE`, which would
 *   block every insert keyed to the node), under the caller's READ
 *   COMMITTED transaction.
 * - `members` reads nothing: it names the set as a `membersWhere` over
 *   `relations`, one relation per column of the join, called
 *   `<name>.<column>`. A store that filters by the set takes `relations`
 *   (`makeLeafStores`) and reads it as `SELECT <column> … WHERE <where>`.
 *   `name` is the table's qualified name unless given; give one when two
 *   stores share a table.
 * - The config's `relations` are the ones `where` itself may read (a
 *   follower seam's, say); the store's own are always among them.
 * - `closeValidity(id, column, to)` updates that one column (`EDGE-002`).
 *
 * An id that is no canonical UUID names no edge and no node. Throws
 * effect-orm-domain's `VersionTreeError` at module load for a table
 * without `id` / `createdAt`, or an end or key column it lacks.
 *
 * @since 0.0.0
 */
export const makeEdgeStore = <I>(config: {
  readonly table: Table.AnyTable;
  readonly name?: string;
  readonly ends: { readonly [alias: string]: EdgeStoreEnd };
  readonly uniqueKey?: ReadonlyArray<string>;
  readonly identity: Table.AnyTable;
  readonly owners: NodeOwnerTable;
  readonly relations?: FilterRelations;
  readonly client: ClientKey<I>;
}): EdgeStore<EdgeRow, StoreError, I> & {
  readonly closeValidity: CloseValidity<StoreError, I>;
  readonly relations: FilterRelations;
} => {
  const { table, identity, owners, client } = config;
  const columns: FilterColumns = Table.getColumns(table);
  const column = (field: string): FilterColumn =>
    Option.getOrElse(Record.get(columns, field), () => {
      throw new VersionTreeError({
        message: `makeEdgeStore: the edge table has no column "${field}"`,
      });
    });
  const id = column("id");
  const createdAt = column("createdAt");
  const nodeIdOf = columnOf(identity, "id");
  const uniqueKey = Array.map(config.uniqueKey ?? [], (field) => [field, column(field)] as const);

  /** Each end's rows (its view, the owner joined in) under its alias, and the edge column it joins on. */
  const ends = Array.map(Record.toEntries(config.ends), ([alias, end]) => ({
    alias,
    rows: leafRows(alias, end.view, owners, `edge_end_${alias}`) satisfies Source,
    on: column(end.column),
  }));

  /**
   * The join every read goes through, over `db`: the edge table INNER
   * JOINed with each end's rows on `end.id = edge.<end column>`, and the
   * columns a family's filter reads (the edge's bare, each end's as
   * `alias.column`).
   */
  const joinedOf = (db: StoreClient) => {
    const built = Array.map(ends, (end) => ({ ...end, source: end.rows(db) }));
    const joinedColumns: FilterColumns = Array.reduce(
      built,
      { ...columns },
      (acc, { alias, source }) => ({
        ...acc,
        ...Record.fromEntries(
          Array.map(
            Record.toEntries(source.columns),
            ([key, field]) => [`${alias}.${key}`, field] as const,
          ),
        ),
      }),
    );
    const select = <S extends Readonly<Record<string, AnyExpr>>>(selection: S) =>
      Array.reduce(built, loose(db).select(selection).from(table), (query, { source, on }) =>
        query.innerJoin(source.relation, equal(source.id, on)),
      );
    /** A filter over the join, `true` for `always`. */
    const predicate = (where: Filter.ListFilter) =>
      renderWhere(where, joinedColumns, { ...config.relations, ...relations });
    return {
      select,
      predicate,
      columns: joinedColumns,
      column: (field: string) => Record.get(joinedColumns, field),
    };
  };

  const relationOf = (field: string) => `${config.name ?? Table.qualifiedName(table)}.${field}`;
  const embedded = joinedOf(unboundClient);
  /** Each column of the join as a set of ids a filter may name. */
  const relations: FilterRelations = Record.mapEntries(embedded.columns, (member, field) => [
    relationOf(field),
    {
      columns: embedded.columns,
      members: (where) => embedded.select({ member }).where(and(isNotNull(member), where)),
    },
  ]);

  /** The edge's own columns as a read selects them, `id` as text. */
  const edgeFields: FilterColumns = { ...columns, id: sql`${id}::text`.as(Schema.String) };
  /** The values the edge table holds, by field key; a key it lacks is not written. */
  const stored = (values: EdgeValues) =>
    toOptions(Record.filter(values, (_, field) => Record.has(columns, field)));
  const counted = sql`count(*)::int`.as(Schema.Int);
  /** The edge row with id `edgeId`. */
  const edgeIs = (edgeId: string) => equal(id, sql`${edgeId}`.as(Schema.String));

  return {
    get: (edgeId) =>
      isNodeId(edgeId)
        ? Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* loose(db)
              .select(edgeFields)
              .from(table)
              .where(edgeIs(edgeId))
              .limit(1);

            return Array.head(yield* asEdgeRows(rows));
          })
        : Effect.succeedNone,
    list: ({ where, limit, offset, total }) =>
      Effect.gen(function* () {
        const db = yield* client;
        const joined = joinedOf(db);
        const take = Math.max(0, limit);
        const skip = Math.max(0, offset);
        if (total === false) {
          const rows = yield* joined
            .select(edgeFields)
            .where(joined.predicate(where))
            .orderBy(asc(createdAt), asc(id))
            .limit(take + 1)
            .offset(skip);
          return {
            rows: yield* asEdgeRows(rows.slice(0, take)),
            more: rows.length > take,
          } satisfies Page<EdgeRow>;
        }
        const rows = yield* joined
          .select({ ...edgeFields, pageTotal })
          .where(joined.predicate(where))
          .orderBy(asc(createdAt), asc(id))
          .limit(take)
          .offset(skip);

        const exact = Option.getOrElse(
          Option.map(Array.head(rows), (row) => row.pageTotal),
          () => 0,
        );
        return {
          rows: yield* asEdgeRows(Array.map(rows, ({ pageTotal: _total, ...row }) => row)),
          total: exact,
        } satisfies Page<EdgeRow>;
      }),
    countAt: ({ column: field, nodeId, where }) =>
      Effect.gen(function* () {
        const db = yield* client;
        const joined = joinedOf(db);
        const at = isNodeId(nodeId) ? joined.column(field) : Option.none();
        if (Option.isNone(at)) return 0;
        // Serialise creates at this node (docs/seams.md → EdgeStore.countAt).
        yield* loose(db)
          .select({ one: sql`1`.as(Schema.Int) })
          .from(identity)
          .where(equal(nodeIdOf, sql`${nodeId}`.as(Schema.String)))
          .for("no key update");
        const rows = yield* joined
          .select({ counted })
          .where(and(sql`${at.value} = ${nodeId}`.as(Schema.Boolean), joined.predicate(where)));

        return Option.getOrElse(
          Option.map(Array.head(rows), (row) => row.counted),
          () => 0,
        );
      }),
    existing: (values) =>
      Array.isReadonlyArrayNonEmpty(uniqueKey)
        ? Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* loose(db)
              .select({ id: sql`${id}::text`.as(Schema.String) })
              .from(table)
              .where(
                and(
                  ...Array.map(uniqueKey, ([field, keyColumn]) =>
                    sql`${keyColumn} IS NOT DISTINCT FROM ${values[field] ?? null}`.as(
                      Schema.Boolean,
                    ),
                  ),
                ),
              )
              .limit(1);

            return Option.map(Array.head(rows), (row) => row.id);
          })
        : Effect.succeedNone,
    insert: (values) =>
      Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* db
          .insert(table)
          .values(stored(values))
          .onConflictDoNothing()
          .returning({ id: sql`${id}::text`.as(Schema.String) });

        return Option.map(Array.head(rows), (row) => row.id);
      }),
    delete: (edgeId) =>
      isNodeId(edgeId)
        ? Effect.flatMap(client, (db) =>
            touchedOne(db.deleteFrom(table).where(edgeIs(edgeId)).returning({ id })),
          )
        : Effect.succeed(false),
    closeValidity: (edgeId, field, to) =>
      isNodeId(edgeId) && Record.has(columns, field) && field !== "id"
        ? Effect.flatMap(client, (db) =>
            // The one statement that updates an edge: the interval's end column alone (EDGE-002).
            touchedOne(
              db
                .update(table)
                .set({ [field]: to })
                .where(edgeIs(edgeId))
                .returning({ id }),
            ),
          )
        : Effect.succeed(false),
    relations,
    members: ({ column: field, otherColumn, ids, where }) =>
      Effect.succeed(
        Option.match(
          Option.all([namedIds(ids), embedded.column(field), embedded.column(otherColumn)]),
          {
            // No named node (or no such column), so no member: an empty set, never a failed query.
            onNone: () => Filter.noMembers,
            onSome: ([others]) =>
              Filter.membersWhere(
                relationOf(field),
                Filter.and(Filter.anyOf(otherColumn, others), where),
              ),
          },
        ),
      ),
    countBy: ({ column: field, ids, where }) =>
      Effect.gen(function* () {
        const db = yield* client;
        const joined = joinedOf(db);
        const chosen = Option.all({ named: namedIds(ids), at: joined.column(field) });
        if (Option.isNone(chosen)) return HashMap.empty<string, number>();
        const { named, at } = chosen.value;
        const rows = yield* joined
          .select({ node: sql`${at}::text`.as(Schema.String), counted })
          .where(and(textIn(at, named), joined.predicate(where)))
          .groupBy(at);

        return HashMap.fromIterable(Array.map(rows, (row) => [row.node, row.counted] as const));
      }),
  };
};
