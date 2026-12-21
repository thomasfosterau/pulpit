/**
 * @copyright Thomas Foster
 *
 * The tree's tables as the stores reference them: a column of a table
 * `VersionTree.tables` builds, as a foreign key's target, and the kernel's
 * timestamps as the columns a store declares.
 *
 * @since 0.0.0
 */

import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import { columnOf } from "@thomasfosterau/effect-orm-domain/VersionTree";
import * as Schema from "effect/Schema";

/**
 * A column of a tree table, as a foreign key names it.
 *
 * @since 0.0.0
 */
export const refOf = <A>(table: Table.AnyTable, key: string): ColumnRef<A> =>
  // SAFETY: the caller names a column `VersionTree.tables` declares with the
  // decoded type `A` (the identity and version `id` a `uuid` string, the
  // version a `bigint`).
  columnOf(table, key);

/**
 * A column of a store table, as an expression a condition or an index key
 * takes.
 *
 * @since 0.0.0
 */
export const exprOf = (table: Table.AnyTable, key: string): Expr<unknown, string> =>
  columnOf(table, key);

/**
 * The identity table's `id`, as a foreign key's `references` takes it.
 *
 * @since 0.0.0
 */
export const identityId = (identity: Table.AnyTable) => (): ColumnRef<string> =>
  refOf(identity, "id");

/**
 * A `timestamp with time zone` column decoded as the kernel's `Date` (the
 * tree's own timestamps are effect's `DateTime.Utc`).
 *
 * @since 0.0.0
 */
export const timestamptz = () => Column.custom("timestamp with time zone", Schema.Date);
