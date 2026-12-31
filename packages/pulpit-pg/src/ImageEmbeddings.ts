/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#imageembeddings.
 *
 * @copyright Thomas Foster
 *
 * The kernel's `ImageEmbeddingStore` and `ImageRanking` (docs/seams.md) on
 * PostgreSQL: one table of image vectors, keyed by content hash. Which images
 * need a vector is read from the file version tables, so there is no queue.
 * Every call runs in the caller's transaction.
 *
 * @since 0.7.0
 */

import * as Database from "@thomasfosterau/effect-orm/Database";
import { and, eq, isNotNull, scalar, sql } from "@thomasfosterau/effect-orm/Expr";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import * as Pgvector from "@thomasfosterau/effect-orm-pg/Pgvector";
import { ContentHash } from "@thomasfosterau/pulpit/Blobs";
import type { ImageEmbeddingStore, ImageRanking } from "@thomasfosterau/pulpit/ImageSearch";
import type { EmbeddingModel, SearchBranch } from "@thomasfosterau/pulpit/Search";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { modelMatches, vectorLiteral, type VectorKind } from "./Embeddings.ts";
import { loose, unboundClient, type ClientKey, type StoreError } from "./internal/client.ts";
import { selectRows } from "./internal/query.ts";
import { rawOf } from "./internal/raw.ts";
import { exprOf, refOf, timestamptz } from "./internal/tree.ts";
import type { SearchRank } from "./Search.ts";

/**
 * Build the image vector table `name`: `hash` (the content hash, the primary
 * key), `embedding` (of `vector`'s kind; `NULL` for an image the model could
 * not embed), the model that answered (`model`, `provider`, `dimensions`,
 * `input_type`) and `embedded_at`. It references no other table, since a
 * content hash is no table's key: erase through the kernel's
 * `withImageEmbeddings`.
 *
 * Declare `group` in the application's `Database.make`, with
 * `Pgvector.extension` for the `pgvector` kind.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makeImageEmbeddingTable } from "@thomasfosterau/pulpit-pg/ImageEmbeddings";
 *
 * const images = makeImageEmbeddingTable({
 *   schema: PgSchema.make("core"),
 *   name: "image_embedding",
 *   vector: { kind: "pgvector" },
 * });
 * strictEqual(Table.getName(images.vectors), "image_embedding");
 * ```
 *
 * @since 0.7.0
 */
export const makeImageEmbeddingTable = (options: {
  readonly schema: PgSchema;
  readonly name: string;
  readonly vector: VectorKind;
}) => {
  const vectors: Table.AnyTable = options.schema.table(options.name, {
    hashId: Column.bytea().named("hash").primaryKey(),
    embedding:
      options.vector.kind === "pgvector"
        ? Column.custom("vector", Schema.String, { dependsOn: [Pgvector.extension] }).nullable()
        : Column.doublePrecision().array().nullable(),
    model: Column.text(),
    provider: Column.text(),
    dimensions: Column.integer(),
    inputType: Column.text().named("input_type").nullable(),
    embeddedAt: timestamptz().named("embedded_at").defaultSql("now()"),
  });
  return { vector: options.vector, vectors, group: Database.group(vectors) };
};

/**
 * The image vector table: {@link makeImageEmbeddingTable}'s.
 *
 * @since 0.7.0
 */
export type ImageEmbeddingTable = ReturnType<typeof makeImageEmbeddingTable>;

/**
 * Where a file leaf's versions record their images: the version table and its
 * columns for the kernel's `contentHash`, `bytesPending` and `mediaKind`, all
 * of that one table. With `mediaKind`, only the versions it calls `image` are
 * embedded; without, every file is offered and the pipeline discards the ones
 * that are no image.
 *
 * @since 0.7.0
 */
export interface ImageColumns {
  readonly table: Table.AnyTable;
  readonly contentHash: Table.AnyColumn;
  readonly bytesPending: Table.AnyColumn;
  readonly mediaKind?: Table.AnyColumn;
}

/** What makes a text a content hash: anything else is never decoded, so it can't fail the statement. */
const HASH_PATTERN = "^[0-9a-f]{64}$";

const isContentHash = Schema.is(ContentHash);
const byHash = Order.mapInput(Order.String, (entry: { readonly hash: ContentHash }) => entry.hash);
const HashRow = Schema.Struct({ hash: ContentHash });

/**
 * Bind the kernel's `ImageEmbeddingStore` to the image vector table, in the
 * caller's transaction. `images` is every file version table whose images are
 * searched, the same columns `makePurgeStore`'s `blobs` names.
 *
 * - `pending(limit, model)` is one read of the confirmed images' hashes with
 *   no row from `model`, each once, ascending.
 * - `write` and `discard` upsert one row per hash some version still carries,
 *   holding that version `FOR KEY SHARE`: a purge running at the same time
 *   either finds the row to erase or leaves no version to write for.
 * - `erase(hashes)` deletes the rows.
 *
 * @since 0.7.0
 */
export const makeImageEmbeddingStore = <I>(config: {
  readonly table: ImageEmbeddingTable;
  readonly images: Array.NonEmptyReadonlyArray<ImageColumns>;
  readonly client: ClientKey<I>;
}): ImageEmbeddingStore<StoreError, I> => {
  const { client, images } = config;
  const { vectors, vector: kind } = config.table;
  const cast = kind.kind === "pgvector" ? "vector" : "float8[]";

  /** Upsert `model`'s answer for each hash still referenced: its vector, or none. */
  const put = (
    entries: ReadonlyArray<{
      readonly hash: ContentHash;
      readonly vector: Option.Option<ReadonlyArray<number>>;
    }>,
    model: EmbeddingModel,
  ) => {
    // One lock order for every writer: two sweeps over the same images can't deadlock.
    const rows = Array.sort(
      Array.filter(entries, ({ hash }) => isContentHash(hash)),
      byHash,
    );
    if (!Array.isReadonlyArrayNonEmpty(rows)) return Effect.void;
    return Effect.gen(function* () {
      const raw = rawOf(yield* client);
      const listed = raw.sql.join(", ", false);
      const hashes = listed(Array.map(rows, ({ hash }) => raw.sql`${hash}`));
      const held = Array.map(images, ({ table, contentHash }, index) => ({
        name: raw.sql(`held_${index}`),
        rows: raw.sql`SELECT ${raw.column(contentHash)} AS hash FROM ${raw.table(table)}
            WHERE ${raw.column(contentHash)} IN (${hashes}) FOR KEY SHARE`,
      }));
      const values = listed(
        Array.map(
          rows,
          ({ hash, vector }) =>
            raw.sql`(${hash}, ${Option.getOrNull(
              Option.map(vector, (components) => vectorLiteral(kind, components)),
            )}::text)`,
        ),
      );
      yield* raw.sql`WITH ${listed(
        Array.map(held, ({ name, rows: locked }) => raw.sql`${name} AS (${locked})`),
      )}
        INSERT INTO ${raw.table(vectors)}
          (hash, embedding, model, provider, dimensions, input_type, embedded_at)
        SELECT decode(answered.hash, 'hex'), answered.embedding::${raw.sql.literal(cast)},
          ${model.model}, ${model.provider}, ${model.dimensions}, ${model.inputType ?? null}::text, now()
        FROM (VALUES ${values}) AS answered(hash, embedding)
        WHERE ${raw.sql.join(
          " OR ",
          true,
        )(Array.map(held, ({ name }) => raw.sql`answered.hash IN (SELECT hash FROM ${name})`))}
        ORDER BY answered.hash
        ON CONFLICT (hash) DO UPDATE SET embedding = EXCLUDED.embedding, model = EXCLUDED.model,
          provider = EXCLUDED.provider, dimensions = EXCLUDED.dimensions,
          input_type = EXCLUDED.input_type, embedded_at = EXCLUDED.embedded_at`;
    });
  };

  return {
    pending: (limit, model) =>
      limit < 1
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const raw = rawOf(yield* client);
            const confirmed = raw.sql.join(
              " UNION ALL ",
              false,
            )(
              Array.map(images, ({ table, contentHash, bytesPending, mediaKind }) => {
                const kindMatches =
                  mediaKind === undefined
                    ? raw.sql.literal("")
                    : raw.sql` AND ${raw.column(mediaKind)} = 'image'`;
                return raw.sql`SELECT ${raw.column(contentHash)} AS hash FROM ${raw.table(table)}
                  WHERE ${raw.column(bytesPending)} = false${kindMatches}`;
              }),
            );
            const rows = yield* selectRows(
              raw.sql`SELECT image.hash FROM (${confirmed}) AS image
                WHERE image.hash ~ ${HASH_PATTERN} AND NOT EXISTS (
                  SELECT 1 FROM ${raw.table(vectors)} AS stored
                  WHERE stored.hash = CASE WHEN image.hash ~ ${HASH_PATTERN} THEN decode(image.hash, 'hex') END
                    AND stored.model = ${model.model} AND stored.provider = ${model.provider}
                    AND stored.dimensions = ${model.dimensions}
                    AND stored.input_type IS NOT DISTINCT FROM ${model.inputType ?? null}
                )
                GROUP BY image.hash ORDER BY image.hash COLLATE "C" LIMIT ${Math.trunc(limit)}`,
              HashRow,
            );

            return Array.map(rows, ({ hash }) => hash);
          }),
    write: (written, model) =>
      put(
        Array.map(written, ({ hash, vector }) => ({ hash, vector: Option.some(vector) })),
        model,
      ),
    discard: (hashes, model) =>
      put(
        Array.map(hashes, (hash) => ({ hash, vector: Option.none() })),
        model,
      ),
    erase: (hashes) => {
      const named = Array.dedupe(Array.filter(hashes, isContentHash));
      if (!Array.isReadonlyArrayNonEmpty(named)) return Effect.void;
      return Effect.gen(function* () {
        const raw = rawOf(yield* client);
        const keys = raw.sql.join(
          ", ",
          false,
        )(Array.map(named, (hash) => raw.sql`decode(${hash}, 'hex')`));
        yield* raw.sql`DELETE FROM ${raw.table(vectors)} WHERE ${raw.column(refOf(vectors, "hashId"))} IN (${keys})`;
      });
    },
  };
};

/** The cosine similarity of a stored vector and `query`, `NULL` when either has no direction. */
const similarityTo = (
  { vector, vectors }: ImageEmbeddingTable,
  query: ReadonlyArray<number>,
  dimensions: number,
): Expr<unknown, string> => {
  const stored = exprOf(vectors, "embedding");
  const literal = vectorLiteral(vector, query);
  if (vector.kind === "pgvector") {
    const type = sql.raw(`vector(${dimensions})`);
    // pgvector answers NaN for a zero vector, which PostgreSQL orders above every number.
    return sql`1 - NULLIF(${stored}::${type} <=> ${literal}::${type}, 'NaN')`;
  }
  return sql`(SELECT sum(a * b) / NULLIF(sqrt(sum(a * a) * sum(b * b)), 0)
    FROM unnest(${stored}, ${literal}::float8[]) AS pair(a, b))`;
};

/**
 * Bind the kernel's `ImageRanking`. `branch` makes the leaf's `SearchBranch`
 * from a rank, so the scope, the owner and the live rows are read as they are
 * for every other branch: `makeSearchBranch` for a leaf or branch view, or
 * `makePublications`' `searchBranch` for a publish-gated leaf.
 *
 * Each row in scope is scored by its image's vector, looked up by content
 * hash (`column` names the view's, `contentHash` when omitted; a view without
 * it ranks nothing). The ranking is exact: it reads the vector of every image
 * in scope and uses no approximate index.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Client, Database } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import {
 *   makeImageEmbeddingTable,
 *   makeImageRanking,
 * } from "@thomasfosterau/pulpit-pg/ImageEmbeddings";
 * import { makeNodeOwnerTable } from "@thomasfosterau/pulpit-pg/LeafStore";
 * import { makeSearchBranch } from "@thomasfosterau/pulpit-pg/Search";
 *
 * const schema = PgSchema.make("content");
 * const tree = VersionTree.define({
 *   photo: { leaf: { contentHash: Column.text(), bytesPending: Column.boolean() } },
 * });
 * const tables = VersionTree.tables(tree, { schema });
 * const views = VersionTree.views(tree, tables, { schema });
 * const owners = makeNodeOwnerTable({ schema, identity: tables.root.identity });
 * const table = makeImageEmbeddingTable({
 *   schema,
 *   name: "image_embedding",
 *   vector: { kind: "float8" },
 * });
 * const app = Database.make("app", schema, VersionTree.group(tables, views), owners, table.group);
 * class Db extends Client.Service<Db>()("app/Db", [app]) {}
 *
 * const ranking = makeImageRanking({
 *   table,
 *   branch: (rank) =>
 *     makeSearchBranch({
 *       view: views.leaves.photo,
 *       owners: owners.table,
 *       name: "image",
 *       rank,
 *       client: Db,
 *     }),
 * });
 * strictEqual(typeof ranking.nearest, "function");
 * ```
 *
 * @since 0.7.0
 */
export const makeImageRanking = <E, I>(config: {
  readonly table: ImageEmbeddingTable;
  readonly branch: (rank: SearchRank) => SearchBranch<E, I>;
  readonly column?: string;
}): ImageRanking<E, I> => {
  const { table, branch, column = "contentHash" } = config;
  const { vectors } = table;
  return {
    nearest: ({ vector, model, minSimilarity, ...request }) => {
      const rank: SearchRank = (columns) =>
        Option.map(Record.get(columns, column), (contentHash) => {
          const key = sql`CASE WHEN ${contentHash} ~ ${HASH_PATTERN} THEN decode(${contentHash}, 'hex') END`;
          const score = scalar(
            loose(unboundClient)
              .select({ similarity: similarityTo(table, vector, model.dimensions) })
              .from(vectors)
              .where(
                and(
                  eq(exprOf(vectors, "hashId"), key),
                  isNotNull(exprOf(vectors, "embedding")),
                  modelMatches({ vectors }, model),
                ),
              ),
          );
          return { matches: sql`${score} >= ${minSimilarity}::float8`, score };
        });
      return branch(rank).search({ ...request, query: "" });
    },
  };
};
