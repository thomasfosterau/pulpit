/**
 * The localised leaf store against PostgreSQL,
 * checked against the kernel's `makeInMemoryLeafStore({ localised: true })`
 * over the same writes: `list` over the `(id, locale)` rows (a node with no
 * locale is one `NULL`-locale row), the `locale` filter arm, `distinct`
 * over the locale rows, `listLocalised` choosing each node's most preferred
 * carried locale, and `get` / `getMany` over the shared rows.
 */

import { always, eq, locale, type ListFilter } from "@thomasfosterau/pulpit/Filter";
import type { LeafRow, ListOrder } from "@thomasfosterau/pulpit/Subtype";
import { makeInMemoryLeafStore, makeInMemoryVersionChain } from "@thomasfosterau/pulpit/testing";
import type { LocaleStates } from "@thomasfosterau/pulpit/VersionChain";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Order from "effect/Order";
import * as String from "effect/String";
import { beforeAll, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeLeafStores } from "../../src/LeafStore.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, owners, tables, tree, views } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const store = makeLeafStores({ tree, tables, views, owners, client: Db }).notes;

const memoryChain = makeInMemoryVersionChain("notes");
const memory = makeInMemoryLeafStore(memoryChain, {
  columns: ["title", "body", "summary", "heading"],
  localised: true,
});

const id = (count: number) =>
  `00000000-0000-4000-8000-${globalThis.String(count).padStart(12, "0")}`;

/** Each note: its shared title, and its locale level (`{}` for none). */
const notes: ReadonlyArray<readonly [number, string, LocaleStates]> = [
  [1, "one", { en: { heading: "One" }, fr: { heading: "Un" } }],
  [2, "two", { fr: { heading: "Deux" } }],
  [3, "three", {}],
  [4, "four", { de: { heading: "Vier" }, en: { heading: "Four" } }],
  [5, "five", { "en-AU": { heading: "Five, mate" } }],
];

beforeAll(() =>
  run(
    Effect.gen(function* () {
      yield* truncate;
      yield* Effect.forEach(
        notes,
        ([count, title, locales]) => {
          const input = {
            id: Option.some(id(count)),
            state: { title, body: null, summary: null },
            locales,
            actorId: Option.none(),
          };
          return Effect.andThen(chains.notes.create(input), memoryChain.create(input));
        },
        { concurrency: 1 },
      );
      // A later version drops note 1's French and edits its English.
      const update = {
        id: id(1),
        patch: { title: "one, edited" },
        locales: { en: { heading: "One!" }, fr: null },
        actorId: Option.none<string>(),
      };
      yield* Effect.andThen(chains.notes.update(update), memoryChain.update(update));
    }),
  ),
);

const decodeLocale = Schema.decodeUnknownSync(Schema.NullOr(Schema.String));

/** The fields both stores carry for a locale row, absent and `NULL` alike. */
const agreed = (row: LeafRow) => ({
  id: row.id,
  version: row.version,
  title: row["title"],
  locale: decodeLocale(row["locale"] ?? null),
  heading: row["heading"] ?? null,
});

const byIdThenLocale = Order.combine(
  Order.mapInput(String.Order, (row: ReturnType<typeof agreed>) => row.id),
  Order.mapInput(String.Order, (row: ReturnType<typeof agreed>) => row.locale ?? ""),
);

describe("the localised LeafStore agrees with the in-memory one", () => {
  const lists: ReadonlyArray<readonly [string, ListFilter, ReadonlyArray<ListOrder>]> = [
    ["every locale row, a node with none as one", always, []],
    ["the locale arm", locale(["en", "fr"]), []],
    ["a translated column", eq("heading", "Four"), []],
    ["ordered by the translated column", always, [{ column: "heading", direction: "asc" }]],
  ];
  it.live.each(lists)("list: %s", ([_name, where, orderBy]) =>
    Effect.gen(function* () {
      const query = { where, orderBy, limit: 100, offset: 0 };
      const fromSql = yield* run(store.list(query));
      const fromMemory = yield* memory.list(query);
      // The two order ties within a node (its locale rows) differently past the
      // closing id, so the rows are compared as a set when no key orders them.
      const rows = (page: { readonly rows: ReadonlyArray<LeafRow> }) =>
        Array.isReadonlyArrayNonEmpty(orderBy)
          ? Array.map(page.rows, agreed)
          : Array.sort(Array.map(page.rows, agreed), byIdThenLocale);
      expect({ total: fromSql.total, rows: rows(fromSql) }).toEqual({
        total: fromMemory.total,
        rows: rows(fromMemory),
      });
    }),
  );

  const preferences: ReadonlyArray<readonly [string, ReadonlyArray<string>, ListFilter]> = [
    ["English first", ["en", "fr"], always],
    ["French first", ["fr", "en"], always],
    ["German, then English", ["de", "en"], always],
    ["an exact tag only", ["en-AU"], always],
    ["none", [], always],
    ["a filter over the chosen rows", ["fr", "en"], eq("title", "four")],
  ];
  it.live.each(preferences)("listLocalised: %s", ([_name, locales, where]) =>
    Effect.gen(function* () {
      const query = { where, orderBy: [], limit: 100, offset: 0, locales };
      const fromSql = yield* run(store.listLocalised(query));
      const fromMemory = yield* memory.listLocalised(query);
      expect({ total: fromSql.total, rows: Array.map(fromSql.rows, agreed) }).toEqual({
        total: fromMemory.total,
        rows: Array.map(fromMemory.rows, agreed),
      });
    }),
  );

  it.live("listLocalised omits the node total and reports the next-row boundary", () =>
    Effect.gen(function* () {
      const cases = [
        { offset: 0, rows: 1, more: true },
        { offset: 2, rows: 1, more: false },
        { offset: 3, rows: 0, more: false },
      ];
      yield* Effect.forEach(
        cases,
        ({ offset, rows, more }) =>
          Effect.gen(function* () {
            const query = {
              where: always,
              orderBy: [],
              limit: 1,
              offset,
              locales: ["fr", "en"],
              total: false,
            } as const;
            const fromSql = yield* run(store.listLocalised(query));
            const fromMemory = yield* memory.listLocalised(query);
            expect({
              rows: Array.map(fromSql.rows, agreed),
              total: fromSql.total,
              more: fromSql.more,
            }).toEqual({
              rows: Array.map(fromMemory.rows, agreed),
              total: fromMemory.total,
              more: fromMemory.more,
            });
            expect(fromSql.rows).toHaveLength(rows);
            expect(fromSql.more).toBe(more);
            expect(fromSql.total).toBeUndefined();
          }),
        { concurrency: 1 },
      );
      const empty = {
        where: always,
        orderBy: [],
        limit: 1,
        offset: 0,
        locales: [],
        total: false,
      } as const;
      expect(yield* run(store.listLocalised(empty))).toEqual({ rows: [], more: false });
      expect(yield* memory.listLocalised(empty)).toEqual({ rows: [], more: false });
    }),
  );

  it.live("pins the fixture's shape, so agreement is never two empty pages", () =>
    Effect.gen(function* () {
      const all = yield* run(store.list({ where: always, orderBy: [], limit: 100, offset: 0 }));
      // Note 1's French was dropped; note 3 has no locale (one NULL row); note 4 has two.
      expect(all.total).toBe(6);
      const chosen = yield* run(
        store.listLocalised({
          where: always,
          orderBy: [],
          limit: 100,
          offset: 0,
          locales: ["fr", "en"],
        }),
      );
      expect(Array.map(chosen.rows, (row) => [row.id, row["locale"]])).toEqual([
        [id(1), "en"],
        [id(2), "fr"],
        [id(4), "en"],
      ]);
    }),
  );

  it.live("distinct reads over the locale rows", () =>
    Effect.gen(function* () {
      const query = { column: "heading", where: always, limit: 100, offset: 0 };
      expect(yield* run(store.distinct(query))).toEqual(yield* memory.distinct(query));
    }),
  );

  it.live("get / getMany read the shared rows, one per node", () =>
    Effect.gen(function* () {
      const fromSql = yield* run(store.getMany([id(1), id(2), id(3)]));
      expect(
        Array.sort(
          Array.map(fromSql, (row) => row.id),
          String.Order,
        ),
      ).toEqual([id(1), id(2), id(3)]);
      expect(Option.map(yield* run(store.get(id(4))), (row) => row["title"])).toEqual(
        Option.some("four"),
      );
      expect(HashSet.has(store.columns, "locale")).toBe(true);
    }),
  );
});
