/**
 * @copyright Thomas Foster
 *
 * The kernel's erasure seams on PostgreSQL: the `PurgeStore`
 * `./Purge`'s `definePurge` runs (docs/seams.md → `PurgeStore`), over the
 * version tables whose columns carry document and content hashes, the
 * document tables and the rows the other seams keep for a node; and the
 * `AccountErasureStore` `./Erasure`'s `defineAccountErasure` runs
 * (docs/seams.md → `AccountErasureStore`), over the owner table and the
 * tree's root version table, which it only reads. Erasure is the only path
 * that deletes a version row, a document or bytes (`VERSION-CHAIN-001/002`,
 * `DOC-001`): the version rows themselves go through the leaf's
 * `VersionChain.purge`, and nothing else may call this module's deletes.
 * Every call runs in the caller's transaction.
 *
 * @since 0.0.0
 */

import { and, asc, eq, sql } from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import { columnOf, VersionTreeError } from "@thomasfosterau/effect-orm-domain/VersionTree";
import { ContentHash } from "@thomasfosterau/pulpit/Blobs";
import { DocumentHash } from "@thomasfosterau/pulpit/Documents";
import type { AccountErasureStore } from "@thomasfosterau/pulpit/Erasure";
import type { ErasedReferences, PurgeStore } from "@thomasfosterau/pulpit/Purge";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { DocumentTable } from "./Documents.ts";
import { loose, type ClientKey, type StoreError } from "./internal/client.ts";
import { isNodeId } from "./internal/node-id.ts";
import type { NodeOwnerTable } from "./internal/owners.ts";
import { selectRows } from "./internal/query.ts";
import { rawOf, type RawFragment } from "./internal/raw.ts";
import { equal } from "./internal/rows.ts";

/**
 * One `text` column of a version table that may carry a hash (a
 * `DocumentHash` or a `ContentHash`, as hex), with its table and the
 * table's node-id column.
 *
 * @since 0.0.0
 */
export interface HashColumn {
  readonly table: Table.AnyTable;
  readonly id: Table.AnyColumn;
  readonly column: Table.AnyColumn;
}

/**
 * The documents a purge may delete: the document tables, and every version
 * column that may reference one. Both are non-empty, so a store can never
 * hold a document table without a column whose references keep its
 * documents (the guard would be empty, and a referenced document deleted).
 *
 * @since 0.0.0
 */
export interface DocumentReferences {
  readonly tables: Array.NonEmptyReadonlyArray<DocumentTable>;
  readonly references: Array.NonEmptyReadonlyArray<HashColumn>;
}

/**
 * One table of rows another seam keeps for a node, by its node-id column:
 * what `eraseNode` deletes beside what the identity row's cascade takes.
 *
 * @since 0.0.0
 */
export interface NodeDependent {
  readonly table: Table.AnyTable;
  readonly id: Table.AnyColumn;
}

const HashRow = Schema.Struct({ hash: Schema.String });

/** `NOT EXISTS` a row of any of `references` holding `hash`: never empty, so it never reads as `TRUE`. */
const unreferenced = (
  raw: ReturnType<typeof rawOf>,
  references: Array.NonEmptyReadonlyArray<HashColumn>,
  hash: RawFragment,
): RawFragment =>
  raw.sql.join(
    " AND ",
    false,
  )(
    Array.map(
      references,
      ({ table, column }) =>
        raw.sql`NOT EXISTS (SELECT 1 FROM ${raw.table(table)} WHERE ${raw.column(column)} = ${hash})`,
    ),
  );

/** Refuse, at module load, a list the types require to be non-empty but a cast emptied. */
const nonEmpty = <A>(list: ReadonlyArray<A>, what: string): Array.NonEmptyReadonlyArray<A> => {
  if (Array.isReadonlyArrayNonEmpty(list)) return list;
  throw new VersionTreeError({
    message: `makePurgeStore: ${what} is empty. A purge must never delete what it cannot prove unreferenced; declare at least one, or omit the option.`,
  });
};

/**
 * Bind the kernel's `PurgeStore`, in the caller's transaction:
 *
 * - `documents` is the document tables an unreferenced hash is deleted
 *   from, with every version column that may reference one
 *   ({@link DocumentReferences}, both non-empty);
 * - `blobs` is every version column that may carry a `ContentHash`;
 * - `dependents` is every table of rows the other seams keep for a node
 *   that the identity row's `ON DELETE CASCADE` does not take (the stores
 *   here all cascade, so it is the application's own tables).
 *
 * It fails closed. The types require a document table to come with a
 * reference column, and the constructor throws effect-orm-domain's
 * `VersionTreeError` at module load when a cast empties either list (or
 * `blobs`). Omitting `documents` deletes no document, and omitting `blobs`
 * reports no blob unreferenced, since neither can be proven.
 *
 * `eraseNode(id)` reads the hashes the node's version rows carry, each once,
 * then deletes its `dependents` rows; the version rows and the identity row
 * are the leaf's `VersionChain.purge`'s, which `definePurge` calls next.
 * `deleteUnreferencedDocuments` is one `DELETE … WHERE hash IN (…) AND NOT
 * EXISTS (…) RETURNING` per document table, and `unreferencedBlobs` one read
 * over the candidates. An id that is no canonical UUID, or a string that is
 * no hash, names nothing.
 *
 * @since 0.0.0
 */
export const makePurgeStore = <I>(config: {
  readonly documents?: DocumentReferences;
  readonly blobs?: Array.NonEmptyReadonlyArray<HashColumn>;
  readonly dependents?: ReadonlyArray<NodeDependent>;
  readonly client: ClientKey<I>;
}): PurgeStore<StoreError, I> => {
  const { client } = config;
  const documentConfig = Option.map(Option.fromNullishOr(config.documents), (declared) => ({
    tables: nonEmpty(declared.tables, "documents.tables"),
    references: nonEmpty(declared.references, "documents.references"),
  }));
  const blobConfig = Option.map(Option.fromNullishOr(config.blobs), (declared) =>
    nonEmpty(declared, "blobs"),
  );
  const documentColumns: ReadonlyArray<HashColumn> = Option.match(documentConfig, {
    onNone: () => [],
    onSome: ({ references }) => references,
  });
  const blobColumns: ReadonlyArray<HashColumn> = Option.getOrElse(blobConfig, () => []);
  const dependents = config.dependents ?? [];
  const isDocumentHash = Schema.is(DocumentHash);
  const isContentHash = Schema.is(ContentHash);

  /** The distinct values `columns` hold across the node's rows. */
  const carried = (
    raw: ReturnType<typeof rawOf>,
    id: string,
    columns: ReadonlyArray<HashColumn>,
  ) => {
    const arms = Array.map(
      columns,
      ({ table, id: nodeId, column }) =>
        raw.sql`SELECT ${raw.column(column)}::text AS hash FROM ${raw.table(table)} WHERE ${raw.column(nodeId)} = ${id}::uuid AND ${raw.column(column)} IS NOT NULL`,
    );
    if (!Array.isReadonlyArrayNonEmpty(arms)) return Effect.succeed<ReadonlyArray<string>>([]);
    return Effect.gen(function* () {
      const rows = yield* selectRows(
        raw.sql`SELECT DISTINCT hash FROM (${raw.sql.join(" UNION ALL ", false)(arms)}) carried ORDER BY hash`,
        HashRow,
      );

      return Array.map(rows, ({ hash }) => hash);
    });
  };

  return {
    eraseNode: (id) =>
      !isNodeId(id)
        ? Effect.succeed<ErasedReferences>({ documents: [], blobs: [] })
        : Effect.gen(function* () {
            const db = yield* client;
            const raw = rawOf(db);
            const documents = Array.filter(
              yield* carried(raw, id, documentColumns),
              isDocumentHash,
            );
            const blobs = Array.filter(yield* carried(raw, id, blobColumns), isContentHash);
            yield* Effect.forEach(
              dependents,
              (dependent) =>
                raw.sql`DELETE FROM ${raw.table(dependent.table)} WHERE ${raw.column(dependent.id)} = ${id}::uuid`,
              { concurrency: 1, discard: true },
            );

            return { documents, blobs };
          }),
    deleteUnreferencedDocuments: (hashes) => {
      const named = Array.dedupe(Array.filter(hashes, isDocumentHash));
      if (!Array.isReadonlyArrayNonEmpty(named) || Option.isNone(documentConfig)) {
        return Effect.succeed([]);
      }
      const { tables, references } = documentConfig.value;
      return Effect.gen(function* () {
        const db = yield* client;
        const raw = rawOf(db);
        const deleted = yield* Effect.forEach(
          tables,
          (table) => {
            const hashId = raw.column(columnOf(table, "hashId"));
            return selectRows(
              raw.sql`DELETE FROM ${raw.table(table)}
                  WHERE ${hashId} IN (${raw.sql.join(
                    ", ",
                    false,
                  )(Array.map(named, (hash) => raw.sql`decode(${hash}, 'hex')`))})
                  AND ${unreferenced(raw, references, raw.sql`encode(${hashId}, 'hex')`)}
                  RETURNING encode(${hashId}, 'hex') AS hash`,
              HashRow,
            );
          },
          { concurrency: 1 },
        );

        return Array.filter(
          Array.dedupe(Array.map(Array.flatten(deleted), ({ hash }) => hash)),
          isDocumentHash,
        );
      });
    },
    unreferencedBlobs: (hashes) => {
      const named = Array.dedupe(Array.filter(hashes, isContentHash));
      if (!Array.isReadonlyArrayNonEmpty(named) || Option.isNone(blobConfig)) {
        return Effect.succeed([]);
      }
      const references = blobConfig.value;
      return Effect.gen(function* () {
        const db = yield* client;
        const raw = rawOf(db);
        const candidates = raw.sql.join(
          ", ",
          false,
        )(Array.map(named, (value) => raw.sql`(${value}::text)`));
        const rows = yield* selectRows(
          raw.sql`SELECT candidate.hash FROM (VALUES ${candidates}) AS candidate(hash)
            WHERE ${unreferenced(raw, references, raw.sql`candidate.hash`)}
            ORDER BY candidate.hash`,
          HashRow,
        );

        return Array.filter(
          Array.map(rows, ({ hash }) => hash),
          isContentHash,
        );
      });
    },
  };
};

/**
 * The root tables {@link makeAccountErasureStore} reads: `tables.root`, its
 * version table's `id`, `version`, `action` and `actor` columns, and
 * `proposedBy` when the tree declares it (`versionColumns: { proposedBy }`),
 * as `VersionTree.tables` builds them.
 *
 * @since 0.0.0
 */
export interface ErasureRoot {
  readonly identity: Table.AnyTable;
  readonly version: Table.AnyTable;
}

const ids = (rows: ReadonlyArray<unknown>) =>
  Effect.map(Effect.orDie(decodeIds(rows)), (decoded) => Array.map(decoded, ({ id }) => id));

/**
 * Bind the kernel's `AccountErasureStore` to the tree's root tables and the
 * owner table, in the caller's transaction. It writes no version
 * row: every redaction goes through the family's `VersionChain`.
 *
 * - `ownedNodes` is `SELECT node_id … JOIN identity … WHERE owner_id = $1
 *   AND type = $2 ORDER BY node_id LIMIT $3`.
 * - `setOwner` upserts the owner row (`ON CONFLICT (node_id) DO UPDATE`), or
 *   deletes it for none.
 * - `unredactedNodes` is one grouped read over the root version table,
 *   restricted to the leaf's nodes whose head is no tombstone: `GROUP BY id
 *   HAVING MAX(version) FILTER (WHERE actor = $1 OR proposed_by = $1) >
 *   COALESCE(MAX(version) FILTER (WHERE actor IS NOT DISTINCT FROM
 *   $redactedAs AND proposed_by IS NULL), -1) ORDER BY id LIMIT $limit`
 *   (without a `proposedBy` column, the actor arms alone).
 *
 * A limit below one reads nothing; an id that is no canonical UUID names no
 * node.
 *
 * @since 0.0.0
 */
export const makeAccountErasureStore = <I>(config: {
  readonly root: ErasureRoot;
  readonly owners: NodeOwnerTable;
  readonly client: ClientKey<I>;
}): AccountErasureStore<StoreError, I> => {
  const { root, owners, client } = config;
  const { identity, version } = root;
  const identityId = columnOf(identity, "id");
  const identityType = columnOf(identity, "type");
  const proposedBy = Option.map(Record.get(Table.getColumns(version), "proposedBy"), () =>
    columnOf(version, "proposedBy"),
  );

  return {
    ownedNodes: ({ accountId, type, limit }) =>
      limit < 1
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* loose(db)
              .select({ id: sql`${owners.nodeId}::text`.as(Schema.String) })
              .from(owners)
              .innerJoin(identity, equal(identityId, owners.nodeId))
              .where(
                and(
                  eq(owners.ownerId, accountId),
                  equal(identityType, sql`${type}`.as(Schema.String)),
                ),
              )
              .orderBy(asc(owners.nodeId))
              .limit(Math.trunc(limit));
            return yield* ids(rows);
          }),
    setOwner: ({ id, ownerId }) =>
      !isNodeId(id)
        ? Effect.void
        : Effect.gen(function* () {
            const db = yield* client;
            yield* Option.match(ownerId, {
              onNone: () => Effect.asVoid(db.deleteFrom(owners).where(eq(owners.nodeId, id))),
              onSome: (owner) =>
                Effect.asVoid(
                  db
                    .insert(owners)
                    .values({ nodeId: id, ownerId: owner })
                    .onConflictDoUpdate({ target: owners.nodeId, set: { ownerId: owner } }),
                ),
            });
          }),
    unredactedNodes: ({ accountId, type, redactedAs, limit }) =>
      limit < 1
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const db = yield* client;
            const raw = rawOf(db);
            const marker = Option.getOrNull(redactedAs);
            const versions = raw.table(version);
            const versionId = raw.column(columnOf(version, "id"));
            const versionNumber = raw.column(columnOf(version, "version"));
            const actor = raw.column(columnOf(version, "actor"));
            const named = Option.match(proposedBy, {
              onNone: () => raw.sql`${actor} = ${accountId}`,
              onSome: (column) =>
                raw.sql`(${actor} = ${accountId} OR ${raw.column(column)} = ${accountId})`,
            });
            const redacting = Option.match(proposedBy, {
              onNone: () => raw.sql`${actor} IS NOT DISTINCT FROM ${marker}::text`,
              onSome: (column) =>
                raw.sql`${actor} IS NOT DISTINCT FROM ${marker}::text AND ${raw.column(column)} IS NULL`,
            });
            const rows = yield* selectRows(
              raw.sql`SELECT ${versionId}::text AS id
                FROM ${versions}
                JOIN ${raw.table(identity)} ON ${raw.column(identityId)} = ${versionId}
                WHERE ${raw.column(identityType)} = ${type}
                  AND NOT EXISTS (
                    SELECT 1 FROM ${versions} AS head_row
                    WHERE head_row.id = ${versionId}
                      AND head_row.action = 'delete'
                      AND head_row.version = (SELECT MAX(latest.version) FROM ${versions} AS latest WHERE latest.id = ${versionId})
                  )
                GROUP BY ${versionId}
                HAVING MAX(${versionNumber}) FILTER (WHERE ${named})
                  > COALESCE(MAX(${versionNumber}) FILTER (WHERE ${redacting}), -1)
                ORDER BY ${versionId}
                LIMIT ${Math.trunc(limit)}`,
              Schema.Struct({ id: Schema.String }),
            );
            return yield* ids(rows);
          }),
  };
};

const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })));
