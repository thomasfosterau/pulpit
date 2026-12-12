/**
 * @copyright Thomas Foster
 *
 * The owner table the kernel's owned leaves stamp (`core.node_owner` in the
 * applications), pulpit's vocabulary, which `../LeafStore.ts` publishes and
 * every leaf-shaped seam joins in as `ownerId`.
 *
 * @since 0.0.0
 */

import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import { storeTable } from "./family.ts";
import { identityId } from "./tree.ts";

/**
 * The key the owner joins in under.
 *
 * @since 0.0.0
 */
export const OWNER_COLUMN = "ownerId";

/**
 * The owner table: `node_id` → the identity row (cascading), `owner_id`,
 * and an index on `owner_id`.
 *
 * @since 0.0.0
 */
export const makeNodeOwnerTable = (options: {
  readonly schema: PgSchema;
  readonly identity: Table.AnyTable;
  readonly name?: string;
}) => {
  const name = options.name ?? "node_owner";
  const table = options.schema.table(name, {
    nodeId: Column.uuid()
      .primaryKey()
      .named("node_id")
      .references(identityId(options.identity), { onDelete: "cascade" }),
    ownerId: Column.text().named("owner_id"),
  });
  return storeTable(table, Index.make(`${name}_owner_id_idx`, table, [table.ownerId]));
};

/**
 * {@link makeNodeOwnerTable}'s table.
 *
 * @since 0.0.0
 */
export type NodeOwnerTable = ReturnType<typeof makeNodeOwnerTable>["table"];
