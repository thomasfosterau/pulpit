/**
 * `SITE-001`: a type's stores wrapped for the current site are a sound chain
 * and view of that site's nodes, and answer for another site's as for none.
 *
 * @module tests/sites
 */

import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { ownedAccess } from "../src/Access.ts";
import { always, noMembers } from "../src/Filter.ts";
import {
  CurrentSite,
  siteChain,
  SiteDeclarationError,
  siteLeaves,
  siteLiveView,
} from "../src/Sites.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import type { Viewer } from "../src/Viewer.ts";
import {
  makeInMemoryLeafStore,
  makeInMemoryPublication,
  makeInMemoryVersionChain,
  versionChainConformance,
} from "../src/testing.ts";
import { gardeneriaPolicy, member, textOf } from "./fixtures.ts";

const ACTOR = Option.some(member.id);
const MINE = "00000000-0000-4000-8000-0000000000a1";
const THEIRS = "00000000-0000-4000-8000-0000000000b1";
const COLUMNS = ["title", "visibility", "siteId"];
const on = (site: string) => Effect.provideService(CurrentSite, site);
const everything = { where: always, orderBy: [], limit: 10, offset: 0 };

const stores = () => {
  const store = makeInMemoryVersionChain("posts");
  const rows = makeInMemoryLeafStore(store, { columns: COLUMNS });

  return {
    store,
    rows,
    chain: siteChain({ type: "posts", chain: store, leaves: rows }),
    leaves: siteLeaves(rows),
  };
};

versionChainConformance(
  {
    type: "posts",
    make: Effect.sync(() => {
      const { store, chain } = stores();
      return {
        chain,
        dropState: (id, version) => Effect.sync(() => store.dropState(id, version)),
        raceNextAppend: (id) => Effect.sync(() => store.raceNextAppend(id)),
      };
    }),
    run: (effect) => Effect.provideService(effect, CurrentSite, "blog"),
  },
  { describe, it: it.effect },
);

/** A node on each of two sites, each edited once. */
const seeded = Effect.fnUntraced(function* () {
  const made = stores();
  const write = Effect.fnUntraced(function* (id: string) {
    const state = { title: id, visibility: "public" };
    yield* made.chain.create({ id: Option.some(id), state, actorId: ACTOR });
    yield* made.chain.update({ id, patch: { title: `${id}!` }, actorId: ACTOR });
    yield* made.leaves.stampOwner(id, member.id);
  });
  yield* write(MINE).pipe(on("blog"));
  yield* write(THEIRS).pipe(on("shop"));

  return made;
});

describe("another site's node (SITE-001)", () => {
  it.effect("is missing from every read, and from each list's total", () =>
    Effect.gen(function* () {
      const { chain, leaves } = yield* seeded();

      expect(yield* leaves.get(THEIRS)).toEqual(Option.none());
      expect(yield* leaves.ownerOf(THEIRS)).toEqual(Option.none());
      expect(yield* leaves.ownerOf(MINE)).toEqual(Option.some(member.id));
      const many = yield* leaves.getMany([MINE, THEIRS]);
      expect(Array.map(many, (row) => row.id)).toEqual([MINE]);
      const page = yield* leaves.list(everything);
      expect([page.total, Array.map(page.rows, (row) => row.id)]).toEqual([1, [MINE]]);
      const titles = yield* leaves.distinct({ ...everything, column: "title" });
      expect(titles.rows).toEqual([`${MINE}!`]);
      expect(yield* chain.head(THEIRS)).toEqual(Option.none());
    }).pipe(on("blog")),
  );

  it.effect("refuses every operation as an unknown id does, and stays as it was", () =>
    Effect.gen(function* () {
      const { store, chain } = yield* seeded();
      const before = store.rows();
      const change = { id: THEIRS, patch: { title: "Taken" }, actorId: ACTOR };
      const notFound = [
        yield* Effect.flip(chain.update(change)),
        yield* Effect.flip(chain.restore(change)),
        yield* Effect.flip(chain.delete(THEIRS, ACTOR)),
        yield* Effect.flip(chain.history(THEIRS)),
      ];
      expect(Array.dedupe(Array.map(notFound, (error) => error._tag))).toEqual(["NodeNotFound"]);
      const noVersion = [
        yield* Effect.flip(chain.restoreVersion(THEIRS, 0n, ACTOR)),
        yield* Effect.flip(chain.getVersion(THEIRS, 0n)),
      ];
      expect(Array.dedupe(Array.map(noVersion, (error) => error._tag))).toEqual([
        "VersionNotFound",
      ]);
      yield* chain.purge(THEIRS);

      expect(store.rows()).toEqual(before);
    }).pipe(on("blog")),
  );

  it.effect("can't be reached by sending a site with a write", () =>
    Effect.gen(function* () {
      const { chain, rows } = yield* seeded();
      yield* chain.update({ id: MINE, patch: { siteId: "shop" }, actorId: ACTOR });
      yield* chain.restore({ id: MINE, patch: { siteId: "shop" }, actorId: ACTOR });
      const { id } = yield* chain.create({
        id: Option.none(),
        state: { siteId: "shop" },
        stable: { siteId: "shop" },
        actorId: ACTOR,
      });

      const sites = Array.map(yield* rows.getMany([MINE, id]), (row) => row["siteId"]);
      expect(sites).toEqual(["blog", "blog"]);
    }).pipe(on("blog")),
  );
});

describe("recent changes", () => {
  it.effect("fills each page past other sites' changes, and ends where the site's do", () =>
    Effect.gen(function* () {
      const { chain } = yield* seeded();
      const edits = Array.makeBy(5, (index) => ({
        id: THEIRS,
        patch: { title: `${index}` },
        actorId: ACTOR,
      }));
      yield* Effect.forEach(edits, chain.update, { concurrency: 1 }).pipe(on("shop"));

      const first = yield* chain.versions({ limit: 1 });
      expect(Array.map(first.rows, (row) => [row.id, row.version])).toEqual([[MINE, 1n]]);
      expect(first.more).toBe(true);
      const after = Option.getOrUndefined(Array.last(first.rows));
      const second = yield* chain.versions({ limit: 1, ...(after !== undefined && { after }) });
      expect(Array.map(second.rows, (row) => [row.id, row.version])).toEqual([[MINE, 0n]]);
      expect(second.more).toBe(false);
      expect(yield* chain.versions({ id: THEIRS, limit: 5 })).toEqual({ rows: [], more: false });
    }).pipe(on("blog")),
  );
});

describe("a publish-gated type over the wrapped stores", () => {
  it.effect("publishes, reads and lists inside the site alone", () =>
    Effect.gen(function* () {
      const { chain, leaves, store, rows } = yield* seeded();
      const log = makeInMemoryPublication({ chain: store, leaves: rows });
      const viewer: Effect.Effect<Viewer, never, CurrentSite> = Effect.succeedSome(member);
      const posts = defineSubtype({
        type: "posts",
        access: ownedAccess({ draft: false }),
        chain,
        leaves,
        publication: { live: siteLiveView(log.live), facts: log.facts },
        viewer,
        policy: gardeneriaPolicy,
        followers: {
          isFollower: () => Effect.succeed(false),
          following: () => noMembers,
        },
        toResource: (row: LeafRow) => textOf(row["title"] ?? null),
      });

      expect(yield* posts.get(MINE)).toBe(`${MINE}!`);
      expect((yield* Effect.flip(posts.get(THEIRS)))._tag).toBe("NodeNotFound");
      expect((yield* Effect.flip(posts.delete(THEIRS)))._tag).toBe("NodeNotFound");
      const page = yield* posts.list({
        limit: 10,
        offset: 0,
        includeDeleted: false,
        where: always,
      });
      expect(page.rows).toEqual([`${MINE}!`]);
    }).pipe(on("blog")),
  );
});

describe("a view with no site column", () => {
  it("is refused as the module loads", () => {
    const rows = makeInMemoryLeafStore(makeInMemoryVersionChain("posts"), { columns: ["title"] });

    expect(() => siteLeaves(rows)).toThrow(SiteDeclarationError);
    expect(siteLeaves(rows, { column: "title" }).columns).toBe(rows.columns);
  });
});
