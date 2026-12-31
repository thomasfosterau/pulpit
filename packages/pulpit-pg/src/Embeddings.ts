/**
 * @copyright Thomas Foster
 *
 * The kernel's `EmbeddingStore` (docs/seams.md → `SearchBranch` and
 * `EmbeddingStore`) on PostgreSQL: the embedding
 * queue and the vectors of one document family (`./Documents`). The
 * vectors live in a table of their own, keyed by the document's hash, so
 * the document table stays as `./Documents` builds it, and each vector is
 * stored with the model that made it. The vector column is pgvector's
 * `vector` with no fixed dimensions, so a model change of dimensions needs
 * no migration and the old model's vectors stay until they are re-embedded;
 * a vector `SearchBranch` ranks only the configured model's rows
 * (`modelMatches`), served by a partial HNSW index per model
 * (`makeModelIndex`). For a database without the extension the column is
 * `double precision[]`. Every call runs in the caller's transaction.
 *
 * @since 0.0.0
 */

import * as Database from "@thomasfosterau/effect-orm/Database";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import * as Expr from "@thomasfosterau/effect-orm/Expr";
import * as Pgvector from "@thomasfosterau/effect-orm-pg/Pgvector";
import { DocumentHash } from "@thomasfosterau/pulpit/Documents";
import type { EmbeddingModel, EmbeddingStore } from "@thomasfosterau/pulpit/Search";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DocumentTable } from "./Documents.ts";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { selectRows } from "./internal/query.ts";
import { rawOf } from "./internal/raw.ts";
import { exprOf, refOf, timestamptz } from "./internal/tree.ts";

/**
 * How a vector is stored: pgvector's `vector`, with no fixed dimensions
 * (declare effect-orm-pg's `Pgvector.extension` in the application's
 * database, and a {@link makeModelIndex} per model searched), or
 * `double precision[]`.
 *
 * @since 0.0.0
 */
export type VectorKind = { readonly kind: "pgvector" } | { readonly kind: "float8" };

/**
 * Build one document family's embedding tables, both keyed by the
 * document's `hash` and referencing the document table (cascading):
 *
 * - `queue` (`${name}_queue`): `hash`, `queued_at` (`DEFAULT now()`) and
 *   `discarded_at` (nullable: a document `discard` gave up on, never handed
 *   out again until it is enqueued anew), indexed on `queued_at`;
 * - `vectors` (`${name}_vector`): `hash`, `embedding` (of `vector`'s kind),
 *   and the model that made it: `model`, `provider`, `dimensions`,
 *   `input_type` (nullable) and `embedded_at`, indexed on
 *   `(model, provider, dimensions)`.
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
 *   vector: { kind: "pgvector" },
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
        ? Column.custom("vector", Schema.String, { dependsOn: [Pgvector.extension] })
        : Column.doublePrecision().array(),
    model: Column.text().named("model"),
    provider: Column.text().named("provider"),
    dimensions: Column.integer().named("dimensions"),
    inputType: Column.text().named("input_type").nullable(),
    embeddedAt: timestamptz().named("embedded_at").defaultSql("now()"),
  });
  return {
    vector: options.vector,
    queue,
    vectors,
    group: Database.group(
      queue,
      vectors,
      Index.make(`${options.name}_queue_queued_at`, queue, [queue.queuedAt]),
      Index.make(`${options.name}_vector_model`, vectors, [
        exprOf(vectors, "model"),
        exprOf(vectors, "provider"),
        exprOf(vectors, "dimensions"),
      ]),
    ),
  };
};

/**
 * One document family's embedding tables: {@link makeEmbeddingTables}'s.
 *
 * @since 0.0.0
 */
export type EmbeddingTables = ReturnType<typeof makeEmbeddingTables>;

/**
 * The condition that a vector row came from `model`: its id, provider,
 * dimensions and input type. A vector `SearchBranch` puts it in its
 * `WHERE`, so one ranking never mixes models and a document whose vector
 * is from an earlier model is left to the other branches until it is
 * re-embedded.
 *
 * @since 0.0.0
 */
export const modelMatches = (tables: Pick<EmbeddingTables, "vectors">, model: EmbeddingModel) =>
  Expr.and(
    Expr.eq(exprOf(tables.vectors, "model"), model.model),
    Expr.eq(exprOf(tables.vectors, "provider"), model.provider),
    Expr.eq(exprOf(tables.vectors, "dimensions"), model.dimensions),
    model.inputType === undefined
      ? Expr.isNull(exprOf(tables.vectors, "inputType"))
      : Expr.eq(exprOf(tables.vectors, "inputType"), model.inputType),
  );

/**
 * A partial HNSW index over one model's vectors, cast to its dimensions
 * (`(embedding::vector(n))`, which pgvector needs to index), for the
 * `distance` the vector branch orders by. Declare one per model the
 * application searches, beside {@link makeEmbeddingTables}'s `group`; the
 * branch orders by the same cast, under {@link modelMatches}.
 *
 * @since 0.0.0
 */
export const makeModelIndex = <const N extends string>(
  name: N,
  tables: EmbeddingTables,
  model: EmbeddingModel,
  distance: Pgvector.Distance,
) =>
  Pgvector.hnsw(
    name,
    tables.vectors,
    Expr.cast(exprOf(tables.vectors, "embedding"), Column.vector({ dimensions: model.dimensions })),
    { distance, where: modelMatches(tables, model) },
  );

const decodeHashes = Schema.decodeUnknownEffect(Schema.Array(DocumentHash));

class InvalidVectorLiteral extends Schema.TaggedError<
  InvalidVectorLiteral,
  { readonly brand: unique symbol }
>()("InvalidVectorLiteral", { message: Schema.String }) {}

/**
 * A vector as its SQL literal's text: `[…]` for pgvector's `vector`,
 * `{…}` for `float8[]`. Every component must be a finite number; a
 * non-finite component is a defect, never a value to coerce.
 *
 * @since 0.0.0
 */
export const vectorLiteral = (kind: VectorKind, values: ReadonlyArray<number>): string => {
  if (Array.some(values, (value) => !Number.isFinite(value))) {
    throw new InvalidVectorLiteral({ message: "vectorLiteral requires finite components" });
  }
  const body = Array.map(values, (value) => String(value)).join(",");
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
 * - `pending(limit, model)` is one read: the queued, undiscarded hashes
 *   oldest first, then, for the sweep, stored documents with no queue row
 *   and no vector from `model` (none, or another model's), by hash; at most
 *   `limit`.
 * - `write(vectors, model)` is one statement: it upserts each vector with
 *   its model and `embedded_at = now()` and deletes its queue row (a CTE).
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
  const valid = (hashes: ReadonlyArray<string>) => Array.dedupe(Array.filter(hashes, isHash));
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
      vectorModel: raw.column(refOf(tables.vectors, "model")),
      vectorProvider: raw.column(refOf(tables.vectors, "provider")),
      vectorDimensions: raw.column(refOf(tables.vectors, "dimensions")),
      vectorInputType: raw.column(refOf(tables.vectors, "inputType")),
      documentHash: raw.column(refOf(documents, "hashId")),
    };
  });

  return {
    enqueue: (hash) =>
      isHash(hash)
        ? Effect.gen(function* () {
            const currentNamesOf = yield* namesOf;
            yield* currentNamesOf.raw.sql`INSERT INTO ${currentNamesOf.queue} (hash)
              SELECT decode(${hash}, 'hex')
              WHERE NOT EXISTS (SELECT 1 FROM ${currentNamesOf.vectors} WHERE ${currentNamesOf.vectorHash} = decode(${hash}, 'hex'))
              ON CONFLICT (hash) DO UPDATE SET queued_at = now(), discarded_at = NULL
              WHERE ${currentNamesOf.discardedAt} IS NOT NULL`;
          })
        : Effect.void,
    pending: (limit, model) =>
      limit < 1
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const currentNamesOf = yield* namesOf;
            const rows = yield* selectRows(
              currentNamesOf.raw.sql`SELECT hash FROM (
                SELECT encode(${currentNamesOf.queueHash}, 'hex') AS hash, 0 AS arm, ${currentNamesOf.queuedAt} AS at
                FROM ${currentNamesOf.queue} WHERE ${currentNamesOf.discardedAt} IS NULL
                UNION ALL
                SELECT encode(${currentNamesOf.documentHash}, 'hex'), 1, NULL
                FROM ${currentNamesOf.documents}
                WHERE NOT EXISTS (
                    SELECT 1 FROM ${currentNamesOf.vectors} WHERE ${currentNamesOf.vectorHash} = ${currentNamesOf.documentHash}
                      AND ${currentNamesOf.vectorModel} = ${model.model}
                      AND ${currentNamesOf.vectorProvider} = ${model.provider}
                      AND ${currentNamesOf.vectorDimensions} = ${model.dimensions}
                      AND ${currentNamesOf.vectorInputType} IS NOT DISTINCT FROM ${model.inputType ?? null}
                  )
                  AND NOT EXISTS (SELECT 1 FROM ${currentNamesOf.queue} WHERE ${currentNamesOf.queueHash} = ${currentNamesOf.documentHash})
              ) pending
              ORDER BY arm, at, hash
              LIMIT ${Math.trunc(limit)}`,
              Schema.Struct({ hash: Schema.String }),
            );
            return yield* Effect.orDie(decodeHashes(Array.map(rows, (row) => row.hash)));
          }),
    write: (written, model) => {
      const rows = Array.filter(written, ({ hash }) => isHash(hash));
      if (!Array.isReadonlyArrayNonEmpty(rows)) return Effect.void;
      return Effect.gen(function* () {
        const currentNamesOf = yield* namesOf;
        const values = currentNamesOf.raw.sql.join(
          ", ",
          false,
        )(
          Array.map(
            rows,
            ({ hash, vector: components }) =>
              currentNamesOf.raw
                .sql`(decode(${hash}, 'hex'), ${vectorLiteral(tables.vector, components)}::${currentNamesOf.raw.sql.literal(cast)}, ${model.model}, ${model.provider}, ${model.dimensions}, ${model.inputType ?? null}::text, now())`,
          ),
        );
        yield* currentNamesOf.raw.sql`WITH written AS (
            INSERT INTO ${currentNamesOf.vectors} (hash, embedding, model, provider, dimensions, input_type, embedded_at)
            VALUES ${values}
            ON CONFLICT (hash) DO UPDATE SET embedding = EXCLUDED.embedding, model = EXCLUDED.model,
              provider = EXCLUDED.provider, dimensions = EXCLUDED.dimensions,
              input_type = EXCLUDED.input_type, embedded_at = EXCLUDED.embedded_at
            RETURNING hash
          )
          DELETE FROM ${currentNamesOf.queue} WHERE ${currentNamesOf.queueHash} IN (SELECT hash FROM written)`;
      });
    },
    discard: (hashes) => {
      const named = valid(hashes);
      if (!Array.isReadonlyArrayNonEmpty(named)) return Effect.void;
      return Effect.gen(function* () {
        const currentNamesOf = yield* namesOf;
        const keys = currentNamesOf.raw.sql.join(
          ", ",
          false,
        )(Array.map(named, (hash) => currentNamesOf.raw.sql`decode(${hash}, 'hex')`));
        yield* currentNamesOf.raw.sql`INSERT INTO ${currentNamesOf.queue} (hash, discarded_at)
            SELECT ${currentNamesOf.documentHash}, now() FROM ${currentNamesOf.documents}
            WHERE ${currentNamesOf.documentHash} IN (${keys})
            ON CONFLICT (hash) DO UPDATE SET discarded_at = now()`;
      });
    },
  };
};
