/**
 * The embedding tables and the vector literal, with no database: the
 * literal of each kind, and the tables each kind builds. The statements run
 * against the database (the `double precision[]` kind) in
 * `database/embeddings.test.ts`; pgvector's form is pinned here, since
 * CI's `postgres:17` has no pgvector.
 */

import { columnOf } from "@thomasfosterau/effect-orm-pg/VersionTree";
import { Table } from "@thomasfosterau/effect-orm";
import { describe, expect, it } from "vite-plus/test";
import { makeEmbeddingTables, vectorLiteral } from "../src/Embeddings.ts";
import { documents, embeddings, schema } from "./fixtures/tree.ts";

/** A column's SQL type. */
const sqlType = (table: Table.AnyTable, key: string) => columnOf(table, key).config.sqlType;

describe("vectorLiteral", () => {
  it("is pgvector's text form", () => {
    expect(vectorLiteral({ kind: "pgvector", dimensions: 3 }, [0.5, -1, 2e-3])).toBe(
      "[0.5,-1,0.002]",
    );
  });

  it("is an array literal for float8[], a non-finite component zeroed", () => {
    expect(vectorLiteral({ kind: "float8" }, [1, Number.NaN, Infinity])).toBe("{1,0,0}");
  });
});

describe("makeEmbeddingTables", () => {
  it("names both tables after the family, with the vector column of its kind", () => {
    const pg = makeEmbeddingTables({
      schema,
      name: "block_embedding",
      documents,
      vector: { kind: "pgvector", dimensions: 3 },
    });
    expect(Table.getName(pg.queue)).toBe("block_embedding_queue");
    expect(Table.getName(pg.vectors)).toBe("block_embedding_vector");
    expect(sqlType(pg.vectors, "embedding")).toBe("vector(3)");
    expect(sqlType(embeddings.vectors, "embedding")).toBe("double precision[]");
  });
});
