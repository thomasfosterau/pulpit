/**
 * The tag store and branches against PostgreSQL, checked against the kernel's
 * `makeInMemoryTagStore` and `makeInMemoryTagBranch` over the same calls: the
 * aliases a rename and a merge leave, the taggings a merge folds together,
 * the `tagged` filter through a leaf store's `list`, and the counts of a leaf
 * view and of a publish-gated leaf under a scope. Beyond the fake, a malformed
 * id names nothing and purging a node takes its taggings.
 */

import { always, eq, never, type ListFilter } from "@thomasfosterau/pulpit/Filter";
import type { CountedTag, Tag, TagBranch, TagStore } from "@thomasfosterau/pulpit/Tags";
import { makeInMemoryTagBranch, makeInMemoryTagStore } from "@thomasfosterau/pulpit/testing";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as String from "effect/String";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import type { StoreError } from "../../src/internal/client.ts";
import { makeLeafStores } from "../../src/LeafStore.ts";
import { makePublications } from "../../src/Publication.ts";
import { makeTagBranch, makeTagStore } from "../../src/Tags.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, owners, tables, tagTables, tree, views } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const store = makeTagStore({ tables: tagTables, client: Db });
const { relations } = store;
const stores = makeLeafStores({ tree, tables, views, owners, relations, client: Db });
const branch = makeTagBranch({
  name: "posts",
  view: views.leaves.posts,
  owners,
  tables: tagTables,
  client: Db,
});
const gated = makePublications({
  views,
  pointer: "live",
  log: tables.pointers.live,
  live: views.pointers.live.leaves,
  owners,
  relations,
  client: Db,
}).posts;
const live = gated.tagBranch(tagTables);
let memory = makeInMemoryTagStore();

const node = (count: number) =>
  `00000000-0000-4000-8000-${globalThis.String(count).padStart(12, "0")}`;
const [n1 = "", n2 = "", n3 = ""] = Array.map([1, 2, 3], node);
const PAST = DateTime.toDate(DateTime.makeUnsafe("2020-01-01T00:00:00.000Z"));

/** Two published-style posts and a private one, with a link that shares their tags. */
beforeEach(() =>
  run(
    Effect.gen(function* () {
      memory = makeInMemoryTagStore();
      yield* truncate;
      yield* Effect.forEach(
        [
          [n1, "public"],
          [n2, "public"],
          [n3, "private"],
        ] as const,
        ([id, visibility]) =>
          chains.posts.create({
            id: Option.some(id),
            state: {
              title: id,
              visibility,
              draft: false,
              groupId: null,
              rank: null,
              score: null,
              publishedAt: null,
            },
            actorId: Option.none(),
          }),
        { concurrency: 1 },
      );
    }),
  ),
);

const named = (...names: ReadonlyArray<string>) =>
  Array.map(names, (name) => ({ key: name.toLowerCase(), name }));

/** Tag ids differ between the two stores; everything else must agree. */
const shown = ({ key, name }: Tag) => `${key}: ${name}`;

const idOf = <E, R>(tags: TagStore<E, R>, key: string) =>
  Effect.map(tags.byKey(key), Option.match({ onNone: () => node(99), onSome: ({ id }) => id }));

const tag = <E, R>(tags: TagStore<E, R>, nodeId: string, ...names: ReadonlyArray<string>) =>
  Effect.flatMap(tags.ensure(named(...names)), (held) =>
    tags.replace(
      nodeId,
      Array.map(held, ({ id }) => id),
    ),
  );

const all = { prefix: "", limit: 100, offset: 0 };

/** Everything a store answers about its tags and the three nodes. */
const observe = Effect.fnUntraced(function* <E, R>(
  tags: TagStore<E, R>,
  keys: ReadonlyArray<string> = [],
) {
  return {
    tags: Array.map(yield* tags.list(all), shown),
    nodes: Array.sort(
      Array.map(
        yield* tags.ofNodes([n1, n2, n3]),
        ({ nodeId, tag: held }) => `${nodeId} ${held.key}`,
      ),
      String.Order,
    ),
    keys: yield* Effect.forEach(keys, (key) => Effect.map(tags.byKey(key), Option.map(shown)), {
      concurrency: 1,
    }),
  };
});

/** What both stores are: the in-memory one needs nothing and never fails. */
type Tags = TagStore<StoreError, Db>;

/** Run one script over both stores, expect one answer, and give it back. */
const agree = <A>(script: (tags: Tags) => Effect.Effect<A, StoreError, Db>) =>
  Effect.gen(function* () {
    const fromSql = yield* run(script(store));
    expect(fromSql).toEqual(yield* run(script(memory)));

    return fromSql;
  });

describe("TagStore over PostgreSQL agrees with the in-memory store", () => {
  it.live("ensure answers in order, coins what is missing and keeps a stored name", () =>
    Effect.gen(function* () {
      const answers = yield* agree(
        Effect.fnUntraced(function* (tags: Tags) {
          const first = yield* tags.ensure(named("Veg", "Herbs"));
          const again = yield* tags.ensure(named("SOIL", "veg", "HERBS"));

          return [Array.map(first, shown), Array.map(again, shown), yield* observe(tags)];
        }),
      );
      expect(answers[1]).toEqual(["soil: SOIL", "veg: Veg", "herbs: Herbs"]);
    }),
  );

  it.live("replace makes a node's tags exactly these, skipping an id that names none", () =>
    Effect.gen(function* () {
      const seen = yield* agree(
        Effect.fnUntraced(function* (tags: Tags) {
          yield* tag(tags, n1, "a", "b");
          yield* tag(tags, n2, "b");
          yield* tag(tags, n1, "b", "c");
          yield* tags.replace(n2, [yield* idOf(tags, "a"), node(99), "not-a-uuid"]);
          const kept = yield* observe(tags);
          yield* tags.replace(n1, []);

          return [kept, yield* observe(tags)];
        }),
      );
      expect(Array.map(seen, ({ nodes }) => nodes)).toEqual([
        [`${n1} b`, `${n1} c`, `${n2} a`],
        [`${n2} a`],
      ]);
    }),
  );

  it.live("list pages a literal prefix in code point order", () =>
    Effect.gen(function* () {
      const pages = yield* agree(
        Effect.fnUntraced(function* (tags: Tags) {
          yield* tags.ensure(named("a%b", "a_b", "ab", "b", "a-b", "\u00e9", "a\ud83c\udf31"));
          return yield* Effect.forEach(
            [
              all,
              { ...all, prefix: "a" },
              { ...all, prefix: "a%" },
              { ...all, prefix: "a_" },
              { prefix: "a", limit: 2, offset: 1 },
            ],
            (page) => Effect.map(tags.list(page), Array.map(shown)),
            { concurrency: 1 },
          );
        }),
      );
      expect(Array.map(pages, (page) => page.length)).toEqual([7, 5, 1, 1, 2]);
    }),
  );

  it.live("rename leaves an alias, refuses a held key or alias, and can go back", () =>
    Effect.gen(function* () {
      const [outcomes] = yield* agree(
        Effect.fnUntraced(function* (tags: Tags) {
          yield* tag(tags, n1, "herbs", "soil");
          const id = yield* idOf(tags, "herbs");
          const soil = yield* idOf(tags, "soil");
          const steps = [
            { id, key: "culinary", name: "Culinary" },
            { id: soil, key: "herbs", name: "Herbs" },
            { id, key: "soil", name: "Soil" },
            { id, key: "culinary", name: "CULINARY" },
            { id, key: "herbs", name: "Herbs" },
            { id: node(99), key: "x", name: "x" },
          ];
          const answers = yield* Effect.forEach(steps, tags.rename, { concurrency: 1 });

          return [answers, yield* observe(tags, ["herbs", "culinary", "soil", "x"])] as const;
        }),
      );
      expect(outcomes).toEqual(["renamed", "taken", "taken", "renamed", "renamed", "missing"]);
    }),
  );

  it.live("merge folds taggings together once and carries every alias over", () =>
    Effect.gen(function* () {
      const [outcomes, seen] = yield* agree(
        Effect.fnUntraced(function* (tags: Tags) {
          yield* tag(tags, n1, "veg", "vegetables");
          yield* tag(tags, n2, "veg");
          yield* tag(tags, n3, "vegetables", "soil");
          const from = yield* idOf(tags, "veg");
          const into = yield* idOf(tags, "vegetables");
          yield* tags.rename({ id: from, key: "veggies", name: "Veggies" });
          const answers = yield* Effect.forEach(
            [
              [into, into],
              [from, node(99)],
              [node(99), into],
              [from, into],
              [from, into],
            ] as const,
            ([left, right]) => tags.merge(left, right),
            { concurrency: 1 },
          );
          // A key that follows the survivor coins no second tag.
          yield* tag(tags, n2, "veg");

          return [answers, yield* observe(tags, ["veg", "veggies", "vegetables"])] as const;
        }),
      );
      expect(outcomes).toEqual([false, false, false, true, false]);
      expect(seen.tags).toEqual(["soil: soil", "vegetables: vegetables"]);
      expect(seen.keys).toEqual(
        Array.replicate(Option.some("vegetables: vegetables"), seen.keys.length),
      );
    }),
  );

  it.live("delete drops the tag, its aliases and its taggings", () =>
    Effect.gen(function* () {
      const [outcomes] = yield* agree(
        Effect.fnUntraced(function* (tags: Tags) {
          yield* tag(tags, n1, "a", "b");
          const id = yield* idOf(tags, "a");
          yield* tags.rename({ id, key: "c", name: "c" });
          const answers = [yield* tags.delete(id), yield* tags.delete(id)];

          return [answers, yield* observe(tags, ["a", "b", "c"])] as const;
        }),
      );
      expect(outcomes).toEqual([true, false]);
    }),
  );
});

describe("beyond the fake", () => {
  it.live("a malformed id names nothing", () =>
    Effect.gen(function* () {
      const answers = yield* run(
        Effect.gen(function* () {
          yield* store.replace("nope", [node(1)]);

          const bad = "nope";
          return [
            yield* store.byId(bad),
            yield* store.ofNodes([bad]),
            yield* store.rename({ id: bad, key: "x", name: "x" }),
            yield* store.merge(bad, node(1)),
            yield* store.delete(bad),
            yield* branch.count({
              scope: always,
              headFor: never,
              tagId: Option.some(bad),
              prefix: "",
            }),
          ];
        }),
      );
      expect(answers).toEqual([Option.none(), [], "missing", false, false, []]);
    }),
  );

  it.live("purging a node takes its taggings and leaves the tag", () =>
    Effect.gen(function* () {
      yield* run(tag(store, n1, "a"));
      yield* run(chains.posts.purge(n1));
      const seen = yield* run(observe(store));
      expect([seen.tags, seen.nodes]).toEqual([["a: a"], []]);
    }),
  );

  it.live("the tagged filter narrows a leaf's list and its total", () =>
    Effect.gen(function* () {
      yield* run(tag(store, n1, "a", "b"));
      yield* run(tag(store, n3, "a"));
      const listed = (key: string) =>
        run(
          Effect.gen(function* () {
            const where = store.tagged(yield* idOf(store, key));
            const page = yield* stores.posts.list({ where, orderBy: [], limit: 10, offset: 0 });

            return [
              Array.sort(
                Array.map(page.rows, ({ id }) => id),
                String.Order,
              ),
              page.total,
            ];
          }),
        );
      expect(yield* listed("a")).toEqual([[n1, n3], 2]);
      expect(yield* listed("b")).toEqual([[n1], 1]);
      expect(yield* listed("never")).toEqual([[], 0]);
    }),
  );
});

interface Asked {
  readonly scope: ListFilter;
  readonly prefix: string;
  readonly key: Option.Option<string>;
}

const counts = (counted: ReadonlyArray<CountedTag>) =>
  Array.sort(
    Array.map(counted, ({ tag: held, count }) => `${held.key} ${globalThis.String(count)}`),
    String.Order,
  );
const ask = <E, R>(tags: TagStore<E, R>, on: TagBranch<E, R>, request: Asked) =>
  Effect.gen(function* () {
    const tagId = Option.isSome(request.key)
      ? Option.some(yield* idOf(tags, request.key.value))
      : Option.none<string>();

    return counts(
      yield* on.count({ scope: request.scope, headFor: never, tagId, prefix: request.prefix }),
    );
  });

describe("a tag branch counts inside the scope", () => {
  const seed = Effect.all(
    [
      tag(store, n1, "shared", "open"),
      tag(store, n2, "shared"),
      tag(store, n3, "shared", "secret"),
    ],
    { concurrency: 1 },
  );
  const scopes: ReadonlyArray<readonly [string, ListFilter, string, Option.Option<string>]> = [
    ["every row", always, "", Option.none()],
    ["public rows", eq("visibility", "public"), "", Option.none()],
    ["private rows", eq("visibility", "private"), "", Option.none()],
    ["no row", never, "", Option.none()],
    ["a prefix", always, "s", Option.none()],
    ["one tag", eq("visibility", "public"), "", Option.some("shared")],
    ["one hidden tag", eq("visibility", "public"), "", Option.some("secret")],
  ];

  it.live.each(scopes)("a leaf view: %s", ([_name, scope, prefix, key]) =>
    Effect.gen(function* () {
      yield* run(seed);
      yield* tag(memory, n1, "shared", "open");
      yield* tag(memory, n2, "shared");
      yield* tag(memory, n3, "shared", "secret");
      const { rows } = yield* run(
        stores.posts.list({ where: always, orderBy: [], limit: 10, offset: 0 }),
      );
      const reference = makeInMemoryTagBranch({ tags: memory, rows: () => rows, now: PAST });
      expect(yield* run(ask(store, branch, { scope, prefix, key }))).toEqual(
        yield* ask(memory, reference, { scope, prefix, key }),
      );
    }),
  );

  it.live("shows only what is public, so agreement is not vacuous", () =>
    Effect.gen(function* () {
      yield* run(seed);
      const counted = yield* run(
        branch.count({
          scope: eq("visibility", "public"),
          headFor: never,
          tagId: Option.none(),
          prefix: "",
        }),
      );
      expect(counts(counted)).toEqual(["open 1", "shared 2"]);
    }),
  );

  it.live("a gated leaf counts live rows for a reader and heads for who reads them", () =>
    Effect.gen(function* () {
      yield* run(seed);
      yield* run(
        gated.facts.record({
          id: n1,
          version: Option.some(0n),
          at: PAST,
          actorId: Option.none(),
          recordedAt: PAST,
        }),
      );
      const count = (headFor: ListFilter, scope: ListFilter) =>
        Effect.map(run(live.count({ scope, headFor, tagId: Option.none(), prefix: "" })), counts);
      expect(yield* count(never, always)).toEqual(["open 1", "shared 1"]);
      expect(yield* count(always, always)).toEqual(["open 1", "secret 1", "shared 3"]);
      expect(yield* count(always, eq("visibility", "public"))).toEqual(["open 1", "shared 2"]);
    }),
  );
});
