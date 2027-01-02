/**
 * @copyright Thomas Foster
 *
 * The kernel's `ReportStore` (docs/seams.md → `ReportStore`) on
 * PostgreSQL: member reports against a tree's nodes, the
 * moderation queue `./Moderation`'s `defineReports` files into and resolves
 * from. One report table, its target referencing the identity row and
 * cascading, so purging a node takes its reports with it. Reads join the
 * identity table for the target's leaf type. `lock` takes the row alone
 * `FOR UPDATE`, so two resolutions of one report serialise, and every call
 * runs in the caller's transaction.
 *
 * @since 0.0.0
 */

import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, desc, eq, or, sql, type AnyExpr } from "@thomasfosterau/effect-orm/Expr";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import { columnOf } from "@thomasfosterau/effect-orm-domain/VersionTree";
import {
  ReportStatus,
  type ReportResolution,
  type ReportRow,
  type ReportStore,
} from "@thomasfosterau/pulpit/Moderation";
import type { Page } from "@thomasfosterau/pulpit/Filter";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { renderWhere, type FilterColumns, type FilterRelations } from "./Filter.ts";
import { loose, type ClientKey, type StoreError } from "./internal/client.ts";
import { countOf } from "./internal/count.ts";
import { storeTable } from "./internal/family.ts";
import { isNodeId } from "./internal/node-id.ts";
import { eraseOrRewrite } from "./internal/erase.ts";
import { mintUuid } from "./internal/query.ts";
import { equal, pageTotal } from "./internal/rows.ts";
import { identityId, timestamptz } from "./internal/tree.ts";

/**
 * Build the report table (`name`, `report` by default) over a tree's
 * identity table: `target_node_id` references the identity row, cascading,
 * so purging a node takes its reports with it. `status` is CHECKed to the
 * kernel's three statuses, and a second CHECK holds `resolved_at` and
 * `resolved_by` `NULL` exactly on an open row. `filed_at` defaults to
 * `now()`; `reporter_id`, `target_node_id` and the open rows (newest first,
 * the queue's order) are indexed.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeReportTable } from "@thomasfosterau/pulpit-pg/Reports";
 *
 * const tree = VersionTree.define({ post: { leaf: { title: Column.text().nullable() } } });
 * const schema = PgSchema.make("moderation");
 * const tables = VersionTree.tables(tree, { schema });
 * const reports = makeReportTable({ schema, identity: tables.root.identity });
 * strictEqual(Table.getName(reports.table), "report");
 * ```
 *
 * @since 0.0.0
 */
export const makeReportTable = (options: {
  readonly schema: PgSchema;
  readonly identity: Table.AnyTable;
  readonly name?: string;
}) => {
  const name = options.name ?? "report";
  const table = options.schema.table(
    name,
    {
      id: Column.uuid().primaryKey(),
      targetId: Column.uuid()
        .named("target_node_id")
        .references(identityId(options.identity), { onDelete: "cascade" }),
      reporterId: Column.text().named("reporter_id"),
      reason: Column.text(),
      details: Column.text().nullable(),
      status: Column.text(),
      filedAt: timestamptz().named("filed_at").defaultSql("now()"),
      resolvedAt: timestamptz().named("resolved_at").nullable(),
      resolvedBy: Column.text().named("resolved_by").nullable(),
      resolutionNote: Column.text().named("resolution_note").nullable(),
    },
    (target) => [
      Constraint.check(
        `${name}_status`,
        sql`${target.status} IN ('open', 'resolved', 'dismissed')`,
      ),
      Constraint.check(
        `${name}_resolution`,
        sql`(${target.status} = 'open') = (${target.resolvedAt} IS NULL) AND (${target.status} = 'open') = (${target.resolvedBy} IS NULL)`,
      ),
    ],
  );
  return storeTable(
    table,
    Index.make(`${name}_reporter`, table, [table.reporterId]),
    Index.make(`${name}_target`, table, [table.targetId]),
    Index.make(
      `${name}_open`,
      table,
      [Index.key(table.filedAt).desc(), Index.key(table.id).desc()],
      {
        where: eq(table.status, "open"),
      },
    ),
  );
};

/**
 * The report table: {@link makeReportTable}'s.
 *
 * @since 0.0.0
 */
export type ReportTable = ReturnType<typeof makeReportTable>["table"];

/** A stored row as a read selects it: a nullable column an `Option`. */
const StoredRow = Schema.Struct({
  id: Schema.String,
  targetId: Schema.String,
  targetType: Schema.String,
  reporterId: Schema.String,
  reason: Schema.String,
  details: Schema.Option(Schema.String),
  status: ReportStatus,
  filedAt: Schema.Date,
  resolvedAt: Schema.Option(Schema.Date),
  resolvedBy: Schema.Option(Schema.String),
  resolutionNote: Schema.Option(Schema.String),
});
const decodeStored = Schema.decodeUnknownEffect(Schema.Array(StoredRow));

/** A decoded stored row as the kernel's `ReportRow`. */
const toRow = (row: typeof StoredRow.Type): ReportRow => ({
  id: row.id,
  targetId: row.targetId,
  targetType: row.targetType,
  reporterId: row.reporterId,
  reason: row.reason,
  details: row.details,
  status: row.status,
  filedAt: row.filedAt,
  resolvedAt: row.resolvedAt,
  resolvedBy: row.resolvedBy,
  resolutionNote: row.resolutionNote,
});

/** Selected rows as the kernel's `ReportRow`s; a row outside the contract is a defect. */
const toRows = (rows: ReadonlyArray<object>): Effect.Effect<ReadonlyArray<ReportRow>> =>
  Effect.map(Effect.orDie(decodeStored(rows)), Array.map(toRow));

/**
 * Bind the kernel's `ReportStore` to the report table, in the caller's
 * transaction. `identity` is the tree's identity table
 * (`tables.root.identity`), joined for each report's `targetType`.
 *
 * - `mintId` is `gen_random_uuid()`; `insert` writes the row as given.
 * - `get(id)` is the row joined to the identity table; `lock(id)` is the
 *   same row `FOR UPDATE OF` the report alone, so two resolutions serialise.
 * - `close(id, resolution)` updates the row only while it is `open`.
 * - `list` renders `where` over `id`, `reporterId`, `targetId`,
 *   `targetType` and `status`, newest first (`filed_at DESC, id DESC`),
 *   with the unpaged total off `count(*) OVER ()` by default; a page past
 *   the end counts the matching rows again instead. With `total: false`, it
 *   reads one extra row and reports `more`.
 * - `eraseReporter` locks at most `limit` of the rows the account filed or
 *   resolved (`ORDER BY id … FOR UPDATE`), then deletes the ones it filed
 *   and rewrites `resolved_by` to `replacement` on the rest (the two are
 *   disjoint), and answers how many rows changed.
 *
 * An id that is no canonical UUID names no report.
 *
 * @since 0.0.0
 */
export const makeReportStore = <I>(config: {
  readonly table: ReportTable;
  readonly identity: Table.AnyTable;
  /** The relations `list`'s filter may read by name: for `areaModerators`, the target views' and the area role store's. */
  readonly relations?: FilterRelations;
  readonly client: ClientKey<I>;
}): ReportStore<StoreError, I> => {
  const { table, identity, relations, client } = config;
  const identityKey = columnOf(identity, "id");
  const identityType = columnOf(identity, "type");

  const fields = {
    id: sql`${table.id}::text`.as(Schema.String),
    targetId: sql`${table.targetId}::text`.as(Schema.String),
    targetType: identityType,
    reporterId: table.reporterId,
    reason: table.reason,
    details: table.details,
    status: table.status,
    filedAt: table.filedAt,
    resolvedAt: table.resolvedAt,
    resolvedBy: table.resolvedBy,
    resolutionNote: table.resolutionNote,
  };
  /** The columns `list`'s filter reads. */
  const filterColumns: FilterColumns = {
    id: table.id,
    reporterId: table.reporterId,
    targetId: table.targetId,
    targetType: identityType,
    status: table.status,
  };

  /** The rows matching `where`, counted (a page past the end reads no window total). */
  const counted = Effect.fnUntraced(function* (where: AnyExpr) {
    const db = yield* client;
    const rows = yield* loose(db)
      .select({ n: sql`count(*)::int`.as(Schema.Int) })
      .from(table)
      .innerJoin(identity, equal(identityKey, table.targetId))
      .where(where);
    return yield* countOf(rows);
  });

  /** The report at `id` (joined for its `targetType`), the row locked `FOR UPDATE` when `locked`. */
  const byId = (id: string, locked: boolean) =>
    isNodeId(id)
      ? Effect.gen(function* () {
          const db = yield* client;
          const query = loose(db)
            .select(fields)
            .from(table)
            .innerJoin(identity, equal(identityKey, table.targetId))
            .where(eq(table.id, id))
            .limit(1);
          const rows = yield* locked ? query.for("update", { of: [table] }) : query;

          return Array.head(yield* toRows(rows));
        })
      : Effect.succeedNone;

  /** Close the open rows `where` picks with `resolution`: the ids it closed. */
  const closeWhere = Effect.fnUntraced(function* (where: AnyExpr, resolution: ReportResolution) {
    const db = yield* client;
    return yield* db
      .update(table)
      .set({
        status: resolution.status,
        resolvedAt: resolution.resolvedAt,
        resolvedBy: resolution.resolvedBy,
        resolutionNote: resolution.resolutionNote,
      })
      .where(and(where, eq(table.status, "open")))
      .returning({ id: table.id });
  });

  return {
    mintId: Effect.flatMap(client, mintUuid),
    insert: (row) =>
      Effect.gen(function* () {
        const db = yield* client;
        yield* db.insert(table).values({
          id: row.id,
          targetId: row.targetId,
          reporterId: row.reporterId,
          reason: row.reason,
          details: row.details,
          status: row.status,
          filedAt: row.filedAt,
          resolvedAt: row.resolvedAt,
          resolvedBy: row.resolvedBy,
          resolutionNote: row.resolutionNote,
        });
      }),
    get: (id) => byId(id, false),
    lock: (id) => byId(id, true),
    close: (id, resolution) =>
      isNodeId(id) ? Effect.asVoid(closeWhere(eq(table.id, id), resolution)) : Effect.void,
    closeOpen: (targetId, resolution) =>
      isNodeId(targetId)
        ? Effect.map(closeWhere(eq(table.targetId, targetId), resolution), Array.length)
        : Effect.succeed(0),
    eraseReporter: ({ accountId, replacement, limit }) =>
      // A report the account filed goes; on every other one it resolved,
      // `resolved_by` becomes `replacement`.
      Effect.flatMap(client, (db) =>
        eraseOrRewrite(db, {
          table,
          id: table.id,
          touches: or(eq(table.reporterId, accountId), eq(table.resolvedBy, accountId)),
          doomed: eq(table.reporterId, accountId),
          rewrite: { resolvedBy: replacement },
          limit,
        }),
      ),
    list: ({ where, limit, offset, total }) =>
      Effect.gen(function* () {
        const db = yield* client;
        const take = Math.max(0, Math.trunc(limit));
        const skip = Math.max(0, Math.trunc(offset));
        const rendered = renderWhere(where, filterColumns, relations);
        if (total === false) {
          const rows = yield* loose(db)
            .select(fields)
            .from(table)
            .innerJoin(identity, equal(identityKey, table.targetId))
            .where(rendered)
            .orderBy(desc(table.filedAt), desc(table.id))
            .limit(take + 1)
            .offset(skip);
          return {
            rows: yield* toRows(rows.slice(0, take)),
            more: rows.length > take,
          } satisfies Page<ReportRow>;
        }
        const rows = yield* loose(db)
          .select({ ...fields, pageTotal })
          .from(table)
          .innerJoin(identity, equal(identityKey, table.targetId))
          .where(rendered)
          .orderBy(desc(table.filedAt), desc(table.id))
          .limit(take)
          .offset(skip);
        const reports = yield* toRows(Array.map(rows, ({ pageTotal: _total, ...row }) => row));
        const exact = yield* Option.match(Array.head(rows), {
          onSome: (row) => Effect.succeed(row.pageTotal),
          onNone: () => (offset > 0 ? counted(rendered) : Effect.succeed(0)),
        });

        return { rows: reports, total: exact } satisfies Page<ReportRow>;
      }),
  };
};
