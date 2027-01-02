/**
 * The kernel's keyset-paged feed over the PostgreSQL leaf store. A cursor
 * carries a `Date`, whole to the millisecond, while the database dates a row
 * to the microsecond: paging must still list every row once, in one order.
 */

import { ownedAccess } from "@thomasfosterau/pulpit/Access";
import { defineDiscovery } from "@thomasfosterau/pulpit/Discovery";
import { and, gt, gte, lt, lte, type ListFilter } from "@thomasfosterau/pulpit/Filter";
import type { LeafRow } from "@thomasfosterau/pulpit/Subtype";
import { nobodyFollows } from "@thomasfosterau/pulpit/Viewer";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeLeafStores } from "../../src/LeafStore.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, owners, tables, tree, views } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const leaves = makeLeafStores({ tree, tables, views, owners, client: Db }).posts;
const id = (count: number) => `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`;
const COUNT = 7;
const ids = Array.makeBy(COUNT, (index) => id(index));

const feedBy = (feedColumn: string) =>
  defineDiscovery({
    leaf: {
      type: "posts",
      access: ownedAccess(),
      chain: chains.posts,
      leaves,
      viewer: Effect.succeedNone,
      policy: {
        canViewPrivate: () => false,
        canViewDeleted: () => false,
        canModerate: () => false,
        canWriteCorpus: () => false,
      },
      followers: nobodyFollows,
      toResource: (row: LeafRow) => row,
    },
    paths: {
      canonicalOf: (node: string) => Effect.succeedSome(`/${node}`),
      canonicalOfMany: (nodes: ReadonlyArray<string>) =>
        Effect.succeed(HashMap.fromIterable(Array.map(nodes, (node) => [node, `/${node}`]))),
    },
    feedColumn,
    project: () => ({
      title: "",
      summary: Option.none(),
      image: Option.none(),
      schemaType: "Article",
      published: Option.none(),
      modified: Option.none(),
    }),
    serveable: () => true,
  });

const not = (filter: ListFilter): ListFilter => ({ _tag: "Not", filter });

/** Every id the feed lists, two to a page, following its cursors. */
const walk = (feedColumn: string) => {
  const { feed } = feedBy(feedColumn);
  const from = (
    after: Parameters<typeof feed>[0]["after"],
    seen: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlyArray<string>, Effect.Error<ReturnType<typeof feed>>, Db> =>
    Effect.flatMap(feed(after === undefined ? { limit: 2 } : { limit: 2, after }), (page) => {
      const listed = [...seen, ...Array.map(page.items, (item) => item.id)];
      return Option.isSome(page.next) && listed.length <= COUNT
        ? from(page.next.value, listed)
        : Effect.succeed(listed);
    });
  return from(undefined, []);
};

/** Seven posts created in one transaction, so `now()` dates them all alike. */
const seed = Effect.fn("seed")(function* () {
  yield* truncate;
  yield* Effect.forEach(
    ids,
    (node) =>
      chains.posts.create({
        id: Option.some(node),
        state: { title: node, visibility: "public" },
        actorId: Option.none(),
      }),
    { concurrency: 1 },
  );
});

/** Date post `n` as `12:00:00.000` and `micros(n)` microseconds. */
const publishAt = (micros: (count: number) => number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.forEach(
      ids,
      (node, index) =>
        sql`UPDATE pulpit_test.posts_version SET published_at =
          '2026-01-01T12:00:00Z'::timestamptz + ${micros(index)}::int * interval '1 microsecond'
          WHERE id = ${node}`,
      { concurrency: 1 },
    );
  }).pipe(Effect.orDie);

describe("the feed, dated to the microsecond", () => {
  it.live("lists every post written in one transaction", () =>
    Effect.gen(function* () {
      yield* run(seed());
      expect(yield* run(walk("createdAt"))).toEqual(ids);
    }),
  );

  it.live("orders posts of one millisecond by id, whatever their microseconds", () =>
    Effect.gen(function* () {
      yield* run(seed());
      yield* run(publishAt((count) => 100 + count * 100));
      expect(yield* run(walk("publishedAt"))).toEqual(ids);
    }),
  );
});

describe("a Date comparison reads the column to the millisecond", () => {
  it.live("the microseconds after the instant are still that instant", () =>
    Effect.gen(function* () {
      yield* run(seed());
      // Posts 0 to 3 fall in the instant's millisecond, and 4 to 6 in the next.
      yield* run(publishAt((count) => count * 300));
      const at = DateTime.toDate(DateTime.makeUnsafe("2026-01-01T12:00:00.000Z"));
      const matching = (where: ListFilter) =>
        Effect.map(
          run(leaves.list({ where, orderBy: [], limit: 50, offset: 0 })),
          (page) => page.rows.length,
        );
      expect(yield* matching(and(gte("publishedAt", at), lte("publishedAt", at)))).toBe(4);
      expect(yield* matching(gt("publishedAt", at))).toBe(3);
      expect(yield* matching(lt("publishedAt", at))).toBe(0);
      expect(yield* matching(not(lte("publishedAt", at)))).toBe(3);
      expect(yield* matching(not(gt("publishedAt", at)))).toBe(4);
    }),
  );
});
