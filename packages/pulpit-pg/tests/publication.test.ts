/**
 * The live pointer's construction, with no database: one gated leaf per
 * pointer leaf, its columns, and the trees it refuses. The SQL each seam
 * builds runs against the database in `database/publication.test.ts` and
 * `database/localised-live.test.ts`.
 */

import { Table } from "@thomasfosterau/effect-orm";
import { VersionTreeError } from "@thomasfosterau/effect-orm-domain/VersionTree";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as String from "effect/String";
import { describe, expect, it } from "vite-plus/test";
import { makePublications } from "../src/Publication.ts";
import { Db, owners, tables, views } from "./fixtures/tree.ts";

type Views = { readonly [leaf: string]: Table.AnyTable };

const base = {
  views,
  pointer: "live",
  log: tables.pointers.live,
  live: views.pointers.live.leaves,
  owners,
  client: Db,
};
const publications = makePublications(base);

const buildFromLeaves = (pointer: string, leaves: Views) => () =>
  makePublications({ ...base, views: { leaves }, pointer });

const buildKeyed = (keyed: { readonly views: Views; readonly live: Views }) => () =>
  makePublications({ ...base, keyed });

describe("makePublications", () => {
  it("binds one gated leaf per pointer leaf, with the gated store's columns", () => {
    expect(Record.keys(publications)).toEqual(["posts", "notes"]);
    expect(Array.sort([...publications.posts.leaves.columns], String.Order)).toContain("draft");
    expect([...publications.posts.leaves.columns]).toContain("publishedAt");
  });

  it("refuses a pointer name its views do not carry, and a leaf with no view", () => {
    expect(buildFromLeaves("draft", views.leaves)).toThrow(/no draftAt column/u);
    expect(buildFromLeaves("live", Record.empty())).toThrow(VersionTreeError);
  });
});

describe("a localised gated leaf", () => {
  const localised = makePublications({
    ...base,
    keyed: { views: views.keyed, live: views.pointers.live.keyed },
  });

  it("reads the keyed rows: the gated store's columns carry the locale level", () => {
    const columns = [...localised.notes.leaves.columns];
    expect(columns).toContain("locale");
    expect(columns).toContain("heading");
    expect(columns).toContain("draft");
    // An unkeyed leaf of the same pointer is unchanged.
    expect([...localised.posts.leaves.columns]).not.toContain("locale");
  });

  it("refuses a leaf keyed on one side only", () => {
    expect(buildKeyed({ views: views.keyed, live: Record.empty() })).toThrow(
      /keyed view on one side only/u,
    );
    expect(buildKeyed({ views: Record.empty(), live: views.pointers.live.keyed })).toThrow(
      VersionTreeError,
    );
  });
});
