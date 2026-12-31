/**
 * @copyright Thomas Foster
 *
 * The kernel's `WorkingCopyStore` (docs/seams.md → `WorkingCopyStore`)
 * on PostgreSQL: one editor's autosave buffer per `(node_id, user_id)`,
 * the tri-state patch (`jsonb`), the head version it was based on and when
 * it was saved. The node reference cascades, so purging a node takes its
 * copies with it. Every call runs in the caller's transaction.
 *
 * @since 0.7.0
 */

import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, eq } from "@thomasfosterau/effect-orm/Expr";
import { excluded } from "@thomasfosterau/effect-orm/Query";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import type { WorkingCopy, WorkingCopyStore } from "@thomasfosterau/pulpit/WorkingCopy";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { eraseBatch } from "./internal/erase.ts";
import { storeTable } from "./internal/family.ts";
import { isNodeId } from "./internal/node-id.ts";
import { identityId, timestamptz } from "./internal/tree.ts";

/**
 * Build the working copy table (`name`, `working_copy` by default):
 * `node_id` (referencing the identity row, cascading, so purging a node
 * takes its copies with it), `user_id` (`text`; referencing `accounts`,
 * cascading, when given: the application's account key, a `text` column),
 * `patch` (`jsonb`), `base_version` (`bigint`) and `saved_at` (`timestamptz`),
 * primary key `(node_id, user_id)`, indexed on `user_id`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeWorkingCopyTable } from "@thomasfosterau/pulpit-pg/WorkingCopy";
 *
 * const tree = VersionTree.define({ post: { leaf: { title: Column.text().nullable() } } });
 * const schema = PgSchema.make("editorial");
 * const tables = VersionTree.tables(tree, { schema });
 * const copies = makeWorkingCopyTable({ schema, identity: tables.root.identity });
 * strictEqual(Table.getName(copies.table), "working_copy");
 * ```
 *
 * @since 0.7.0
 */
export const makeWorkingCopyTable = (options: {
  readonly schema: PgSchema;
  readonly identity: Table.AnyTable;
  readonly accounts?: ColumnRef<string>;
  readonly name?: string;
}) => {
  const name = options.name ?? "working_copy";
  const { accounts } = options;
  const account = Column.text().named("user_id");
  const table = options.schema.table(
    name,
    {
      nodeId: Column.uuid()
        .named("node_id")
        .references(identityId(options.identity), { onDelete: "cascade" }),
      userId:
        accounts === undefined
          ? account
          : account.references(() => accounts, { onDelete: "cascade" }),
      patch: Column.jsonb(Schema.Json),
      baseVersion: Column.bigint().named("base_version"),
      savedAt: timestamptz().named("saved_at"),
    },
    (target) => [
      Constraint.primaryKey({ name: `${name}_pkey`, columns: [target.nodeId, target.userId] }),
    ],
  );
  return storeTable(table, Index.make(`${name}_user`, table, [table.userId]));
};

/**
 * The working copy table: {@link makeWorkingCopyTable}'s.
 *
 * @since 0.7.0
 */
export type WorkingCopyTable = ReturnType<typeof makeWorkingCopyTable>["table"];

/** A stored patch as the kernel's `ChainPatch`: a JSON object of column values. */
const Patch = Schema.Record(Schema.String, Schema.Json);

/** A stored row as a read selects it. */
const StoredRow = Schema.Struct({
  patch: Patch,
  baseVersion: Schema.BigInt,
  savedAt: Schema.Date,
});
const decodeStored = Schema.decodeUnknownEffect(Schema.Array(StoredRow));

/** A decoded stored row as the kernel's `WorkingCopy`; a row outside the contract is a defect. */
const toCopy = (row: typeof StoredRow.Type): WorkingCopy => ({
  patch: row.patch,
  baseVersion: row.baseVersion,
  savedAt: row.savedAt,
});

/**
 * Bind the kernel's `WorkingCopyStore` to the working copy table, in the
 * caller's transaction.
 *
 * - `put` upserts the copy (`ON CONFLICT (node_id, user_id) DO UPDATE`),
 *   replacing any earlier one under the key.
 * - `get` reads the copy, or none; `discard` deletes it, idempotently.
 * - `eraseAccount(userId, limit)` deletes at most `limit` of the
 *   account's copies (by key) and counts them (`PERF-DB-001`).
 *
 * A node id that is no canonical UUID names no node: `put` writes nothing,
 * `get` answers none, and `discard` deletes nothing.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Client, Database } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeWorkingCopyTable } from "@thomasfosterau/pulpit-pg/WorkingCopy";
 * import { makeWorkingCopyStore } from "@thomasfosterau/pulpit-pg/WorkingCopy";
 *
 * const tree = VersionTree.define({ post: { leaf: { title: Column.text().nullable() } } });
 * const schema = PgSchema.make("editorial");
 * const tables = VersionTree.tables(tree, { schema });
 * const copies = makeWorkingCopyTable({ schema, identity: tables.root.identity });
 * const app = Database.make("app", schema, copies);
 * class Db extends Client.Service<Db>()("app/WorkingCopyDb", [app]) {}
 *
 * const store = makeWorkingCopyStore({ table: copies.table, client: Db });
 * strictEqual(typeof store.put, "function");
 * strictEqual(typeof store.get, "function");
 * strictEqual(typeof store.discard, "function");
 * strictEqual(typeof store.eraseAccount, "function");
 * ```
 *
 * @since 0.7.0
 */
export const makeWorkingCopyStore = <I>(config: {
  readonly table: WorkingCopyTable;
  readonly client: ClientKey<I>;
}): WorkingCopyStore<StoreError, I> => {
  const { table, client } = config;
  const keyOf = (key: { readonly id: string; readonly userId: string }) =>
    and(eq(table.nodeId, key.id), eq(table.userId, key.userId));
  return {
    put: (key, copy) =>
      !isNodeId(key.id)
        ? Effect.void
        : Effect.gen(function* () {
            const db = yield* client;
            // The patch goes into a `jsonb` column, so a value JSON cannot
            // hold (a `Date`, a `bigint`) is a defect, as `./Proposals`' is.
            const patch = yield* Effect.orDie(Schema.encodeUnknownEffect(Patch)(copy.patch));
            yield* db
              .insert(table)
              .values({
                nodeId: key.id,
                userId: key.userId,
                patch,
                baseVersion: copy.baseVersion,
                savedAt: copy.savedAt,
              })
              .onConflictDoUpdate({
                target: [table.nodeId, table.userId],
                set: {
                  patch: excluded(table.patch),
                  baseVersion: excluded(table.baseVersion),
                  savedAt: excluded(table.savedAt),
                },
              });
          }),
    get: (key) =>
      !isNodeId(key.id)
        ? Effect.succeedNone
        : Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* db
              .select({
                patch: table.patch,
                baseVersion: table.baseVersion,
                savedAt: table.savedAt,
              })
              .from(table)
              .where(keyOf(key))
              .limit(1);
            const decoded = yield* Effect.orDie(decodeStored(rows));

            return Option.map(Array.head(decoded), toCopy);
          }),
    discard: (key) =>
      !isNodeId(key.id)
        ? Effect.void
        : Effect.flatMap(client, (db) => Effect.asVoid(db.deleteFrom(table).where(keyOf(key)))),
    eraseAccount: (userId, limit) =>
      Effect.flatMap(client, (db) =>
        eraseBatch(db, {
          table,
          key: [table.nodeId, table.userId],
          where: eq(table.userId, userId),
          limit,
        }),
      ),
  };
};
