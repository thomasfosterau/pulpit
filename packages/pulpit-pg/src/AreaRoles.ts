/**
 * @copyright Thomas Foster
 *
 * The kernel's `AreaRoleStore` (docs/seams.md → `AreaRoleStore`) on
 * PostgreSQL: one row per account and area. Each write is one statement that
 * names the role it expects to replace, so two managers acting at once can't
 * both win. `areasOf` names a relation the store's `relations` give, which a
 * filter reads as a subquery. Every call runs in the caller's transaction.
 *
 * @since 0.7.0
 */

import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, asc, eq, sql } from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import type { Area, AreaRoleStore } from "@thomasfosterau/pulpit/AreaRoles";
import * as Filter from "@thomasfosterau/pulpit/Filter";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { tableRelation, type FilterRelations } from "./Filter.ts";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { countOf } from "./internal/count.ts";
import { eraseBatch } from "./internal/erase.ts";
import { storeTable } from "./internal/family.ts";
import { timestamptz } from "./internal/tree.ts";

/**
 * Build the area role table (`name`, `area_role` by default): `area_type`,
 * `area_id`, `account_id`, `role` and `at` (`DEFAULT now()`), all but `at`
 * `text`, primary key `(area_type, area_id, account_id)`, indexed on
 * `account_id`. `accounts` (the application's account key), when given, makes
 * `account_id` reference it `ON DELETE CASCADE`. An area can be any kind of
 * thing, so nothing references it: delete its rows with the kernel's
 * `removeArea`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makeAreaRoleTable } from "@thomasfosterau/pulpit-pg/AreaRoles";
 *
 * const areaRoles = makeAreaRoleTable({ schema: PgSchema.make("social") });
 * strictEqual(Table.getName(areaRoles.table), "area_role");
 * ```
 *
 * @since 0.7.0
 */
export const makeAreaRoleTable = (options: {
  readonly schema: PgSchema;
  readonly accounts?: ColumnRef<string>;
  readonly name?: string;
}) => {
  const name = options.name ?? "area_role";
  const { accounts } = options;
  const account = Column.text().named("account_id");
  const table = options.schema.table(
    name,
    {
      areaType: Column.text().named("area_type"),
      areaId: Column.text().named("area_id"),
      accountId:
        accounts === undefined
          ? account
          : account.references(() => accounts, { onDelete: "cascade" }),
      role: Column.text(),
      at: timestamptz().defaultSql("now()"),
    },
    (target) => [
      Constraint.primaryKey({
        name: `${name}_pkey`,
        columns: [target.areaType, target.areaId, target.accountId],
      }),
    ],
  );
  return storeTable(table, Index.make(`${name}_account`, table, [table.accountId]));
};

/**
 * The area role table: {@link makeAreaRoleTable}'s.
 *
 * @since 0.7.0
 */
export type AreaRoleTable = ReturnType<typeof makeAreaRoleTable>["table"];

const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      areaType: Schema.String,
      areaId: Schema.String,
      accountId: Schema.String,
      role: Schema.String,
      at: Schema.Date,
    }),
  ),
);

/**
 * Bind the kernel's `AreaRoleStore` to the area role table, in the caller's
 * transaction. `areasOf`'s set is read through `relations`, which a store
 * that filters by it takes (`makeLeafStores`).
 *
 * - `assign` over no role is `INSERT … ON CONFLICT DO NOTHING RETURNING`, and
 *   over the role `from` `UPDATE … SET role, at WHERE … AND role = $from
 *   RETURNING`. `remove` is `DELETE … WHERE … AND role = $role RETURNING`.
 * - `list` is one page `ORDER BY at`, then the account, or the area's type
 *   and id, and a count; or one extra row and `more` with `total: false`.
 * - `eraseAccount` deletes at most `limit` of the account's rows, by key
 *   (`PERF-DB-001`).
 *
 * @since 0.7.0
 */
export const makeAreaRoleStore = <I>(config: {
  readonly table: AreaRoleTable;
  readonly client: ClientKey<I>;
}): AreaRoleStore<StoreError, I> & { readonly relations: FilterRelations } => {
  const { table, client } = config;
  const qualified = Table.qualifiedName(table);
  const inArea = (area: Area) => and(eq(table.areaType, area.type), eq(table.areaId, area.id));
  const at = (area: Area, accountId: string) => and(inArea(area), eq(table.accountId, accountId));
  const columns = {
    areaType: table.areaType,
    areaId: table.areaId,
    accountId: table.accountId,
    role: table.role,
    at: table.at,
  };

  return {
    relations: { [qualified]: tableRelation(table, "areaId") },
    roleOf: (area, accountId) =>
      Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* db.select(columns).from(table).where(at(area, accountId)).limit(1);

        return Option.map(Array.head(yield* Effect.orDie(decodeRows(rows))), ({ role }) => role);
      }),
    assign: ({ area, accountId, role, at: since }, from) =>
      Effect.gen(function* () {
        const db = yield* client;
        const written = yield* Option.match(from, {
          onNone: () =>
            db
              .insert(table)
              .values({ areaType: area.type, areaId: area.id, accountId, role, at: since })
              .onConflictDoNothing()
              .returning({ role: table.role }),
          onSome: (held) =>
            db
              .update(table)
              .set({ role, at: since })
              .where(and(at(area, accountId), eq(table.role, held)))
              .returning({ role: table.role }),
        });

        return Array.isReadonlyArrayNonEmpty(written);
      }),
    remove: (area, accountId, role) =>
      Effect.gen(function* () {
        const db = yield* client;
        const gone = yield* db
          .deleteFrom(table)
          .where(and(at(area, accountId), eq(table.role, role)))
          .returning({ role: table.role });

        return Array.isReadonlyArrayNonEmpty(gone);
      }),
    list: (query) =>
      Effect.gen(function* () {
        const db = yield* client;
        const { limit, offset } = query;
        const where =
          query.by === "area" ? inArea(query.area) : eq(table.accountId, query.accountId);
        const found = yield* db
          .select(columns)
          .from(table)
          .where(where)
          .orderBy(asc(table.at), asc(table.accountId), asc(table.areaType), asc(table.areaId))
          .limit(query.total === false ? limit + 1 : limit)
          .offset(offset);
        const rows = Array.map(
          yield* Effect.orDie(decodeRows(found)),
          ({ areaType, areaId, ...rest }) => ({ area: { type: areaType, id: areaId }, ...rest }),
        );
        if (query.total === false) {
          return { rows: Array.take(rows, limit), more: rows.length > limit };
        }
        const total = yield* db
          .select({ n: sql`count(*)::int`.as(Schema.Int) })
          .from(table)
          .where(where);

        return { rows, total: yield* countOf(total) };
      }),
    removeArea: (area) =>
      Effect.gen(function* () {
        const db = yield* client;
        const gone = yield* db
          .deleteFrom(table)
          .where(inArea(area))
          .returning({ role: table.role });

        return gone.length;
      }),
    areasOf: (accountId, areaType, roles) =>
      Filter.membersWhere(
        qualified,
        Filter.and(
          Filter.eq("accountId", accountId),
          Filter.eq("areaType", areaType),
          Filter.isIn("role", Filter.memberValues(roles)),
        ),
      ),
    eraseAccount: (accountId, limit) =>
      Effect.flatMap(client, (db) =>
        eraseBatch(db, {
          table,
          key: [table.areaType, table.areaId, table.accountId],
          where: eq(table.accountId, accountId),
          limit,
        }),
      ),
  };
};
