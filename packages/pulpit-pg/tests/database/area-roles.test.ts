/**
 * The area role store against the database, checked against the kernel's
 * `makeInMemoryAreaRoleStore` over the same calls. Beyond the fake: two
 * managers writing one role at once, the `areasOf` subquery, and deleting an
 * account.
 */

import { beforeEach, it } from "@effect/vitest";
import type { Area } from "@thomasfosterau/pulpit/AreaRoles";
import { evaluate, isIn } from "@thomasfosterau/pulpit/Filter";
import { makeInMemoryAreaRoleStore } from "@thomasfosterau/pulpit/testing";
import { eq } from "@thomasfosterau/effect-orm/Expr";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { makeAreaRoleStore } from "../../src/AreaRoles.ts";
import { renderWhere } from "../../src/Filter.ts";
import { loose } from "../../src/internal/client.ts";
import { testDatabase, truncate, withDb } from "../fixtures/database.ts";
import { accounts, areaRoles, Db, groups } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const store = makeAreaRoleStore({ table: areaRoles, client: Db });
let memory = makeInMemoryAreaRoleStore();

const at = (minute: number) => DateTime.toDate(DateTime.makeUnsafe(minute * 60_000));
const general: Area = { type: "category", id: "general" };
const news: Area = { type: "category", id: "news" };
const group: Area = { type: "group", id: "general" };

/** The same call on both stores: the answers must agree, and the shared one is returned. */
const both = <A, E>(call: (on: typeof store | typeof memory) => Effect.Effect<A, E, Db>) =>
  Effect.gen(function* () {
    const answer = yield* run(call(store));
    expect(answer).toEqual(yield* run(call(memory)));

    return answer;
  });
const give = (
  area: Area,
  accountId: string,
  role: string,
  minute: number,
  from: Option.Option<string> = Option.none(),
) => both((on) => on.assign({ area, accountId, role, at: at(minute) }, from));

beforeEach(() =>
  Effect.gen(function* () {
    memory = makeInMemoryAreaRoleStore();
    yield* run(truncate);
    yield* run(
      withDb((db) => db.insert(accounts).values([{ id: "ana" }, { id: "ben" }, { id: "cy" }])),
    );
    yield* give(general, "ben", "moderator", 2);
    yield* give(general, "ana", "owner", 1);
    yield* give(general, "cy", "moderator", 2);
    yield* give(news, "ana", "moderator", 1);
    yield* give(group, "ana", "moderator", 3);
  }),
);

describe("makeAreaRoleStore, against the in-memory store", () => {
  it.live("writes only over the role the caller read", () =>
    Effect.gen(function* () {
      const moderator = Option.some("moderator");
      expect(yield* give(general, "ben", "owner", 5)).toBe(false);
      expect(yield* give(general, "ben", "owner", 5, Option.some("owner"))).toBe(false);
      expect(yield* give(news, "ben", "owner", 5, moderator)).toBe(false);
      expect(yield* both((on) => on.roleOf(general, "ben"))).toEqual(moderator);
      expect(yield* give(general, "ben", "owner", 5, moderator)).toBe(true);
      expect(yield* both((on) => on.remove(general, "ben", "moderator"))).toBe(false);
      expect(yield* both((on) => on.remove(general, "ben", "owner"))).toBe(true);
      expect(yield* both((on) => on.roleOf(general, "ben"))).toEqual(Option.none());
      expect(yield* both((on) => on.roleOf(group, "ana"))).toEqual(moderator);
    }),
  );

  it.live("lists an area's roles and an account's, oldest first, in pages", () =>
    Effect.gen(function* () {
      const inGeneral = { by: "area", area: general } as const;
      const all = yield* both((on) => on.list({ ...inGeneral, limit: 10, offset: 0 }));
      expect(Array.map(all.rows, (row) => row.accountId)).toEqual(["ana", "ben", "cy"]);
      const mine = { by: "account", accountId: "ana" } as const;
      const own = yield* both((on) => on.list({ ...mine, limit: 10, offset: 0 }));
      expect(Array.map(own.rows, (row) => row.area)).toEqual([general, news, group]);
      yield* both((on) => on.list({ ...inGeneral, limit: 1, offset: 1 }));
      yield* both((on) => on.list({ ...inGeneral, limit: 1, offset: 9 }));
      yield* both((on) => on.list({ ...inGeneral, limit: 2, offset: 0, total: false }));
      yield* both((on) => on.list({ ...inGeneral, limit: 2, offset: 1, total: false }));
    }),
  );

  it.live("areasOf is read as a subquery, by type and role", () =>
    Effect.gen(function* () {
      yield* run(
        withDb((db) =>
          db.insert(groups).values([
            { id: "general", ownerId: "ana" },
            { id: "news", ownerId: "ana" },
          ]),
        ),
      );
      const cases = [
        ["ana", "category", ["moderator", "owner"]],
        ["ana", "category", ["owner"]],
        ["ana", "group", ["owner"]],
        ["ana", "category", []],
        ["ben", "category", ["moderator"]],
      ] as const;
      const answers = yield* Effect.forEach(
        cases,
        ([accountId, areaType, roles]) =>
          run(
            withDb((db) =>
              Effect.map(
                loose(db)
                  .select({ id: groups.id })
                  .from(groups)
                  .where(
                    renderWhere(
                      isIn("id", store.areasOf(accountId, areaType, roles)),
                      { id: groups.id },
                      store.relations,
                    ),
                  )
                  .orderBy(groups.id),
                Array.map((row) => row.id),
              ),
            ),
          ),
        { concurrency: 1 },
      );
      const expected = Array.map(cases, ([accountId, areaType, roles]) =>
        Array.filter(["general", "news"], (id) =>
          evaluate(isIn("id", memory.areasOf(accountId, areaType, roles)), { id }, { now: at(0) }),
        ),
      );
      expect(answers).toEqual(expected);
      expect(answers).toEqual([["general", "news"], ["general"], [], [], ["general"]]);
    }),
  );

  it.live("removes one area's roles, and erases an account's in batches", () =>
    Effect.gen(function* () {
      expect(yield* both((on) => on.removeArea(general))).toBe(3);
      expect(yield* both((on) => on.roleOf(group, "ana"))).toEqual(Option.some("moderator"));
      yield* give(general, "ana", "owner", 4);
      expect(yield* both((on) => on.eraseAccount("ana", 0))).toBe(0);
      expect(yield* both((on) => on.eraseAccount("ana", 2))).toBe(2);
      expect(yield* both((on) => on.eraseAccount("ana", 2))).toBe(1);
    }),
  );
});

/** Three writes over the same role of `ben`'s, at once. */
const over = (area: Area, from: Option.Option<string>) =>
  Effect.all(
    Array.map(["owner", "manager", "curator"], (role) =>
      run(store.assign({ area, accountId: "ben", role, at: at(9) }, from)),
    ),
    { concurrency: "unbounded" },
  );

describe("the area role table", () => {
  it.live("lets one of several simultaneous writes over the same role win", () =>
    Effect.gen(function* () {
      const changed = yield* over(general, Option.some("moderator"));
      expect(changed.filter((won) => won)).toHaveLength(1);
      const added = yield* over(news, Option.none());
      expect(added.filter((won) => won)).toHaveLength(1);
    }),
  );

  it.live("loses an account's roles when the account is deleted", () =>
    Effect.gen(function* () {
      yield* run(withDb((db) => db.deleteFrom(accounts).where(eq(accounts.id, "ana"))));
      expect(yield* run(store.roleOf(general, "ana"))).toEqual(Option.none());
    }),
  );
});
