/**
 * The embedding store against PostgreSQL, checked against the
 * kernel's `makeInMemoryEmbeddingStore` over the same calls: an idempotent
 * `enqueue` (a document with a vector is never queued again), `pending`
 * oldest first, `write` storing each vector and dequeuing it in one
 * statement, and `discard` dequeuing. Beyond the fake, `pending` also hands
 * the sweep a stored document with no vector and no queue row, and a
 * discarded one never again until it is enqueued anew. A model change makes
 * every document with an older model's vector pending, on both.
 *
 * The fixture stores vectors as `double precision[]`, so the suite needs no
 * extension (CI's `postgres:17` has no pgvector); the pgvector form's SQL is
 * checked in `tests/embeddings.test.ts`.
 */

import type { DocumentHash } from "@thomasfosterau/pulpit/Documents";
import type { EmbeddingModel } from "@thomasfosterau/pulpit/Search";
import { makeInMemoryEmbeddingStore } from "@thomasfosterau/pulpit/testing";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Schema from "effect/Schema";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeDocumentStore } from "../../src/Documents.ts";
import { makeEmbeddingStore } from "../../src/Embeddings.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, documents, embeddings } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const docs = makeDocumentStore({
  table: documents,
  document: Schema.Struct({ text: Schema.String }),
  client: Db,
});
const store = makeEmbeddingStore({ tables: embeddings, documents, client: Db });
let memory = makeInMemoryEmbeddingStore();

const model: EmbeddingModel = { model: "embed-test", provider: "test", dimensions: 3 };
const next: EmbeddingModel = { ...model, model: "embed-test-2", inputType: "document" };

let hashes: ReadonlyArray<DocumentHash> = [];

beforeEach(() =>
  Effect.gen(function* () {
    memory = makeInMemoryEmbeddingStore();
    yield* run(truncate);
    hashes = yield* run(
      Effect.forEach(
        ["alpha", "beta", "gamma"],
        (text) => Effect.map(docs.put({ text }), ({ hash }) => hash),
        { concurrency: 1 },
      ),
    );
  }),
);

/** Run one call against both stores: the SQL one in a transaction of its own. */
const both = <A, E>(fromSql: Effect.Effect<A, E, Db>, fromMemory: Effect.Effect<A>) =>
  Effect.gen(function* () {
    return { sql: yield* run(fromSql), memory: yield* fromMemory };
  });

/**
 * Enqueue on both, each `queued_at` later than the last: PGlite's clock has
 * only milliseconds, and `pending` orders a tie by hash.
 */
const enqueueBoth = (hash: string) =>
  Effect.andThen(Effect.sleep("2 millis"), both(store.enqueue(hash), memory.enqueue(hash)));
const pendingBoth = (limit: number, by: EmbeddingModel = model) =>
  both(store.pending(limit, by), memory.pending(limit, by));

describe("EmbeddingStore over PostgreSQL agrees with the in-memory store", () => {
  it.live("enqueue is idempotent, and pending is the queue oldest first, at most limit", () =>
    Effect.gen(function* () {
      const [left = "", right = "", character = ""] = hashes;
      yield* Effect.forEach([left, right, left, character], enqueueBoth, {
        concurrency: 1,
        discard: true,
      });
      const pending = yield* pendingBoth(10);
      expect(pending.sql).toEqual(pending.memory);
      expect(pending.sql).toEqual([left, right, character]);
      const two = yield* pendingBoth(2);
      expect(two.sql).toEqual(two.memory);
      expect(two.sql).toEqual([left, right]);
    }),
  );

  it.live(
    "write stores the vectors and dequeues them; a written document is never queued again",
    () =>
      Effect.gen(function* () {
        const [left = "", right = "", character = ""] = hashes;
        yield* Effect.forEach([left, right, character], enqueueBoth, {
          concurrency: 1,
          discard: true,
        });
        const written = [{ hash: left, vector: [0.5, -1, 2e-3] }];
        yield* both(store.write(written, model), memory.write(written, model));
        yield* enqueueBoth(left);
        const pending = yield* pendingBoth(10);
        expect(pending.sql).toEqual(pending.memory);
        const stored = yield* run(
          Effect.gen(function* () {
            const db = yield* Db;
            return yield* db.sql<{
              readonly embedding: ReadonlyArray<number>;
            }>`SELECT embedding FROM ${db.sql(Table.qualifiedName(embeddings.vectors))}`;
          }),
        );
        expect(Array.map(stored, (row) => row.embedding)).toEqual(
          Array.map(HashMap.toValues(memory.vectors()), (toValue) => [...toValue]),
        );
        expect(pending.sql).not.toContain(left);
        expect(pending.sql).toContain(right);
      }),
  );

  it.live("discard dequeues; the queue then agrees again", () =>
    Effect.gen(function* () {
      const [left = "", right = "", character = ""] = hashes;
      yield* Effect.forEach([left, right, character], enqueueBoth, {
        concurrency: 1,
        discard: true,
      });
      yield* both(store.discard([right]), memory.discard([right]));
      const pending = yield* pendingBoth(10);
      expect(pending.sql).toEqual(pending.memory);
      expect(pending.sql).toEqual([left, character]);
    }),
  );

  it.live("a new model makes an older model's vector pending, until it is re-embedded", () =>
    Effect.gen(function* () {
      const [left = "", right = "", character = ""] = hashes;
      yield* both(
        store.write([{ hash: left, vector: [0.5, -1, 2e-3] }], model),
        memory.write([{ hash: left, vector: [0.5, -1, 2e-3] }], model),
      );
      yield* enqueueBoth(right);
      yield* both(store.discard([right]), memory.discard([right]));
      yield* enqueueBoth(character);
      const pending = yield* pendingBoth(10, next);
      expect(pending.sql).toEqual(pending.memory);
      expect(pending.sql).toEqual([character, left]);
      yield* both(
        store.write([{ hash: left, vector: [1, 2, 3] }], next),
        memory.write([{ hash: left, vector: [1, 2, 3] }], next),
      );
      const after = yield* pendingBoth(10, next);
      expect(after.sql).toEqual(after.memory);
      expect(after.sql).toEqual([character]);
      const stored = yield* run(
        Effect.gen(function* () {
          const db = yield* Db;
          return yield* db.sql<{
            readonly model: string;
            readonly input_type: unknown;
          }>`SELECT model, input_type FROM ${db.sql(Table.qualifiedName(embeddings.vectors))}`;
        }),
      );
      expect(stored).toEqual([{ model: "embed-test-2", input_type: "document" }]);
      // Back on the first model, a's vector is stale again.
      expect(yield* run(store.pending(10, model))).toEqual([character, left]);
      yield* both(
        store.write([{ hash: left, vector: [0.5, -1, 2e-3] }], model),
        memory.write([{ hash: left, vector: [0.5, -1, 2e-3] }], model),
      );
    }),
  );
});

describe("the sweep (beyond the in-memory fake)", () => {
  it.live(
    "pending hands out a stored document with no vector and no queue row, after the queue",
    () =>
      Effect.gen(function* () {
        const [left = "", right = "", character = ""] = hashes;
        yield* run(store.write([{ hash: left, vector: [0.5, -1, 2e-3] }], model));
        yield* run(store.enqueue(character));
        yield* run(store.enqueue(right));
        yield* run(store.discard([right]));
        // c is queued, b was discarded, and d is stored but never enqueued.
        const { hash } = yield* run(docs.put({ text: "delta" }));
        expect(yield* run(store.pending(10, model))).toEqual([character, hash]);
        yield* run(store.discard([hash]));
        expect(yield* run(store.pending(10, model))).toEqual([character]);
        // Enqueued anew, a discarded document is pending again.
        yield* run(store.enqueue(right));
        expect(yield* run(store.pending(10, model))).toEqual([character, right]);
        expect(yield* run(store.pending(0, model))).toEqual([]);
      }),
  );

  it.live("purging the document takes its queue row and vector (the foreign keys cascade)", () =>
    Effect.gen(function* () {
      const [line = "", , character = ""] = hashes;
      yield* run(store.write([{ hash: line, vector: [0.5, -1, 2e-3] }], model));
      yield* run(store.enqueue(character));
      yield* run(
        Effect.gen(function* () {
          const db = yield* Db;
          yield* db.sql`DELETE FROM ${db.sql(Table.qualifiedName(documents))} WHERE hash IN (decode(${line}, 'hex'), decode(${character}, 'hex'))`;
        }),
      );
      expect(yield* run(store.pending(10, model))).not.toContain(character);
      const vectors = yield* run(
        Effect.gen(function* () {
          const db = yield* Db;
          return yield* db.sql`SELECT hash FROM ${db.sql(Table.qualifiedName(embeddings.vectors))}`;
        }),
      );
      expect(vectors).toEqual([]);
    }),
  );
});
