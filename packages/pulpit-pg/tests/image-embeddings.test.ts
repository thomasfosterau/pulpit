/**
 * The image vector table and ranking with no database: the column each kind
 * builds, and the pgvector form's SQL, since CI's `postgres:17` has no
 * pgvector. The `double precision[]` form runs in
 * `database/image-embeddings.test.ts`.
 */

import { it } from "@effect/vitest";
import { columnOf } from "@thomasfosterau/effect-orm-domain/VersionTree";
import { Compiler, postgres } from "@thomasfosterau/effect-orm/Dialect";
import { PgSchema } from "@thomasfosterau/effect-orm-pg";
import { always, never } from "@thomasfosterau/pulpit/Filter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { makeImageEmbeddingTable, makeImageRanking } from "../src/ImageEmbeddings.ts";
import type { SearchRank } from "../src/Search.ts";
import { imageEmbeddings, tables } from "./fixtures/photos.ts";

const pgvector = makeImageEmbeddingTable({
  schema: PgSchema.make("pulpit_photos"),
  name: "image_embedding",
  vector: { kind: "pgvector" },
});

describe("makeImageEmbeddingTable", () => {
  it("stores a vector of its kind", () => {
    const sqlType = (table: typeof pgvector) => columnOf(table.vectors, "embedding").config.sqlType;
    expect(sqlType(pgvector)).toBe("vector");
    expect(sqlType(imageEmbeddings)).toBe("double precision[]");
  });
});

/** The rank a request hands `branch`, for a view with `columns`. */
const rankOf = (columns: Parameters<SearchRank>[0]) =>
  Effect.gen(function* () {
    let ranked: ReturnType<SearchRank> = Option.none();
    const ranking = makeImageRanking({
      table: pgvector,
      branch: (rank) => ({
        name: "image",
        search: ({ query }) =>
          Effect.sync(() => {
            ranked = rank(columns, query);
            return [];
          }),
      }),
    });
    yield* ranking.nearest({
      vector: [1, 0.5],
      model: { model: "clip-test", provider: "test", dimensions: 2 },
      minSimilarity: 0.2,
      scope: always,
      headFor: never,
      limit: 10,
    });

    return ranked;
  });

describe("makeImageRanking", () => {
  it.effect("compares pgvector's by cosine at the model's dimensions, a NaN never matching", () =>
    Effect.gen(function* () {
      const ranked = yield* rankOf({ contentHash: tables.levels.photos.version.contentHash });
      const sql = Option.map(ranked, ({ score }) => {
        const compiler = new Compiler(postgres);
        return compiler.done(compiler.node(score.node)).sql;
      });
      expect(Option.getOrElse(sql, () => "")).toContain(
        `1 - NULLIF("image_embedding"."embedding"::vector(2) <=> $1::vector(2), 'NaN')`,
      );
    }),
  );

  it.effect("ranks nothing in a view with no content hash", () =>
    Effect.gen(function* () {
      expect(Option.isNone(yield* rankOf({}))).toBe(true);
    }),
  );
});
