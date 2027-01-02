/**
 * The home timeline recipe's filter (docs/participation.md → "A home
 * timeline") through a leaf store that reads the social store's sets as
 * subqueries: followed and own posts, without a muted or blocked author, and
 * nothing at all from a store that doesn't know the relation.
 */

import { it } from "@effect/vitest";
import { ownedAccess } from "@thomasfosterau/pulpit/Access";
import { and, eq, isIn, or } from "@thomasfosterau/pulpit/Filter";
import { defineSocial, socialFollowers } from "@thomasfosterau/pulpit/Social";
import { defineSubtype, type LeafRow } from "@thomasfosterau/pulpit/Subtype";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import type { FilterRelations } from "../../src/Filter.ts";
import { makeLeafStores } from "../../src/LeafStore.ts";
import { makeSocialStore } from "../../src/Social.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate, withDb } from "../fixtures/database.ts";
import { accounts, Db, owners, relationships, tables, tree, views } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const READER = "reader";
const reader = Effect.succeedSome({ id: READER, role: "member" });
const socialStore = makeSocialStore({ table: relationships, client: Db });
const followers = socialFollowers(socialStore);
const social = defineSocial({ store: socialStore, viewer: reader });
const chains = makeVersionChains({ tree, tables, client: Db });
const noRung = () => false;
const at = DateTime.toDate(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"));

const storesKnowing = (relations: FilterRelations) =>
  makeLeafStores({ tree, tables, views, owners, client: Db, relations }).posts;
const postsOver = (leaves: ReturnType<typeof storesKnowing>) =>
  defineSubtype({
    type: "posts",
    access: ownedAccess(),
    chain: chains.posts,
    leaves,
    viewer: reader,
    policy: {
      canViewPrivate: noRung,
      canViewDeleted: noRung,
      canModerate: noRung,
      canWriteCorpus: noRung,
    },
    followers,
    toResource: (row: LeafRow) => row,
  });

const authors = ["followed", "stranger", "muted", "blocked", "pending", READER];
const id = (index: number) => `00000000-0000-4000-8000-00000000000${index}`;

const timeline = (relations: FilterRelations) =>
  Effect.gen(function* () {
    const page = yield* postsOver(storesKnowing(relations)).list({
      where: and(
        or(isIn("ownerId", followers.following(READER)), eq("ownerId", READER)),
        yield* social.silencedFilter("ownerId"),
      ),
      orderBy: [{ column: "createdAt", direction: "desc" }],
      limit: 10,
      offset: 0,
      total: false,
      includeDeleted: false,
    });

    return Array.map(page.rows, (row) => row.ownerId);
  });

describe("the home timeline over the database", () => {
  it.live("lists the followed and the reader, and fails closed without the relation", () =>
    Effect.gen(function* () {
      yield* run(truncate);
      yield* run(
        withDb((db) => db.insert(accounts).values(Array.map(authors, (name) => ({ id: name })))),
      );
      const leaves = storesKnowing(socialStore.relations);
      yield* Effect.forEach(
        authors,
        (owner, index) =>
          run(
            Effect.andThen(
              chains.posts.create({
                id: Option.some(id(index)),
                state: { title: owner, visibility: "public" },
                actorId: Option.some(owner),
              }),
              leaves.stampOwner(id(index), owner),
            ),
          ),
        { concurrency: 1 },
      );
      // A follow beside each mute and block, which is what the silenced filter is for.
      yield* Effect.forEach(
        [
          ["follow", "followed"],
          ["follow", "muted"],
          ["mute", "muted"],
          ["follow", "blocked"],
          ["block", "blocked"],
          ["follow_request", "pending"],
        ] as const,
        ([kind, to]) => run(socialStore.add({ kind, from: READER, to, at })),
        { concurrency: 1 },
      );

      expect(yield* run(timeline(socialStore.relations))).toEqual([READER, "followed"]);
      expect(yield* run(timeline({}))).toEqual([]);
    }),
  );
});
