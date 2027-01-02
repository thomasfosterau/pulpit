/**
 * The kernel's store services over this package's stores: a service's layer
 * is built once, outside any transaction, and its calls still join the
 * transaction they are made in.
 */

import { beforeEach, it } from "@effect/vitest";
import * as Stores from "@thomasfosterau/pulpit/Stores";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { makeAreaRoleStore } from "../../src/AreaRoles.ts";
import { testDatabase, truncate, withDb } from "../fixtures/database.ts";
import { accounts, areaRoles, Db } from "../fixtures/tree.ts";

const { direct, transact } = testDatabase();

const { layer, store } = Stores.AreaRoles;
const backend = layer(makeAreaRoleStore({ table: areaRoles, client: Db }));
const area = { type: "category", id: "general" };
const assign = (accountId: string) =>
  store.assign(
    { area, accountId, role: "moderator", at: DateTime.toDate(DateTime.makeUnsafe(0)) },
    Option.none(),
  );

beforeEach(() =>
  Effect.gen(function* () {
    yield* transact(truncate);
    yield* transact(withDb((db) => db.insert(accounts).values([{ id: "ana" }, { id: "ben" }])));
  }),
);

describe("a store service over the database", () => {
  it.live("a write in a transaction that fails is rolled back with it", () =>
    Effect.gen(function* () {
      yield* withDb((db) => db.transaction(assign("ana")));
      const failed = yield* Effect.exit(
        withDb((db) => db.transaction(Effect.andThen(assign("ben"), Effect.fail("refused")))),
      );

      expect(failed._tag).toBe("Failure");
      expect(yield* store.roleOf(area, "ana")).toEqual(Option.some("moderator"));
      expect(yield* store.roleOf(area, "ben")).toEqual(Option.none());
    }).pipe(Effect.provide(backend), direct),
  );

  it.live("the database's own error is the cause of a StoreFailure", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(assign("nobody"));

      expect(failure).toMatchObject({
        _tag: "StoreFailure",
        store: "AreaRoles",
        operation: "assign",
      });
      expect(failure.cause).toBeDefined();
    }).pipe(Effect.provide(backend), direct),
  );
});
