/**
 * The leaf store's construction, with no database: one store per leaf view,
 * its column set, and the view-merge check that refuses a tree whose leaf
 * view would take one key from two sources (gardeneria's `slug` /
 * `createdAt` trap). The reads and writes run against the database in
 * `database/leaf-store.test.ts`.
 */

import { Table } from "@thomasfosterau/effect-orm";
import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
import { VersionTree } from "@thomasfosterau/effect-orm-domain";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { describe, expect, it } from "vite-plus/test";
import { makeLeafStores, makeNodeOwnerTable, OWNER_COLUMN } from "../src/LeafStore.ts";
import { Db, owners, tables, tree, views } from "./fixtures/tree.ts";

describe("makeLeafStores", () => {
  const stores = makeLeafStores({
    tree,
    tables,
    views,
    owners,
    client: Db,
  });

  it("binds one store per leaf view", () => {
    expect(Array.sort(Record.keys(stores), String.Order)).toEqual(["links", "notes", "posts"]);
  });

  it("reads the view's columns, the identity extras and the joined owner", () => {
    expect(Array.sort([...stores.posts.columns], String.Order)).toEqual(
      Array.sort(
        [
          "id",
          "version",
          "action",
          "slug",
          "title",
          "visibility",
          "draft",
          "groupId",
          "rank",
          "score",
          "publishedAt",
          "timestamp",
          "createdAt",
          OWNER_COLUMN,
        ],
        String.Order,
      ),
    );
  });

  it("names the owner table node_owner unless told otherwise", () => {
    expect(Table.getName(owners)).toBe("node_owner");
    expect(
      Table.getName(
        makeNodeOwnerTable({
          schema: PgSchema.make("x"),
          identity: tables.root.identity,
          name: "owners",
        }).table,
      ),
    ).toBe("owners");
  });
});

describe("makeLeafStores — the view-merge trap is refused at module load", () => {
  const schema = PgSchema.make("trap");
  /** A store set over a tree's views: what an application's database module builds at load. */
  const storesOver =
    <S extends VersionTree.Spec<S>>(
      trapTree: VersionTree.Tree<S>,
      identityColumns: { readonly slug?: ReturnType<typeof Column.text> } = {},
    ) =>
    () => {
      const trapTables = VersionTree.tables(trapTree, { schema, root: { identityColumns } });
      return makeLeafStores({
        tree: trapTree,
        tables: trapTables,
        views: VersionTree.views(trapTree, trapTables, { schema }),
        owners: makeNodeOwnerTable({ schema, identity: trapTables.root.identity }).table,
        client: Db,
      });
    };

  it("an identity extra shadowed by a level column of the same key (slug)", () => {
    const trapTree = VersionTree.define({
      page: { leaf: { slug: Column.text().nullable().named("page_slug") } },
    });
    const make = storesOver(trapTree, { slug: Column.text() });
    expect(make).toThrow(/"slug"/u);
  });

  it("a level column shadowed by the view's birth timestamp (createdAt)", () => {
    const createdAt = Column.custom("timestamp with time zone", Schema.Date)
      .nullable()
      .named("created_on");
    const make = storesOver(VersionTree.define({ page: { leaf: { createdAt } } }));
    expect(make).toThrow(/"createdAt"/u);
  });

  it("a level column shadowed by the joined owner (ownerId)", () => {
    const trapTree = VersionTree.define({
      page: { leaf: { ownerId: Column.text().nullable().named("owner") } },
    });
    expect(storesOver(trapTree)).toThrow(/"ownerId"/u);
  });

  it("a stable column shadowed by the joined owner (ownerId)", () => {
    const trapTree = VersionTree.define({ page: { leaf: { body: Column.text().nullable() } } });
    const trapTables = VersionTree.tables(trapTree, {
      schema,
      levels: { page: { stableColumns: { ownerId: Column.text().named("owner") } } },
    });
    expect(() =>
      makeLeafStores({
        tree: trapTree,
        tables: trapTables,
        views: VersionTree.views(trapTree, trapTables, { schema }),
        owners: makeNodeOwnerTable({ schema, identity: trapTables.root.identity }).table,
        client: Db,
      }),
    ).toThrow(/"ownerId"/u);
  });

  it("builds a tree with no collision", () => {
    const trapTree = VersionTree.define({ page: { leaf: { body: Column.text().nullable() } } });
    expect(storesOver(trapTree, { slug: Column.text() })).not.toThrow();
  });
});
