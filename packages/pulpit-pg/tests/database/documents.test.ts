/**
 * The document store against PostgreSQL, checked against the kernel's
 * `makeInMemoryDocumentStore` (whose hash is `canonicalText`'s, pinned to
 * Postgres): every document hashes to the same `DocumentHash` in both, a
 * repeated or reordered document writes nothing (`DOC-001`), and the reads
 * return what was stored.
 */

import { makeInMemoryDocumentStore } from "@thomasfosterau/pulpit/testing";
import { count } from "@thomasfosterau/effect-orm/Expr";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeDocumentStore } from "../../src/Documents.ts";
import { testDatabase, truncate, withDb } from "../fixtures/database.ts";
import { Db, documents } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const store = makeDocumentStore({ table: documents, document: Schema.Json, client: Db });
let memory = makeInMemoryDocumentStore<Schema.Json>();

const samples: ReadonlyArray<readonly [string, Schema.Json]> = [
  ["an empty object", {}],
  ["null", null],
  ["a string with every escape", 'quote " slash \\ newline \n tab \t bell \u0007 é 😀'],
  ["keys ordered shorter-first, then bytewise", { bb: 1, a: 2, ab: 3, b: 4, é: 5, z: 6 }],
  ["numbers", { int: 1, neg: -0.5, big: 1e21, small: 1e-7, frac: 0.1 }],
  ["nested", { type: "doc", content: [{ type: "p", text: "Hi" }, [true, false, null]] }],
  ["an escaped key", { 'k"\n': "v" }],
];

beforeEach(() =>
  Effect.gen(function* () {
    memory = makeInMemoryDocumentStore<Schema.Json>();
    yield* run(truncate);
  }),
);

describe("DocumentStore over PostgreSQL", () => {
  it.live.each(samples)("%s hashes as the kernel's canonical text does", ([_name, document]) =>
    Effect.gen(function* () {
      const fromSql = yield* run(store.put(document));
      const fromMemory = yield* memory.put(document);
      expect(fromSql).toEqual(fromMemory);
      expect(yield* run(store.get(fromSql.hash))).toEqual(Option.some(document));
    }),
  );

  it.live("never rewrites a stored row: a repeat, or a reordering, writes nothing (DOC-001)", () =>
    Effect.gen(function* () {
      const first = yield* run(store.put({ a: 1, b: [1, 2] }));
      const again = yield* run(store.put({ b: [1, 2], a: 1 }));
      expect(again).toEqual({ hash: first.hash, inserted: false });
      const rows = yield* run(withDb((db) => db.select({ n: count() }).from(documents)));
      expect(Array.map(rows, (row) => row.n)).toEqual([1]);
    }),
  );

  it.live("getMany reads every stored hash once, skipping unknown and malformed ones", () =>
    Effect.gen(function* () {
      const hashes = yield* run(
        Effect.forEach(
          samples,
          ([, document]) => Effect.map(store.put(document), (put) => put.hash),
          {
            concurrency: 1,
          },
        ),
      );
      const found = yield* run(store.getMany([...hashes, "0".repeat(64), "not-a-hash"]));
      expect(HashMap.size(found)).toBe(samples.length);
      expect(HashMap.get(found, hashes[3] ?? "")).toEqual(Option.some(samples[3]?.[1]));
      expect(yield* run(store.get("not-a-hash"))).toEqual(Option.none());
      expect(HashMap.size(yield* run(store.getMany([])))).toBe(0);
    }),
  );
});
