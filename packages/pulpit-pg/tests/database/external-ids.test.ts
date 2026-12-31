/**
 * The external-identifier store against PostgreSQL, checked
 * against the kernel's `makeInMemoryExternalIdStore` over the same calls:
 * `link`'s `"linked"` / `"present"` / `"taken"` on either unique key,
 * `lookup` as one bounded read, and `recordBaseline` replacing a baseline.
 * Beyond the fake, a node's purge cascades to its links.
 */

import { makeInMemoryExternalIdStore } from "@thomasfosterau/pulpit/testing";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as String from "effect/String";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeExternalIdStore } from "../../src/ExternalIds.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, externalIds, tables, tree } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const store = makeExternalIdStore({ table: externalIds, client: Db });
let memory = makeInMemoryExternalIdStore();

const node = (count: number) =>
  `00000000-0000-4000-8000-${globalThis.String(count).padStart(12, "0")}`;

beforeEach(() =>
  run(
    Effect.gen(function* () {
      memory = makeInMemoryExternalIdStore();
      yield* truncate;
      yield* Effect.forEach(
        [1, 2, 3, 4],
        (count) =>
          chains.links.create({
            id: Option.some(node(count)),
            state: { title: `link ${globalThis.String(count)}`, href: null },
            actorId: Option.none(),
          }),
        { concurrency: 1 },
      );
    }),
  ),
);

const byId = Order.mapInput(String.Order, ([id]: readonly [string, unknown]) => id);
const lookupBoth = (authority: string, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    return {
      sql: Array.sort(HashMap.toEntries(yield* run(store.lookup(authority, ids))), byId),
      memory: Array.sort(HashMap.toEntries(yield* memory.lookup(authority, ids)), byId),
    };
  });

const calls = [
  ["wikidata", "Q1", node(1)],
  ["wikidata", "Q1", node(1)],
  ["wikidata", "Q1", node(2)],
  ["wikidata", "Q2", node(1)],
  ["wikidata", "Q2", node(2)],
  ["doi", "10.1/x", node(1)],
  ["doi", "10.1/x", node(3)],
  ["isbn", "978-0", node(3)],
] as const;
const linkBoth = () =>
  Effect.gen(function* () {
    const fromSql = yield* run(
      Effect.forEach(calls, ([authority, id, target]) => store.link(authority, id, target), {
        concurrency: 1,
      }),
    );
    const fromMemory = yield* Effect.forEach(
      calls,
      ([authority, id, target]) => memory.link(authority, id, target),
      { concurrency: 1 },
    );

    return { fromSql, fromMemory };
  });

describe("ExternalIdStore over PostgreSQL agrees with the in-memory store", () => {
  it.live("link answers linked, present and taken on either unique key", () =>
    Effect.gen(function* () {
      const { fromSql, fromMemory } = yield* linkBoth();
      expect(fromSql).toEqual(fromMemory);
      expect(fromSql).toEqual([
        "linked",
        "present",
        "taken",
        "taken",
        "linked",
        "linked",
        "taken",
        "linked",
      ]);
    }),
  );

  it.live("lookup reads every named id of one authority, none for an unknown one", () =>
    Effect.gen(function* () {
      yield* linkBoth();
      const cases = [
        ["wikidata", ["Q1", "Q2", "Q9"]],
        ["doi", ["10.1/x", "Q1"]],
        ["isbn", []],
        ["nope", ["Q1"]],
      ] as const;
      const both = yield* Effect.all(
        Array.map(cases, ([authority, ids]) => lookupBoth(authority, ids)),
        { concurrency: "unbounded" },
      );
      expect(Array.map(both, (pair) => pair.sql)).toEqual(Array.map(both, (pair) => pair.memory));
      expect((yield* lookupBoth("wikidata", ["Q1", "Q2"])).sql).toHaveLength(2);
    }),
  );

  it.live("recordBaseline replaces a link's baseline; an unknown link stays absent", () =>
    Effect.gen(function* () {
      yield* linkBoth();
      const baseline = { title: "Q1's title", year: 1999, tags: ["a"], note: null };
      const writes = [
        ["wikidata", "Q1", baseline],
        ["wikidata", "Q1", { title: "again" }],
        ["wikidata", "Q9", baseline],
      ] as const;
      yield* run(
        Effect.forEach(
          writes,
          ([authority, id, value]) => store.recordBaseline(authority, id, value),
          {
            concurrency: 1,
          },
        ),
      );
      yield* Effect.forEach(
        writes,
        ([authority, id, value]) => memory.recordBaseline(authority, id, value),
        {
          concurrency: 1,
        },
      );
      const both = yield* lookupBoth("wikidata", ["Q1", "Q2", "Q9"]);
      expect(both.sql).toEqual(both.memory);
      expect(
        Option.flatMap(
          HashMap.get(yield* run(store.lookup("wikidata", ["Q1"])), "Q1"),
          (externalIdLink) => externalIdLink.baseline,
        ),
      ).toEqual(Option.some({ title: "again" }));
    }),
  );

  it.live("a node's purge takes its links (the foreign key cascades)", () =>
    Effect.gen(function* () {
      yield* linkBoth();
      yield* run(chains.links.purge(node(3)));
      expect(HashMap.size(yield* run(store.lookup("isbn", ["978-0"])))).toBe(0);
      expect(HashMap.size(yield* run(store.lookup("doi", ["10.1/x"])))).toBe(1);
    }),
  );
});
