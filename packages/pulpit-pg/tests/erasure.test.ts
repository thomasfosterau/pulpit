/**
 * The purge store's construction, with no database: it fails closed on a
 * list the types require non-empty but a cast emptied. Its statements run
 * against the database in `database/erasure.test.ts`.
 */

import { VersionTreeError } from "@thomasfosterau/effect-orm-domain/VersionTree";
import { describe, expect, it } from "vite-plus/test";
import { makePurgeStore, type HashColumn } from "../src/Erasure.ts";
import { Db, documents, tables } from "./fixtures/tree.ts";

const notes = tables.levels.notes.version;

describe("makePurgeStore", () => {
  it("refuses a document table with no reference column, or empty blobs", () => {
    // The types require both lists non-empty; an untyped caller (or a list
    // emptied after it was typed) reaches the runtime check instead.
    const noReferences: [HashColumn, ...Array<HashColumn>] = [
      { table: notes, id: notes.id, column: notes.body },
    ];
    noReferences.pop();
    const noBlobs: [HashColumn, ...Array<HashColumn>] = [
      { table: notes, id: notes.id, column: notes.summary },
    ];
    noBlobs.pop();
    expect(() =>
      makePurgeStore({ documents: { tables: [documents], references: noReferences }, client: Db }),
    ).toThrow(VersionTreeError);
    expect(() => makePurgeStore({ blobs: noBlobs, client: Db })).toThrow(/blobs is empty/);
  });
});
