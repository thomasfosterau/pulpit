/**
 * Tags over two kinds sharing one vocabulary: set behind the leaf's write
 * gate, listed through each leaf's own `list`, renamed and merged without
 * touching a node (`TAG-002`), and never disclosing a tag whose every node is
 * hidden from the viewer (`TAG-001`).
 *
 * @module tests/tags
 */

import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import { ownedAccess } from "../src/Access.ts";
import { always } from "../src/Filter.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import {
  defineTags,
  MAX_TAG_NAME_LENGTH,
  MAX_TAGS_PER_NODE,
  tagKey,
  type TagBranch,
} from "../src/Tags.ts";
import type { Viewer } from "../src/Viewer.ts";
import {
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryTagBranch,
  makeInMemoryTagStore,
  makeInMemoryVersionChain,
} from "../src/testing.ts";
import { admin, gardeneriaPolicy, member, NOW, otherMember } from "./fixtures.ts";

const tagOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);

    return Exit.isFailure(exit)
      ? Option.map(Exit.findErrorOption(exit), (value) => value._tag)
      : Option.none();
  });

const setup = () => {
  let viewer: Viewer = Option.none();
  let made = 0;
  const viewerOf = Effect.sync(() => viewer);
  const store = makeInMemoryTagStore();
  const followers = makeInMemoryFollowers([]);
  const policy = gardeneriaPolicy;
  const access = ownedAccess();
  const kind = (type: string) => {
    const chain = makeInMemoryVersionChain(type);
    const leaves = makeInMemoryLeafStore(chain, {
      columns: ["visibility"],
      now: NOW,
      relations: store.relations,
    });
    const ops = defineSubtype({
      type,
      access,
      chain,
      leaves,
      viewer: viewerOf,
      policy,
      followers,
      toResource: (row: LeafRow) => row.id,
    });
    const leaf = { access, columns: leaves.columns, policy, followers };
    const branch: TagBranch<never, never> = {
      count: (request) =>
        Effect.flatMap(
          leaves.list({ where: always, orderBy: [], limit: 1000, offset: 0 }),
          ({ rows }) =>
            makeInMemoryTagBranch({ tags: store, rows: () => rows, now: NOW }).count(request),
        ),
    };
    return { ops, tagged: { ops, leaf, branch }, chain };
  };
  const posts = kind("posts");
  const notes = kind("notes");
  const tags = defineTags({
    leaves: { posts: posts.tagged, notes: notes.tagged },
    tags: store,
    viewer: viewerOf,
    policy,
  });
  const as = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = who;
      return effect;
    });
  const create = (type: "posts" | "notes", visibility: string, names: ReadonlyArray<string>) =>
    as(
      Option.some(member),
      Effect.gen(function* () {
        const { id } = yield* { posts, notes }[type].ops.create({
          // Two chains count their ids alike; nodes share one id space.
          id: Option.some(`${type}-${String((made += 1))}`),
          state: { visibility },
        });
        yield* tags.set(type, id, names);

        return id;
      }),
    );
  const idOf = (key: string) =>
    Effect.map(store.byKey(key), Option.match({ onNone: () => "missing", onSome: ({ id }) => id }));
  const listed = (type: "posts" | "notes", key: string) =>
    Effect.gen(function* () {
      const where = tags.tagged(yield* idOf(key));
      const page = yield* { posts, notes }[type].ops.list({
        where,
        includeDeleted: false,
        limit: 50,
        offset: 0,
      });

      return page.rows;
    });
  return { tags, store, as, create, idOf, listed, posts };
};

const reader: Viewer = Option.none();
const owner = Option.some(member);
const stranger = Option.some(otherMember);
const curator = Option.some(admin);
const keyed = (counts: ReadonlyArray<{ readonly tag: { key: string }; readonly count: number }>) =>
  Array.map(counts, ({ tag, count }) => [tag.key, count]);

describe("tagKey", () => {
  it.each([
    ["Native  Plants", "native-plants"],
    [" #garden ", "garden"],
    ["C++", "c++"],
    ["C#", "c#"],
    ["Ｆｕｌｌ", "full"],
    ["Cafe\u0301", "caf\u00e9"],
    ["# #", ""],
    ["\u0000a\tb", "a-b"],
  ])("%j has the key %j", (name, key) => {
    expect(tagKey(name)).toBe(key);
    expect(tagKey(key)).toBe(key);
  });
});

describe("set", () => {
  it.effect("shares a tag across kinds, whatever the spelling, and keeps the first name", () =>
    Effect.gen(function* () {
      const { tags, as, create, listed } = setup();
      const post = yield* create("posts", "public", ["Native Plants", "native plants", "Soil"]);
      const note = yield* create("notes", "public", ["#NATIVE  plants"]);
      const page = yield* as(reader, tags.get("native-plants"));
      expect([page.tag.name, page.count]).toEqual(["Native Plants", 2]);
      expect(yield* as(reader, listed("posts", "native-plants"))).toEqual([post]);
      expect(yield* as(reader, listed("notes", "native-plants"))).toEqual([note]);
      expect(yield* as(reader, listed("notes", "soil"))).toEqual([]);
    }),
  );

  it.effect("replaces the node's tags, and writes no version", () =>
    Effect.gen(function* () {
      const { tags, as, create, posts } = setup();
      const id = yield* create("posts", "public", ["a", "b"]);
      const answered = yield* as(owner, tags.set("posts", id, ["c", "b"]));
      expect(Array.map(answered, ({ key }) => key)).toEqual(["b", "c"]);
      expect(keyed((yield* as(reader, tags.list({ limit: 10, offset: 0 }))).rows)).toEqual([
        ["b", 1],
        ["c", 1],
      ]);
      expect(yield* as(owner, tags.set("posts", id, []))).toEqual([]);
      expect((yield* as(reader, tags.list({ limit: 10, offset: 0 }))).total).toBe(0);
      expect(posts.chain.rows()).toHaveLength(1);
    }),
  );

  it.effect("goes through the leaf's write gate before it reads a name", () =>
    Effect.gen(function* () {
      const { tags, store, as, create } = setup();
      const id = yield* create("posts", "public", []);
      expect(yield* tagOf(as(reader, tags.set("posts", id, [""])))).toEqual(
        Option.some("Unauthorized"),
      );
      expect(yield* tagOf(as(stranger, tags.set("posts", id, ["x"])))).toEqual(
        Option.some("Forbidden"),
      );
      expect(yield* tagOf(as(owner, tags.set("posts", "missing", ["x"])))).toEqual(
        Option.some("NodeNotFound"),
      );
      expect(yield* store.list({ prefix: "", limit: 10, offset: 0 })).toEqual([]);
    }),
  );

  it.effect("refuses a blank or long name and too many, writing nothing", () =>
    Effect.gen(function* () {
      const { tags, store, as, create } = setup();
      const id = yield* create("posts", "public", []);
      const refused = (names: ReadonlyArray<string>) =>
        as(owner, tags.set("posts", id, names)).pipe(
          Effect.as("accepted"),
          Effect.catchTag("InvalidTags", ({ reason }) => Effect.succeed(reason)),
        );
      expect(yield* refused(["ok", " # "])).toBe("blank");
      expect(yield* refused(["ok", "x".repeat(MAX_TAG_NAME_LENGTH + 1)])).toBe("too-long");
      expect(yield* refused(Array.makeBy(MAX_TAGS_PER_NODE + 1, String))).toBe("too-many");
      expect(yield* store.list({ prefix: "", limit: 10, offset: 0 })).toEqual([]);
    }),
  );
});

describe("reads disclose nothing about a hidden node (TAG-001)", () => {
  it.effect("counts, pages and names only tags on nodes the viewer reads", () =>
    Effect.gen(function* () {
      const { tags, as, create } = setup();
      yield* create("posts", "public", ["shared", "open"]);
      const hidden = yield* create("notes", "private", ["shared", "secret"]);
      const all = tags.list({ limit: 10, offset: 0 });
      expect(keyed((yield* as(reader, all)).rows)).toEqual([
        ["open", 1],
        ["shared", 1],
      ]);
      expect((yield* as(stranger, all)).total).toBe(2);
      expect(keyed((yield* as(owner, all)).rows)).toEqual([
        ["open", 1],
        ["secret", 1],
        ["shared", 2],
      ]);
      // The hidden tag answers exactly as one that was never made.
      expect(yield* tagOf(as(reader, tags.get("secret")))).toEqual(Option.some("TagNotFound"));
      expect(yield* tagOf(as(reader, tags.get("never")))).toEqual(Option.some("TagNotFound"));
      expect(HashMap.size(yield* as(stranger, tags.ofNodes("notes", [hidden])))).toBe(0);
      expect(
        Array.map(yield* as(stranger, tags.suggest({ prefix: "S", limit: 10 })), ({ key }) => key),
      ).toEqual(["shared"]);
    }),
  );

  it.effect("orders by use and pages after it counts", () =>
    Effect.gen(function* () {
      const { tags, as, create } = setup();
      yield* create("posts", "public", ["a", "z"]);
      yield* create("notes", "public", ["b", "z"]);
      const page = yield* as(reader, tags.list({ limit: 2, offset: 0, orderBy: "count" }));
      expect([keyed(page.rows), page.total]).toEqual([
        [
          ["z", 2],
          ["a", 1],
        ],
        3,
      ]);
      expect(keyed((yield* as(reader, tags.list({ limit: 2, offset: 2 }))).rows)).toEqual([
        ["z", 2],
      ]);
    }),
  );

  it.effect("answers a readable node's tags, empty when it has none", () =>
    Effect.gen(function* () {
      const { tags, as, create } = setup();
      const tagged = yield* create("posts", "public", ["b", "a"]);
      const bare = yield* create("posts", "public", []);
      const found = yield* as(reader, tags.ofNodes("posts", [tagged, bare, "missing"]));
      const keys = HashMap.map(found, (some) => Array.map(some, ({ key }) => key));
      expect(
        HashMap.toEntries(keys).toSorted(([left], [right]) => left.localeCompare(right)),
      ).toEqual(
        [
          [tagged, ["a", "b"]],
          [bare, []],
        ].toSorted(([first], [second]) => String(first).localeCompare(String(second))),
      );
    }),
  );
});

describe("suggest", () => {
  it.effect("needs a viewer, and offers the corpus-write rung an unused tag", () =>
    Effect.gen(function* () {
      const { tags, store, as } = setup();
      yield* store.ensure([{ key: "unused", name: "Unused" }]);
      const typed = tags.suggest({ prefix: " UN", limit: 10 });
      expect(yield* tagOf(as(reader, typed))).toEqual(Option.some("Unauthorized"));
      expect(yield* as(stranger, typed)).toEqual([]);
      expect(Array.map(yield* as(curator, typed), ({ name }) => name)).toEqual(["Unused"]);
      expect((yield* as(curator, tags.get("unused"))).count).toBe(0);
    }),
  );
});

describe("curation", () => {
  it.effect("is the corpus-write rung's", () =>
    Effect.gen(function* () {
      const { tags, as, create, idOf } = setup();
      yield* create("posts", "public", ["a", "b"]);
      const [from, into] = [yield* idOf("a"), yield* idOf("b")];
      const answers = (who: Viewer) =>
        Effect.all(
          [
            tagOf(as(who, tags.rename(from, "x"))),
            tagOf(as(who, tags.merge({ from, into }))),
            tagOf(as(who, tags.delete(from))),
          ],
          { concurrency: 1 },
        );
      expect(yield* answers(owner)).toEqual(Array.replicate(Option.some("Forbidden"), 3));
      expect(yield* answers(reader)).toEqual(Array.replicate(Option.some("Unauthorized"), 3));
    }),
  );

  it.effect("merges: nodes of both kinds list under the survivor, once, and old keys follow", () =>
    Effect.gen(function* () {
      const { tags, as, create, idOf, listed, posts } = setup();
      const both = yield* create("posts", "public", ["Veg", "Vegetables"]);
      const old = yield* create("notes", "public", ["Veg"]);
      const [from, into] = [yield* idOf("veg"), yield* idOf("vegetables")];
      expect((yield* as(curator, tags.merge({ from, into }))).key).toBe("vegetables");
      const page = yield* as(reader, tags.get("veg"));
      expect([page.tag.key, page.count]).toEqual(["vegetables", 2]);
      expect(yield* as(reader, listed("posts", "vegetables"))).toEqual([both]);
      expect(yield* as(reader, listed("notes", "vegetables"))).toEqual([old]);
      expect(posts.chain.rows()).toHaveLength(1);
      // Typing the merged spelling again reaches the survivor.
      yield* as(owner, tags.set("notes", old, ["veg", "vegetables"]));
      expect((yield* as(reader, tags.list({ limit: 10, offset: 0 }))).total).toBe(1);
      expect(yield* tagOf(as(curator, tags.merge({ from, into })))).toEqual(
        Option.some("TagNotFound"),
      );
      expect((yield* as(curator, tags.merge({ from: into, into }))).id).toBe(into);
    }),
  );

  it.effect("renames: the old key follows, a held key is taken, and the tag can go back", () =>
    Effect.gen(function* () {
      const { tags, as, create, idOf } = setup();
      yield* create("posts", "public", ["Herbs", "Soil"]);
      const herbs = yield* idOf("herbs");
      yield* as(curator, tags.rename(herbs, "Culinary Herbs"));
      expect((yield* as(reader, tags.get("herbs"))).tag.name).toBe("Culinary Herbs");
      expect(yield* tagOf(as(curator, tags.rename(herbs, "soil")))).toEqual(
        Option.some("TagTaken"),
      );
      // Another tag may not take a key that still resolves elsewhere.
      expect(yield* tagOf(as(curator, tags.rename(yield* idOf("soil"), "Herbs")))).toEqual(
        Option.some("TagTaken"),
      );
      expect((yield* as(curator, tags.rename(herbs, "HERBS"))).key).toBe("herbs");
      expect((yield* as(reader, tags.get("culinary-herbs"))).tag.name).toBe("HERBS");
      expect(yield* tagOf(as(curator, tags.rename("missing", "x")))).toEqual(
        Option.some("TagNotFound"),
      );
    }),
  );

  it.effect("deletes a tag off every node, with its aliases", () =>
    Effect.gen(function* () {
      const { tags, store, as, create, idOf } = setup();
      yield* create("posts", "public", ["a", "b"]);
      const id = yield* idOf("a");
      yield* as(curator, tags.rename(id, "c"));
      yield* as(curator, tags.delete(id));
      expect(yield* store.byKey("a")).toEqual(Option.none());
      expect(keyed((yield* as(reader, tags.list({ limit: 10, offset: 0 }))).rows)).toEqual([
        ["b", 1],
      ]);
      expect(yield* tagOf(as(curator, tags.delete(id)))).toEqual(Option.some("TagNotFound"));
    }),
  );
});
