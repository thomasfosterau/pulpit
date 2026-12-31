/**
 * @copyright Thomas Foster
 *
 * The kernel's `CollectionStore` (docs/seams.md → `CollectionStore`)
 * on PostgreSQL: one membership table per ordered
 * family (a list's items, a bibliography's entries, a menu's pages), keyed
 * `(parent_id, member_id)`, both referencing the tree's identity row and
 * cascading, with each member's `position` and `data`. Every call runs in the caller's
 * transaction.
 *
 * @since 0.0.0
 */

import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, asc, eq, notInArray, sql } from "@thomasfosterau/effect-orm/Expr";
import { excluded } from "@thomasfosterau/effect-orm/Query";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import type { CollectionEntry, CollectionStore } from "@thomasfosterau/pulpit/Collections";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { storeTable } from "./internal/family.ts";
import { isNodeId } from "./internal/node-id.ts";
import { identityId } from "./internal/tree.ts";

/**
 * Build one ordered family's membership table, `name`: `parent_id` and
 * `member_id` (both referencing the identity row, cascading), `position`
 * (`integer`) and `data` (`jsonb`, nullable), primary key `(parent_id, member_id)`, indexed on
 * `(parent_id, position)`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeCollectionTable } from "@thomasfosterau/pulpit-pg/Collections";
 *
 * const tree = VersionTree.define({ item: { leaf: { title: Column.text().nullable() } } });
 * const schema = PgSchema.make("core");
 * const tables = VersionTree.tables(tree, { schema });
 * const items = makeCollectionTable({ schema, name: "list_item", identity: tables.root.identity });
 * strictEqual(Table.getName(items.table), "list_item");
 * ```
 *
 * @since 0.0.0
 */
export const makeCollectionTable = (options: {
  readonly schema: PgSchema;
  readonly name: string;
  readonly identity: Table.AnyTable;
}) => {
  const { name } = options;
  const node = (column: string) =>
    Column.uuid().named(column).references(identityId(options.identity), { onDelete: "cascade" });
  const table = options.schema.table(
    name,
    {
      parentId: node("parent_id"),
      memberId: node("member_id"),
      position: Column.integer(),
      data: Column.jsonb(Schema.JsonObject).nullable(),
    },
    (target) => [
      Constraint.primaryKey({ name: `${name}_pkey`, columns: [target.parentId, target.memberId] }),
    ],
  );
  return storeTable(table, Index.make(`${name}_position`, table, [table.parentId, table.position]));
};

/**
 * One ordered family's membership table: {@link makeCollectionTable}'s.
 *
 * @since 0.0.0
 */
export type CollectionTable = ReturnType<typeof makeCollectionTable>["table"];

const decodeEntries = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      memberId: Schema.String,
      position: Schema.Int,
      data: Schema.Option(Schema.JsonObject),
    }),
  ),
);

/**
 * Bind the kernel's `CollectionStore` to one family's membership table, in
 * the caller's transaction.
 *
 * - `entries(parentId, limit)` is `ORDER BY position, member_id LIMIT
 *   $limit` (none for a limit below one).
 * - `replace(parentId, entries)` rewrites the parent's order: it deletes
 *   the parent's rows whose member is not in `entries`, then upserts the
 *   rest (`ON CONFLICT (parent_id, member_id) DO UPDATE` its position and
 *   data), two statements in the caller's transaction. A
 *   member named twice keeps its first entry; no entries is the `DELETE`
 *   alone.
 *
 * An id that is no canonical UUID names no node: a parent reads no entries
 * and takes no write, and a member is left out.
 *
 * @since 0.0.0
 */
export const makeCollectionStore = <I>(config: {
  readonly table: CollectionTable;
  readonly client: ClientKey<I>;
}): CollectionStore<StoreError, I> => {
  const { table, client } = config;
  return {
    entries: (parentId, limit) =>
      !isNodeId(parentId) || limit < 1
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* db
              .select({
                memberId: sql`${table.memberId}::text`.as(Schema.String),
                position: table.position,
                data: table.data,
              })
              .from(table)
              .where(eq(table.parentId, parentId))
              .orderBy(asc(table.position), asc(table.memberId))
              .limit(Math.trunc(limit));
            return yield* Effect.orDie(decodeEntries(rows));
          }),
    replace: (parentId, entries) => {
      if (!isNodeId(parentId)) return Effect.void;
      const kept = Array.dedupeWith(
        Array.filter(entries, (entry) => isNodeId(entry.memberId)),
        (left: CollectionEntry, right: CollectionEntry) => left.memberId === right.memberId,
      );
      return Effect.gen(function* () {
        const db = yield* client;
        // The members no longer listed go; an empty list empties the parent.
        yield* db.deleteFrom(table).where(
          and(
            eq(table.parentId, parentId),
            notInArray(
              table.memberId,
              Array.map(kept, (entry) => entry.memberId),
            ),
          ),
        );
        if (!Array.isReadonlyArrayNonEmpty(kept)) return;
        yield* db
          .insert(table)
          .values(
            Array.map(kept, ({ memberId, position, data }) => ({
              parentId,
              memberId,
              position,
              data,
            })),
          )
          .onConflictDoUpdate({
            target: [table.parentId, table.memberId],
            set: { position: excluded(table.position), data: excluded(table.data) },
          });
      });
    },
  };
};
