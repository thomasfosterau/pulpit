/**
 * The image embedding store and ranking against PostgreSQL, checked against
 * the kernel's in-memory fakes over the same photos: which images are
 * pending, a vector or a discard per model, erasure with the last version
 * that carries an image, and the nearest images under a scope and over a
 * gated leaf's live rows. On a server, a purge waits for a write in flight.
 *
 * The fixture's vectors are `double precision[]`; the pgvector form's SQL is
 * pinned in `tests/image-embeddings.test.ts`.
 */

import {
  always,
  and,
  eq,
  never,
  type FilterRow,
  type ListFilter,
} from "@thomasfosterau/pulpit/Filter";
import { withImageEmbeddings, type ImageRankingRequest } from "@thomasfosterau/pulpit/ImageSearch";
import { definePurge } from "@thomasfosterau/pulpit/Purge";
import type { EmbeddingModel } from "@thomasfosterau/pulpit/Search";
import {
  makeInMemoryImageEmbeddingStore,
  makeInMemoryImageRanking,
} from "@thomasfosterau/pulpit/testing";
import type { ChainState } from "@thomasfosterau/pulpit/VersionChain";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makePurgeStore } from "../../src/Erasure.ts";
import { makeImageEmbeddingStore, makeImageRanking } from "../../src/ImageEmbeddings.ts";
import { makePublications } from "../../src/Publication.ts";
import { makeSearchBranch } from "../../src/Search.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { isServer, testDatabase, truncate } from "../fixtures/database.ts";
import { imageEmbeddings, owners, tables, tree, views } from "../fixtures/photos.ts";
import { Db } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chain = makeVersionChains({ tree, tables, client: Db }).photos;
const version = tables.levels.photos.version;
const columns = {
  table: version,
  contentHash: version.contentHash,
  bytesPending: version.bytesPending,
};
const store = makeImageEmbeddingStore({
  table: imageEmbeddings,
  images: [{ ...columns, mediaKind: version.mediaKind }],
  client: Db,
});
const ranking = makeImageRanking({
  table: imageEmbeddings,
  branch: (rank) =>
    makeSearchBranch({ view: views.leaves.photos, owners, name: "image", rank, client: Db }),
});

const id = (count: number) => `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`;
const hash = (character: string) => character.repeat(64);
const NOW = DateTime.toDate(DateTime.makeUnsafe("2030-01-01T00:00:00.000Z"));
const PAST = DateTime.toDate(DateTime.makeUnsafe("2020-01-01T00:00:00.000Z"));

const model: EmbeddingModel = { model: "clip-test", provider: "test", dimensions: 2 };
const other: EmbeddingModel = { ...model, inputType: "image" };

interface Photo extends ChainState {
  readonly contentHash: string;
  readonly bytesPending: boolean;
  readonly mediaKind: string;
  readonly visibility: string;
}
const photo = (contentHash: string, state: Partial<Photo> = {}): Photo => ({
  contentHash,
  bytesPending: false,
  mediaKind: "image",
  visibility: "public",
  ...state,
});

/** The photos every case starts from; `b` is on two nodes. */
const photos: ReadonlyArray<readonly [number, Photo]> = [
  [1, photo(hash("a"))],
  [2, photo(hash("b"))],
  [3, photo(hash("b"), { visibility: "private" })],
  [4, photo(hash("c"), { visibility: "private" })],
  [5, photo(hash("d"), { bytesPending: true })],
  [6, photo(hash("e"), { mediaKind: "video" })],
  [7, photo("not a hash")],
  [8, photo(hash("f"))],
];
const rows: ReadonlyArray<FilterRow & { readonly id: string }> = Array.map(
  photos,
  ([count, state]) => ({
    id: id(count),
    contentHash: state.contentHash,
    visibility: state.visibility,
  }),
);

const memory = () =>
  makeInMemoryImageEmbeddingStore({ images: () => Array.map("abcf".split(""), hash) });
let fake = memory();

beforeEach(() =>
  Effect.gen(function* () {
    fake = memory();
    yield* run(truncate);
    yield* run(
      Effect.forEach(
        photos,
        ([count, state]) =>
          chain.create({ id: Option.some(id(count)), state, actorId: Option.none() }),
        { concurrency: 1, discard: true },
      ),
    );
  }),
);

/** `pending` from both stores, checked equal. */
const pending = (limit: number, by: EmbeddingModel = model) =>
  Effect.gen(function* () {
    const fromSql = yield* run(store.pending(limit, by));
    expect(fromSql).toEqual(yield* fake.pending(limit, by));

    return fromSql;
  });

/** The vectors the ranking cases read: `c` is nearest `[1, 0]`, `f` has no direction. */
const written = [
  { hash: hash("a"), vector: [0.6, 0.8] },
  { hash: hash("b"), vector: [0, 2] },
  { hash: hash("c"), vector: [3, 0] },
  { hash: hash("f"), vector: [0, 0] },
];
const writeBoth = (vectors: typeof written, by: EmbeddingModel = model) =>
  Effect.andThen(run(store.write(vectors, by)), fake.write(vectors, by));

describe("ImageEmbeddingStore over PostgreSQL agrees with the in-memory store", () => {
  it.live("pending is every confirmed image once, whatever node carries it", () =>
    Effect.gen(function* () {
      expect(yield* pending(10)).toEqual([hash("a"), hash("b"), hash("c"), hash("f")]);
      expect(yield* pending(2)).toEqual([hash("a"), hash("b")]);
      expect(yield* pending(0)).toEqual([]);
    }),
  );

  it.live("without a media kind column, every confirmed file is offered", () =>
    Effect.gen(function* () {
      const files = makeImageEmbeddingStore({
        table: imageEmbeddings,
        images: [columns],
        client: Db,
      });
      expect(yield* run(files.pending(10, model))).toContain(hash("e"));
    }),
  );

  it.live("a write and a discard answer for their own model only", () =>
    Effect.gen(function* () {
      yield* writeBoth(Array.take(written, 1));
      yield* run(store.discard([hash("b")], model));
      yield* fake.discard([hash("b")], model);
      expect(yield* pending(10)).toEqual([hash("c"), hash("f")]);
      expect(yield* pending(10, other)).toEqual([hash("a"), hash("b"), hash("c"), hash("f")]);
      yield* writeBoth(Array.take(written, 2), other);
      expect(yield* pending(10, other)).toEqual([hash("c"), hash("f")]);
      expect(yield* pending(10)).toHaveLength(4);
    }),
  );

  it.live("an erased image that is still referenced is pending again", () =>
    Effect.gen(function* () {
      yield* writeBoth(written);
      expect(yield* pending(10)).toEqual([]);
      yield* run(store.erase([hash("a"), "nope"]));
      yield* fake.erase([hash("a"), "nope"]);
      expect(yield* pending(10)).toEqual([hash("a")]);
    }),
  );
});

describe("ImageRanking over PostgreSQL agrees with the in-memory ranking", () => {
  const scopes: ReadonlyArray<ListFilter> = [
    always,
    eq("visibility", "public"),
    and(eq("visibility", "private"), eq("contentHash", hash("b"))),
    never,
  ];
  const request: ImageRankingRequest = {
    vector: [1, 0],
    model,
    minSimilarity: -1,
    scope: always,
    headFor: never,
    limit: 10,
  };

  it.live("ranks the nearest images in scope, at or above the floor", () =>
    Effect.gen(function* () {
      yield* writeBoth(written);
      const reference = makeInMemoryImageRanking({ store: fake, rows: () => rows, now: NOW });
      const cases = Array.flatMap(scopes, (scope) =>
        Array.flatMap([-1, 0.5, 0.99], (minSimilarity) =>
          Array.map([model, other], (by) => ({ ...request, scope, minSimilarity, model: by })),
        ),
      );
      yield* Effect.forEach(
        cases,
        (asked) =>
          Effect.gen(function* () {
            expect(yield* run(ranking.nearest(asked))).toEqual(yield* reference.nearest(asked));
          }),
        { concurrency: 1, discard: true },
      );
      // The hidden nearest image takes no reader's place.
      const nearest = yield* run(
        ranking.nearest({ ...request, scope: eq("visibility", "public"), limit: 1 }),
      );
      expect(nearest).toEqual([{ id: id(1) }]);
    }),
  );

  it.live("a publish-gated leaf is ranked by its live version's image", () =>
    Effect.gen(function* () {
      const gated = makePublications({
        views,
        pointer: "shown",
        log: tables.pointers.shown,
        live: views.pointers.shown.leaves,
        owners,
        client: Db,
      }).photos;
      const live = makeImageRanking({
        table: imageEmbeddings,
        branch: (rank) => gated.searchBranch({ name: "image", rank }),
      });
      yield* run(
        Effect.gen(function* () {
          yield* gated.facts.record({
            id: id(1),
            version: Option.some(0n),
            at: PAST,
            actorId: Option.none(),
            recordedAt: PAST,
          });
          yield* chain.update({
            id: id(1),
            patch: { contentHash: hash("c") },
            actorId: Option.none(),
          });
        }),
      );
      yield* writeBoth(written);
      const asked = { ...request, minSimilarity: 0.9 };
      // Readers see version 0's image, which is not near; the head's is.
      expect(yield* run(live.nearest(asked))).toEqual([]);
      expect(yield* run(live.nearest({ ...asked, headFor: eq("id", id(1)) }))).toEqual([
        { id: id(1) },
      ]);
    }),
  );
});

/** Whether a vector is stored for `named`. */
const stored = (named: string) =>
  run(
    Effect.gen(function* () {
      const db = yield* Db;
      const found =
        yield* db.sql`SELECT 1 FROM pulpit_photos.image_embedding WHERE hash = decode(${named}, 'hex')`;

      return found.length === 1;
    }),
  );

describe("erasure", () => {
  const purgeStore = makePurgeStore({
    blobs: [{ table: version, id: version.id, column: version.contentHash }],
    dependents: [{ table: owners, id: owners.nodeId }],
    client: Db,
  });
  const purge = definePurge({
    type: "photos",
    chain,
    store: withImageEmbeddings(purgeStore, store),
    viewer: Effect.succeedSome({ id: "u-admin", role: "admin" }),
    canPurge: () => true,
    transact: (effect) => effect,
  });
  it.live("a purge takes an image's vector with the last node that carries it", () =>
    Effect.gen(function* () {
      yield* run(store.write(written, model));
      yield* run(purge.purge(id(2)));
      expect(yield* stored(hash("b"))).toBe(true);
      yield* run(purge.purge(id(3)));
      expect(yield* stored(hash("b"))).toBe(false);
      expect(yield* stored(hash("a"))).toBe(true);
      // The model's answer arrives after the purge: nothing is written.
      yield* run(store.write(written, model));
      expect(yield* stored(hash("b"))).toBe(false);
    }),
  );

  // Two connections at once: a server only (PGlite has one).
  describe.runIf(isServer)("on a second connection", () => {
    it.live("a purge waits for a write in flight, and erases what it wrote", () =>
      Effect.gen(function* () {
        const wrote = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const writing = yield* Effect.forkChild(
          run(
            Effect.gen(function* () {
              yield* store.write(written, model);
              yield* Deferred.succeed(wrote, undefined);
              yield* Deferred.await(release);
            }),
          ),
        );
        yield* Deferred.await(wrote);
        const purging = yield* Effect.forkChild(run(purge.purge(id(1))));
        // Once the purge is blocked on the version row the write holds.
        yield* run(
          Effect.gen(function* () {
            const db = yield* Db;
            return yield* db.sql`SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          }),
        ).pipe(Effect.repeat({ until: Array.isReadonlyArrayNonEmpty }));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(writing);
        yield* Fiber.join(purging);
        expect(yield* stored(hash("a"))).toBe(false);
      }).pipe(Effect.updateContext((_: Context.Context<never>) => Context.empty())),
    );
  });
});
