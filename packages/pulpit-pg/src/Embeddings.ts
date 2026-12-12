/**
 * @copyright Thomas Foster
 *
 * The kernel's `EmbeddingStore` (docs/seams.md → `SearchBranch` and
 * `EmbeddingStore`) on PostgreSQL: the embedding
 * queue and the vectors of one document family (`./Documents`). The
 * vectors live in a table of their own, keyed by the document's hash, so
 * the document table stays as `./Documents` builds it. The vector column is
 * pgvector's `vector(n)` (what a vector `SearchBranch` ranks with `<=>`) or,
 * for a database without the extension, `double precision[]`. Every call
 * runs in the caller's transaction.
 *
 * @since 0.0.0
 */

import * as Database from "@thomasfosterau/effect-orm/Database";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import { DocumentHash } from "@thomasfosterau/pulpit/Documents";
import type { EmbeddingStore } from "@thomasfosterau/pulpit/Search";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DocumentTable } from "./Documents.ts";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { selectRows } from "./internal/query.ts";
import { rawOf } from "./internal/raw.ts";
import { refOf, timestamptz } from "./internal/tree.ts";

/**
 * How a vector is stored: pgvector's `vector(dimensions)` (declare
 * effect-orm-pg's `Pgvector.extension` in the application's database), or
 * `double precision[]`.
 *
 * @since 0.0.0
 */
export type VectorKind =
  | { readonly kind: "pgvector"; readonly dimensions: number }
  | { readonly kind: "float8" };

/**
 * Build one document family's embedding tables, both keyed by the
 * document's `hash` and referencing the document table (cascading):
 *
 * - `queue` (`${name}_queue`): `hash`, `queued_at` (`DEFAULT now()`) and
 *   `discarded_at` (nullable: a document `discard` gave up on, never handed
 *   out again until it is enqueued anew), indexed on `queued_at`;
 * - `vectors` (`${name}_vector`): `hash` and `embedding`, of `vector`'s kind.
 *
 * Declare `group` in the application's `Database.make`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makeDocumentTable } from "@thomasfosterau/pulpit-pg/Documents";
 * import { makeEmbeddingTables } from "@thomasfosterau/pulpit-pg/Embeddings";
 *
 * const schema = PgSchema.make("core");
 * const documents = makeDocumentTable({ schema, name: "block_documents" });
 * const embeddings = makeEmbeddingTables({
 *   schema,
 *   name: "block_embedding",
 *   documents: documents.table,
 *   vector: { kind: "pgvector", dimensions: 1536 },
 * });
 * strictEqual(Table.getName(embeddings.queue), "block_embedding_queue");
 * ```
 *
 * @since 0.0.0
 */
export const makeEmbeddingTables = (options: {
  readonly schema: PgSchema;
  readonly name: string;
  readonly documents: DocumentTable;
  readonly vector: VectorKind;
}) => {
  const hash = () =>
    Column.bytea()
      .named("hash")
      .primaryKey()
      .references(() => refOf<Uint8Array>(options.documents, "hashId"), { onDelete: "cascade" });
  const queue = options.schema.table(`${options.name}_queue`, {
    hashId: hash(),
    queuedAt: timestamptz().named("queued_at").defaultSql("now()"),
    discardedAt: timestamptz().named("discarded_at").nullable(),
  });
  const vectors: Table.AnyTable = options.schema.table(`${options.name}_vector`, {
    hashId: hash(),
    embedding:
      options.vector.kind === "pgvector"
        ? Column.vector({ dimensions: options.vector.dimensions })
        : Column.doublePrecision().array(),
  });
  return {
    vector: options.vector,
    queue,
    vectors,
    group: Database.group(
      queue,
      vectors,
      Index.make(`${options.name}_queue_queued_at`, queue, [queue.queuedAt]),
    ),
  };
};

/**
 * One document family's embedding tables: {@link makeEmbeddingTables}'s.
 *
 * @since 0.0.0
 */
export type EmbeddingTables = ReturnType<typeof makeEmbeddingTables>;

const decodeHashes = Schema.decodeUnknownEffect(Schema.Array(DocumentHash));

/**
 * A vector as its SQL literal's text: `[…]` for pgvector's `vector`,
 * `{…}` for `float8[]`. Every component is a finite number, so the
 * literal holds nothing but digits, signs, points and exponents.
 *
 * @since 0.0.0
 */
export const vectorLiteral = (kind: VectorKind, values: ReadonlyArray<number>): string => {
  const body = Arr.map(values, (value) => (Number.isFinite(value) ? String(value) : "0")).join(",");
  return kind.kind === "pgvector" ? `[${body}]` : `{${body}}`;
};

/**
 * Bind the kernel's `EmbeddingStore` to one family's embedding tables, in
 * the caller's transaction; `documents` is the family's document
 * table.
 *
 * - `enqueue(hash)` inserts the queue row unless the document already has a
 *   vector, and requeues a discarded one (`ON CONFLICT (hash) DO UPDATE …
 *   WHERE discarded_at IS NOT NULL`): idempotent.
 * - `pending(limit)` is one read: the queued, undiscarded hashes oldest
 *   first, then, for the sweep, stored documents with no vector and no queue
 *   row, by hash; at most `limit`.
 * - `write(vectors)` is one statement: it upserts each vector and deletes its
 *   queue row (a CTE).
 * - `discard(hashes)` marks each queue row discarded (inserting one for a
 *   swept document), so `pending` never hands it out again.
 *
 * A string that is no `DocumentHash` names no document.
 *
 * @since 0.0.0
 */
export const makeEmbeddingStore = <I>(config: {
  readonly tables: EmbeddingTables;
  readonly documents: DocumentTable;
  readonly client: ClientKey<I>;
}): EmbeddingStore<StoreError, I> => {
  const { tables, documents, client } = config;
  const isHash = Schema.is(DocumentHash);
  const valid = (hashes: ReadonlyArray<string>) => Arr.dedupe(Arr.filter(hashes, isHash));
  const cast = tables.vector.kind === "pgvector" ? "vector" : "float8[]";

  /** The statements' names, over a client. */
  const namesOf = Effect.map(client, (db) => {
    const raw = rawOf(db);
    return {
      raw,
      queue: raw.table(tables.queue),
      vectors: raw.table(tables.vectors),
      documents: raw.table(documents),
      queueHash: raw.column(refOf(tables.queue, "hashId")),
      queuedAt: raw.column(refOf(tables.queue, "queuedAt")),
      discardedAt: raw.column(refOf(tables.queue, "discardedAt")),
      vectorHash: raw.column(refOf(tables.vectors, "hashId")),
      documentHash: raw.column(refOf(documents, "hashId")),
    };
  });

  return {
    enqueue: (hash) =>
      isHash(hash)
        ? Effect.gen(function* () {
            const n = yield* namesOf;
            yield* n.raw.sql`INSERT INTO ${n.queue} (hash)
              SELECT decode(${hash}, 'hex')
              WHERE NOT EXISTS (SELECT 1 FROM ${n.vectors} WHERE ${n.vectorHash} = decode(${hash}, 'hex'))
              ON CONFLICT (hash) DO UPDATE SET queued_at = now(), discarded_at = NULL
              WHERE ${n.discardedAt} IS NOT NULL`;
          })
        : Effect.void,
    pending: (limit) =>
      limit < 1
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const n = yield* namesOf;
            const rows = yield* selectRows(
              n.raw.sql`SELECT hash FROM (
                SELECT encode(${n.queueHash}, 'hex') AS hash, 0 AS arm, ${n.queuedAt} AS at
                FROM ${n.queue} WHERE ${n.discardedAt} IS NULL
                UNION ALL
                SELECT encode(${n.documentHash}, 'hex'), 1, NULL
                FROM ${n.documents}
                WHERE NOT EXISTS (SELECT 1 FROM ${n.vectors} WHERE ${n.vectorHash} = ${n.documentHash})
                  AND NOT EXISTS (SELECT 1 FROM ${n.queue} WHERE ${n.queueHash} = ${n.documentHash})
              ) pending
              ORDER BY arm, at, hash
              LIMIT ${Math.trunc(limit)}`,
              Schema.Struct({ hash: Schema.String }),
            );
            return yield* Effect.orDie(decodeHashes(Arr.map(rows, (row) => row.hash)));
          }),
    write: (written) => {
      const rows = Arr.filter(written, ({ hash }) => isHash(hash));
      if (!Arr.isReadonlyArrayNonEmpty(rows)) return Effect.void;
      return Effect.gen(function* () {
        const n = yield* namesOf;
        const values = n.raw.sql.join(
          ", ",
          false,
        )(
          Arr.map(
            rows,
            ({ hash, vector: components }) =>
              n.raw
                .sql`(decode(${hash}, 'hex'), ${vectorLiteral(tables.vector, components)}::${n.raw.sql.literal(cast)})`,
          ),
        );
        yield* n.raw.sql`WITH written AS (
            INSERT INTO ${n.vectors} (hash, embedding) VALUES ${values}
            ON CONFLICT (hash) DO UPDATE SET embedding = EXCLUDED.embedding
            RETURNING hash
          )
          DELETE FROM ${n.queue} WHERE ${n.queueHash} IN (SELECT hash FROM written)`;
      });
    },
    discard: (hashes) => {
      const named = valid(hashes);
      if (!Arr.isReadonlyArrayNonEmpty(named)) return Effect.void;
      return Effect.gen(function* () {
        const n = yield* namesOf;
        const keys = n.raw.sql.join(
          ", ",
          false,
        )(Arr.map(named, (hash) => n.raw.sql`decode(${hash}, 'hex')`));
        yield* n.raw.sql`INSERT INTO ${n.queue} (hash, discarded_at)
            SELECT ${n.documentHash}, now() FROM ${n.documents}
            WHERE ${n.documentHash} IN (${keys})
            ON CONFLICT (hash) DO UPDATE SET discarded_at = now()`;
      });
    },
  };
};
