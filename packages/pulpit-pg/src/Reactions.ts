/**
 * @copyright Thomas Foster
 *
 * The kernel's `ReactionStore` (docs/seams.md → `ReactionStore`)
 * on PostgreSQL: one account's reaction to one
 * node per row, keyed `(node_id, account_id)`, the node reference
 * cascading. Every call runs in the caller's transaction.
 *
 * @since 0.0.0
 */

import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, asc, desc, eq, inArray, sql } from "@thomasfosterau/effect-orm/Expr";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import type { ReactionRow, ReactionStore } from "@thomasfosterau/pulpit/Reactions";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { eraseBatch } from "./internal/erase.ts";
import { storeTable } from "./internal/family.ts";
import { isNodeId } from "./internal/node-id.ts";
import { selectRows } from "./internal/query.ts";
import { rawOf } from "./internal/raw.ts";
import { identityId, timestamptz } from "./internal/tree.ts";

/**
 * Build the reaction table (`name`, `reaction` by default): `node_id`
 * (referencing the identity row, cascading), `account_id` (`text`;
 * referencing `accounts`, cascading, when given: the application's account
 * key, a `text` column), `kind` and `reacted_at` (`DEFAULT now()`), primary
 * key `(node_id, account_id)`, indexed on `(account_id, reacted_at DESC)`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeReactionTable } from "@thomasfosterau/pulpit-pg/Reactions";
 *
 * const tree = VersionTree.define({ post: { leaf: { title: Column.text().nullable() } } });
 * const schema = PgSchema.make("social");
 * const tables = VersionTree.tables(tree, { schema });
 * const reactions = makeReactionTable({ schema, identity: tables.root.identity });
 * strictEqual(Table.getName(reactions.table), "reaction");
 * ```
 *
 * @since 0.0.0
 */
export const makeReactionTable = (options: {
  readonly schema: PgSchema;
  readonly identity: Table.AnyTable;
  readonly accounts?: ColumnRef<string>;
  readonly name?: string;
}) => {
  const name = options.name ?? "reaction";
  const { accounts } = options;
  const account = Column.text().named("account_id");
  const table = options.schema.table(
    name,
    {
      nodeId: Column.uuid()
        .named("node_id")
        .references(identityId(options.identity), { onDelete: "cascade" }),
      accountId:
        accounts === undefined
          ? account
          : account.references(() => accounts, { onDelete: "cascade" }),
      kind: Column.text(),
      reactedAt: timestamptz().named("reacted_at").defaultSql("now()"),
    },
    (target) => [
      Constraint.primaryKey({ name: `${name}_pkey`, columns: [target.nodeId, target.accountId] }),
    ],
  );
  return storeTable(
    table,
    Index.make(`${name}_account`, table, [table.accountId, Index.key(table.reactedAt).desc()]),
  );
};

/**
 * The reaction table: {@link makeReactionTable}'s.
 *
 * @since 0.0.0
 */
export type ReactionTable = ReturnType<typeof makeReactionTable>["table"];

const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      nodeId: Schema.String,
      accountId: Schema.String,
      kind: Schema.String,
      reactedAt: Schema.Date,
    }),
  ),
);
const decodeCounts = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ nodeId: Schema.String, kind: Schema.String, count: Schema.Int })),
);
const decodeKinds = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ kind: Schema.String })),
);

/**
 * Bind the kernel's `ReactionStore` to the reaction table, in the caller's
 * transaction.
 *
 * - `upsert(row)` is one statement: a CTE reads the replaced kind `FOR
 *   UPDATE`, beside `INSERT … ON CONFLICT (node_id, account_id) DO UPDATE
 *   SET kind = EXCLUDED.kind, reacted_at = EXCLUDED.reacted_at`.
 * - `delete` is `DELETE … RETURNING`; `tally(nodeIds)` one `GROUP BY
 *   node_id, kind` read; `byAccount` one page `ORDER BY reacted_at DESC,
 *   node_id`.
 * - `eraseAccount(accountId, limit)` deletes at most `limit` of the
 *   account's rows (by key) and counts them (`PERF-DB-001`).
 *
 * A node id that is no canonical UUID names no node: `upsert` writes
 * nothing and answers none, `delete` answers `false`, and `tally` leaves it
 * out. A limit below one reads and deletes nothing.
 *
 * @since 0.0.0
 */
export const makeReactionStore = <I>(config: {
  readonly table: ReactionTable;
  readonly client: ClientKey<I>;
}): ReactionStore<StoreError, I> => {
  const { table, client } = config;
  const nodeText = sql`${table.nodeId}::text`.as(Schema.String);
  return {
    upsert: (row) =>
      !isNodeId(row.nodeId)
        ? Effect.succeedNone
        : Effect.gen(function* () {
            const db = yield* client;
            const raw = rawOf(db);
            const reactions = raw.table(table);
            const replaced = yield* selectRows(
              raw.sql`WITH replaced AS (
                SELECT ${raw.column(table.kind)} AS kind FROM ${reactions}
                WHERE ${raw.column(table.nodeId)} = ${row.nodeId}::uuid AND ${raw.column(table.accountId)} = ${row.accountId}
                FOR UPDATE
              ),
              written AS (
                INSERT INTO ${reactions} (node_id, account_id, kind, reacted_at)
                VALUES (${row.nodeId}::uuid, ${row.accountId}, ${row.kind}, ${row.reactedAt.toISOString()}::timestamptz)
                ON CONFLICT (node_id, account_id)
                DO UPDATE SET kind = EXCLUDED.kind, reacted_at = EXCLUDED.reacted_at
              )
              SELECT kind FROM replaced`,
              Schema.Struct({ kind: Schema.String }),
            );
            const kinds = yield* Effect.orDie(decodeKinds(replaced));

            return Option.map(Array.head(kinds), ({ kind }) => kind);
          }),
    delete: (nodeId, accountId) =>
      !isNodeId(nodeId)
        ? Effect.succeed(false)
        : Effect.gen(function* () {
            const db = yield* client;
            const gone = yield* db
              .deleteFrom(table)
              .where(and(eq(table.nodeId, nodeId), eq(table.accountId, accountId)))
              .returning({ kind: table.kind });

            return Array.isReadonlyArrayNonEmpty(gone);
          }),
    tally: (nodeIds) => {
      const named = Array.dedupe(Array.filter(nodeIds, isNodeId));
      if (!Array.isReadonlyArrayNonEmpty(named)) {
        return Effect.succeed(HashMap.empty<string, { readonly [kind: string]: number }>());
      }
      return Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* db
          .select({
            nodeId: nodeText,
            kind: table.kind,
            count: sql`count(*)::int`.as(Schema.Int),
          })
          .from(table)
          .where(inArray(table.nodeId, named))
          .groupBy(table.nodeId, table.kind);
        const counts = yield* Effect.orDie(decodeCounts(rows));

        return Array.reduce(
          counts,
          HashMap.empty<string, { readonly [kind: string]: number }>(),
          (acc, { nodeId, kind, count }) =>
            HashMap.set(acc, nodeId, {
              ...Option.getOrElse(HashMap.get(acc, nodeId), () => ({})),
              [kind]: count,
            }),
        );
      });
    },
    byAccount: ({ accountId, limit, offset }) =>
      limit < 1
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* db
              .select({
                nodeId: nodeText,
                accountId: table.accountId,
                kind: table.kind,
                reactedAt: table.reactedAt,
              })
              .from(table)
              .where(eq(table.accountId, accountId))
              .orderBy(desc(table.reactedAt), asc(table.nodeId))
              .limit(Math.trunc(limit))
              .offset(Math.max(0, Math.trunc(offset)));
            const decoded: ReadonlyArray<ReactionRow> = yield* Effect.orDie(decodeRows(rows));

            return decoded;
          }),
    eraseAccount: (accountId, limit) =>
      Effect.flatMap(client, (db) =>
        eraseBatch(db, {
          table,
          key: [table.nodeId, table.accountId],
          where: eq(table.accountId, accountId),
          limit,
        }),
      ),
  };
};
