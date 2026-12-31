/**
 * The bounded erasure batch the account-keyed stores share (`PERF-DB-001`): delete at most `limit` of a table's rows matching
 * `where`, chosen by key order, in one statement, and count them. `./Erasure`
 * calls a store's `eraseAccount` again until it deletes fewer than `limit`.
 */

import { and, asc, inArray, not, sql, type AnyExpr } from "@thomasfosterau/effect-orm/Expr";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { loose, type StoreClient } from "./client.ts";

/**
 * Delete at most `limit` of `table`'s rows matching `where`, the first by
 * `key` (the primary key's columns), and answer how many went; none for a
 * limit below one.
 *
 * It trusts its caller: `where` must already be bound to the one account
 * being erased (an `account_id = $id` arm, or the store's own disjunction
 * of them), and `key` must be the table's own columns. Nothing here checks
 * either, so this stays internal (`src/internal/`, off the package's
 * exports): only a store's `eraseAccount` calls it.
 */
export const eraseBatch = (
  db: StoreClient,
  batch: {
    readonly table: Table.AnyTable;
    readonly key: Array.NonEmptyReadonlyArray<AnyExpr>;
    readonly where: AnyExpr;
    readonly limit: number;
  },
) =>
  batch.limit < 1
    ? Effect.succeed(0)
    : Effect.gen(function* () {
        const { table, where, key } = batch;
        const columns = sql.join(key, ", ");
        const chosen = loose(db)
          .select(
            Record.fromEntries(Array.map(key, (column, index) => [`k${index}`, column] as const)),
          )
          .from(table)
          .where(where)
          .orderBy(...Array.map(key, (column) => asc(column)))
          .limit(Math.trunc(batch.limit));
        const gone = yield* db
          .deleteFrom(table)
          .where(sql`(${columns}) IN ${chosen}`.as(Schema.Boolean))
          .returning({ one: sql`1`.as(Schema.Int) });

        return gone.length;
      });

/**
 * Erase one account from at most `limit` of a moderation table's rows, the
 * first by `id`, locked: the rows it is `doomed` on go, and every other row
 * it `touches` takes `rewrite`; answers how many rows changed, none for a
 * limit below one. The two sets are disjoint, so no row is both deleted and
 * updated.
 *
 * It trusts its caller as `eraseBatch` does: `touches` and `doomed` must be
 * bound to the one account, `rewrite` must name `table`'s own columns.
 */
export const eraseOrRewrite = (
  db: StoreClient,
  batch: {
    readonly table: Table.AnyTable;
    readonly id: AnyExpr;
    readonly touches: AnyExpr;
    readonly doomed: AnyExpr;
    readonly rewrite: Readonly<Record<string, AnyExpr | string>>;
    readonly limit: number;
  },
) =>
  batch.limit < 1
    ? Effect.succeed(0)
    : Effect.gen(function* () {
        const { table, id, doomed } = batch;
        const picked = yield* loose(db)
          .select({ id })
          .from(table)
          .where(batch.touches)
          .orderBy(asc(id))
          .limit(Math.trunc(batch.limit))
          .for("update");
        const ids = Array.map(picked, (row) => row.id);
        if (!Array.isReadonlyArrayNonEmpty(ids)) return 0;
        const deleted = yield* db
          .deleteFrom(table)
          .where(and(inArray(id, ids), doomed))
          .returning({ one: sql`1`.as(Schema.Int) });
        const updated = yield* db
          .update(table)
          .set(batch.rewrite)
          .where(and(inArray(id, ids), not(doomed)))
          .returning({ one: sql`1`.as(Schema.Int) });

        return deleted.length + updated.length;
      });
