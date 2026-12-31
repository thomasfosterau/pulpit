/**
 * **Image search**: finding an image by what it shows. A model that places
 * images and text in one space embeds each image once, and a search embeds
 * its words with the same model and ranks the nearest images.
 *
 * It sits beside `./Search`'s text embeddings and changes none of them: it
 * has its own model and its own vectors, keyed by content hash, and joins a
 * search as one more branch ({@link imageSearchBranch}) that `hybridSearch`
 * fuses with the rest. The model, the renditions it is shown and the vector
 * table are the application's.
 *
 * - **Nothing is queued.** The store reads which images still need a vector
 *   from the file versions themselves, so no write path changes and
 *   {@link sweepImageEmbeddings} covers an existing library.
 * - **A vector outlives no image.** {@link withImageEmbeddings} makes a purge
 *   delete an image's vector in the transaction that frees its bytes.
 * - **A vector never makes a hidden item findable** (`SEC-AUTH-ENUM-001`): the
 *   ranking applies the leaf's read scope in the query that ranks, as every
 *   branch does.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/discovery-and-search.md#imagesearch.
 *
 * @copyright Thomas Foster
 * @module pulpit/image-search
 * @since 0.7.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ContentHash } from "./Blobs.ts";
import { pageWindow } from "./Filter.ts";
import { sweepBatches } from "./internal/embedding-sweep.ts";
import type { RenditionImage, RenditionTransform } from "./Media.ts";
import type { PurgeStore } from "./Purge.ts";
import {
  matchEmbeddings,
  type BranchRequest,
  type EmbeddingBatch,
  type EmbeddingDimensionMismatch,
  type EmbeddingMismatch,
  type EmbeddingModel,
  type InvalidEmbedding,
  type RankedHit,
  type SearchBranch,
} from "./Search.ts";

// ── The model ─────────────────────────────────────────────────────────

/**
 * The image and text model an application supplies (CLIP, SigLIP, a
 * multimodal embedding API). One value holds both halves, so images and
 * queries can't be embedded by different models.
 *
 * @since 0.7.0
 */
export interface ImageEmbedder<E, R> {
  /** The model, stored with every image's vector. */
  readonly model: EmbeddingModel;
  /** One vector per image, in order, each of `model.dimensions` finite components. */
  readonly embedImages: (
    images: ReadonlyArray<RenditionImage>,
  ) => Effect.Effect<ReadonlyArray<ReadonlyArray<number>>, E, R>;
  /** The vector of a search's words, in the same space as the images'. */
  readonly embedQuery: (query: string) => Effect.Effect<ReadonlyArray<number>, E, R>;
}

/**
 * The model answered a search with a vector that isn't its own `dimensions`
 * long, or has a component that isn't finite, so nothing can be ranked by it.
 *
 * @since 0.7.0
 */
export class InvalidQueryEmbedding extends Schema.TaggedError<
  InvalidQueryEmbedding,
  { readonly brand: unique symbol }
>()("InvalidQueryEmbedding", { model: Schema.String, reason: Schema.String }) {}

// ── The seams ─────────────────────────────────────────────────────────

/**
 * The image vectors an application stores, one per content hash. A store
 * seam: no policy, never opens a transaction, fails only with its `E`. See
 * docs/seams.md for the contract; `@thomasfosterau/pulpit-pg` has one.
 *
 * @since 0.7.0
 */
export interface ImageEmbeddingStore<E, R> {
  /**
   * Up to `limit` content hashes with neither a vector nor a discard from
   * `model`, ascending: each hash a file version carries with its bytes
   * confirmed (not `bytesPending`), once. A changed model makes every image
   * pending again.
   */
  readonly pending: (
    limit: number,
    model: EmbeddingModel,
  ) => Effect.Effect<ReadonlyArray<ContentHash>, E, R>;
  /**
   * Store each image's vector with its model, replacing an earlier one. A
   * hash no version carries any longer is not written, so a purge that lands
   * while the model runs stays complete.
   */
  readonly write: (
    vectors: ReadonlyArray<{ readonly hash: ContentHash; readonly vector: ReadonlyArray<number> }>,
    model: EmbeddingModel,
  ) => Effect.Effect<void, E, R>;
  /** Record that `model` can't embed these, so they are not pending for it again until erased. */
  readonly discard: (
    hashes: ReadonlyArray<ContentHash>,
    model: EmbeddingModel,
  ) => Effect.Effect<void, E, R>;
  /** Delete all that is stored for these hashes. One still referenced is pending again. */
  readonly erase: (hashes: ReadonlyArray<ContentHash>) => Effect.Effect<void, E, R>;
}

/**
 * What an {@link ImageRanking} is asked: a `BranchRequest` with the query's
 * vector in place of its words.
 *
 * @since 0.7.0
 */
export interface ImageRankingRequest extends Omit<BranchRequest, "query"> {
  readonly vector: ReadonlyArray<number>;
  /** Only this model's vectors are ranked. */
  readonly model: EmbeddingModel;
  /** The least cosine similarity a hit may have. */
  readonly minSimilarity: number;
}

/**
 * The nearest-image query an application supplies: the nodes in scope whose
 * image is most like the vector, by cosine similarity, best first. It applies
 * `scope` and `headFor` in the statement that ranks, exactly as a
 * `SearchBranch` must (`SEC-AUTH-ENUM-001`). See docs/seams.md.
 *
 * @since 0.7.0
 */
export interface ImageRanking<E, R> {
  readonly nearest: (request: ImageRankingRequest) => Effect.Effect<ReadonlyArray<RankedHit>, E, R>;
}

// ── Embedding the library ─────────────────────────────────────────────

/**
 * What {@link embedPendingImages} and {@link sweepImageEmbeddings} need.
 *
 * @since 0.7.0
 */
export interface ImageEmbeddingPipeline<E, R> {
  readonly embeddings: Pick<ImageEmbeddingStore<E, R>, "pending" | "write" | "discard">;
  readonly embedder: Pick<ImageEmbedder<E, R>, "model" | "embedImages">;
  /**
   * What to show the model for a content hash: a small rendition, not the
   * original ({@link renditionImages}). None discards it, for a file that is
   * no image or can't be read as one; a fault worth retrying is a failure.
   */
  readonly image: (hash: ContentHash) => Effect.Effect<Option.Option<RenditionImage>, E, R>;
  /** Images per batch, all in memory at once; clamped to `[1, MAX_PAGE_LIMIT]`. */
  readonly batchSize: number;
}

/** How many images of a batch are rendered at once. */
const RENDER_CONCURRENCY = 4;

/**
 * Embed one batch of images: one `pending` read, a rendition of each, one
 * model call and one `write` (`PERF-DB-001`). An image with no rendition is
 * discarded. The model's answer is checked before anything is written, and
 * fails as `./Search`'s `embedPending` does; else fails with the seams' `E`.
 *
 * @since 0.7.0
 */
export const embedPendingImages = <E, R>(
  pipeline: ImageEmbeddingPipeline<E, R>,
): Effect.Effect<
  EmbeddingBatch,
  E | EmbeddingMismatch | EmbeddingDimensionMismatch | InvalidEmbedding,
  R
> =>
  Effect.gen(function* () {
    const { embeddings, embedder } = pipeline;
    const { model } = embedder;
    const { limit } = pageWindow({ limit: pipeline.batchSize, offset: 0 });
    const hashes = yield* embeddings.pending(limit, model);
    const loaded = yield* Effect.forEach(
      hashes,
      (hash) => Effect.map(pipeline.image(hash), (image) => ({ hash, image })),
      { concurrency: RENDER_CONCURRENCY },
    );
    const skipped = Array.filter(loaded, ({ image }) => Option.isNone(image));
    const images = Array.getSomes(
      Array.map(loaded, ({ hash, image }) => Option.map(image, (value) => ({ hash, value }))),
    );
    if (Array.isReadonlyArrayNonEmpty(skipped)) {
      yield* embeddings.discard(
        Array.map(skipped, ({ hash }) => hash),
        model,
      );
    }
    if (Array.isReadonlyArrayNonEmpty(images)) {
      const vectors = yield* embedder.embedImages(Array.map(images, ({ value }) => value));
      yield* embeddings.write(
        yield* matchEmbeddings(
          model,
          Array.map(images, ({ hash }) => hash),
          vectors,
        ),
        model,
      );
    }

    return { embedded: images.length, discarded: skipped.length };
  }).pipe(Effect.withSpan("imageSearch.embedPending"));

/**
 * Run {@link embedPendingImages} until no image is pending or `maxBatches`
 * (clamped as a page limit) have run, and return the totals. Schedule it:
 * new uploads, a library from before image search and a changed model are all
 * the same work.
 *
 * @since 0.7.0
 */
export const sweepImageEmbeddings = <E, R>(
  pipeline: ImageEmbeddingPipeline<E, R>,
  maxBatches: number,
): ReturnType<typeof embedPendingImages<E, R>> =>
  sweepBatches(embedPendingImages(pipeline), maxBatches).pipe(Effect.withSpan("imageSearch.sweep"));

/**
 * The pipeline's `image` over a `RenditionTransform`: each image as one small
 * rendition, no wider than `width`. Pass the transform the site already
 * serves with, a cached one included.
 *
 * `unusable` names the transform's failures that are about the file, such as
 * one that isn't an image or is too large to decode. Those are discarded;
 * any other failure stops the batch, which the next sweep retries.
 *
 * @since 0.7.0
 */
export const renditionImages =
  <A extends RenditionImage, E, R>(options: {
    readonly transform: RenditionTransform<A, E, R>;
    readonly width: number;
    /** A media type the transform writes and the model reads, such as `image/jpeg`. */
    readonly format: string;
    readonly unusable: (error: E) => boolean;
  }) =>
  (hash: ContentHash): Effect.Effect<Option.Option<RenditionImage>, E, R> =>
    options.transform
      .render({ contentHash: hash, width: options.width, format: options.format })
      .pipe(
        Effect.map(({ rendition }) => Option.some<RenditionImage>(rendition)),
        Effect.catchIf(options.unusable, () => Effect.succeedNone),
      );

// ── Searching ─────────────────────────────────────────────────────────

/**
 * What {@link imageSearchBranch} binds.
 *
 * @since 0.7.0
 */
export interface ImageSearchBranchDefinition<E, R> {
  readonly embedder: Pick<ImageEmbedder<E, R>, "model" | "embedQuery">;
  readonly ranking: ImageRanking<E, R>;
  /**
   * The least cosine similarity that counts as a match, from -1 to 1. Some
   * image is always nearest, so without a floor every search returns images.
   * It depends on the model: measure it on real searches.
   */
  readonly minSimilarity: number;
  /** The branch's name in `FusedHit.ranks`; `"image"` when omitted. */
  readonly name?: string;
  /** Its fusion weight, `1` when omitted. */
  readonly weight?: number;
}

/**
 * The `SearchBranch` that finds images by what they show, for `hybridSearch`
 * to fuse with the text branches: it embeds the query, then ranks the nearest
 * images in scope. Fails {@link InvalidQueryEmbedding} when the model's
 * answer can't be ranked by, else with the seams' `E`.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import { always, never } from "@thomasfosterau/pulpit/Filter";
 * import { embedPendingImages, imageSearchBranch } from "@thomasfosterau/pulpit/ImageSearch";
 * import { hybridSearch } from "@thomasfosterau/pulpit/Search";
 * import {
 *   makeInMemoryImageEmbeddingStore,
 *   makeInMemoryImageRanking,
 * } from "@thomasfosterau/pulpit/testing";
 * import * as Option from "effect/Option";
 *
 * const fern = "a".repeat(64);
 * const beach = "b".repeat(64);
 * const store = makeInMemoryImageEmbeddingStore({ images: () => [fern, beach] });
 * // A stand-in for the model: ferns on one axis, beaches on the other.
 * const embedder = {
 *   model: { model: "toy", provider: "local", dimensions: 2 },
 *   embedImages: (images: ReadonlyArray<{ readonly mediaType: string }>) =>
 *     Effect.succeed(images.map(({ mediaType }) => (mediaType === "image/fern" ? [1, 0] : [0, 1]))),
 *   embedQuery: (query: string) => Effect.succeed(query.includes("fern") ? [1, 0] : [0, 1]),
 * };
 * const search = hybridSearch({
 *   branches: [
 *     imageSearchBranch({
 *       embedder,
 *       ranking: makeInMemoryImageRanking({
 *         store,
 *         rows: () => [
 *           { id: "photo-1", contentHash: beach },
 *           { id: "photo-2", contentHash: fern },
 *         ],
 *         now: new Date(0),
 *       }),
 *       minSimilarity: 0.5,
 *     }),
 *   ],
 * });
 *
 * const program = Effect.gen(function* () {
 *   yield* embedPendingImages({
 *     embeddings: store,
 *     embedder,
 *     image: (hash) =>
 *       Effect.succeed(
 *         Option.some({
 *           bytes: new Uint8Array(),
 *           mediaType: hash === fern ? "image/fern" : "image/beach",
 *         }),
 *       ),
 *     batchSize: 10,
 *   });
 *   return yield* search({ query: "a fern", scope: always, headFor: never, limit: 10 });
 * });
 * deepStrictEqual(
 *   (await Effect.runPromise(program)).map((hit) => hit.id),
 *   ["photo-2"],
 * );
 * ```
 *
 * @since 0.7.0
 */
export const imageSearchBranch = <E, R>(
  definition: ImageSearchBranchDefinition<E, R>,
): SearchBranch<E | InvalidQueryEmbedding, R> => {
  const { embedder, ranking, minSimilarity, weight } = definition;
  const { model } = embedder;
  const search = Effect.fn("imageSearch.search")(function* (request: BranchRequest) {
    const { query, ...rest } = request;
    const vector = yield* embedder.embedQuery(query);
    if (vector.length !== model.dimensions || !Array.every(vector, Number.isFinite)) {
      return yield* new InvalidQueryEmbedding({
        model: model.model,
        reason: `expected ${model.dimensions} finite components`,
      });
    }
    return yield* ranking.nearest({ ...rest, vector, model, minSimilarity });
  });
  const branch = { name: definition.name ?? "image", search };
  return weight === undefined ? branch : { ...branch, weight };
};

// ── Erasure ───────────────────────────────────────────────────────────

/**
 * The purge store with image vectors erased too: in the purge's own
 * transaction, once no version carries a content hash, its vector goes with
 * the bytes. A vector is derived from the picture, so give this store to
 * `./Purge` and `./Erasure` wherever images are embedded.
 *
 * @since 0.7.0
 */
export const withImageEmbeddings = <E, R>(
  store: PurgeStore<E, R>,
  embeddings: Pick<ImageEmbeddingStore<E, R>, "erase">,
): PurgeStore<E, R> => ({
  ...store,
  unreferencedBlobs: (hashes) => Effect.tap(store.unreferencedBlobs(hashes), embeddings.erase),
});
