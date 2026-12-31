import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import type { PostColumns, PostType, Taxonomy } from "../../src/Api.ts";
import { collectionParams, maxListParameter, termParams } from "../../src/internal/params.ts";
import { readQuery } from "../../src/internal/wire.ts";

type Pairs = ReadonlyArray<readonly [string, string]>;

const NARROW: PostColumns = { slug: "slug", date: "publishedAt", modified: "updatedAt" };
const COLUMNS: PostColumns = {
  ...NARROW,
  author: "ownerId",
  parent: "parentId",
  menuOrder: "menuOrder",
  mimeType: "mimeType",
  mediaType: "mediaType",
};

/** The message `rest_invalid_param` gives each refused parameter of a post type's collection. */
const refused = (
  type: PostType,
  pairs: Pairs,
  columns: PostColumns = COLUMNS,
  taxonomies: ReadonlyArray<Taxonomy> = [],
) =>
  Effect.map(
    Effect.flip(collectionParams(type, readQuery(pairs), columns, "UTC", taxonomies)),
    ({ code, params = {} }) => ({ code, params }),
  );

describe("collectionParams", () => {
  it.effect(
    "names each bad value: a non-integer, an out-of-range one, an unknown enum, a bad date, context and status",
    () =>
      Effect.gen(function* () {
        const { code, params } = yield* refused("post", [
          ["page", "two"],
          ["per_page", "0"],
          ["offset", "-1"],
          ["order", "sideways"],
          ["orderby", "parent"],
          ["after", "yesterday"],
          ["modified_before", "2026-13-45T99:00:00"],
          ["context", "print"],
          ["status", "publish,unknown"],
        ]);
        expect(code).toBe("rest_invalid_param");
        expect(Record.keys(params)).toEqual([
          "context",
          "status",
          "page",
          "per_page",
          "offset",
          "order",
          "orderby",
          "after",
          "modified_before",
        ]);
        const bounds = yield* refused("post", [
          ["page", "0"],
          ["per_page", "500"],
        ]);
        expect(bounds.params).toEqual({
          page: "page must be greater than or equal to 1",
          per_page: "per_page must be between 1 (inclusive) and 100 (inclusive)",
        });
      }),
  );

  it.effect(
    "refuses a parameter the post type doesn't take, or whose column the binding leaves out",
    () =>
      Effect.gen(function* () {
        const ofPost = yield* refused("post", [["parent", "1"]]);
        expect(Record.keys(ofPost.params)).toEqual(["parent"]);
        const ofMedia = yield* refused("attachment", [
          ["media_type", "hologram"],
          ["menu_order", "1"],
        ]);
        expect(Record.keys(ofMedia.params)).toEqual(["menu_order", "media_type"]);
        const unbound = yield* refused(
          "page",
          [
            ["author", "1"],
            ["parent", "1"],
          ],
          NARROW,
        );
        expect(Record.keys(unbound.params)).toEqual(["author", "parent"]);
      }),
  );

  it.effect("refuses an _exclude list past the cap and a taxonomy the post type doesn't take", () =>
    Effect.gen(function* () {
      const tooMany = Array.range(1, maxListParameter + 1).join(",");
      const long = yield* refused("post", [["categories_exclude", tooMany]], COLUMNS, ["category"]);
      expect(long.params).toEqual({
        categories_exclude: "categories_exclude must contain at most 100 items.",
      });
      const untaken = yield* refused("page", [
        ["categories", "1"],
        ["categories_exclude", "1"],
      ]);
      expect(Record.keys(untaken.params)).toEqual(["categories", "categories_exclude"]);
    }),
  );
});

describe("termParams", () => {
  it.effect.each([
    ["category", "search", "news"],
    ["category", "orderby", "term_group"],
    ["post_tag", "parent", "1"],
    ["post_tag", "hide_empty", "maybe"],
  ] as const)("refuses, for %s, %s=%s", ([taxonomy, name, value]) =>
    Effect.gen(function* () {
      const columns = { name: "name", slug: "slug", parent: "parentId" };
      const error = yield* Effect.flip(
        termParams(taxonomy, readQuery([[name, value]]), columns, "UTC"),
      );
      expect(error.code).toBe("rest_invalid_param");
      expect(Record.keys(error.params ?? {})).toEqual([name]);
    }),
  );
});
