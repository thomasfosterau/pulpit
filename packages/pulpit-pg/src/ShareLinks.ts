/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#sharelinks.
 *
 * @copyright Thomas Foster
 *
 * The kernel's `ShareLinkStore` (docs/seams.md → `ShareLinkStore`) over one
 * table: a row per link, holding the hash of its token and never the token.
 * The target references the identity row and cascades, so purging a node takes
 * its links with it.
 *
 * @since 0.6.0
 */

import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, asc, desc, eq, sql, type AnyExpr } from "@thomasfosterau/effect-orm/Expr";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import { ShareScope, type ShareLink, type ShareLinkStore } from "@thomasfosterau/pulpit/ShareLinks";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { countOf } from "./internal/count.ts";
import { eraseBatch } from "./internal/erase.ts";
import { storeTable } from "./internal/family.ts";
import { isNodeId } from "./internal/node-id.ts";
import { identityId, timestamptz } from "./internal/tree.ts";

/**
 * Build the share link table (`name`, `share_link` by default): `id`, a unique
 * `token_hash`, `target_type` and `target_id` (referencing the identity row,
 * cascading), `sharer_id` (`text`; referencing `accounts`, cascading, when
 * given), `shows` (CHECKed to the kernel's three scopes), `created_at` and a
 * nullable `expires_at`. The target and the sharer are indexed, newest first.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeShareLinkTable } from "@thomasfosterau/pulpit-pg/ShareLinks";
 *
 * const tree = VersionTree.define({ album: { leaf: { title: Column.text().nullable() } } });
 * const schema = PgSchema.make("content");
 * const { root } = VersionTree.tables(tree, { schema });
 * const { table } = makeShareLinkTable({ schema, identity: root.identity });
 * strictEqual(Table.getName(table), "share_link");
 * ```
 *
 * @since 0.6.0
 */
export const makeShareLinkTable = (options: {
  readonly schema: PgSchema;
  readonly identity: Table.AnyTable;
  readonly accounts?: ColumnRef<string>;
  readonly name?: string;
}) => {
  const name = options.name ?? "share_link";
  const { accounts } = options;
  const sharer = Column.text().named("sharer_id");
  const table = options.schema.table(
    name,
    {
      id: Column.uuid().primaryKey(),
      tokenHash: Column.text().named("token_hash"),
      targetType: Column.text().named("target_type"),
      targetId: Column.uuid()
        .named("target_id")
        .references(identityId(options.identity), { onDelete: "cascade" }),
      sharerId:
        accounts === undefined
          ? sharer
          : sharer.references(() => accounts, { onDelete: "cascade" }),
      shows: Column.text(),
      createdAt: timestamptz().named("created_at"),
      expiresAt: timestamptz().named("expires_at").nullable(),
    },
    (target) => [
      Constraint.unique(`${name}_token`).on(target.tokenHash),
      Constraint.check(
        `${name}_shows`,
        sql`${target.shows} IN ('content', 'metadata', 'originals')`,
      ),
    ],
  );
  return storeTable(
    table,
    Index.make(`${name}_target`, table, [table.targetId, Index.key(table.createdAt).desc()]),
    Index.make(`${name}_sharer`, table, [table.sharerId, Index.key(table.createdAt).desc()]),
  );
};

/**
 * The share link table: {@link makeShareLinkTable}'s.
 *
 * @since 0.6.0
 */
export type ShareLinkTable = ReturnType<typeof makeShareLinkTable>["table"];

const decodeLinks = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      targetType: Schema.String,
      targetId: Schema.String,
      sharerId: Schema.String,
      shows: ShareScope,
      createdAt: Schema.Date,
      expiresAt: Schema.Option(Schema.Date),
    }),
  ),
);

/**
 * Bind the kernel's `ShareLinkStore` to the share link table, in the caller's
 * transaction. `list` is one page `ORDER BY created_at DESC, id` and a count;
 * `eraseAccount` deletes at most `limit` of the account's links, by id
 * (`PERF-DB-001`). A link or node id that is no canonical UUID names none.
 *
 * @since 0.6.0
 */
export const makeShareLinkStore = <I>(config: {
  readonly table: ShareLinkTable;
  readonly client: ClientKey<I>;
}): ShareLinkStore<StoreError, I> => {
  const { table, client } = config;
  const columns = {
    id: sql`${table.id}::text`.as(Schema.String),
    targetType: table.targetType,
    targetId: sql`${table.targetId}::text`.as(Schema.String),
    sharerId: table.sharerId,
    shows: table.shows,
    createdAt: table.createdAt,
    expiresAt: table.expiresAt,
  };

  /** The one link `where` picks. */
  const one = (where: AnyExpr) =>
    Effect.gen(function* () {
      const db = yield* client;
      const rows = yield* db.select(columns).from(table).where(where).limit(1);

      return Array.head(yield* Effect.orDie(decodeLinks(rows)));
    });

  return {
    insert: (link, tokenHash) =>
      Effect.gen(function* () {
        const db = yield* client;
        yield* db.insert(table).values({ ...link, tokenHash });
      }),
    byToken: (tokenHash) => one(eq(table.tokenHash, tokenHash)),
    byId: (id) => (isNodeId(id) ? one(eq(table.id, id)) : Effect.succeedNone),
    list: ({ by, limit, offset }) => {
      if ("targetId" in by && !isNodeId(by.targetId)) {
        return Effect.succeed({ rows: Array.empty<ShareLink>(), total: 0 });
      }
      const where =
        "sharerId" in by
          ? eq(table.sharerId, by.sharerId)
          : and(eq(table.targetType, by.targetType), eq(table.targetId, by.targetId));
      return Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* db
          .select(columns)
          .from(table)
          .where(where)
          .orderBy(desc(table.createdAt), asc(table.id))
          .limit(limit)
          .offset(offset);
        const total = yield* db
          .select({ n: sql`count(*)::int`.as(Schema.Int) })
          .from(table)
          .where(where);

        return { rows: yield* Effect.orDie(decodeLinks(rows)), total: yield* countOf(total) };
      });
    },
    setExpiry: (id, expiresAt) =>
      !isNodeId(id)
        ? Effect.void
        : Effect.gen(function* () {
            const db = yield* client;
            yield* db.update(table).set({ expiresAt }).where(eq(table.id, id));
          }),
    delete: (id) =>
      !isNodeId(id)
        ? Effect.succeed(false)
        : Effect.gen(function* () {
            const db = yield* client;
            const gone = yield* db
              .deleteFrom(table)
              .where(eq(table.id, id))
              .returning({ id: table.id });

            return Array.isReadonlyArrayNonEmpty(gone);
          }),
    eraseAccount: (accountId, limit) =>
      Effect.flatMap(client, (db) =>
        eraseBatch(db, { table, key: [table.id], where: eq(table.sharerId, accountId), limit }),
      ),
  };
};
