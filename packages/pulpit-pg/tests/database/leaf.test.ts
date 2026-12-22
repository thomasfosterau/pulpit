/**
 * The kernel's `versionChainConformance` for a typed leaf: `Leaf.chain` over
 * effect-orm-domain's `InstanceRepository`, effect-domain's SQL transaction
 * and `makeLeafLog`, with every operation in a transaction the chain opens
 * itself. The faults are the version-chain suite's: a deleted level row, and
 * the race switch on the root tables.
 */

import { it } from "@effect/vitest";
import { SqlOutbox, SqlTransaction } from "@thomasfosterau/effect-domain";
import { Expr } from "@thomasfosterau/effect-orm";
import { InstanceRepository } from "@thomasfosterau/effect-orm-domain";
import { columnOf } from "@thomasfosterau/effect-orm-domain/VersionTree";
import { always, and, eq, ne } from "@thomasfosterau/pulpit/Filter";
import * as PulpitLeaf from "@thomasfosterau/pulpit/Leaf";
import {
  makeInMemoryLeafChain,
  makeInMemoryLeafStore,
  versionChainConformance,
} from "@thomasfosterau/pulpit/testing";
import type { LeafRow } from "@thomasfosterau/pulpit/Subtype";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import { describe, expect } from "vite-plus/test";
import { makeLeafLog } from "../../src/Leaf.ts";
import { makeLeafStore } from "../../src/LeafStore.ts";
import { testDatabase, truncate, withDb } from "../fixtures/database.ts";
import { Db, race } from "../fixtures/tree.ts";
import {
  articles,
  articleVersions,
  Items,
  owners,
  replies,
  stored,
  views,
} from "../fixtures/typed.ts";

const { exec, direct } = testDatabase();

const ports = Layer.mergeAll(
  SqlTransaction.layer,
  SqlOutbox.layer(),
  InstanceRepository.layer(Items, { ...stored, client: Db }),
);
/** Run a chain's effect on the test's client, outside any transaction of the test's. */
const run = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof ports> | Db | SqlClient.SqlClient>,
) => direct(Effect.provide(effect, ports));

const articleChain = PulpitLeaf.chain(articles, {
  log: makeLeafLog({ type: articles.type, ...stored, client: Db }),
});
const replyChain = PulpitLeaf.chain(replies, {
  log: makeLeafLog({ type: replies.type, ...stored, client: Db }),
});
const store = makeLeafStore({ type: articles.type, ...stored, views, owners, client: Db });

const deleteLevelRow = (id: string, version: bigint) =>
  withDb((db) =>
    db
      .deleteFrom(articleVersions)
      .where(
        Expr.and(
          Expr.eq(columnOf(articleVersions, "id"), id),
          Expr.eq(columnOf(articleVersions, "version"), version),
        ),
      ),
  );

versionChainConformance(
  {
    type: articles.type,
    make: () =>
      Effect.runPromise(
        Effect.as(exec(truncate), {
          chain: articleChain,
          dropState: (id, version) => Effect.runPromise(exec(deleteLevelRow(id, version))),
          raceNextAppend: (id) =>
            Effect.runPromise(exec(withDb((db) => db.insert(race).values({ id })))),
        }),
      ),
    run: (effect) => Effect.runPromiseExit(run(effect)),
  },
  { describe, it, expect },
);

describe("a typed leaf over the database — beyond the conformance suite", () => {
  const ID = "00000000-0000-4000-8000-0000000000b1";
  const OTHER = "00000000-0000-4000-8000-0000000000b2";
  const actorId = Option.some("u-editor");
  const postedAt = DateTime.toDate(DateTime.makeUnsafe(86_400_000));

  it.live("its view lists what the chain wrote: a permanent column, a date, a tombstone", () =>
    Effect.gen(function* () {
      yield* exec(truncate);
      yield* run(
        articleChain.create({
          id: Option.some(ID),
          state: { title: "A", postedAt },
          stable: { author: "ada" },
          actorId,
        }),
      );
      yield* run(articleChain.update({ id: ID, patch: { title: "B" }, actorId }));
      const listed = () =>
        exec(
          store.list({
            where: and(eq("author", "ada"), ne("action", "delete")),
            orderBy: [],
            limit: 10,
            offset: 0,
          }),
        );
      expect((yield* listed()).rows).toMatchObject([
        { id: ID, version: 1n, title: "B", body: null, author: "ada", postedAt },
      ]);
      const snapshot = yield* run(articleChain.getVersion(ID, 1n));
      expect(snapshot.state).toEqual({ title: "B", body: null, summary: null, postedAt });

      yield* run(articleChain.delete(ID, actorId));
      expect((yield* listed()).total).toBe(0);
      yield* run(articleChain.restore({ id: ID, patch: {}, actorId }));
      expect((yield* listed()).rows).toMatchObject([{ version: 3n, title: "B", author: "ada" }]);
    }),
  );

  it.live(
    "its locale rows read as the in-memory store's: own text, else the base's, and lineage",
    () =>
      Effect.gen(function* () {
        yield* exec(truncate);
        const memoryChain = makeInMemoryLeafChain(articles);
        const columns = ["title", "heading", "derivedFrom", "derivedFromRevision", "derivation"];
        const memory = makeInMemoryLeafStore(memoryChain, { columns, localised: true });
        const lineage = { derivedFrom: "en", derivedFromRevision: 0, derivation: "machine" };
        const creates = [
          {
            id: Option.some(ID),
            state: { title: "A" },
            locales: { en: { heading: "Tea" }, fr: { heading: "Thé", ...lineage }, de: lineage },
            actorId,
          },
          { id: Option.some(OTHER), state: { title: "B", heading: "Plain" }, actorId },
        ];
        yield* Effect.forEach(
          creates,
          (input) => Effect.andThen(run(articleChain.create(input)), memoryChain.create(input)),
          { concurrency: 1 },
        );
        const agreed = (rows: ReadonlyArray<LeafRow>) =>
          Arr.map(rows, (row) => [
            row.id,
            ...Arr.map(["locale", ...columns], (column) => row[column] ?? null),
          ]);
        const query = {
          where: always,
          orderBy: [{ column: "locale", direction: "asc" }] as const,
          limit: 10,
          offset: 0,
        };
        const all = yield* exec(store.list(query));
        expect(agreed(all.rows)).toEqual([
          [ID, "de", "A", "Tea", "en", 0, "machine"],
          [ID, "en", "A", "Tea", null, null, null],
          [ID, "fr", "A", "Thé", "en", 0, "machine"],
          [OTHER, null, "B", "Plain", null, null, null],
        ]);
        expect(agreed(all.rows)).toEqual(agreed((yield* memory.list(query)).rows));
        const french = { ...query, where: eq("heading", "Thé"), locales: ["fr"] };
        const chosen = agreed((yield* exec(store.listLocalised(french))).rows);
        expect(chosen).toHaveLength(1);
        expect(chosen).toEqual(agreed((yield* memory.listLocalised(french)).rows));
        const shared = Option.map(yield* exec(store.get(ID)), (row) => row["heading"]);
        expect(shared).toEqual(Option.some("Tea"));
        expect(Option.map(yield* memory.get(ID), (row) => row["heading"])).toEqual(shared);
        expect(
          Arr.filter(Arr.fromIterable(store.columns), (key) => /InLocale$|^locale./.test(key)),
        ).toEqual([]);
      }),
  );

  it("a type with no view is refused at module load", () => {
    expect(() => makeLeafStore({ type: "Missing", ...stored, views, owners, client: Db })).toThrow(
      /type "Missing" has no view/,
    );
  });

  it.live("leaves sharing an aggregate never read, list or purge each other's nodes", () =>
    Effect.gen(function* () {
      yield* exec(truncate);
      yield* run(replyChain.create({ id: Option.some(ID), state: { text: "Hi" }, actorId }));
      yield* run(articleChain.create({ id: Option.some(OTHER), state: { title: "A" }, actorId }));
      expect(yield* run(articleChain.head(ID))).toEqual(Option.none());
      expect(
        yield* Effect.flip(run(articleChain.update({ id: ID, patch: {}, actorId }))),
      ).toMatchObject({ _tag: "NodeNotFound", type: "Article", id: ID });
      const page = yield* run(articleChain.versions({ limit: 10 }));
      expect(page.rows.map(({ type, id }) => [type, id])).toEqual([["Article", OTHER]]);

      yield* run(articleChain.purge(ID));
      expect(Option.isSome(yield* run(replyChain.head(ID)))).toBe(true);
      yield* run(replyChain.purge("not-a-uuid"));
      yield* run(replyChain.purge(ID));
      expect(yield* run(replyChain.head(ID))).toEqual(Option.none());
    }),
  );
});
