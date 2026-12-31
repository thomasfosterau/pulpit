/**
 * Hybrid search.
 *
 * - RRF fusion on fixed rankings: website's and gardeneria's `search.ts`
 *   fuse their branches as `Σ weight / (60 + rank)`.
 * - The reranker may reorder the fused candidates, never add or drop one.
 * - Every branch is handed the same scope, and a branch that ranks a row
 *   outside it fails `SearchScopeLeak` under `scopeCheckedBranch`.
 * - The embedding pipeline: enqueue on first insert, one batch per
 *   `embedPending`, and the sweep.
 *
 * @module tests/search
 */

import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as TestClock from "effect/testing/TestClock";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import {
  always,
  eq,
  never,
  type FilterRow,
  type ListFilter,
  memberValues,
  isIn,
} from "../src/Filter.ts";
import {
  applyReranking,
  embedPending,
  enqueueEmbeddings,
  fuseRankings,
  hybridSearch,
  hydrateSearchHits,
  RRF_K,
  searchHeadFor,
  searchScopeFilter,
  sweepEmbeddings,
  type EmbeddingModel,
  type FusedHit,
  type SearchBranch,
} from "../src/Search.ts";
import { ownedAccess } from "../src/Access.ts";
import { defineSubtype, type LeafRow, type SubtypeDefinition } from "../src/Subtype.ts";
import type { Viewer } from "../src/Viewer.ts";
import {
  makeInMemoryDocumentStore,
  makeInMemoryEmbeddingStore,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryPublication,
  makeInMemorySearchBranch,
  makeInMemoryVersionChain,
  scopeCheckedBranch,
} from "../src/testing.ts";
import { gardeneriaPolicy, member, moderator, NOW } from "./fixtures.ts";

const ids = (hits: ReadonlyArray<{ readonly id: string }>) => hits.map((hit) => hit.id);
const hitsOf = (...names: ReadonlyArray<string>) => names.map((id) => ({ id }));
const branches = (weight: number) => [
  { name: "text", hits: hitsOf("a") },
  { name: "vector", weight, hits: hitsOf("b") },
];

describe("fuseRankings", () => {
  it("scores each hit Σ weight / (k + rank) and orders by score, then id", () => {
    const fused = fuseRankings([
      { name: "text", hits: hitsOf("a", "b", "c") },
      { name: "vector", hits: hitsOf("c", "b") },
    ]);
    // c: 1/63 + 1/61 beats b: 1/62 + 1/62, and both beat a's lone first place.
    expect(ids(fused)).toEqual(["c", "b", "a"]);
    const [firstFusedHit, secondFusedHit, thirdFusedHit] = fused;
    expect(secondFusedHit).toEqual({
      id: "b",
      score: 1 / (RRF_K + 2) + 1 / (RRF_K + 2),
      ranks: { text: 2, vector: 2 },
    });
    expect(firstFusedHit?.score).toBeCloseTo(1 / (RRF_K + 3) + 1 / (RRF_K + 1));
    expect(thirdFusedHit).toEqual({ id: "a", score: 1 / (RRF_K + 1), ranks: { text: 1 } });
  });

  it("breaks a tie by id in code-point order", () => {
    const fused = fuseRankings([
      { name: "one", hits: hitsOf("b") },
      { name: "two", hits: hitsOf("a") },
    ]);
    expect(ids(fused)).toEqual(["a", "b"]);
  });

  it("weights a branch, and scores nothing for a weight that is not a finite non-negative number", () => {
    expect(ids(fuseRankings(branches(2)))).toEqual(["b", "a"]);
    Array.forEach([Number.NaN, -1, Number.POSITIVE_INFINITY], (weight) =>
      expect(fuseRankings(branches(weight)).find((hit) => hit.id === "b")?.score).toBe(0),
    );
  });

  it("keeps a repeated id's first rank, counts only perBranch hits, and caps at limit", () => {
    const fused = fuseRankings([{ name: "text", hits: hitsOf("a", "a", "b", "c") }], {
      perBranch: 2,
    });
    expect(fused).toEqual([
      { id: "a", score: 1 / (RRF_K + 1), ranks: { text: 1 } },
      { id: "b", score: 1 / (RRF_K + 2), ranks: { text: 2 } },
    ]);
    expect(ids(fuseRankings([{ name: "text", hits: hitsOf("a", "b") }], { limit: 1 }))).toEqual([
      "a",
    ]);
    Array.forEach([Number.NaN, Number.POSITIVE_INFINITY], (value) => {
      expect(
        ids(
          fuseRankings([{ name: "text", hits: hitsOf("a", "b", "c") }], {
            limit: value,
            perBranch: value,
          }),
        ),
      ).toEqual(["a", "b", "c"]);
    });
  });

  it("takes k, and falls back to RRF_K for a k that is not finite and positive", () => {
    const one = [{ name: "text", hits: hitsOf("a") }];
    expect(fuseRankings(one, { k: 1 })[0]?.score).toBe(1 / 2);
    expect(fuseRankings(one, { k: 0 })[0]?.score).toBe(1 / (RRF_K + 1));
  });

  it("fuses nothing to nothing", () => {
    expect(fuseRankings([])).toEqual([]);
    expect(fuseRankings([{ name: "text", hits: [] }])).toEqual([]);
  });
});

describe("applyReranking", () => {
  const candidates: ReadonlyArray<FusedHit> = ["a", "b", "c"].map((id, index) => ({
    id,
    score: 3 - index,
    ranks: {},
  }));

  it("puts the reranker's order first, then what it omitted in fused order", () => {
    expect(ids(applyReranking(candidates, ["c", "a"]))).toEqual(["c", "a", "b"]);
  });

  it("never adds an unknown id and never repeats one", () => {
    expect(ids(applyReranking(candidates, ["x", "b", "b"]))).toEqual(["b", "a", "c"]);
  });
});

describe("hybridSearch", () => {
  type Row = FilterRow & { readonly id: string };
  const rows: ReadonlyArray<Row> = [
    { id: "p-public", visibility: "public", title: "tomato soup", tag: "tomato" },
    { id: "p-private", visibility: "private", title: "tomato secret", tag: "tomato" },
    { id: "p-other", visibility: "public", title: "basil", tag: "tomato" },
  ];
  const text = makeInMemorySearchBranch({
    name: "text",
    rows: () => rows,
    score: (row, query) =>
      Option.filter(Option.liftPredicate(row["title"] ?? null, Predicate.isString), (title) =>
        title.includes(query),
      ).pipe(Option.map((title) => title.length)),
    now: NOW,
  });
  const tags = makeInMemorySearchBranch({
    name: "tags",
    rows: () => rows,
    score: (row, query) => (row["tag"] === query ? Option.some(1) : Option.none()),
    now: NOW,
  });
  const publicOnly: ListFilter = eq("visibility", "public");

  it.effect("hands every branch the same scope, so no branch ranks a hidden row", () =>
    Effect.gen(function* () {
      const asked: Array<unknown> = [];
      const spy = (branch: SearchBranch<never, never>) => ({
        ...branch,
        search: (request: Parameters<typeof branch.search>[0]) => {
          asked.push(request.scope);
          return branch.search(request);
        },
      });
      const search = hybridSearch({ branches: [spy(text), spy(tags)] });
      const hits = yield* search({ query: "tomato", scope: publicOnly, headFor: never, limit: 10 });
      expect(asked).toEqual([publicOnly, publicOnly]);
      expect(ids(hits)).toEqual(["p-public", "p-other"]);
      expect(
        ids(yield* search({ query: "tomato", scope: always, headFor: never, limit: 10 })),
      ).toContain("p-private");
      expect(yield* search({ query: "tomato", scope: never, headFor: never, limit: 10 })).toEqual(
        [],
      );
    }),
  );

  it.effect("asks no branch for an empty query, and caps the result at the limit", () =>
    Effect.gen(function* () {
      let called = 0;
      const counting: SearchBranch<never, never> = {
        ...text,
        search: (request) => Effect.suspend(() => ((called += 1), text.search(request))),
      };
      const search = hybridSearch({ branches: [counting, tags] });
      expect(yield* search({ query: "  ", scope: always, headFor: never, limit: 10 })).toEqual([]);
      expect(called).toBe(0);
      expect(
        yield* search({ query: "tomato", scope: always, headFor: never, limit: 1 }),
      ).toHaveLength(1);
    }),
  );

  it.effect("lets a reranker reorder the fused candidates and nothing more", () =>
    Effect.gen(function* () {
      let shown: ReadonlyArray<string> = [];
      const search = hybridSearch({
        branches: [text, tags],
        reranker: {
          rerank: (_, candidates) =>
            Effect.sync(() => {
              shown = ids(candidates);
              return ["p-other", "p-intruder"];
            }),
        },
      });
      const hits = yield* search({ query: "tomato", scope: publicOnly, headFor: never, limit: 10 });
      expect(shown).toEqual(["p-public", "p-other"]);
      expect(ids(hits)).toEqual(["p-other", "p-public"]);
    }),
  );

  it.effect("scopeCheckedBranch fails a branch that ranks a row outside its scope", () =>
    Effect.gen(function* () {
      const leaky: SearchBranch<never, never> = {
        name: "leaky",
        search: () => Effect.succeed(hitsOf("p-private")),
      };
      const checked = scopeCheckedBranch(leaky, { rows: () => rows, now: NOW });
      const exit = yield* Effect.exit(
        hybridSearch({ branches: [checked] })({
          query: "tomato",
          scope: publicOnly,
          headFor: never,
          limit: 10,
        }),
      );
      expect(
        Exit.isFailure(exit) && Option.getOrUndefined(Exit.findErrorOption(exit)),
      ).toMatchObject({ _tag: "SearchScopeLeak", branch: "leaky", id: "p-private" });
      // An unknown id fails too; an honest branch passes.
      const unknown = scopeCheckedBranch(
        { name: "ghost", search: () => Effect.succeed(hitsOf("nope")) },
        { rows: () => rows, now: NOW },
      );
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            unknown.search({ query: "x", scope: always, headFor: never, limit: 10 }),
          ),
        ),
      ).toBe(true);
      const honest = scopeCheckedBranch(text, { rows: () => rows, now: NOW });
      expect(
        ids(
          yield* honest.search({ query: "tomato", scope: publicOnly, headFor: never, limit: 10 }),
        ),
      ).toEqual(["p-public"]);
    }),
  );

  it.effect("the in-memory branch reads the follower set through the scope", () =>
    Effect.gen(function* () {
      const following = memberValues(["u-1"]);
      const followed: ReadonlyArray<Row> = [
        { id: "f-1", owner: "u-1", title: "tomato" },
        { id: "f-2", owner: "u-2", title: "tomato" },
      ];
      const branch = makeInMemorySearchBranch({
        name: "text",
        rows: () => followed,
        score: () => Option.some(1),
        now: NOW,
      });
      const scope = isIn("owner", following);
      expect(
        ids(yield* branch.search({ query: "tomato", scope, headFor: never, limit: 10 })),
      ).toEqual(["f-1"]);
    }),
  );
});
const runAt = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.andThen(TestClock.setTime(NOW.getTime()), effect);

describe("a publish-gated leaf's search ranks what list reads", () => {
  type Resource = { readonly id: string; readonly title: unknown };
  const setup = () => {
    const chain = makeInMemoryVersionChain("posts");
    const heads = makeInMemoryLeafStore(chain, { columns: ["title", "visibility", "draft"] });
    const publication = makeInMemoryPublication({ chain, leaves: heads, now: NOW });
    let viewer: Viewer = Option.some(member);
    const leaf: SubtypeDefinition<LeafRow, Resource, never, never> = {
      type: "posts",
      access: ownedAccess({ draft: true }),
      chain,
      leaves: publication.leaves,
      viewer: Effect.sync(() => viewer),
      policy: gardeneriaPolicy,
      followers: makeInMemoryFollowers([]),
      toResource: (row) => ({ id: row.id, title: row["title"] }),
      publication: { live: publication.live, facts: publication.facts },
    };
    const ops = defineSubtype(leaf);
    // A gated branch as a plain value: it ranks the rows `LiveView.list`
    // reads for the request's `headFor`, under its scope, in one pass.
    const branch: SearchBranch<never, never> = {
      name: "title",
      search: (request) =>
        Effect.map(
          publication.live.list({
            headFor: request.headFor,
            where: request.scope,
            orderBy: [],
            limit: 1000,
            offset: 0,
          }),
          (page) =>
            Array.take(
              Array.map(
                Array.filter(
                  page.rows,
                  (row) => Predicate.isString(row["title"]) && row["title"].includes(request.query),
                ),
                (row) => ({ id: row.id }),
              ),
              request.limit,
            ),
        ),
    };
    const search = hybridSearch({ branches: [branch] });
    /** What `viewer` finds for `query`: the scope and heads for them, hydrated through `getMany`. */
    const find = (as: Viewer, query: string) =>
      Effect.gen(function* () {
        viewer = as;
        const hits = yield* search({
          query,
          scope: searchScopeFilter(
            {
              access: leaf.access,
              columns: publication.leaves.columns,
              policy: leaf.policy,
              followers: leaf.followers,
            },
            as,
            { includeDeleted: false, where: always },
          ),
          headFor: searchHeadFor(leaf, as),
          limit: 10,
        });
        const shown = yield* hydrateSearchHits(ops, hits);

        return Array.map(shown, ({ resource }) => resource);
      });
    const seed = Effect.fn("seed")(function* () {
      viewer = Option.some(member);
      const state = { visibility: "public", draft: false };
      // p-1: live at "tomato", its head edited to "potato" and unpublished.
      yield* ops.create({ id: Option.some("p-1"), state: { ...state, title: "tomato" } });
      const lifecycle = yield* Effect.fromOption(ops.publication);
      yield* lifecycle.publish("p-1", {});
      yield* ops.update({ id: "p-1", patch: { title: "potato" } });
      // p-2: never published.
      yield* ops.create({ id: Option.some("p-2"), state: { ...state, title: "potato salad" } });
    });
    return { find, seed };
  };
  it.effect("the writer finds their unpublished head, the anonymous reader only the live row", () =>
    Effect.gen(function* () {
      const { find, seed } = setup();
      const found = yield* runAt(
        Effect.andThen(
          seed(),
          Effect.all(
            {
              writer: find(Option.some(member), "potato"),
              readerPotato: find(Option.none(), "potato"),
              readerTomato: find(Option.none(), "tomato"),
              writerTomato: find(Option.some(member), "tomato"),
            },
            { concurrency: 1 },
          ),
        ),
      );
      expect(found).toEqual({
        writer: [
          { id: "p-1", title: "potato" },
          { id: "p-2", title: "potato salad" },
        ],
        readerPotato: [],
        readerTomato: [{ id: "p-1", title: "tomato" }],
        writerTomato: [],
      });
    }),
  );

  it("searchHeadFor is the head choice list makes: every head by rung, own heads, else none", () => {
    const leaf = { access: ownedAccess({ draft: true }), policy: gardeneriaPolicy };
    expect(searchHeadFor(leaf, Option.none())).toEqual(never);
    expect(searchHeadFor(leaf, Option.some(member))).toEqual(eq("ownerId", member.id));
    expect(searchHeadFor(leaf, Option.some(moderator))).toEqual(always);
    const reference = { access: { kind: "reference" } as const, policy: gardeneriaPolicy };
    expect(searchHeadFor(reference, Option.some(member))).toEqual(never);
  });
});

const model: EmbeddingModel = { model: "embed-test", provider: "test", dimensions: 1 };

describe("the embedding pipeline", () => {
  type Doc = { readonly text: string };
  const setup = (batchSize = 2) => {
    const embeddings = makeInMemoryEmbeddingStore();
    const raw = makeInMemoryDocumentStore<Doc>();
    const documents = enqueueEmbeddings(raw, embeddings);
    const calls: Array<ReadonlyArray<string>> = [];
    const pipeline = {
      embeddings,
      documents,
      embedder: {
        model,
        embed: (texts: ReadonlyArray<string>) =>
          Effect.sync(() => {
            calls.push(texts);
            return texts.map((text) => [text.length]);
          }),
      },
      text: (document: Doc) => (document.text === "" ? Option.none() : Option.some(document.text)),
      batchSize,
    };
    return { embeddings, documents, calls, pipeline };
  };

  it.effect("queues a document on its first insert only", () =>
    Effect.gen(function* () {
      const { embeddings, documents } = setup();
      const first = yield* documents.put({ text: "hello" });
      yield* documents.put({ text: "hello" });
      expect(embeddings.queued()).toEqual([first.hash]);
    }),
  );

  it.effect("embeds one batch in one embedder call, and writes and dequeues it", () =>
    Effect.gen(function* () {
      const { embeddings, documents, calls, pipeline } = setup(2);
      const [firstDocumentPut, secondDocumentPut] = yield* Effect.forEach(
        ["one", "three", "fifteen"],
        (text) => documents.put({ text }),
        {
          concurrency: 1,
        },
      );
      const batch = yield* embedPending(pipeline);
      expect(batch).toEqual({ embedded: 2, discarded: 0 });
      expect(calls).toEqual([["one", "three"]]);
      expect(HashMap.get(embeddings.vectors(), firstDocumentPut?.hash ?? "")).toEqual(
        Option.some([3]),
      );
      expect(HashMap.has(embeddings.vectors(), secondDocumentPut?.hash ?? "")).toBe(true);
      expect(embeddings.queued()).toHaveLength(1);
    }),
  );

  it.effect("discards a pending document with no text rather than retrying it forever", () =>
    Effect.gen(function* () {
      const { embeddings, documents, calls, pipeline } = setup();
      yield* documents.put({ text: "" });
      expect(yield* embedPending(pipeline)).toEqual({ embedded: 0, discarded: 1 });
      expect(calls).toEqual([]);
      expect(embeddings.queued()).toEqual([]);
    }),
  );

  it.effect("fails EmbeddingMismatch and writes nothing when the embedder answers short", () =>
    Effect.gen(function* () {
      const { embeddings, documents, pipeline } = setup();
      yield* documents.put({ text: "one" });
      const exit = yield* Effect.exit(
        embedPending({ ...pipeline, embedder: { model, embed: () => Effect.succeed([]) } }),
      );
      expect(
        Exit.isFailure(exit) && Option.getOrUndefined(Exit.findErrorOption(exit)),
      ).toMatchObject({ _tag: "EmbeddingMismatch", expected: 1, received: 0 });
      expect(HashMap.size(embeddings.vectors())).toBe(0);
    }),
  );

  it.effect(
    "fails EmbeddingDimensionMismatch and writes nothing on a vector of the wrong length",
    () =>
      Effect.gen(function* () {
        const { embeddings, documents, pipeline } = setup();
        yield* documents.put({ text: "one" });
        const error = yield* Effect.flip(
          embedPending({
            ...pipeline,
            embedder: { model, embed: () => Effect.succeed([[1, 2]]) },
          }),
        );
        expect(error).toMatchObject({
          _tag: "EmbeddingDimensionMismatch",
          model: "embed-test",
          expected: 1,
          received: 2,
        });
        expect(HashMap.size(embeddings.vectors())).toBe(0);
      }),
  );

  it.effect("fails EmbeddingDimensionMismatch and writes nothing on a short vector", () =>
    Effect.gen(function* () {
      const { embeddings, documents, pipeline } = setup();
      yield* documents.put({ text: "one" });
      const error = yield* Effect.flip(
        embedPending({
          ...pipeline,
          embedder: { model, embed: () => Effect.succeed([[]]) },
        }),
      );
      expect(error).toMatchObject({
        _tag: "EmbeddingDimensionMismatch",
        model: "embed-test",
        expected: 1,
        received: 0,
      });
      expect(HashMap.size(embeddings.vectors())).toBe(0);
    }),
  );

  it.effect("fails InvalidEmbedding and writes nothing on non-finite components", () =>
    Effect.forEach(
      [Number.NaN, Infinity, -Infinity],
      (component) =>
        Effect.gen(function* () {
          const { embeddings, documents, pipeline } = setup();
          const { hash } = yield* documents.put({ text: "one" });
          const error = yield* Effect.flip(
            embedPending({
              ...pipeline,
              embedder: { model, embed: () => Effect.succeed([[component]]) },
            }),
          );
          expect(error).toMatchObject({
            _tag: "InvalidEmbedding",
            hash,
            reason: "vector contains a non-finite component",
          });
          expect(HashMap.size(embeddings.vectors())).toBe(0);
          expect(embeddings.queued()).toEqual([hash]);
        }),
      { concurrency: 1, discard: true },
    ),
  );

  it.effect("stores each vector's model, and re-embeds every document when the model changes", () =>
    Effect.gen(function* () {
      const { embeddings, documents, calls, pipeline } = setup(10);
      const [firstDocumentPut, secondDocumentPut] = yield* Effect.forEach(
        ["one", "three"],
        (text) => documents.put({ text }),
        {
          concurrency: 1,
        },
      );
      yield* sweepEmbeddings(pipeline, 10);
      expect(HashMap.get(embeddings.models(), firstDocumentPut?.hash ?? "")).toEqual(
        Option.some(model),
      );
      expect(yield* sweepEmbeddings(pipeline, 10)).toEqual({ embedded: 0, discarded: 0 });

      const next = {
        ...pipeline,
        embedder: { ...pipeline.embedder, model: { ...model, provider: "gateway" } },
      };
      expect(yield* sweepEmbeddings(next, 10)).toEqual({ embedded: 2, discarded: 0 });
      expect(calls).toEqual([
        ["one", "three"],
        ["one", "three"],
      ]);
      expect(HashMap.get(embeddings.models(), secondDocumentPut?.hash ?? "")).toEqual(
        Option.some({ ...model, provider: "gateway" }),
      );
      expect(yield* sweepEmbeddings(next, 10)).toEqual({ embedded: 0, discarded: 0 });
    }),
  );

  it.effect("sweeps batch by batch until the queue drains, or stops at maxBatches", () =>
    Effect.gen(function* () {
      const { embeddings, documents, calls, pipeline } = setup(2);
      yield* Effect.forEach(
        ["a", "bb", "ccc", "dddd", "eeeee"],
        (text) => documents.put({ text }),
        {
          concurrency: 1,
        },
      );
      expect(yield* sweepEmbeddings(pipeline, 2)).toEqual({ embedded: 4, discarded: 0 });
      expect(embeddings.queued()).toHaveLength(1);
      expect(yield* sweepEmbeddings(pipeline, 10)).toEqual({ embedded: 1, discarded: 0 });
      expect(calls).toHaveLength(3);
      expect(yield* sweepEmbeddings(pipeline, 10)).toEqual({ embedded: 0, discarded: 0 });
    }),
  );

  it.effect("runs exactly one batch when maxBatches is 1, or clamps below 1 to 1", () =>
    Effect.gen(function* () {
      const { documents, calls, pipeline } = setup(1);
      yield* Effect.forEach(["a", "bb", "ccc", "dddd"], (text) => documents.put({ text }), {
        concurrency: 1,
      });
      expect(yield* sweepEmbeddings(pipeline, 1)).toEqual({ embedded: 1, discarded: 0 });
      expect(yield* sweepEmbeddings(pipeline, 0)).toEqual({ embedded: 1, discarded: 0 });
      expect(calls).toHaveLength(2);
    }),
  );

  it.effect.each([Number.NaN, Number.POSITIVE_INFINITY])(
    "treats a non-finite maxBatches (%s) as the page cap",
    (maxBatches) =>
      Effect.gen(function* () {
        const { documents, calls, pipeline } = setup(1);
        yield* Effect.forEach(["a", "bb", "ccc", "dddd"], (text) => documents.put({ text }), {
          concurrency: 1,
        });
        expect(yield* sweepEmbeddings(pipeline, maxBatches)).toEqual({ embedded: 4, discarded: 0 });
        expect(calls).toHaveLength(4);
      }),
  );
});
