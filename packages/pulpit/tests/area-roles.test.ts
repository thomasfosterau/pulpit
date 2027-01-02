/**
 * The area-role family against the in-memory store: who may give, change and
 * take away which role, what an area discloses to someone without a role in
 * it, and that a right held in one area opens no other.
 *
 * @module tests/area-roles
 */

import { Ladder } from "@thomasfosterau/effect-auth";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { defineAreaRoles, type Area } from "../src/AreaRoles.ts";
import { evaluate, isIn } from "../src/Filter.ts";
import type { Viewer } from "../src/Viewer.ts";
import { makeInMemoryAreaRoleStore } from "../src/testing.ts";

const general: Area = { type: "category", id: "general" };
const news: Area = { type: "category", id: "news" };
/** The same id as `general`, of another type. */
const group: Area = { type: "group", id: "general" };
const missing: Area = { type: "category", id: "nowhere" };
const AREAS = [general, news, group];

const at = (minute: number) => DateTime.toDate(DateTime.makeUnsafe(minute * 60_000));
const user = (id: string): Viewer => Option.some({ id, role: "user" });
const site: Viewer = Option.some({ id: "u-site", role: "admin" });
const page = { limit: 10, offset: 0 };

/** In `general`: an owner, a manager, a moderator, and one whose stored role left the ladder. */
const SEEDED = [
  ["u-owner", "owner"],
  ["u-manager", "manager"],
  ["u-mod", "moderator"],
  ["u-stale", "curator"],
] as const;

const world = Effect.fnUntraced(function* () {
  const store = makeInMemoryAreaRoleStore();
  let viewer: Viewer = Option.none();
  const roles = defineAreaRoles({
    store,
    ladder: Ladder.make(["moderator", "manager", "owner"]),
    manage: "manager",
    administers: (account) => account.role === "admin",
    exists: (area) =>
      Effect.succeed(AREAS.some(({ type, id }) => type === area.type && id === area.id)),
    viewer: Effect.sync(() => viewer),
  });
  yield* Effect.forEach(
    SEEDED,
    ([accountId, role], minute) =>
      store.assign({ area: general, accountId, role, at: at(minute) }, Option.none()),
    { concurrency: 1 },
  );

  return {
    store,
    as: (who: Viewer) => {
      viewer = who;
      return roles;
    },
  };
});

/** The effect's failure tag, or `ok`. */
const outcome = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.exit(effect), (exit) =>
    Exit.isSuccess(exit)
      ? "ok"
      : Option.match(Exit.findErrorOption(exit), {
          onNone: () => "defect",
          onSome: (error) => error._tag,
        }),
  );

describe("defineAreaRoles: who may change a role", () => {
  it.effect.each([
    // Above both the old role and the new one.
    ["an administrator gives the top role", site, "u-new", "owner", "ok"],
    ["an administrator changes the owner", site, "u-owner", "moderator", "ok"],
    ["the owner gives a role below its own", user("u-owner"), "u-new", "manager", "ok"],
    ["a manager gives a role below its own", user("u-manager"), "u-new", "moderator", "ok"],
    ["a manager replaces a role off the ladder", user("u-manager"), "u-stale", "moderator", "ok"],
    // Not above the new role.
    ["the owner can't name a second owner", user("u-owner"), "u-new", "owner", "Forbidden"],
    ["a manager can't name a peer", user("u-manager"), "u-new", "manager", "Forbidden"],
    ["a manager can't promote itself", user("u-manager"), "u-manager", "owner", "Forbidden"],
    // Not above the current role.
    ["a manager can't demote the owner", user("u-manager"), "u-owner", "moderator", "Forbidden"],
    // Not a manager at all.
    ["a moderator gives nothing", user("u-mod"), "u-new", "moderator", "Forbidden"],
    ["a role off the ladder gives nothing", user("u-stale"), "u-new", "moderator", "Forbidden"],
    ["a stranger gives nothing", user("u-new"), "u-new", "moderator", "Forbidden"],
    ["an anonymous viewer", Option.none(), "u-new", "moderator", "Unauthorized"],
    ["an empty id", user(""), "u-new", "moderator", "Unauthorized"],
  ] as const)("%s", ([_name, who, accountId, role, expected]) =>
    Effect.gen(function* () {
      const { store, as } = yield* world();
      const before = yield* store.roleOf(general, accountId);
      expect(yield* outcome(as(who).assign(general, accountId, role))).toBe(expected);
      expect(yield* store.roleOf(general, accountId)).toEqual(
        expected === "ok" ? Option.some(role) : before,
      );
    }),
  );

  it.effect("a role in one area changes nothing in another, even one with the same id", () =>
    Effect.gen(function* () {
      const { as } = yield* world();
      const owner = as(user("u-owner"));
      expect(yield* outcome(owner.assign(news, "u-new", "moderator"))).toBe("Forbidden");
      expect(yield* outcome(owner.assign(group, "u-new", "moderator"))).toBe("Forbidden");
    }),
  );

  it.effect("takes a role away only from below, and a missing one changes nothing", () =>
    Effect.gen(function* () {
      const { store, as } = yield* world();
      const manager = as(user("u-manager"));
      expect(yield* outcome(manager.revoke(general, "u-owner"))).toBe("Forbidden");
      expect(yield* outcome(manager.revoke(general, "u-manager"))).toBe("Forbidden");
      expect(yield* manager.revoke(general, "u-new")).toEqual({ changed: false });
      expect(yield* manager.revoke(general, "u-mod")).toEqual({ changed: true });
      expect(yield* store.roleOf(general, "u-mod")).toEqual(Option.none());
    }),
  );

  it.effect("giving the role already held keeps its date", () =>
    Effect.gen(function* () {
      const { store, as } = yield* world();
      const before = store.rows();
      const again = as(user("u-owner")).assign(general, "u-mod", "moderator");
      expect(yield* again).toEqual({ changed: false });
      expect(store.rows()).toEqual(before);
    }),
  );

  it.effect("anyone may give up their own role, the owner included", () =>
    Effect.gen(function* () {
      const { store, as } = yield* world();
      yield* as(user("u-owner")).resign(general);
      expect(yield* store.roleOf(general, "u-owner")).toEqual(Option.none());
      expect(yield* outcome(as(user("u-owner")).resign(general))).toBe("AreaRoleNotFound");
    }),
  );

  it.effect("a role raised after the check is not overwritten", () =>
    Effect.gen(function* () {
      const { store } = yield* world();
      // The manager's check reads a moderator; the owner promotes them before the write.
      const roles = defineAreaRoles({
        store: {
          ...store,
          assign: (assignment, from) =>
            Effect.andThen(
              store.assign({ ...assignment, role: "owner" }, from),
              store.assign(assignment, from),
            ),
        },
        ladder: Ladder.make(["helper", "moderator", "manager", "owner"]),
        manage: "manager",
        administers: () => false,
        exists: () => Effect.succeed(true),
        viewer: Effect.succeed(user("u-manager")),
      });
      expect(yield* outcome(roles.assign(general, "u-mod", "helper"))).toBe("AreaRoleChanged");
      expect(yield* store.roleOf(general, "u-mod")).toEqual(Option.some("owner"));
    }),
  );
});

describe("defineAreaRoles: what an area discloses", () => {
  it.effect("only an administrator learns that an area doesn't exist", () =>
    Effect.gen(function* () {
      const { as } = yield* world();
      const stranger = as(user("u-new"));
      expect(yield* outcome(stranger.list(missing, page))).toBe("Forbidden");
      expect(yield* outcome(stranger.list(general, page))).toBe("Forbidden");
      expect(yield* outcome(stranger.revoke(missing, "u-mod"))).toBe("Forbidden");
      expect(yield* outcome(as(site).list(missing, page))).toBe("AreaNotFound");
      expect(yield* outcome(as(site).assign(missing, "u-new", "owner"))).toBe("AreaNotFound");
    }),
  );

  it.effect("a holder lists the area's roles, and everyone their own", () =>
    Effect.gen(function* () {
      const { as } = yield* world();
      yield* as(site).assign(news, "u-mod", "owner");
      const listed = yield* as(user("u-mod")).list(general, page);
      expect(Array.map(listed.rows, (row) => row.accountId)).toEqual(
        Array.map(SEEDED, ([accountId]) => accountId),
      );
      const own = yield* as(user("u-mod")).mine(page);
      expect(Array.map(own.rows, (row) => [row.area.id, row.role])).toEqual([
        ["news", "owner"],
        ["general", "moderator"],
      ]);
      expect(yield* outcome(as(user("u-stale")).list(general, page))).toBe("Forbidden");
    }),
  );

  it.effect("the top role removes its own area's roles and no other's", () =>
    Effect.gen(function* () {
      const { store, as } = yield* world();
      yield* as(site).assign(group, "u-mod", "owner");
      expect(yield* outcome(as(user("u-manager")).removeArea(general))).toBe("Forbidden");
      expect(yield* as(user("u-owner")).removeArea(general)).toBe(SEEDED.length);
      expect(Array.map(store.rows(), (row) => row.area)).toEqual([group]);
    }),
  );
});

describe("holds and areasWhere", () => {
  it.effect("agree for every account, area and rung, and fail closed", () =>
    Effect.gen(function* () {
      const { as } = yield* world();
      const roles = as(site);
      yield* roles.assign(news, "u-mod", "owner");
      yield* roles.assign(group, "u-new", "moderator");
      const viewers = [
        ...Array.map(["u-owner", "u-manager", "u-mod", "u-stale", "u-new", ""], user),
        Option.none(),
        site,
      ];
      const cases = Array.flatMap(viewers, (viewer) =>
        Array.flatMap(AREAS, (area) =>
          Array.map(["moderator", "manager", "owner"] as const, (min) => ({ viewer, area, min })),
        ),
      );
      const held = yield* Effect.forEach(
        cases,
        ({ viewer, area, min }) => roles.holds(viewer, area, min),
        { concurrency: 1 },
      );
      const listed = Array.map(cases, ({ viewer, area, min }) =>
        evaluate(
          isIn("areaId", roles.areasWhere(viewer, area.type, min)),
          { areaId: area.id },
          { now: at(0) },
        ),
      );
      expect(listed).toEqual(held);
      // general: owner 3, manager 2, moderator 1. news: 3. group: 1. A site role counts for none.
      expect(held.filter((yes) => yes)).toHaveLength(10);
    }),
  );
});
