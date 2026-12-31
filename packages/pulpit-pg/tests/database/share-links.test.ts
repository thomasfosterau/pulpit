/**
 * The share link store against the database, checked against the kernel's
 * `makeInMemoryShareLinkStore` over the same writes: reads by token and id,
 * the two lists and their order, a changed expiry, deletes and
 * `limit`-sized erasure; then the unique token, a malformed id, and the
 * cascades when a node is purged or an account deleted.
 */

import { beforeEach, it } from "@effect/vitest";
import type { ShareLink } from "@thomasfosterau/pulpit/ShareLinks";
import { makeInMemoryShareLinkStore } from "@thomasfosterau/pulpit/testing";
import { eq } from "@thomasfosterau/effect-orm/Expr";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { makeShareLinkStore } from "../../src/ShareLinks.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate, withDb } from "../fixtures/database.ts";
import { accounts, Db, shareLinks, tables, tree } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const chains = makeVersionChains({ tree, tables, client: Db });
const store = makeShareLinkStore({ table: shareLinks, client: Db });
let memory = makeInMemoryShareLinkStore();

const uuid = (block: string, count: number) =>
  `00000000-0000-4000-${block}-${String(count).padStart(12, "0")}`;
const node = (count: number) => uuid("8000", count);
const linkId = (count: number) => uuid("b000", count);
const hash = (count: number) => String(count).padStart(64, "0");
const at = (minute: number) => DateTime.toDate(DateTime.makeUnsafe(minute * 60_000));

const link = (count: number, target: number, sharerId: string, minute: number): ShareLink => ({
  id: linkId(count),
  targetType: "notes",
  targetId: node(target),
  sharerId,
  shows: count === 1 ? "originals" : "content",
  createdAt: at(minute),
  expiresAt: count === 1 ? Option.some(at(90)) : Option.none(),
});
const LINKS = [
  link(1, 1, "u-1", 5),
  link(2, 1, "u-2", 7),
  link(3, 2, "u-1", 9),
  link(4, 1, "u-1", 5),
];

type Store = typeof store;
/** The same call on both stores: the answers must agree, and the shared one is returned. */
const both = <A, E>(call: (on: Store | typeof memory) => Effect.Effect<A, E, Db>) =>
  Effect.gen(function* () {
    const answer = yield* run(call(store));
    expect(answer).toEqual(yield* run(call(memory)));

    return answer;
  });
const page = { limit: 10, offset: 0 };
const mine = (sharerId: string) => both((on) => on.list({ by: { sharerId }, ...page }));

beforeEach(() =>
  Effect.gen(function* () {
    memory = makeInMemoryShareLinkStore();
    yield* run(truncate);
    yield* run(
      Effect.gen(function* () {
        yield* withDb((db) => db.insert(accounts).values([{ id: "u-1" }, { id: "u-2" }]));
        yield* Effect.forEach(
          [1, 2],
          (count) =>
            chains.notes.create({
              id: Option.some(node(count)),
              state: { body: "note" },
              actorId: Option.none(),
            }),
          { concurrency: 1 },
        );
      }),
    );
    yield* Effect.forEach(LINKS, (row, index) => both((on) => on.insert(row, hash(index))), {
      concurrency: 1,
    });
  }),
);

describe("makeShareLinkStore, against the in-memory store", () => {
  it.live("reads a link by its token's hash and by id", () =>
    Effect.gen(function* () {
      expect(yield* both((on) => on.byToken(hash(0)))).toEqual(Option.fromNullishOr(LINKS[0]));
      expect(yield* both((on) => on.byId(linkId(2)))).toEqual(Option.fromNullishOr(LINKS[1]));
      expect(yield* both((on) => on.byToken(hash(9)))).toEqual(Option.none());
      expect(yield* both((on) => on.byId("not-a-uuid"))).toEqual(Option.none());
    }),
  );

  it.live("lists an account's links and a node's, newest first and then by id", () =>
    Effect.gen(function* () {
      const own = yield* mine("u-1");
      expect(own.rows.map(({ id }) => id)).toEqual([linkId(3), linkId(1), linkId(4)]);
      const target = { targetType: "notes", targetId: node(1) };
      const all = yield* both((on) => on.list({ by: target, limit: 1, offset: 1 }));
      expect([all.rows.map(({ id }) => id), all.total]).toEqual([[linkId(1)], 3]);
      yield* both((on) => on.list({ by: target, limit: 1, offset: 9 }));
      yield* both((on) => on.list({ by: { ...target, targetType: "posts" }, ...page }));
      yield* both((on) => on.list({ by: { ...target, targetId: "nope" }, ...page }));
    }),
  );

  it.live("changes an expiry, deletes, and erases an account's links in batches", () =>
    Effect.gen(function* () {
      yield* both((on) => on.setExpiry(linkId(1), Option.none()));
      yield* both((on) => on.setExpiry(linkId(2), Option.some(at(30))));
      yield* both((on) => on.setExpiry("nope", Option.none()));
      yield* mine("u-1");
      yield* mine("u-2");
      expect(yield* both((on) => on.delete(linkId(2)))).toBe(true);
      expect(yield* both((on) => on.delete(linkId(2)))).toBe(false);
      expect(yield* both((on) => on.delete("nope"))).toBe(false);
      expect(yield* both((on) => on.eraseAccount("u-1", 2))).toBe(2);
      expect(yield* both((on) => on.eraseAccount("u-1", 2))).toBe(1);
      expect((yield* mine("u-1")).total).toBe(0);
    }),
  );
});

describe("the share link table", () => {
  it.live("holds a token's hash once", () =>
    Effect.gen(function* () {
      const again = yield* Effect.exit(run(store.insert(link(5, 1, "u-1", 1), hash(0))));
      expect(Exit.isFailure(again)).toBe(true);
    }),
  );

  it.live("loses a node's links when it is purged, and an account's when it is deleted", () =>
    Effect.gen(function* () {
      yield* run(chains.notes.purge(node(2)));
      expect(yield* run(store.byId(linkId(3)))).toEqual(Option.none());
      yield* run(withDb((db) => db.deleteFrom(accounts).where(eq(accounts.id, "u-1"))));
      const left = yield* run(
        store.list({ by: { targetType: "notes", targetId: node(1) }, ...page }),
      );
      expect(left.rows.map(({ id }) => id)).toEqual([linkId(2)]);
    }),
  );
});
