/**
 * The kernel's `versionChainConformance` against the database: the `notes`
 * leaf's `VersionChain` port from `makeVersionChains`, over the fixture
 * tree's real tables. Each case starts from truncated tables, and each
 * operation runs (and commits) in a transaction of its own; on a server, the
 * suite's two-concurrent-writers case races two real transactions on the
 * root version table's `(id, version)` key.
 *
 * The harness's faults are real rows: `dropState` deletes the leaf level's
 * version row (a partial chain), and `raceNextAppend` arms the fixture's race
 * switch, so the next identity or root version insert for the node fails
 * with the unique violation a concurrent writer would raise.
 */

import { Expr } from "@thomasfosterau/effect-orm";
import { always, eq } from "@thomasfosterau/pulpit/Filter";
import { CurrentSite, siteChain, siteLeaves } from "@thomasfosterau/pulpit/Sites";
import { versionChainConformance } from "@thomasfosterau/pulpit/testing";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeLeafStores } from "../../src/LeafStore.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate, withDb } from "../fixtures/database.ts";
import { Db, owners, race, tables, tree, views } from "../fixtures/tree.ts";

const { transact, exec } = testDatabase();
const chains = makeVersionChains({ tree, tables, client: Db });
const stores = makeLeafStores({ tree, tables, views, owners, client: Db });
const notesVersion = tables.levels.notes.version;

versionChainConformance(
  {
    type: "notes",
    make: Effect.as(exec(truncate), {
      chain: chains.notes,
      dropState: (id, version) =>
        Effect.asVoid(
          exec(
            withDb((db) =>
              db
                .deleteFrom(notesVersion)
                .where(
                  Expr.and(Expr.eq(notesVersion.id, id), Expr.eq(notesVersion.version, version)),
                ),
            ),
          ),
        ),
      raceNextAppend: (id) => Effect.asVoid(exec(withDb((db) => db.insert(race).values({ id })))),
    }),
    run: transact,
  },
  { describe, it: it.live },
);

const onBlog = Effect.provideService(CurrentSite, "blog");
const onShop = Effect.provideService(CurrentSite, "shop");

describe("makeVersionChains over the database — beyond the conformance suite", () => {
  const ID = "00000000-0000-4000-8000-0000000000a1";
  const actorId = Option.some("u-editor");

  it.live("records actorId, proposedBy and change metadata on the root version row", () =>
    Effect.gen(function* () {
      yield* exec(truncate);
      yield* transact(
        chains.notes.create({
          id: Option.some(ID),
          state: { title: "A" },
          actorId,
          changeNote: "Created",
          minor: false,
        }),
      );
      yield* transact(
        chains.notes.update({
          id: ID,
          patch: { title: "B" },
          actorId,
          proposedBy: Option.some("u-contributor"),
          changeNote: "Edited",
          minor: true,
        }),
      );
      const version = tables.root.version;
      const rows = yield* transact(
        withDb((db) =>
          db
            .select({
              version: version.version,
              actor: version.actor,
              proposedBy: version.proposedBy,
              changeNote: version.changeNote,
              minor: version.minor,
            })
            .from(version)
            .where(Expr.eq(version.id, ID))
            .orderBy(version.version),
        ),
      );
      expect(rows).toEqual([
        {
          version: 0n,
          actor: Option.some("u-editor"),
          proposedBy: Option.none(),
          changeNote: Option.some("Created"),
          minor: Option.some(false),
        },
        {
          version: 1n,
          actor: Option.some("u-editor"),
          proposedBy: Option.some("u-contributor"),
          changeNote: Option.some("Edited"),
          minor: Option.some(true),
        },
      ]);
    }),
  );

  it.live("purge is scoped to the leaf: another leaf's node with the id survives", () =>
    Effect.gen(function* () {
      yield* exec(truncate);
      yield* transact(chains.links.create({ id: Option.some(ID), state: { href: "/x" }, actorId }));
      yield* transact(chains.notes.purge(ID));
      expect(Option.isSome(yield* transact(chains.links.head(ID)))).toBe(true);
      yield* transact(chains.links.purge(ID));
      expect(yield* transact(chains.links.head(ID))).toEqual(Option.none());
    }),
  );

  it.live("a leaf's port never reads another leaf's node", () =>
    Effect.gen(function* () {
      yield* exec(truncate);
      yield* transact(chains.links.create({ id: Option.some(ID), state: { href: "/x" }, actorId }));
      expect(yield* transact(chains.notes.head(ID))).toEqual(Option.none());
      const exit = yield* Effect.exit(
        transact(chains.notes.update({ id: ID, patch: {}, actorId })),
      );
      expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain("NodeNotFound");
    }),
  );

  it.live("stable columns are written once, and read beside every later version", () =>
    Effect.gen(function* () {
      yield* exec(truncate);
      yield* transact(
        chains.links.create({
          id: Option.some(ID),
          state: { href: "/a" },
          stable: { listId: "l-1" },
          actorId,
        }),
      );
      yield* transact(chains.links.update({ id: ID, patch: { href: "/b" }, actorId }));
      const row = yield* transact(stores.links.get(ID));
      expect(Option.getOrUndefined(row)).toMatchObject({ version: 1n, href: "/b", listId: "l-1" });
      const snapshot = yield* transact(chains.links.getVersion(ID, 0n));
      expect(snapshot.state).not.toHaveProperty("listId");
      const listed = yield* transact(
        stores.links.list({ where: eq("listId", "l-1"), orderBy: [], limit: 10, offset: 0 }),
      );
      expect(listed.rows.map((found) => found.id)).toEqual([ID]);
    }),
  );

  it.live("keeps each site to its own rows (SITE-001)", () =>
    Effect.gen(function* () {
      yield* exec(truncate);
      const column = "listId";
      const links = siteChain({
        type: "links",
        chain: chains.links,
        leaves: stores.links,
        column,
      });
      const rows = siteLeaves(stores.links, { column });
      const draft = (href: string) => ({ id: Option.none(), state: { href }, actorId });
      const mine = yield* transact(onBlog(links.create(draft("/a"))));
      const theirs = yield* transact(onShop(links.create(draft("/b"))));

      const all = { where: always, orderBy: [], limit: 10, offset: 0 };
      const page = yield* transact(onBlog(rows.list(all)));
      expect([page.total, page.rows.map((row) => row.id)]).toEqual([1, [mine.id]]);
      const hrefs = yield* transact(onBlog(rows.distinct({ ...all, column: "href" })));
      expect(hrefs.rows).toEqual(["/a"]);
      const taken = { id: theirs.id, patch: { href: "/c" }, actorId };
      expect((yield* Effect.flip(transact(onBlog(links.update(taken)))))._tag).toBe("NodeNotFound");
      const changes = yield* transact(onBlog(links.versions({ limit: 1 })));
      expect([changes.more, changes.rows.map((row) => row.id)]).toEqual([false, [mine.id]]);
    }),
  );
});
