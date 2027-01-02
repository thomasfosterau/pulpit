/**
 * **Hybrid search** — the parts of the apps' search pipeline
 * that are not SQL: reciprocal rank fusion over ranked branches, a reranker
 * seam, the branch seam a ranked query fills under the leaf's read scope,
 * and the embedding pipeline as seams.
 *
 * The behavioural spec is website's `apps/api/src/operations/search.ts`
 * (full text, trigram, vector and literal-id branches fused with RRF) and
 * gardeneria's `search.ts` and `packages/ai/src/{embeddings,reranker}.ts`,
 * with both apps' `packages/jobs/src/embedding/queue.ts` and
 * `cron/embedding-sweep.ts`.
 *
 * ## What the kernel owns
 *
 * - **Fusion.** {@link fuseRankings} is pure: each branch's rank list
 *   becomes a score `weight / (k + rank)` per hit, summed across branches,
 *   ordered by score and then by id (code point), and capped. A
 *   {@link RerankerSeam} may reorder the fused candidates, never add one.
 * - **Scope on every branch.** A {@link SearchBranch} is a store seam (the
 *   ranked query is the application's SQL) handed the leaf's
 *   {@link searchScopeFilter}, which its SQL must apply, the
 *   live-row rule included, so no branch can rank a row `list` hides
 *   (`SEC-AUTH-ENUM-001`). {@link hybridSearch} hands every branch the same
 *   scope. `./testing`'s `scopeCheckedBranch` wraps a branch and fails
 *   {@link SearchScopeLeak} on a hit outside the scope, so an application's
 *   suite can prove its own branches. The fused hits are still re-read
 *   through `hydrateSearchHits`, so a stale index never leaks a row either.
 * - **Embeddings.** {@link enqueueEmbeddings} queues a document on its first
 *   insert (`onDocumentInsert`, inside the `put`'s transaction), and
 *   {@link embedPending} / {@link sweepEmbeddings} embed the pending
 *   documents in batches (`PERF-DB-001`): one {@link EmbeddingStore} read,
 *   one `getMany`, one {@link Embedder} call and one write per batch. The
 *   model, the document's text and the vector column are the application's.
 *
 * `/ask`-style retrieval stays application code over these reads.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/discovery-and-search.md#search.
 *
 * @copyright Thomas Foster
 * @module pulpit/search
 * @since 0.1.0
 */

import type { AreaModerators, LeafAccess, ReadableRule } from "./Access.ts";
import { always, MAX_PAGE_LIMIT, pageWindow, type ListFilter } from "./Filter.ts";
import type { SubtypeOps } from "./Subtype.ts";
import type { AccessPolicy, FollowerSeam, Viewer } from "./Viewer.ts";
import { SubtypeDeclarationError } from "./internal/declaration-error.ts";
import { listScope, ownHeadsOf, readsEveryHead } from "./internal/read-scope.ts";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { DocumentHash, onDocumentInsert, type DocumentStore } from "./Documents.ts";
import { sweepBatches } from "./internal/embedding-sweep.ts";
import { byCodePoint } from "./internal/list-order.ts";

// ── Fusion ────────────────────────────────────────────────────────────

/**
 * The reciprocal rank fusion constant both apps use: a hit at rank `r`
 * scores `weight / (RRF_K + r)`.
 *
 * @since 0.1.0
 */
export const RRF_K = 60;

/**
 * One hit a branch ranked: the node id. A branch's hits are in rank order,
 * best first.
 *
 * @since 0.1.0
 */
export interface RankedHit {
  readonly id: string;
}

/**
 * One branch's ranked hits, as {@link fuseRankings} reads them.
 *
 * @since 0.1.0
 */
export interface BranchRanking {
  /** The branch's name, as {@link FusedHit.ranks} keys it. */
  readonly name: string;
  /**
   * The branch's weight, `1` when omitted. A weight that is not a finite,
   * non-negative number scores nothing (fails closed).
   */
  readonly weight?: number;
  /** Best first. A repeated id keeps its first, best rank. */
  readonly hits: ReadonlyArray<RankedHit>;
}

/**
 * One fused hit: its id, its summed score and its 1-based rank in each
 * branch that ranked it.
 *
 * @since 0.1.0
 */
export interface FusedHit {
  readonly id: string;
  readonly score: number;
  readonly ranks: { readonly [branch: string]: number };
}

/**
 * {@link fuseRankings}'s options.
 *
 * @since 0.1.0
 */
export interface FusionOptions {
  /** The RRF constant; {@link RRF_K} when omitted or not a finite, positive number. */
  readonly k?: number;
  /** How many fused hits to return, clamped to `[1, MAX_PAGE_LIMIT]`; `MAX_PAGE_LIMIT` when omitted. */
  readonly limit?: number;
  /** How many of each branch's hits count, clamped as `limit` is; `MAX_PAGE_LIMIT` when omitted. */
  readonly perBranch?: number;
}

/** A count clamped to `[1, MAX_PAGE_LIMIT]` (`SEC-INPUT-003`), `MAX_PAGE_LIMIT` when absent or non-finite. */
const bounded = (value: Option.Option<number>): number =>
  pageWindow({ limit: Option.getOrElse(value, () => MAX_PAGE_LIMIT), offset: 0 }).limit;

/** A branch's usable weight: a finite, non-negative number, else 0. */
const weightOf = (branch: BranchRanking): number => {
  const weight = branch.weight ?? 1;
  return Number.isFinite(weight) && weight >= 0 ? weight : 0;
};

/** Higher score first, then id in code-point order: a total order, so fusion is deterministic. */
const fusedOrder: Order.Order<FusedHit> = Order.combine(
  Order.mapInput(Order.flip(Order.Number), (hit: FusedHit) => hit.score),
  Order.mapInput(byCodePoint, (hit: FusedHit) => hit.id),
);

/**
 * Reciprocal rank fusion. Each branch's first `perBranch` distinct hits
 * score `weight / (k + rank)` (rank 1-based); a hit's score is the sum over
 * the branches that ranked it, and its `ranks` record each such rank. The
 * result is ordered by score, then by id in code-point order, and capped at
 * `limit`. Pure and total: a branch named twice keeps both contributions
 * under the later name's rank.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { fuseRankings } from "@thomasfosterau/pulpit/Search";
 *
 * const fused = fuseRankings([
 *   { name: "text", hits: [{ id: "a" }, { id: "b" }] },
 *   { name: "vector", hits: [{ id: "b" }, { id: "c" }] },
 * ]);
 * deepStrictEqual(
 *   fused.map((hit) => hit.id),
 *   ["b", "a", "c"],
 * );
 * deepStrictEqual(fused[0]?.ranks, { text: 2, vector: 1 });
 * ```
 *
 * @since 0.1.0
 */
export const fuseRankings = (
  branches: ReadonlyArray<BranchRanking>,
  options: FusionOptions = {},
): ReadonlyArray<FusedHit> => {
  const optionsK =
    options.k !== undefined && Number.isFinite(options.k) && options.k > 0 ? options.k : RRF_K;
  const perBranch = bounded(Option.fromUndefinedOr(options.perBranch));
  const contributions = Array.flatMap(branches, (branch) => {
    const weight = weightOf(branch);
    return Array.map(
      Array.take(
        Array.dedupeWith(branch.hits, (left, right) => left.id === right.id),
        perBranch,
      ),
      (hit, index) => ({ id: hit.id, branch: branch.name, rank: index + 1, weight }),
    );
  });
  const fused = Array.reduce(contributions, HashMap.empty<string, FusedHit>(), (acc, entry) => {
    const before = Option.getOrElse(HashMap.get(acc, entry.id), () => ({
      id: entry.id,
      score: 0,
      ranks: {},
    }));
    return HashMap.set(acc, entry.id, {
      id: entry.id,
      score: before.score + entry.weight / (optionsK + entry.rank),
      ranks: { ...before.ranks, [entry.branch]: entry.rank },
    });
  });
  return Array.take(
    Array.sort(HashMap.toValues(fused), fusedOrder),
    bounded(Option.fromUndefinedOr(options.limit)),
  );
};

/**
 * The optional reranker an application fills (gardeneria's
 * `packages/ai/src/reranker.ts`): given the query and the fused candidates,
 * their ids in its preferred order. The kernel only lets it reorder:
 * {@link applyReranking} drops an id it returns that was not a candidate, and
 * keeps a candidate it omits after the ones it ranked, in fused order.
 *
 * @since 0.1.0
 */
export interface RerankerSeam<E, R> {
  readonly rerank: (
    query: string,
    candidates: ReadonlyArray<FusedHit>,
  ) => Effect.Effect<ReadonlyArray<string>, E, R>;
}

/**
 * Reorder `candidates` by a reranker's answer: its ids first, in its order
 * (an unknown or repeated id dropped), then every candidate it omitted, in
 * their fused order. Pure: a reranker can reorder, never add or remove a
 * hit.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { applyReranking } from "@thomasfosterau/pulpit/Search";
 *
 * const candidates = [
 *   { id: "a", score: 3, ranks: {} },
 *   { id: "b", score: 2, ranks: {} },
 *   { id: "c", score: 1, ranks: {} },
 * ];
 * deepStrictEqual(
 *   applyReranking(candidates, ["c", "zzz", "a"]).map((hit) => hit.id),
 *   ["c", "a", "b"],
 * );
 * ```
 *
 * @since 0.1.0
 */
export const applyReranking = (
  candidates: ReadonlyArray<FusedHit>,
  order: ReadonlyArray<string>,
): ReadonlyArray<FusedHit> => {
  const byId = HashMap.fromIterable(Array.map(candidates, (hit) => [hit.id, hit] as const));
  const ranked = Array.getSomes(Array.map(Array.dedupe(order), (id) => HashMap.get(byId, id)));
  const named = HashSet.fromIterable(Array.map(ranked, (hit) => hit.id));
  return [...ranked, ...Array.filter(candidates, (hit) => !HashSet.has(named, hit.id))];
};

// ── Branches ──────────────────────────────────────────────────────────

/**
 * What a {@link SearchBranch} is asked: the query, the leaf's read scope and
 * how many hits it may return.
 *
 * @since 0.1.0
 */
export interface BranchRequest {
  readonly query: string;
  /**
   * The leaf's `searchScopeFilter` for the viewer. The branch
   * must apply it in the same query that ranks (rendered as the leaf's
   * `list` renders its filter), so a row outside it is never ranked and its
   * rank never shifts another hit's (`SEC-AUTH-ENUM-001`).
   */
  readonly scope: ListFilter;
  /**
   * On a publish-gated leaf, the heads the viewer reads: the leaf's
   * `searchHeadFor` for the viewer, exactly the `headFor` its
   * `list` hands `LiveView.list`. A branch over a gated leaf
   * ranks, per node, its head when it matches this and its live row
   * otherwise, so a reader's search never scores a head's unpublished text
   * and an owner's finds their own. A branch over an ungated leaf ignores it.
   */
  readonly headFor: ListFilter;
  /** At most this many hits, best first; never more than `MAX_PAGE_LIMIT`. */
  readonly limit: number;
}

/**
 * One ranked query an application supplies: full text, trigram, a vector
 * nearest-neighbour search or a literal-identifier match, over its own
 * search view. A store seam: it applies the scope it is given and no other
 * policy, and fails only with its `E`. See docs/seams.md.
 *
 * @since 0.1.0
 */
export interface SearchBranch<E, R> {
  /** The branch's name, as {@link FusedHit.ranks} keys it. */
  readonly name: string;
  /** Its fusion weight; `1` when omitted (see {@link BranchRanking.weight}). */
  readonly weight?: number;
  /** The hits in scope, best first, at most `request.limit`. */
  readonly search: (request: BranchRequest) => Effect.Effect<ReadonlyArray<RankedHit>, E, R>;
}

/**
 * A branch returned a hit outside the scope it was handed. Raised by
 * `./testing`'s `scopeCheckedBranch`, which an application's suite wraps
 * around its own branches; the kernel's {@link hybridSearch} never checks
 * a production branch's rows itself (it has none to check against).
 *
 * @since 0.1.0
 */
export class SearchScopeLeak extends Schema.TaggedError<
  SearchScopeLeak,
  { readonly brand: unique symbol }
>()("SearchScopeLeak", {
  branch: Schema.String,
  id: Schema.String,
}) {}

/**
 * {@link hybridSearch}'s configuration: the branches, the optional reranker
 * and the fusion options.
 *
 * @since 0.1.0
 */
export interface HybridSearchDefinition<E, R> {
  readonly branches: ReadonlyArray<SearchBranch<E, R>>;
  /** Reorders the fused candidates; omitted, the fused order stands. */
  readonly reranker?: RerankerSeam<E, R>;
  /** The RRF constant ({@link FusionOptions.k}). */
  readonly k?: number;
  /** How many hits each branch is asked for ({@link FusionOptions.perBranch}). */
  readonly perBranch?: number;
}

/**
 * Run every branch under the same scope and `headFor` (both forwarded as
 * given: the caller computes them for the viewer with `searchScopeFilter`
 * and `searchHeadFor`), one after another in the caller's
 * transaction, fuse their rankings ({@link fuseRankings}) and, with a
 * reranker, reorder the fused candidates ({@link applyReranking}). Returns
 * at most `request.limit` hits (clamped to `[1, MAX_PAGE_LIMIT]`), for the
 * caller to re-read through `hydrateSearchHits`. An empty query asks no
 * branch and finds nothing. Fails with a branch's or the reranker's `E`.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import { always, never } from "@thomasfosterau/pulpit/Filter";
 * import { hybridSearch } from "@thomasfosterau/pulpit/Search";
 *
 * const search = hybridSearch({
 *   branches: [
 *     { name: "text", search: () => Effect.succeed([{ id: "a" }, { id: "b" }]) },
 *     { name: "vector", weight: 2, search: () => Effect.succeed([{ id: "b" }]) },
 *   ],
 * });
 * const hits = await Effect.runPromise(
 *   search({ query: "tomato", scope: always, headFor: never, limit: 10 }),
 * );
 * deepStrictEqual(
 *   hits.map((hit) => hit.id),
 *   ["b", "a"],
 * );
 * ```
 *
 * @since 0.1.0
 */
export const hybridSearch =
  <E, R>(definition: HybridSearchDefinition<E, R>) =>
  (request: BranchRequest): Effect.Effect<ReadonlyArray<FusedHit>, E, R> =>
    Effect.gen(function* () {
      if (request.query.trim() === "") return [];
      const perBranch = bounded(Option.fromUndefinedOr(definition.perBranch));
      const rankings = yield* Effect.forEach(
        definition.branches,
        (branch) =>
          Effect.map(
            branch.search({
              query: request.query,
              scope: request.scope,
              headFor: request.headFor,
              limit: perBranch,
            }),
            (hits): BranchRanking =>
              branch.weight === undefined
                ? { name: branch.name, hits }
                : { name: branch.name, weight: branch.weight, hits },
          ),
        { concurrency: 1 },
      );
      const fusion: FusionOptions = { perBranch, limit: MAX_PAGE_LIMIT };
      const fused = fuseRankings(
        rankings,
        definition.k === undefined ? fusion : { ...fusion, k: definition.k },
      );
      const limit = bounded(Option.some(request.limit));
      const reranker = definition.reranker;
      if (reranker === undefined || !Array.isReadonlyArrayNonEmpty(fused)) {
        return Array.take(fused, limit);
      }
      const order = yield* reranker.rerank(request.query, fused);

      return Array.take(applyReranking(fused, order), limit);
    }).pipe(Effect.withSpan("search.hybrid"));

// ── Embeddings ────────────────────────────────────────────────────────

/**
 * The model a vector came from: its exact id (`embed-v4.0`), the provider
 * that served it (the same model through another gateway can differ), its
 * dimensions and, for a model that has one, its input type
 * (`search_document`). Vectors from two models are not comparable, so a
 * vector is stored with its model and only the configured model's vectors
 * are ranked or count as embedded.
 *
 * @since 0.4.0
 */
export const EmbeddingModel = Schema.Struct({
  model: Schema.String,
  provider: Schema.String,
  dimensions: Schema.Int.check(Schema.isGreaterThan(0)),
  inputType: Schema.optionalKey(Schema.String),
});
/**
 * The {@link EmbeddingModel} shape.
 *
 * @since 0.4.0
 */
export type EmbeddingModel = typeof EmbeddingModel.Type;

/**
 * Whether two models' vectors are comparable: the same model, provider,
 * dimensions and input type.
 *
 * @since 0.4.0
 */
export const sameEmbeddingModel = (left: EmbeddingModel, right: EmbeddingModel): boolean =>
  left.model === right.model &&
  left.provider === right.provider &&
  left.dimensions === right.dimensions &&
  left.inputType === right.inputType;

/**
 * The embedding queue and vector table an application supplies (the apps'
 * `embedding` job table and a vector per document, stored with the model
 * that made it). A store seam: no policy, never opens a transaction, fails
 * only with its `E`. See docs/seams.md.
 *
 * @since 0.1.0
 */
export interface EmbeddingStore<E, R> {
  /** Queue a document for embedding (an outbox row the caller's transaction writes); idempotent. */
  readonly enqueue: (hash: DocumentHash) => Effect.Effect<void, E, R>;
  /**
   * Up to `limit` documents with no vector from `model` yet, oldest first:
   * the queued ones and, for the sweep, any stored document whose vector is
   * missing or came from another model (another id, provider, dimensions or
   * input type), so changing the configured model re-embeds every document.
   * One bounded read (`LIMIT $limit`).
   */
  readonly pending: (
    limit: number,
    model: EmbeddingModel,
  ) => Effect.Effect<ReadonlyArray<DocumentHash>, E, R>;
  /**
   * Write each document's vector with its model and the time (replacing an
   * older model's vector) and dequeue it, in one statement.
   */
  readonly write: (
    vectors: ReadonlyArray<{ readonly hash: DocumentHash; readonly vector: ReadonlyArray<number> }>,
    model: EmbeddingModel,
  ) => Effect.Effect<void, E, R>;
  /** Dequeue documents that can no longer be embedded (missing, or with no text). */
  readonly discard: (hashes: ReadonlyArray<DocumentHash>) => Effect.Effect<void, E, R>;
}

/**
 * The embedding model an application supplies: which model it is, and one
 * call for a batch of texts, one vector per text, in order. Each vector has
 * `model.dimensions` components, all finite; `embedPending` checks both
 * before anything is written.
 *
 * @since 0.1.0
 */
export interface Embedder<E, R> {
  /** The model `embed` runs; stored with every vector it makes. */
  readonly model: EmbeddingModel;
  readonly embed: (
    texts: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<ReadonlyArray<number>>, E, R>;
}

/**
 * The embedder answered with a number of vectors other than the number of
 * texts it was given, so no vector can be matched to its document. Nothing
 * of the batch is written.
 *
 * @since 0.1.0
 */
export class EmbeddingMismatch extends Schema.TaggedError<
  EmbeddingMismatch,
  { readonly brand: unique symbol }
>()("EmbeddingMismatch", { expected: Schema.Finite, received: Schema.Finite }) {}

/**
 * The embedder answered with a vector whose length isn't its model's
 * `dimensions`. Nothing of the batch is written.
 *
 * @since 0.4.0
 */
export class EmbeddingDimensionMismatch extends Schema.TaggedError<
  EmbeddingDimensionMismatch,
  { readonly brand: unique symbol }
>()("EmbeddingDimensionMismatch", {
  model: Schema.String,
  expected: Schema.Finite,
  received: Schema.Finite,
}) {}

/**
 * The embedder answered with a vector containing a component that isn't
 * finite. Nothing of the batch is written.
 *
 * @since 0.4.0
 */
export class InvalidEmbedding extends Schema.TaggedError<
  InvalidEmbedding,
  { readonly brand: unique symbol }
>()("InvalidEmbedding", { hash: DocumentHash, reason: Schema.String }) {}

/**
 * Pair each hash with its vector, checking an embedder's answer before
 * anything is written: one vector per hash
 * ({@link EmbeddingMismatch}), each of the model's dimensions
 * ({@link EmbeddingDimensionMismatch}) and finite ({@link InvalidEmbedding}).
 * {@link embedPending} and `./ImageSearch`'s `embedPendingImages` run it.
 *
 * @since 0.7.0
 */
export const matchEmbeddings = Effect.fnUntraced(function* (
  model: EmbeddingModel,
  hashes: ReadonlyArray<DocumentHash>,
  vectors: ReadonlyArray<ReadonlyArray<number>>,
) {
  if (vectors.length !== hashes.length) {
    return yield* new EmbeddingMismatch({ expected: hashes.length, received: vectors.length });
  }
  const wrong = Array.findFirst(vectors, (vector) => vector.length !== model.dimensions);
  if (Option.isSome(wrong)) {
    return yield* new EmbeddingDimensionMismatch({
      model: model.model,
      expected: model.dimensions,
      received: wrong.value.length,
    });
  }
  const matched = Array.zipWith(hashes, vectors, (hash, vector) => ({ hash, vector }));
  const invalid = Array.findFirst(matched, ({ vector }) => !Array.every(vector, Number.isFinite));
  if (Option.isSome(invalid)) {
    return yield* new InvalidEmbedding({
      hash: invalid.value.hash,
      reason: "vector contains a non-finite component",
    });
  }

  return matched;
});

/**
 * The document store with embedding enqueued on a document's first insert:
 * `onDocumentInsert` with `embeddings.enqueue`, so the queue row lands in
 * the `put`'s own transaction and a rolled-back write queues nothing.
 *
 * @since 0.1.0
 */
export const enqueueEmbeddings = <Document, E, R>(
  documents: DocumentStore<Document, E, R>,
  embeddings: Pick<EmbeddingStore<E, R>, "enqueue">,
): DocumentStore<Document, E, R> =>
  onDocumentInsert(documents, ({ hash }) => embeddings.enqueue(hash));

/**
 * What {@link embedPending} and {@link sweepEmbeddings} need: the queue, the
 * documents, the model and the document's text.
 *
 * @since 0.1.0
 */
export interface EmbeddingPipeline<Document, E, R> {
  readonly embeddings: EmbeddingStore<E, R>;
  readonly documents: Pick<DocumentStore<Document, E, R>, "getMany">;
  readonly embedder: Embedder<E, R>;
  /** The text to embed for a document (its plain-text serialisation), or none to skip it. */
  readonly text: (document: Document) => Option.Option<string>;
  /** Documents per batch, clamped to `[1, MAX_PAGE_LIMIT]`. */
  readonly batchSize: number;
}

/**
 * What one batch did: how many documents it embedded and how many it
 * discarded (missing, or with no text).
 *
 * @since 0.1.0
 */
export interface EmbeddingBatch {
  readonly embedded: number;
  readonly discarded: number;
}

/**
 * Embed one batch of pending documents: one `pending` read for the
 * embedder's model, one `getMany`, one embedder call and one `write`
 * (`PERF-DB-001`), each vector stored with its model. A document whose
 * vector came from another model is pending again, so a model change
 * re-embeds the corpus batch by batch. A pending hash whose document is
 * missing, or whose `text` is none, is discarded rather than retried
 * forever. Fails {@link EmbeddingMismatch} when the embedder answers with
 * the wrong number of vectors, {@link EmbeddingDimensionMismatch} when a
 * vector's length isn't the model's dimensions, and {@link InvalidEmbedding}
 * when a component isn't finite, writing nothing in every case; else with
 * the stores' and the embedder's `E`.
 *
 * @since 0.1.0
 */
export const embedPending = <Document, E, R>(
  pipeline: EmbeddingPipeline<Document, E, R>,
): Effect.Effect<
  EmbeddingBatch,
  E | EmbeddingMismatch | EmbeddingDimensionMismatch | InvalidEmbedding,
  R
> =>
  Effect.gen(function* () {
    const model = pipeline.embedder.model;
    const hashes = yield* pipeline.embeddings.pending(
      bounded(Option.some(pipeline.batchSize)),
      model,
    );
    if (!Array.isReadonlyArrayNonEmpty(hashes)) return { embedded: 0, discarded: 0 };
    const found = yield* pipeline.documents.getMany(hashes);
    const textOf = (hash: DocumentHash) => Option.flatMap(HashMap.get(found, hash), pipeline.text);
    const skipped = Array.filter(hashes, (hash) => Option.isNone(textOf(hash)));
    const texts = Array.getSomes(
      Array.map(hashes, (hash) => Option.map(textOf(hash), (text) => ({ hash, text }))),
    );
    if (Array.isReadonlyArrayNonEmpty(skipped)) yield* pipeline.embeddings.discard(skipped);
    if (!Array.isReadonlyArrayNonEmpty(texts)) return { embedded: 0, discarded: skipped.length };
    const vectors = yield* pipeline.embedder.embed(Array.map(texts, ({ text }) => text));
    yield* pipeline.embeddings.write(
      yield* matchEmbeddings(
        model,
        Array.map(texts, ({ hash }) => hash),
        vectors,
      ),
      model,
    );

    return { embedded: texts.length, discarded: skipped.length };
  }).pipe(Effect.withSpan("search.embedPending"));

/**
 * Embed batches until the queue is drained or `maxBatches` (clamped as a
 * page limit) have run: the daily sweep of the unembedded. A batch that
 * embeds and discards nothing ends the sweep. Returns the totals.
 *
 * @since 0.1.0
 */
export const sweepEmbeddings = <Document, E, R>(
  pipeline: EmbeddingPipeline<Document, E, R>,
  maxBatches: number,
): Effect.Effect<
  EmbeddingBatch,
  E | EmbeddingMismatch | EmbeddingDimensionMismatch | InvalidEmbedding,
  R
> =>
  sweepBatches(embedPending(pipeline), maxBatches).pipe(Effect.withSpan("search.sweepEmbeddings"));

// ── The search projection and read scope ──────────────────────────────

/**
 * A searchable field's rank weight, PostgreSQL's `setweight` labels from the
 * strongest (`A`) to the weakest (`D`).
 *
 * @since 0.1.0
 */
export type SearchWeight = "A" | "B" | "C" | "D";

/**
 * One indexed column of a {@link SearchProjection} and its weight.
 *
 * @since 0.1.0
 */
export interface SearchField {
  readonly column: string;
  readonly weight: SearchWeight;
}

/**
 * A leaf's searchable projection: which view columns its search
 * view indexes, at what weight, and the column naming each row's text
 * search configuration (its language), if any. Declared once, beside the
 * leaf's registry entry, so the application's search-view generator and
 * `defineSubtype` (`search`) read the same value. The ranking itself
 * (full text, trigram, vectors, their fusion) is the application's SQL.
 *
 * @since 0.1.0
 */
export interface SearchProjection {
  /** The indexed columns, each once, strongest first by convention. */
  readonly fields: ReadonlyArray<SearchField>;
  /** The view column holding each row's text search configuration, or none for one fixed configuration. */
  readonly languageColumn: Option.Option<string>;
}

/**
 * Declare a {@link SearchProjection}. Throws {@link SubtypeDeclarationError}
 * at import, as a registry violation is, for no field, a column named twice
 * or a weight outside `A`–`D`; `defineSubtype` checks the columns
 * against the view.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { defineSearchProjection } from "@thomasfosterau/pulpit/Search";
 *
 * const posts = defineSearchProjection({
 *   fields: [
 *     { column: "title", weight: "A" },
 *     { column: "excerpt", weight: "B" },
 *   ],
 *   languageColumn: "language",
 * });
 * strictEqual(posts.fields.length, 2);
 * ```
 *
 * @since 0.1.0
 */
export const defineSearchProjection = (declaration: {
  readonly fields: ReadonlyArray<SearchField>;
  readonly languageColumn?: string;
}): SearchProjection => {
  if (!Array.isReadonlyArrayNonEmpty(declaration.fields)) {
    throw new SubtypeDeclarationError({ message: "search declares no field" });
  }
  const repeated = Array.findFirst(declaration.fields, (field, index) =>
    declaration.fields.slice(0, index).some((earlier) => earlier.column === field.column),
  );
  if (Option.isSome(repeated)) {
    throw new SubtypeDeclarationError({
      message: `search names '${repeated.value.column}' twice`,
    });
  }
  const unweighted = Array.findFirst(
    declaration.fields,
    (field) => !Array.contains(["A", "B", "C", "D"], field.weight),
  );
  if (Option.isSome(unweighted)) {
    throw new SubtypeDeclarationError({
      message: `search weighs '${unweighted.value.column}' outside A–D`,
    });
  }
  return {
    fields: declaration.fields,
    languageColumn: Option.fromNullishOr(declaration.languageColumn),
  };
};

/**
 * The read scope a search over one leaf must apply to its hits: exactly the
 * filter `defineSubtype`'s `list` reads under (`list` calls this), the
 * soft-delete arm, the access kind's privacy arm (owned visibility and draft
 * through `ownedListFilter`; the reference privacy arm with its
 * followers, `PUB-009`), the leaf's own `readable` rule when it declares one
 * (pass it, or the search shows rows `list` hides) and the family's own
 * `where`, so a search can never
 * surface a row `list` hides (`SEC-AUTH-ENUM-001`). The application renders
 * it into its search query as the list store renders it into the list's. On
 * a leaf with the live pointer (`SubtypeDefinition.publication`) the
 * search matches over the rows `LiveView`'s `list` reads (the viewer's
 * own at the head, every other node's live row), never every head, so a
 * match never scores text a reader cannot see.
 *
 * @since 0.1.0
 */
export const searchScopeFilter = (
  leaf: {
    readonly access: LeafAccess;
    readonly columns: HashSet.HashSet<string>;
    readonly policy: AccessPolicy;
    readonly followers: FollowerSeam<unknown, unknown>;
    /** The leaf's `SubtypeDefinition.readable`, when it declares one. */
    readonly readable?: ReadableRule;
    /** The leaf's `SubtypeDefinition.areaModerators`; without them, a search leaves out the unapproved rows `list` shows an area's moderator. */
    readonly areaModerators?: Pick<AreaModerators<unknown, unknown>, "filter">;
  },
  viewer: Viewer,
  request: { readonly includeDeleted: boolean; readonly where: ListFilter },
): ListFilter => listScope(leaf, viewer, request);

/**
 * The heads a search over one publish-gated leaf ranks for the viewer
 *: the `headFor` `defineSubtype`'s `list` hands
 * `LiveView`'s `list`, for a search's `BranchRequest.headFor`
 * . Every head (`always`) for a viewer on a head-reading rung
 * (the view-private rung, or a reference leaf's corpus writers), the
 * viewer's own (`eq(ownerColumn, id)`) on an owned leaf, and none
 * (`never`) otherwise, the anonymous reader included. A branch then ranks,
 * per node, the head when it matches and the live row otherwise, so it
 * scores exactly the rows `list` would show. Meaningless on an ungated
 * leaf, whose branches ignore it.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { eq, never } from "@thomasfosterau/pulpit/Filter";
 * import { ownedAccess } from "@thomasfosterau/pulpit/Access";
 * import { searchHeadFor } from "@thomasfosterau/pulpit/Search";
 * import type { AccessPolicy } from "@thomasfosterau/pulpit/Viewer";
 *
 * const policy: AccessPolicy = {
 *   canViewPrivate: (account) => account.role === "admin",
 *   canViewDeleted: () => false,
 *   canModerate: () => false,
 *   canWriteCorpus: () => false,
 * };
 * const leaf = { access: ownedAccess({ draft: true }), policy };
 * deepStrictEqual(searchHeadFor(leaf, Option.none()), never);
 * deepStrictEqual(
 *   searchHeadFor(leaf, Option.some({ id: "u-1", role: "member" })),
 *   eq("ownerId", "u-1"),
 * );
 * ```
 *
 * @since 0.2.0
 */
export const searchHeadFor = (
  leaf: { readonly access: LeafAccess; readonly policy: AccessPolicy },
  viewer: Viewer,
): ListFilter =>
  readsEveryHead(leaf.access, leaf.policy, viewer) ? always : ownHeadsOf(leaf.access, viewer);

/**
 * Hydrate ranked search hits through the leaf's gated `getMany`: one read
 * for every hit, each re-checked against the viewer by the same predicate
 * `get` applies, so a stale or poisoned index (a hit the search scope should
 * have excluded, or one hidden since it was indexed) never leaks a row
 * (`SEC-AUTH-ENUM-001`). The hits keep their rank order, a hidden or
 * missing one is dropped, and a repeated id keeps its first, best rank.
 * Fails with the store's `E`.
 *
 * @since 0.1.0
 */
export const hydrateSearchHits = <Hit extends { readonly id: string }, Resource, E, R>(
  ops: Pick<SubtypeOps<Resource, E, R>, "getMany">,
  hits: ReadonlyArray<Hit>,
): Effect.Effect<ReadonlyArray<{ readonly hit: Hit; readonly resource: Resource }>, E, R> => {
  const ranked = Array.dedupeWith(hits, (left, right) => left.id === right.id);
  return Effect.map(ops.getMany(Array.map(ranked, (hit) => hit.id)), (shown) =>
    Array.flatMap(ranked, (hit) =>
      Option.toArray(Option.map(HashMap.get(shown, hit.id), (resource) => ({ hit, resource }))),
    ),
  );
};
