/**
 * The edge store's construction, with no database: it refuses an end or a
 * key column the table lacks. Its statements run against the database in
 * `database/edges.test.ts`.
 */

import { VersionTreeError } from "@thomasfosterau/effect-orm-domain/VersionTree";
import { describe, expect, it } from "vite-plus/test";
import { makeEdgeStore } from "../src/Edges.ts";
import { Db, owners, relations, tables, views } from "./fixtures/tree.ts";

const config = {
  table: relations,
  ends: {
    subject: { column: "subjectId", view: views.leaves.posts },
    object: { column: "objectId", view: views.leaves.posts },
  },
  uniqueKey: ["subjectId", "objectId", "role"],
  identity: tables.root.identity,
  owners,
  client: Db,
};

describe("makeEdgeStore", () => {
  it("refuses an end or key column the table lacks", () => {
    expect(() => makeEdgeStore(config)).not.toThrow();
    expect(() =>
      makeEdgeStore({ ...config, ends: { subject: { column: "nope", view: views.leaves.posts } } }),
    ).toThrow(VersionTreeError);
    expect(() => makeEdgeStore({ ...config, uniqueKey: ["nope"] })).toThrow(/no column "nope"/u);
  });
});
