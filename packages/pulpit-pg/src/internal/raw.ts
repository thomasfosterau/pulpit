/**
 * Raw statements over a store's tables, for what the builders do not
 * spell (an `INSERT … SELECT … ON CONFLICT … WHERE`, a data-modifying CTE):
 * the client's `effect/sql` client, with the tables and columns named as
 * effect-orm names them, quoted by the driver.
 */

import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Array from "effect/Array";
import type { StoreClient } from "./client.ts";

/**
 * A client's raw statements: `sql` the `effect/sql` tag, `table` a table's
 * qualified name and `column` a column's (`"schema"."table"."column"`).
 */
export const rawOf = (db: StoreClient) => ({
  sql: db.sql,
  table: (table: Table.AnyTable) => db.sql(Table.qualifiedName(table)),
  column: (column: ColumnRef<unknown>) =>
    db.sql(
      Array.join(
        Array.filter([column.namespace, column.table, column.name], (part) => part !== undefined),
        ".",
      ),
    ),
  name: (column: ColumnRef<unknown>) => db.sql(column.name),
});

/** A raw fragment, interpolated into a raw statement. */
export type RawFragment = ReturnType<StoreClient["sql"]["literal"]>;
