/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#paths.
 *
 * @copyright Thomas Foster
 *
 * The kernel's `PathStore` (docs/seams.md → `PathStore`) on
 * PostgreSQL: a path table per routable namespace, `(path
 * PRIMARY KEY, node_id, canonical)`, with at most one canonical row per
 * node held by a partial unique index on `node_id WHERE canonical`. It runs
 * in the caller's transaction and applies no policy; `routable`
 * (`./Paths` in the kernel) keeps a node's claim in step with its writes
 * and gates resolution.
 *
 * @since 0.0.0
 */

import { and, eq, inArray, ne, sql } from "@thomasfosterau/effect-orm/Expr";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import { PathTaken, type PathStore } from "@thomasfosterau/pulpit/Paths";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { storeTable } from "./internal/family.ts";
import { isNodeId } from "./internal/node-id.ts";
import { identityId } from "./internal/tree.ts";

/**
 * Build one routable namespace's path table (`name`): `path` its primary
 * key, `node_id` a foreign key to the identity row (cascading, so `purge`
 * takes the node's paths too), `canonical` whether the row is the node's
 * canonical path or an alias, and a partial unique index holding at most
 * one canonical row per node: a group to declare in the application's
 * `Database.make`, whose `table` the store takes.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makePathTable } from "@thomasfosterau/pulpit-pg/Paths";
 *
 * const schema = PgSchema.make("core");
 * const tree = VersionTree.define({ page: { leaf: { slug: Column.text().nullable() } } });
 * const tables = VersionTree.tables(tree, { schema });
 * const paths = makePathTable({ schema, name: "page_paths", identity: tables.root.identity });
 * strictEqual(Table.getName(paths.table), "page_paths");
 * ```
 *
 * @since 0.0.0
 */
export const makePathTable = (options: {
  readonly schema: PgSchema;
  readonly name: string;
  readonly identity: Table.AnyTable;
}) => {
  const table = options.schema.table(options.name, {
    path: Column.text().primaryKey(),
    nodeId: Column.uuid()
      .named("node_id")
      .references(identityId(options.identity), { onDelete: "cascade" }),
    canonical: Column.boolean(),
  });
  return storeTable(
    table,
    Index.make(`${options.name}_one_canonical`, table, [table.nodeId], {
      unique: true,
      where: table.canonical,
    }),
  );
};

/**
 * One routable namespace's path table: {@link makePathTable}'s.
 *
 * @since 0.0.0
 */
export type PathTable = ReturnType<typeof makePathTable>["table"];

/**
 * Bind the kernel's `PathStore` to one path table, in the caller's
 * transaction.
 *
 * - `lookup(path)` is the row by key; `canonicalOf(id)` the node's canonical
 *   row; `canonicalOfMany(ids)` reads their canonical rows in one statement.
 * - `claim(id, path)` first checks the row at `path` under `FOR UPDATE`, and
 *   fails `PathTaken` when another node holds it canonically, before
 *   writing anything. It then turns the node's previous canonical row into
 *   an alias and upserts `path` as its canonical row, replacing an alias at
 *   `path`, whoever's. The upsert is guarded too (`ON CONFLICT … DO UPDATE …
 *   WHERE NOT canonical OR node_id = $id`), so a concurrent claim that took
 *   the path after the check fails `PathTaken` here instead of overwriting
 *   it; the caller's transaction then rolls back the alias it made, as
 *   `routable` rolls back the append.
 * - `release(id)` deletes the node's canonical row and keeps its aliases.
 *
 * An id that is no canonical UUID holds no path.
 *
 * @since 0.0.0
 */
export const makePathStore = <I>(config: {
  readonly table: PathTable;
  readonly client: ClientKey<I>;
}): PathStore<StoreError, I> => {
  const { table, client } = config;
  return {
    lookup: (path) =>
      Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* db
          .select({ nodeId: table.nodeId, canonical: table.canonical })
          .from(table)
          .where(eq(table.path, path))
          .limit(1);

        return Array.head(rows);
      }),
    canonicalOf: (nodeId) =>
      isNodeId(nodeId)
        ? Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* db
              .select({ path: table.path })
              .from(table)
              .where(and(eq(table.nodeId, nodeId), eq(table.canonical, true)))
              .limit(1);

            return Option.map(Array.head(rows), (row) => row.path);
          })
        : Effect.succeedNone,
    canonicalOfMany: (nodeIds) => {
      const valid = Array.dedupe(Array.filter(nodeIds, isNodeId));
      if (!Array.isReadonlyArrayNonEmpty(valid)) return Effect.succeed(HashMap.empty());
      return Effect.flatMap(client, (db) =>
        Effect.map(
          db
            .select({ nodeId: table.nodeId, path: table.path })
            .from(table)
            .where(and(inArray(table.nodeId, valid), eq(table.canonical, true))),
          (rows) => HashMap.fromIterable(Array.map(rows, (row) => [row.nodeId, row.path] as const)),
        ),
      );
    },
    claim: (nodeId, path) =>
      Effect.gen(function* () {
        const db = yield* client;
        // The uniqueness pre-check, before any write: another node's
        // canonical row at `path` refuses the claim.
        const held = yield* db
          .select({ nodeId: table.nodeId, canonical: table.canonical })
          .from(table)
          .where(eq(table.path, path))
          .for("update");
        yield* Array.some(held, (row) => row.canonical && row.nodeId !== nodeId)
          ? Effect.fail(new PathTaken({ path }))
          : Effect.void;
        // The node's previous canonical path becomes its alias.
        yield* db
          .update(table)
          .set({ canonical: false })
          .where(and(eq(table.nodeId, nodeId), eq(table.canonical, true), ne(table.path, path)));
        // `path` becomes the node's canonical row, over an alias at it but
        // never over another node's canonical row (a claim that raced the
        // check).
        const claimed = yield* db
          .insert(table)
          .values({ path, nodeId, canonical: true })
          .onConflictDoUpdate({
            target: table.path,
            set: { nodeId, canonical: true },
            setWhere: sql`(NOT ${table.canonical} OR ${table.nodeId} = ${nodeId})`.as(
              Schema.Boolean,
            ),
          })
          .returning({ path: table.path });
        yield* Array.isReadonlyArrayNonEmpty(claimed)
          ? Effect.void
          : Effect.fail(new PathTaken({ path }));
      }),
    release: (nodeId) =>
      isNodeId(nodeId)
        ? Effect.gen(function* () {
            const db = yield* client;
            yield* db
              .deleteFrom(table)
              .where(and(eq(table.nodeId, nodeId), eq(table.canonical, true)));
          })
        : Effect.void,
  };
};
