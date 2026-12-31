/**
 * The embedding tables and the vector literal, with no database: the
 * literal of each kind, and the tables each kind builds. The statements run
 * against the database (the `double precision[]` kind) in
 * `database/embeddings.test.ts`; pgvector's form is pinned here, since
 * CI's `postgres:17` has no pgvector.
 */

import { columnOf } from "@thomasfosterau/effect-orm-domain/VersionTree";
import { Table } from "@thomasfosterau/effect-orm";
import * as Array from "effect/Array";
import { describe, expect, it } from "vite-plus/test";
import { makeEmbeddingTables, vectorLiteral } from "../src/Embeddings.ts";
import { documents, embeddings, schema } from "./fixtures/tree.ts";

/** A column's SQL type. */
const sqlType = (table: Table.AnyTable, key: string) => columnOf(table, key).config.sqlType;

describe("vectorLiteral", () => {
  it("is pgvector's text form", () => {
    expect(vectorLiteral({ kind: "pgvector" }, [0.5, -1, 2e-3])).toBe("[0.5,-1,0.002]");
  });

  it("is an array literal for float8[]", () => {
    expect(vectorLiteral({ kind: "float8" }, [0.5, -1, 2e-3])).toBe("{0.5,-1,0.002}");
  });

  it("rejects non-finite components instead of coercing them", () => {
    Array.forEach([{ kind: "pgvector" }, { kind: "float8" }] as const, (kind) => {
      Array.forEach([Number.NaN, Infinity, -Infinity], (value) => {
        expect(() => vectorLiteral(kind, [1, value])).toThrow(
          "vectorLiteral requires finite components",
        );
      });
    });
  });
});

describe("makeEmbeddingTables", () => {
  it("names both tables after the family, with the vector column of its kind", () => {
    const pg = makeEmbeddingTables({
      schema,
      name: "block_embedding",
      documents,
      vector: { kind: "pgvector" },
    });
    expect(Table.getName(pg.queue)).toBe("block_embedding_queue");
    expect(Table.getName(pg.vectors)).toBe("block_embedding_vector");
    expect(sqlType(pg.vectors, "embedding")).toBe("vector");
    expect(sqlType(embeddings.vectors, "embedding")).toBe("double precision[]");
  });
});
