/**
 * @copyright Thomas Foster
 *
 * A store's table as the application declares it: the table the store
 * reads and writes, grouped with its indexes for `Database.make`.
 *
 * @since 0.0.0
 */

import * as Database from "@thomasfosterau/effect-orm/Database";
import type * as SchemaObject from "@thomasfosterau/effect-orm/SchemaObject";
import type * as Table from "@thomasfosterau/effect-orm/Table";

/**
 * A store's table and its indexes: a `Database.Group` to declare in the
 * application's `Database.make`, carrying the `table` its store takes.
 *
 * @since 0.0.0
 */
export interface StoreTable<T extends Table.AnyTable> extends Database.Group {
  readonly table: T;
}

/**
 * Group `table` with its indexes.
 *
 * @since 0.0.0
 */
export const storeTable = <T extends Table.AnyTable>(
  table: T,
  ...indexes: ReadonlyArray<SchemaObject.SchemaObject>
): StoreTable<T> => ({ ...Database.group(table, ...indexes), table });
