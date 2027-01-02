/**
 * The home timeline recipe (docs/participation.md → "A home timeline"): the
 * follower set and the silenced filter in one leaf's `list`, and two leaves
 * merged under one cursor.
 *
 * @module tests/home-timeline
 */

import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";
import { ownedAccess } from "../src/Access.ts";
import { always, and, eq, gt, gte, isIn, lt, lte, or, type ListFilter } from "../src/Filter.ts";
import { defineSocial, socialFollowers } from "../src/Social.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import { accountOf } from "../src/internal/plain-rows.ts";
import type { Viewer } from "../src/Viewer.ts";
import {
  makeInMemoryLeafStore,
  makeInMemorySocialStore,
  makeInMemoryVersionChain,
} from "../src/testing.ts";
import { gardeneriaPolicy, NOW } from "./fixtures.ts";

const READER = "u-reader";
/** Accounts whose follows need their approval. */
const LOCKED = "u-pending";

interface Cursor {
  readonly at: Date;
  readonly id: string;
}

const dateOf = (row: LeafRow): Date => {
  const at = row["createdAt"];
  if (!(at instanceof Date)) throw new TypeError("the row has no createdAt");
  return at;
};

const newestFirst: Order.Order<LeafRow> = Order.combine(
  Order.mapInput(Order.flip(Order.Number), (row: LeafRow) => dateOf(row).getTime()),
  Order.mapInput(Order.String, (row: LeafRow) => row.id),
);

const afterCursor = ({ at, id }: Cursor): ListFilter =>
  or(lt("createdAt", at), and(gte("createdAt", at), lte("createdAt", at), gt("id", id)));

const world = () => {
  let viewer: Viewer = Option.none();
  const request = Effect.sync(() => viewer);
  const socialStore = makeInMemorySocialStore();
  const followers = socialFollowers(socialStore);
  const social = defineSocial({
    store: socialStore,
    viewer: request,
    accounts: {
      visible: (_viewer, ids) => Effect.succeed(HashSet.fromIterable(ids)),
      approvalRequired: (_viewer, ids) =>
        Effect.succeed(HashSet.fromIterable(ids.filter((id) => id === LOCKED))),
    },
  });
  const leaf = (type: string) => {
    const chain = makeInMemoryVersionChain(type);
    return defineSubtype({
      type,
      access: ownedAccess(),
      chain,
      leaves: makeInMemoryLeafStore(chain, { columns: ["visibility", "createdAt"] }),
      viewer: request,
      policy: gardeneriaPolicy,
      followers,
      toResource: (row: LeafRow) => row,
    });
  };
  const posts = leaf("posts");
  const photos = leaf("photos");
  const as = <A, E>(who: string, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = Option.some({ id: who, role: "user" });
      return effect;
    });

  /** The recipe. */
  const timeline = Effect.fnUntraced(function* (limit: number, after: Option.Option<Cursor>) {
    const me = yield* accountOf(yield* request);
    const where = and(
      or(isIn("ownerId", followers.following(me.id)), eq("ownerId", me.id)),
      yield* social.silencedFilter("ownerId"),
      Option.match(after, { onNone: () => always, onSome: afterCursor }),
    );
    const pages = yield* Effect.forEach(
      [posts, photos],
      (leafOps) =>
        leafOps.list({
          where,
          orderBy: [{ column: "createdAt", direction: "desc" }],
          limit,
          offset: 0,
          total: false,
          includeDeleted: false,
        }),
      { concurrency: "unbounded" },
    );
    const merged = Array.sort(
      Array.flatMap(pages, (page) => page.rows),
      newestFirst,
    );
    const rows = Array.take(merged, limit);
    const more = merged.length > limit || pages.some((page) => page.more === true);

    return {
      rows,
      next: more
        ? Option.map(Array.last(rows), (row) => ({ at: dateOf(row), id: row.id }))
        : Option.none<Cursor>(),
    };
  });

  return { as, photos, posts, social, timeline };
};

type World = ReturnType<typeof world>;

const write = (
  { as, photos, posts }: World,
  kind: "posts" | "photos",
  id: string,
  owner: string,
  minutes: number,
  visibility = "public",
) =>
  as(
    owner,
    { photos, posts }[kind].create({
      id: Option.some(id),
      state: {
        visibility,
        createdAt: DateTime.toDate(DateTime.makeUnsafe(NOW.getTime() + minutes * 60_000)),
      },
    }),
  );

const everyone = ["u-followed", "u-stranger", "u-muted", "u-blocked", LOCKED, READER];

describe("the home timeline recipe", () => {
  it.effect("lists the followed and the reader, and nobody silenced, pending or unfollowed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW.getTime());
      const home = world();
      yield* Effect.forEach(
        everyone,
        (owner, index) => write(home, "posts", `p-${owner}`, owner, index),
        { concurrency: 1 },
      );
      yield* write(home, "posts", "p-for-followers", "u-followed", 10, "followers");
      yield* write(home, "posts", "p-private", "u-followed", 11, "private");
      yield* home.as(
        READER,
        Effect.all(
          [
            home.social.follow("u-followed"),
            home.social.follow("u-muted"),
            home.social.mute("u-muted"),
            home.social.follow("u-blocked"),
            home.social.block("u-blocked"),
            home.social.follow(LOCKED),
          ],
          { concurrency: 1 },
        ),
      );
      const { rows, next } = yield* home.as(READER, home.timeline(10, Option.none()));
      expect(rows.map((row) => row.id)).toEqual(["p-for-followers", `p-${READER}`, "p-u-followed"]);
      expect(next).toEqual(Option.none());
    }),
  );

  it.effect.each([1, 2, 3, 20])(
    "merges two kinds without a skip or a repeat, %i to a page",
    (limit) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW.getTime());
        const home = world();
        // Three share one moment across both kinds, so only the id orders them.
        const written = [
          ["posts", "a", 3],
          ["photos", "b", 2],
          ["posts", "c", 2],
          ["photos", "d", 2],
          ["posts", "e", 1],
          ["posts", "f", 0],
          ["photos", "g", -1],
        ] as const;
        yield* Effect.forEach(
          written,
          ([kind, id, minutes]) => write(home, kind, id, "u-followed", minutes),
          { concurrency: 1 },
        );
        yield* home.as(READER, home.social.follow("u-followed"));
        // One page past the last, which must add nothing.
        const { seen } = yield* home.as(
          READER,
          Effect.reduce(
            Array.range(0, Math.ceil(written.length / limit)),
            () => ({ seen: Array.empty<string>(), after: Option.some(Option.none<Cursor>()) }),
            (walked) =>
              Option.match(walked.after, {
                onNone: () => Effect.succeed(walked),
                onSome: (after) =>
                  Effect.map(home.timeline(limit, after), ({ rows, next }) => ({
                    seen: [...walked.seen, ...rows.map((row) => row.id)],
                    after: Option.map(next, Option.some),
                  })),
              }),
          ),
        );
        expect(seen).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
      }),
  );
});
