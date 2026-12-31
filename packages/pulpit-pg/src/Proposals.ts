/**
 * @copyright Thomas Foster
 *
 * The kernel's `ProposalStore` (docs/seams.md → `ProposalStore`)
 * on PostgreSQL: one proposal table of suggested edits against
 * a tree's nodes. Reads join the identity table for the target's leaf type
 * and the owner table for its owner, and read the target's head version as
 * a correlated scalar subquery on the root version table (one indexed
 * lookup per row). `lock` takes the row alone `FOR UPDATE`, so two
 * decisions on one proposal serialise, and every write runs in the
 * caller's transaction.
 *
 * @since 0.0.0
 */

import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, caseWhen, desc, eq, ne, nullable, or, sql } from "@thomasfosterau/effect-orm/Expr";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import { columnOf } from "@thomasfosterau/effect-orm-domain/VersionTree";
import {
  ProposalStatus,
  type ProposalListing,
  type ProposalRow,
  type ProposalStore,
} from "@thomasfosterau/pulpit/Proposals";
import type { Page } from "@thomasfosterau/pulpit/Filter";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { renderWhere, type FilterColumns } from "./Filter.ts";
import { loose, type ClientKey, type StoreError } from "./internal/client.ts";
import { storeTable } from "./internal/family.ts";
import { isNodeId } from "./internal/node-id.ts";
import type { NodeOwnerTable } from "./internal/owners.ts";
import { eraseOrRewrite } from "./internal/erase.ts";
import { mintUuid } from "./internal/query.ts";
import { equal, pageTotal } from "./internal/rows.ts";
import { identityId, refOf, timestamptz } from "./internal/tree.ts";

/**
 * The tree's root tables a proposal table references: the identity table
 * (its `id` and the leaf `type`) and the root version table (its `id` and
 * `version`), as `VersionTree.tables` builds them (`tables.root`).
 *
 * @since 0.0.0
 */
export interface ProposalRoot {
  readonly identity: Table.AnyTable;
  readonly version: Table.AnyTable;
}

/**
 * Build the proposal table (`name`, `proposal` by default) over a tree's
 * root tables: `target_node_id` references the identity row and
 * `(target_node_id, applied_version)` the root version an accepted proposal
 * produced, both cascading, so purging a node takes its proposals with it.
 * `state` is CHECKed to the kernel's four statuses, `submitted_at` defaults
 * to `now()`, and `author_id`, `target_node_id` and the pending rows are
 * indexed.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeProposalTable } from "@thomasfosterau/pulpit-pg/Proposals";
 *
 * const tree = VersionTree.define({ post: { leaf: { title: Column.text().nullable() } } });
 * const schema = PgSchema.make("core");
 * const tables = VersionTree.tables(tree, { schema });
 * const proposals = makeProposalTable({ schema, root: tables.root });
 * strictEqual(Table.getName(proposals.table), "proposal");
 * ```
 *
 * @since 0.0.0
 */
export const makeProposalTable = (options: {
  readonly schema: PgSchema;
  readonly root: ProposalRoot;
  readonly name?: string;
}) => {
  const name = options.name ?? "proposal";
  const table = options.schema.table(
    name,
    {
      id: Column.uuid().primaryKey(),
      targetId: Column.uuid()
        .named("target_node_id")
        .references(identityId(options.root.identity), { onDelete: "cascade" }),
      authorId: Column.text().named("author_id"),
      patch: Column.jsonb(Schema.Json),
      locales: Column.jsonb(Schema.Json).nullable(),
      rationale: Column.text().nullable(),
      baseVersion: Column.bigint().named("base_version"),
      status: Column.text().named("state"),
      submittedAt: timestamptz().named("submitted_at").defaultSql("now()"),
      decidedAt: timestamptz().named("decided_at").nullable(),
      decidedBy: Column.text().named("decided_by").nullable(),
      decisionNote: Column.text().named("decision_note").nullable(),
      appliedVersion: Column.bigint().named("applied_version").nullable(),
    },
    (target) => [
      Constraint.check(
        `${name}_state`,
        sql`${target.status} IN ('pending', 'accepted', 'rejected', 'withdrawn')`,
      ),
      Constraint.foreignKey({
        name: `${name}_applied_version_fk`,
        columns: [target.targetId, target.appliedVersion],
        foreignColumns: [
          refOf<string>(options.root.version, "id"),
          refOf<bigint>(options.root.version, "version"),
        ],
        onDelete: "cascade",
      }),
    ],
  );
  return storeTable(
    table,
    Index.make(`${name}_author`, table, [table.authorId]),
    Index.make(`${name}_target`, table, [table.targetId]),
    Index.make(`${name}_pending`, table, [table.targetId], {
      where: eq(table.status, "pending"),
    }),
  );
};

/**
 * The proposal table: {@link makeProposalTable}'s.
 *
 * @since 0.0.0
 */
export type ProposalTable = ReturnType<typeof makeProposalTable>["table"];

/** A stored row as a read selects it: a nullable column an `Option`. */
const StoredRow = Schema.Struct({
  id: Schema.String,
  targetId: Schema.String,
  targetType: Schema.String,
  authorId: Schema.String,
  patch: Schema.Json,
  locales: Schema.Option(Schema.Json),
  rationale: Schema.Option(Schema.String),
  baseVersion: Schema.BigInt,
  status: ProposalStatus,
  submittedAt: Schema.Date,
  decidedAt: Schema.Option(Schema.Date),
  decidedBy: Schema.Option(Schema.String),
  decisionNote: Schema.Option(Schema.String),
  appliedVersion: Schema.Option(Schema.BigInt),
});
const decodeStored = Schema.decodeUnknownEffect(StoredRow);
const decodeHead = Schema.decodeUnknownEffect(Schema.Option(Schema.BigInt));

/** A stored row as the kernel's `ProposalRow`; a row outside the contract is a defect. */
const toRow = (row: typeof StoredRow.Type): ProposalRow => ({
  id: row.id,
  targetId: row.targetId,
  targetType: row.targetType,
  authorId: row.authorId,
  patch: row.patch,
  locales: row.locales,
  rationale: row.rationale,
  baseVersion: row.baseVersion,
  status: row.status,
  submittedAt: row.submittedAt,
  decidedAt: row.decidedAt,
  decidedBy: row.decidedBy,
  decisionNote: row.decisionNote,
  appliedVersion: row.appliedVersion,
});

/** The kernel's `ProposalRow` as the table stores it: its target's type is the identity row's. */
const toStored = (row: ProposalRow) => ({
  id: row.id,
  targetId: row.targetId,
  authorId: row.authorId,
  patch: row.patch,
  locales: row.locales,
  rationale: row.rationale,
  baseVersion: row.baseVersion,
  status: row.status,
  submittedAt: row.submittedAt,
  decidedAt: row.decidedAt,
  decidedBy: row.decidedBy,
  decisionNote: row.decisionNote,
  appliedVersion: row.appliedVersion,
});

const listingOf = ({ targetVersion, ...stored }: { readonly targetVersion: unknown }) =>
  Effect.zipWith(
    Effect.orDie(decodeStored(stored)),
    Effect.orDie(decodeHead(targetVersion)),
    (row, head): ProposalListing => ({
      row: toRow(row),
      targetVersion: head,
    }),
  );

/**
 * Bind the kernel's `ProposalStore` to the proposal table, in the caller's
 * transaction. `root` is the tree's root tables (`tables.root`),
 * `owners` the owner table the leaf stores stamp.
 *
 * - `mintId` is `gen_random_uuid()`; `insert` writes the row as given.
 * - `get(id)` is the row joined to the identity table for its
 *   `targetType`, with the target's head version as
 *   `(SELECT MAX(version) … WHERE id = target_node_id)`.
 * - `lock(id)` is the row `FOR UPDATE OF` the proposal alone.
 * - `close(id, decision)` updates the row only while it is `pending`.
 * - `list` renders `where` over `authorId`, `targetId`, `targetType`,
 *   `status` and `targetOwnerId` (the owner table, LEFT JOINed: `NULL` for
 *   none), newest first (`submitted_at DESC, id DESC`), with the unpaged
 *   total off `count(*) OVER ()` by default, or one extra row and `more`
 *   with `total: false`.
 * - `eraseAuthor` locks at most `limit` of the rows the account wrote or
 *   decided (`ORDER BY id … FOR UPDATE`), then deletes its non-`accepted`
 *   ones and rewrites `author_id` / `decided_by` to `replacement` on the
 *   rest, and answers how many rows changed.
 *
 * An id that is no canonical UUID names no proposal.
 *
 * @since 0.0.0
 */
export const makeProposalStore = <I>(config: {
  readonly table: ProposalTable;
  readonly root: ProposalRoot;
  readonly owners: NodeOwnerTable;
  readonly client: ClientKey<I>;
}): ProposalStore<StoreError, I> => {
  const { table, root, owners, client } = config;
  const identity = root.identity;
  const identityKey = columnOf(identity, "id");
  const identityType = columnOf(identity, "type");
  const versionId = columnOf(root.version, "id");
  const versionNumber = columnOf(root.version, "version");

  const fields = {
    id: sql`${table.id}::text`.as(Schema.String),
    targetId: sql`${table.targetId}::text`.as(Schema.String),
    targetType: identityType,
    authorId: table.authorId,
    patch: table.patch,
    locales: table.locales,
    rationale: table.rationale,
    baseVersion: table.baseVersion,
    status: table.status,
    submittedAt: table.submittedAt,
    decidedAt: table.decidedAt,
    decidedBy: table.decidedBy,
    decisionNote: table.decisionNote,
    appliedVersion: table.appliedVersion,
  };
  /** The columns `list`'s filter reads. */
  const filterColumns: FilterColumns = {
    authorId: table.authorId,
    targetId: table.targetId,
    targetType: identityType,
    status: table.status,
    targetOwnerId: owners.ownerId,
  };

  /** The rows with the target's type and, when asked, its head version, as text: one indexed lookup per row. */
  const selectWithHead = <E extends FilterColumns>(extra: E) =>
    Effect.map(client, (db) => {
      const head = loose(db)
        .select({ version: sql`MAX(${versionNumber})`.as(nullable(Schema.BigInt)) })
        .from(root.version)
        .where(equal(versionId, table.targetId));
      return loose(db)
        .select({
          ...fields,
          targetVersion: sql`(${head})::text`.as(nullable(Schema.BigIntFromString)),
          ...extra,
        })
        .from(table)
        .innerJoin(identity, equal(identityKey, table.targetId));
    });

  return {
    mintId: Effect.flatMap(client, mintUuid),
    insert: (row) =>
      Effect.flatMap(client, (db) => Effect.asVoid(db.insert(table).values(toStored(row)))),
    get: (id) =>
      isNodeId(id)
        ? Effect.gen(function* () {
            const rows = yield* (yield* selectWithHead({})).where(eq(table.id, id)).limit(1);
            return yield* Effect.transposeOption(Option.map(Array.head(rows), listingOf));
          })
        : Effect.succeedNone,
    lock: (id) =>
      isNodeId(id)
        ? Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* loose(db)
              .select(fields)
              .from(table)
              .innerJoin(identity, equal(identityKey, table.targetId))
              .where(eq(table.id, id))
              .limit(1)
              .for("update", { of: [table] });
            return yield* Effect.transposeOption(
              Option.map(Array.head(rows), (row) =>
                Effect.map(Effect.orDie(decodeStored(row)), toRow),
              ),
            );
          })
        : Effect.succeedNone,
    close: (id, decision) =>
      isNodeId(id)
        ? Effect.gen(function* () {
            const db = yield* client;
            yield* db
              .update(table)
              .set({
                status: decision.status,
                decidedAt: decision.decidedAt,
                decidedBy: decision.decidedBy,
                decisionNote: decision.decisionNote,
                appliedVersion: decision.appliedVersion,
              })
              .where(and(eq(table.id, id), eq(table.status, "pending")));
          })
        : Effect.void,
    eraseAuthor: ({ accountId, replacement, limit }) =>
      // A row the account wrote that is not accepted goes; on every other
      // one it wrote or decided, its id becomes `replacement`.
      Effect.flatMap(client, (db) =>
        eraseOrRewrite(db, {
          table,
          id: table.id,
          touches: or(eq(table.authorId, accountId), eq(table.decidedBy, accountId)),
          doomed: and(eq(table.authorId, accountId), ne(table.status, "accepted")),
          rewrite: {
            authorId: caseWhen(eq(table.authorId, accountId), replacement).else(table.authorId),
            decidedBy: caseWhen(eq(table.decidedBy, accountId), replacement).else(table.decidedBy),
          },
          limit,
        }),
      ),
    list: ({ where, limit, offset, total }) =>
      Effect.gen(function* () {
        const take = Math.max(0, limit);
        const skip = Math.max(0, offset);
        if (total === false) {
          const rows = yield* (yield* selectWithHead({}))
            .leftJoin(owners, equal(owners.nodeId, table.targetId))
            .where(renderWhere(where, filterColumns))
            .orderBy(desc(table.submittedAt), desc(table.id))
            .limit(take + 1)
            .offset(skip);
          const listings = yield* Effect.forEach(rows.slice(0, take), listingOf, {
            concurrency: 1,
          });
          return { rows: listings, more: rows.length > take } satisfies Page<ProposalListing>;
        }
        const rows = yield* (yield* selectWithHead({ pageTotal }))
          .leftJoin(owners, equal(owners.nodeId, table.targetId))
          .where(renderWhere(where, filterColumns))
          .orderBy(desc(table.submittedAt), desc(table.id))
          .limit(take)
          .offset(skip);
        const listings = yield* Effect.forEach(
          rows,
          ({ pageTotal: _total, ...row }) => listingOf(row),
          { concurrency: 1 },
        );

        return {
          rows: listings,
          total: Option.getOrElse(
            Option.map(Array.head(rows), (row) => row.pageTotal),
            () => 0,
          ),
        } satisfies Page<ProposalListing>;
      }),
  };
};
