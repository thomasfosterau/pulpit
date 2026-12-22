import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import type { ShownItem } from "../../src/Api.ts";
import { stringIds } from "../../src/Ids.ts";
import { itemBody } from "../../src/internal/bodies.ts";
import { contextOf } from "../../src/internal/context.ts";
import type { Related } from "../../src/internal/related.ts";

const NOW = DateTime.toDate(DateTime.makeUnsafe("2026-10-22T00:00:00.000Z"));

const api = contextOf({
  site: {
    url: "https://example.org",
    name: "Example",
    description: "",
    timezone: "Australia/Melbourne",
  },
  ids: stringIds(),
  viewer: Effect.succeedNone,
  policy: {
    canViewPrivate: () => false,
    canViewDeleted: () => false,
    canModerate: () => false,
    canWriteCorpus: () => false,
  },
  render: () => Effect.succeed([]),
  link: (_, { slug }) => `https://example.org/${slug}`,
  types: {},
  authors: { ids: stringIds(), getMany: () => Effect.succeed(HashMap.empty()) },
});

const post: ShownItem = {
  fields: {
    id: "n-1",
    slug: "fern",
    date: Option.none(),
    modified: NOW,
    title: "Fern",
    content: "",
    excerpt: "",
    author: Option.none(),
    featuredMedia: Option.none(),
    parent: Option.none(),
    menuOrder: 0,
    draft: false,
    visibility: "public",
    deleted: false,
  },
  serveable: true,
  scheduled: Option.none(),
};

const related: Related = {
  tags: [],
  media: HashMap.empty(),
  parents: HashMap.empty(),
  wire: HashMap.make(["n-1", "n-1"]),
  authorWire: HashMap.empty(),
  profiles: HashMap.empty(),
  rendered: HashMap.empty(),
  now: NOW,
  terms: [],
  termItems: HashMap.empty(),
};

describe("itemBody", () => {
  it("falls back to the modified date for an item with no published date", () => {
    const body = itemBody(api, "post", post, related, "view");
    expect([body["date"], body["date_gmt"]]).toEqual(["2026-10-22T11:00:00", null]);
  });
});
