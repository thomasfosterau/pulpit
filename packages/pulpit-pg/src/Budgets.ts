/**
 * @copyright Thomas Foster
 *
 * The kernel's `WriteCountStore` (docs/seams.md → `WriteCountStore`) on
 * PostgreSQL: a transaction-scoped advisory lock serialises spends for one
 * family, action and account before an indexed `count(*)` over the family's
 * own rows. Every call runs in the caller's transaction.
 *
 * @since 0.0.0
 */

import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import * as Table from "@thomasfosterau/effect-orm/Table";
import type { WriteCountStore } from "@thomasfosterau/pulpit/Budgets";
import * as Effect from "effect/Effect";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { countOf } from "./internal/count.ts";
import { rawOf } from "./internal/raw.ts";

/**
 * Bind the kernel's `WriteCountStore` to a family's own table, in the
 * caller's transaction. `accountId` is its author column and `createdAt` its
 * write timestamp. When one table holds several families or actions, also
 * pass its `type` and `action` columns; otherwise each store counts every row
 * for the account and window, so bind one store per family and action. Index
 * the filtered columns, with `createdAt` last.
 *
 * `lock(key)` takes `pg_advisory_xact_lock` on a hash of the table's
 * schema-qualified name and the whole key, holding it until the transaction
 * ends. `countSince(query)` then counts rows at or after `since`. Under
 * PostgreSQL's default READ COMMITTED isolation, a waiter counts after the
 * preceding transaction commits and sees its row. A REPEATABLE READ or
 * SERIALIZABLE transaction keeps its earlier snapshot, so this counting
 * shape cannot enforce the limit at those isolations; use a counter row
 * instead.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Client, Database } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makeWriteCountStore } from "@thomasfosterau/pulpit-pg/Budgets";
 * import * as Schema from "effect/Schema";
 *
 * const schema = PgSchema.make("social");
 * const comments = schema.table("comment", {
 *   authorId: Column.text().named("author_id"),
 *   createdAt: Column.custom("timestamp with time zone", Schema.Date).named("created_at"),
 * });
 * const app = Database.make("app", schema, comments);
 * class Db extends Client.Service<Db>()("app/BudgetDb", [app]) {}
 *
 * const store = makeWriteCountStore({
 *   table: comments,
 *   accountId: comments.authorId,
 *   createdAt: comments.createdAt,
 *   client: Db,
 * });
 * strictEqual(typeof store.lock, "function");
 * strictEqual(typeof store.countSince, "function");
 * ```
 *
 * @since 0.0.0
 */
export const makeWriteCountStore = <I>(config: {
  readonly table: Table.AnyTable;
  readonly accountId: ColumnRef<string>;
  readonly createdAt: ColumnRef<unknown>;
  readonly type?: ColumnRef<string>;
  readonly action?: ColumnRef<string>;
  readonly client: ClientKey<I>;
}): WriteCountStore<StoreError, I> => {
  const { table, accountId, createdAt, type, action, client } = config;
  const qualified = Table.qualifiedName(table);
  return {
    lock: (key) =>
      Effect.gen(function* () {
        const db = yield* client;
        const raw = rawOf(db);
        yield* raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(json_build_array(${qualified}::text, ${key.type}::text, ${key.action}::text, ${key.accountId}::text)::text, 0))`;
      }),
    countSince: (query) =>
      Effect.gen(function* () {
        const db = yield* client;
        const raw = rawOf(db);
        const conditions = [
          raw.sql`${raw.column(accountId)} = ${query.accountId}`,
          raw.sql`${raw.column(createdAt)} >= ${query.since.toISOString()}::timestamptz`,
          ...(type === undefined ? [] : [raw.sql`${raw.column(type)} = ${query.type}`]),
          ...(action === undefined ? [] : [raw.sql`${raw.column(action)} = ${query.action}`]),
        ];
        const rows =
          yield* raw.sql`SELECT count(*)::int AS n FROM ${raw.table(table)} WHERE ${raw.sql.join(" AND ", false)(conditions)}`;
        return yield* countOf(rows);
      }),
  };
};
