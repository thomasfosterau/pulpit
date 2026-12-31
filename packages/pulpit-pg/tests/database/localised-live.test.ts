/**
 * A publish-gated localised leaf against PostgreSQL, checked
 * against the kernel's `makeInMemoryPublication` over a localised
 * `makeInMemoryLeafStore` with the same writes: the live view's `list`,
 * `distinct` and `listLocalised` over one row per locale of the version
 * each node is read at (its head for `headFor`, read off the shared head,
 * else its live version), and the gated store's locale rows with `draft`
 * computed as "no live row".
 */

import { always, eq, locale, never, type ListFilter } from "@thomasfosterau/pulpit/Filter";
import type { LeafRow, ListOrder } from "@thomasfosterau/pulpit/Subtype";
import {
  makeInMemoryLeafStore,
  makeInMemoryPublication,
  makeInMemoryVersionChain,
} from "@thomasfosterau/pulpit/testing";
import type { LocalePatch, LocaleStates } from "@thomasfosterau/pulpit/VersionChain";
import { sql } from "@thomasfosterau/effect-orm/Expr";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { beforeAll, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makePublications } from "../../src/Publication.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, owners, tables, tree, views } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const gated = makePublications({
  views,
  pointer: "live",
  log: tables.pointers.live,
  live: views.pointers.live.leaves,
  keyed: { views: views.keyed, live: views.pointers.live.keyed },
  owners,
  client: Db,
}).notes;

const memoryChain = makeInMemoryVersionChain("notes");
const memoryLeaves = makeInMemoryLeafStore(memoryChain, {
  columns: ["title", "body", "summary", "heading"],
  localised: true,
});
const memory = makeInMemoryPublication({ chain: memoryChain, leaves: memoryLeaves });

const id = (count: number) =>
  `00000000-0000-4000-8000-${globalThis.String(count).padStart(12, "0")}`;
const instant = (iso: string) => DateTime.toDate(DateTime.makeUnsafe(iso));
const PAST = instant("2020-01-01T00:00:00.000Z");
const FUTURE = instant("2100-01-01T00:00:00.000Z");
const RECORDED = instant("2019-06-01T00:00:00.000Z");

/** Each note: owner, its first version's locales then each later version's locale patch, and the fact recorded (version, at). */
const notes: ReadonlyArray<
  readonly [
    number,
    string,
    readonly [LocaleStates, ...ReadonlyArray<LocalePatch>],
    Option.Option<readonly [version: bigint, at: Date]>,
  ]
> = [
  // Live at v0 (en, fr); its head v1 edits en and drops fr.
  [
    1,
    "u-1",
    [
      { en: { heading: "One" }, fr: { heading: "Un" } },
      { en: { heading: "One!" }, fr: null },
    ],
    Option.some([0n, PAST]),
  ],
  // Never published.
  [2, "u-1", [{ fr: { heading: "Deux" } }], Option.none()],
  // Live, carrying no locale.
  [3, "u-2", [{}], Option.some([0n, PAST])],
  // Live at its head v1 (de, en).
  [
    4,
    "u-2",
    [{ de: { heading: "Vier" }, en: { heading: "Four" } }, { en: { heading: "Four!" } }],
    Option.some([1n, PAST]),
  ],
  // Only scheduled: not live yet.
  [5, "u-3", [{ "en-AU": { heading: "Five" } }], Option.some([0n, FUTURE])],
];

beforeAll(() =>
  Effect.gen(function* () {
    yield* run(truncate);
    yield* run(
      Effect.forEach(
        notes,
        ([count, owner, versions, fact]) =>
          Effect.gen(function* () {
            const [first, ...rest] = versions;
            const create = {
              id: Option.some(id(count)),
              state: { title: `note ${globalThis.String(count)}`, body: null, summary: null },
              locales: first,
              actorId: Option.some(owner),
            };
            yield* chains.notes.create(create);
            yield* memoryChain.create(create);
            yield* gated.leaves.stampOwner(id(count), owner);
            yield* memoryLeaves.stampOwner(id(count), owner);
            yield* Effect.forEach(
              rest,
              (locales) => {
                const update = { id: id(count), patch: {}, locales, actorId: Option.some(owner) };
                return Effect.andThen(chains.notes.update(update), memoryChain.update(update));
              },
              { concurrency: 1 },
            );
            yield* Effect.forEach(
              Option.toArray(fact),
              ([version, at]) => {
                const recorded = {
                  id: id(count),
                  version: Option.some(version),
                  at,
                  actorId: Option.some(owner),
                  recordedAt: RECORDED,
                };
                return Effect.andThen(gated.facts.record(recorded), memory.facts.record(recorded));
              },
              { concurrency: 1 },
            );
          }),
        { concurrency: 1 },
      ),
    );
  }),
);

const decodeText = Schema.decodeUnknownSync(Schema.NullOr(Schema.String));

/** The fields both stores carry for a locale row. */
const agreed = (row: LeafRow) => ({
  id: row.id,
  version: row.version,
  draft: row["draft"],
  locale: decodeText(row["locale"] ?? null),
  heading: decodeText(row["heading"] ?? null),
});

const byIdThenLocale = Order.combine(
  Order.mapInput(String.Order, (row: ReturnType<typeof agreed>) => row.id),
  Order.mapInput(String.Order, (row: ReturnType<typeof agreed>) => row.locale ?? ""),
);
/** Rows compared as a set when no key orders them (the two tie a node's locale rows differently). */
const rowsOf = (page: { readonly rows: ReadonlyArray<LeafRow> }, ordered: boolean) =>
  ordered ? Array.map(page.rows, agreed) : Array.sort(Array.map(page.rows, agreed), byIdThenLocale);

const heads: ReadonlyArray<readonly [string, ListFilter]> = [
  ["a reader (no heads)", never],
  ["u-1's heads", eq("ownerId", "u-1")],
  ["every head", always],
];
const chosen = (headFor: ListFilter) =>
  Effect.map(
    gated.live.listLocalised({
      headFor,
      where: always,
      orderBy: [],
      limit: 100,
      offset: 0,
      locales: ["fr", "en"],
    }),
    (page) => Array.map(page.rows, (row) => [row.id, row["locale"], row["heading"]]),
  );

describe("the localised live view agrees with the in-memory one", () => {
  const lists: ReadonlyArray<readonly [string, ListFilter, ReadonlyArray<ListOrder>]> = [
    ["every locale row", always, []],
    ["the locale arm", locale(["en", "fr"]), []],
    ["a translated column", eq("heading", "Four!"), []],
    ["ordered by the translated column", always, [{ column: "heading", direction: "asc" }]],
  ];
  const listCases = Array.flatMap(heads, ([who, headFor]) =>
    Array.map(lists, ([what, where, orderBy]) => [who, what, headFor, where, orderBy] as const),
  );
  it.live.each(listCases)("list, %s: %s", ([_who, _what, headFor, where, orderBy]) =>
    Effect.gen(function* () {
      const query = { headFor, where, orderBy, limit: 100, offset: 0 };
      const fromSql = yield* run(gated.live.list(query));
      const fromMemory = yield* memory.live.list(query);
      const ordered = Array.isReadonlyArrayNonEmpty(orderBy);
      expect({ total: fromSql.total, rows: rowsOf(fromSql, ordered) }).toEqual({
        total: fromMemory.total,
        rows: rowsOf(fromMemory, ordered),
      });
    }),
  );

  const preferences: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ["French first", ["fr", "en"]],
    ["English first", ["en", "fr"]],
    ["German, then English", ["de", "en"]],
    ["an exact tag only", ["en-AU"]],
    ["none", []],
  ];
  const localisedCases = Array.flatMap(heads, ([who, headFor]) =>
    Array.map(preferences, ([what, locales]) => [who, what, headFor, locales] as const),
  );
  it.live.each(localisedCases)("listLocalised, %s: %s", ([_who, _what, headFor, locales]) =>
    Effect.gen(function* () {
      const query = { headFor, where: always, orderBy: [], limit: 100, offset: 0, locales };
      const fromSql = yield* run(gated.live.listLocalised(query));
      const fromMemory = yield* memory.live.listLocalised(query);
      expect({ total: fromSql.total, rows: Array.map(fromSql.rows, agreed) }).toEqual({
        total: fromMemory.total,
        rows: Array.map(fromMemory.rows, agreed),
      });
    }),
  );

  it.live("listLocalised omits the total over the live rows", () =>
    Effect.gen(function* () {
      const query = {
        headFor: never,
        where: always,
        orderBy: [],
        limit: 1,
        offset: 0,
        locales: ["fr", "en"],
        total: false,
      } as const;
      const fromSql = yield* run(gated.live.listLocalised(query));
      const fromMemory = yield* memory.live.listLocalised(query);
      expect({
        rows: Array.map(fromSql.rows, agreed),
        total: fromSql.total,
        more: fromSql.more,
      }).toEqual({
        rows: Array.map(fromMemory.rows, agreed),
        total: fromMemory.total,
        more: fromMemory.more,
      });
      expect(fromSql.rows).toHaveLength(1);
      expect(fromSql.more).toBe(true);
      expect(fromSql.total).toBeUndefined();
    }),
  );

  it.live.each(heads)("distinct over the translated column, %s", ([_who, headFor]) =>
    Effect.gen(function* () {
      const query = { column: "heading", where: always, limit: 100, offset: 0, headFor };
      expect(yield* run(gated.live.distinct(query))).toEqual(yield* memory.live.distinct(query));
    }),
  );

  it.live(
    "reads the live locales for a reader and the head's for its owner (so agreement is not vacuous)",
    () =>
      Effect.gen(function* () {
        expect(yield* run(chosen(never))).toEqual([
          [id(1), "fr", "Un"],
          [id(4), "en", "Four!"],
        ]);
        expect(yield* run(chosen(eq("ownerId", "u-1")))).toEqual([
          [id(1), "en", "One!"],
          [id(2), "fr", "Deux"],
          [id(4), "en", "Four!"],
        ]);
      }),
  );

  it.live("get / getMany read the shared live row, one per node", () =>
    Effect.gen(function* () {
      const shown = yield* run(gated.live.getMany([id(1), id(2), id(3), id(5)]));
      expect(
        Array.sort(
          Array.map(shown, (row) => row.id),
          String.Order,
        ),
      ).toEqual([id(1), id(3)]);
    }),
  );
});

describe("a localised gated leaf's search branch", () => {
  it.live("ranks one hit per node over the shared rows a live list reads", () =>
    Effect.gen(function* () {
      const branch = gated.searchBranch({
        name: "title",
        rank: (columns, query) =>
          Option.map(Option.fromNullishOr(columns["title"]), (title) => ({
            matches: sql`strpos(${title}, ${query}) > 0`,
            score: sql`0`,
          })),
      });
      const hits = (headFor: ListFilter) =>
        run(branch.search({ query: "note", scope: always, headFor, limit: 10 }));
      // A reader: the live nodes only, each once whatever its locales.
      expect(yield* hits(never)).toEqual([{ id: id(1) }, { id: id(3) }, { id: id(4) }]);
      // u-1's heads add their unpublished node.
      expect(yield* hits(eq("ownerId", "u-1"))).toEqual([
        { id: id(1) },
        { id: id(2) },
        { id: id(3) },
        { id: id(4) },
      ]);
    }),
  );
});

describe("the localised gated store agrees with the in-memory one", () => {
  it.live("list reads the head's locale rows, draft computed as no live row", () =>
    Effect.gen(function* () {
      const query = { where: always, orderBy: [], limit: 100, offset: 0 };
      const fromSql = yield* run(gated.leaves.list(query));
      const fromMemory = yield* memory.leaves.list(query);
      expect({ total: fromSql.total, rows: rowsOf(fromSql, false) }).toEqual({
        total: fromMemory.total,
        rows: rowsOf(fromMemory, false),
      });
    }),
  );

  it.live("listLocalised chooses among the head's locales", () =>
    Effect.gen(function* () {
      const query = { where: always, orderBy: [], limit: 100, offset: 0, locales: ["fr", "en"] };
      const fromSql = yield* run(gated.leaves.listLocalised(query));
      const fromMemory = yield* memory.leaves.listLocalised(query);
      expect(Array.map(fromSql.rows, agreed)).toEqual(Array.map(fromMemory.rows, agreed));
    }),
  );
});
