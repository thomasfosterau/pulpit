/**
 * Image search over the in-memory seams: a photo with no alt text is found by
 * describing it, a hidden one never is, and its result fuses with the text
 * branch's. The pipeline discards what it can't show the model, writes
 * nothing it can't trust, and re-embeds for a new model; a purge takes the
 * vector with the bytes.
 */

import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { describe, expect } from "vite-plus/test";
import type { ContentHash } from "../src/Blobs.ts";
import { always, eq, never } from "../src/Filter.ts";
import {
  embedPendingImages,
  imageSearchBranch,
  renditionImages,
  sweepImageEmbeddings,
  withImageEmbeddings,
  type ImageEmbeddingPipeline,
} from "../src/ImageSearch.ts";
import type { RenditionImage } from "../src/Media.ts";
import { hybridSearch } from "../src/Search.ts";
import {
  makeInMemoryImageEmbeddingStore,
  makeInMemoryImageRanking,
  makeInMemoryPurgeStore,
  makeInMemorySearchBranch,
  makeInMemoryVersionChain,
  scopeCheckedBranch,
} from "../src/testing.ts";

const hash = (character: string): ContentHash => character.repeat(64);
const fern = hash("a");
const beach = hash("b");
const secretFern = hash("c");
const broken = hash("d");
const NOW = DateTime.toDate(DateTime.makeUnsafe(0));

/** What each photo shows, which no field of its row says. */
const shows = HashMap.make([fern, "fern"], [beach, "beach"], [secretFern, "fern"]);
const rows = [
  { id: "photo-beach", contentHash: beach, visibility: "public", title: "IMG_1" },
  { id: "photo-fern", contentHash: fern, visibility: "public", title: "IMG_2" },
  { id: "photo-secret", contentHash: secretFern, visibility: "private", title: "IMG_3" },
  { id: "post", contentHash: null, visibility: "public", title: "Growing a fern" },
];

const model = { model: "toy", provider: "local", dimensions: 2 };
const decoder = new TextDecoder();
/** The toy model's space: ferns on one axis, everything else on the other. */
const place = (words: string) => (words.includes("fern") ? [1, 0] : [0, 1]);

const setup = (images: ReadonlyArray<ContentHash> = [fern, beach, secretFern, broken]) => {
  const store = makeInMemoryImageEmbeddingStore({ images: () => images });
  const batches: Array<number> = [];
  const embedder = {
    model,
    embedImages: (shown: ReadonlyArray<RenditionImage>) =>
      Effect.sync(() => {
        batches.push(shown.length);
        return Array.map(shown, ({ bytes }) => place(decoder.decode(bytes)));
      }),
    embedQuery: (query: string) => Effect.succeed(place(query)),
  };
  const pipeline: ImageEmbeddingPipeline<never, never> = {
    embeddings: store,
    embedder,
    image: (contentHash) =>
      Effect.succeed(
        Option.map(HashMap.get(shows, contentHash), (subject) => ({
          bytes: new TextEncoder().encode(subject),
          mediaType: "image/jpeg",
        })),
      ),
    batchSize: 2,
  };
  const branch = imageSearchBranch({
    embedder,
    ranking: makeInMemoryImageRanking({ store, rows: () => rows, now: NOW }),
    minSimilarity: 0.5,
  });
  return { store, batches, embedder, pipeline, branch };
};

const publicOnly = { scope: eq("visibility", "public"), headFor: never, limit: 10 };

describe("searching", () => {
  it.effect("finds an image with no alt text by describing it, and never a hidden one", () =>
    Effect.gen(function* () {
      const { pipeline, branch } = setup();
      yield* sweepImageEmbeddings(pipeline, 10);
      const checked = scopeCheckedBranch(branch, { rows: () => rows, now: NOW });
      expect(yield* checked.search({ query: "a fern", ...publicOnly })).toEqual([
        { id: "photo-fern" },
      ]);
      const everything = { ...publicOnly, scope: always };
      expect(yield* checked.search({ query: "a fern", ...everything })).toEqual([
        { id: "photo-fern" },
        { id: "photo-secret" },
      ]);
    }),
  );

  it.effect("fuses with a text branch, leaving its hits as they were", () =>
    Effect.gen(function* () {
      const { pipeline, branch } = setup();
      yield* sweepImageEmbeddings(pipeline, 10);
      const text = makeInMemorySearchBranch({
        name: "text",
        rows: () => rows,
        now: NOW,
        score: (row, query) =>
          Predicate.isString(row["title"]) && row["title"].includes(query)
            ? Option.some(1)
            : Option.none(),
      });
      const search = hybridSearch({ branches: [text, branch] });
      const hits = yield* search({ query: "fern", ...publicOnly });
      expect(Array.map(hits, ({ id, ranks }) => [id, ranks])).toEqual([
        ["photo-fern", { image: 1 }],
        ["post", { text: 1 }],
      ]);
    }),
  );

  it.effect.each([[1], [1, Number.NaN]])("refuses to rank by %j", (vector) =>
    Effect.gen(function* () {
      const { embedder } = setup();
      const branch = imageSearchBranch({
        embedder: { ...embedder, embedQuery: () => Effect.succeed(vector) },
        ranking: { nearest: () => Effect.die("ranked") },
        minSimilarity: 0,
        name: "pictures",
        weight: 0.5,
      });
      expect([branch.name, branch.weight]).toEqual(["pictures", 0.5]);
      const error = yield* Effect.flip(branch.search({ query: "a fern", ...publicOnly }));
      expect(error._tag).toBe("InvalidQueryEmbedding");
    }),
  );
});

describe("embedding the library", () => {
  it.effect("sweeps in batches, discards what it can't show, and starts over for a new model", () =>
    Effect.gen(function* () {
      const { store, batches, embedder, pipeline } = setup();
      expect(yield* sweepImageEmbeddings(pipeline, 10)).toEqual({ embedded: 3, discarded: 1 });
      expect(batches).toEqual([2, 1]);
      expect(Option.map(HashMap.get(store.stored(), broken), ({ vector }) => vector)).toEqual(
        Option.some(Option.none()),
      );
      expect(yield* sweepImageEmbeddings(pipeline, 10)).toEqual({ embedded: 0, discarded: 0 });
      const next = { ...embedder, model: { ...model, model: "toy-2" } };
      expect(yield* sweepImageEmbeddings({ ...pipeline, embedder: next }, 10)).toEqual({
        embedded: 3,
        discarded: 1,
      });
    }),
  );

  it.effect("writes nothing when the model answers short", () =>
    Effect.gen(function* () {
      const { store, embedder, pipeline } = setup([fern, beach]);
      const error = yield* Effect.flip(
        embedPendingImages({
          ...pipeline,
          embedder: { ...embedder, embedImages: () => Effect.succeed([[1, 0]]) },
        }),
      );
      expect(error).toMatchObject({ _tag: "EmbeddingMismatch", expected: 2, received: 1 });
      expect(HashMap.isEmpty(store.stored())).toBe(true);
    }),
  );

  it.effect("shows the model a small rendition; only an unusable file is skipped", () =>
    Effect.gen(function* () {
      const asked: Array<unknown> = [];
      const image = renditionImages({
        transform: {
          render: (request) => {
            asked.push(request);
            if (request.contentHash === broken) return Effect.fail("not an image" as const);
            if (request.contentHash === beach) return Effect.fail("store down" as const);
            const rendition = { bytes: new Uint8Array([1]), mediaType: request.format };
            return Effect.succeed({ rendition, size: Option.none() });
          },
        },
        width: 384,
        format: "image/jpeg",
        unusable: (error) => error === "not an image",
      });
      expect(Option.map(yield* image(fern), ({ mediaType }) => mediaType)).toEqual(
        Option.some("image/jpeg"),
      );
      expect(asked).toEqual([{ contentHash: fern, width: 384, format: "image/jpeg" }]);
      expect(yield* image(broken)).toEqual(Option.none());
      expect(yield* Effect.flip(image(beach))).toBe("store down");
    }),
  );
});

describe("erasure", () => {
  it.effect("erases a vector only once nothing carries its image", () =>
    Effect.gen(function* () {
      const chain = makeInMemoryVersionChain("photos");
      const { store, pipeline } = setup([fern, beach]);
      yield* sweepImageEmbeddings(pipeline, 10);
      yield* chain.create({
        id: Option.none(),
        state: { contentHash: beach },
        actorId: Option.none(),
      });
      const purge = withImageEmbeddings(
        makeInMemoryPurgeStore({ chains: [chain], blobColumns: ["contentHash"] }),
        store,
      );
      expect(yield* purge.unreferencedBlobs([fern, beach])).toEqual([fern]);
      expect(Array.fromIterable(HashMap.keys(store.stored()))).toEqual([beach]);
    }),
  );
});
