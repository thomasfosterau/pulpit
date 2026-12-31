/**
 * The membership and group-owner stores against the database,
 * checked against the kernel's `makeInMemoryMembershipStore` and
 * `makeInMemoryGroupOwners` over the same calls: active memberships and
 * pending invitations in one table, every membership read and write over
 * active rows alone, a direct add activating an invitation, `accept`,
 * `removeGroup` taking both statuses, `eraseAccount`'s one limit across
 * both, the `groupsOf` subquery, and `reassignOwner` in bounded batches.
 * Beyond the fakes, deleting a group or an account cascades.
 */

import { evaluate, isIn, type MemberSet } from "@thomasfosterau/pulpit/Filter";
import type { Invitation, Membership } from "@thomasfosterau/pulpit/Audience";
import {
  makeInMemoryGroupOwners,
  makeInMemoryMembershipStore,
} from "@thomasfosterau/pulpit/testing";
import { eq } from "@thomasfosterau/effect-orm/Expr";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as SqlError from "effect/sql/SqlError";
import * as String from "effect/String";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeGroupOwners, makeMembershipStore } from "../../src/Memberships.ts";
import { renderWhere } from "../../src/Filter.ts";
import { loose } from "../../src/internal/client.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, accounts, groups, memberships } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const store = makeMembershipStore({ table: memberships, client: Db });
let memory = makeInMemoryMembershipStore();
const owners = makeGroupOwners({
  table: groups,
  id: groups.id,
  owner: groups.ownerId,
  client: Db,
});
const seeded: ReadonlyArray<readonly [string, string]> = [
  ["g1", "ana"],
  ["g2", "ana"],
  ["g3", "ana"],
  ["g4", "ben"],
];
let memoryOwners = makeInMemoryGroupOwners(seeded);

const at = (minute: number) =>
  DateTime.toDate(
    DateTime.makeUnsafe(`2026-11-01T12:${globalThis.String(minute).padStart(2, "0")}:00.000Z`),
  );
const member = (
  groupId: string,
  accountId: string,
  minute: number,
  role: Membership["role"] = "member",
): Membership => ({
  groupId,
  accountId,
  role,
  at: at(minute),
});
const invitation = (
  groupId: string,
  accountId: string,
  invitedBy: string,
  minute: number,
): Invitation => ({
  groupId,
  accountId,
  role: "member",
  invitedBy,
  at: at(minute),
});

beforeEach(() =>
  run(
    Effect.gen(function* () {
      memory = makeInMemoryMembershipStore();
      memoryOwners = makeInMemoryGroupOwners(seeded);
      yield* truncate;
      const db = yield* Db;
      yield* db
        .insert(accounts)
        .values(Array.map(["ana", "ben", "cy", "dee", "eve", "fay", "gus"], (id) => ({ id })));
      yield* db.insert(groups).values(Array.map(seeded, ([id, ownerId]) => ({ id, ownerId })));
    }),
  ),
);

type Call<A, E> = {
  readonly sql: Effect.Effect<A, E, Db>;
  readonly memory: Effect.Effect<A>;
};
/** Each call in turn against both stores, every answer kept. */
const sequence = <A, E>(calls: ReadonlyArray<Call<A, E>>) =>
  Effect.forEach(
    calls,
    (call) =>
      Effect.gen(function* () {
        return { sql: yield* run(call.sql), memory: yield* call.memory };
      }),
    { concurrency: 1 },
  );
const agree = <A, E>(calls: ReadonlyArray<Call<A, E>>) =>
  Effect.gen(function* () {
    const answers = yield* sequence(calls);

    expect(Array.map(answers, (answer) => answer.sql)).toEqual(
      Array.map(answers, (answer) => answer.memory),
    );
    return Array.map(answers, (answer) => answer.sql);
  });

const membershipCalls = () => [
  {
    sql: store.add(member("g1", "ana", 1, "admin")),
    memory: memory.add(member("g1", "ana", 1, "admin")),
  },
  { sql: store.add(member("g1", "ben", 2)), memory: memory.add(member("g1", "ben", 2)) },
  { sql: store.add(member("g1", "ben", 3)), memory: memory.add(member("g1", "ben", 3)) },
  {
    sql: store.invite(invitation("g1", "cy", "ana", 4)),
    memory: memory.invite(invitation("g1", "cy", "ana", 4)),
  },
  {
    sql: store.invite(invitation("g1", "cy", "ana", 5)),
    memory: memory.invite(invitation("g1", "cy", "ana", 5)),
  },
  {
    sql: store.invite(invitation("g1", "ben", "ana", 5)),
    memory: memory.invite(invitation("g1", "ben", "ana", 5)),
  },
  {
    sql: store.invite(invitation("g1", "dee", "ana", 6)),
    memory: memory.invite(invitation("g1", "dee", "ana", 6)),
  },
  {
    sql: store.invite(invitation("g2", "dee", "ben", 6)),
    memory: memory.invite(invitation("g2", "dee", "ben", 6)),
  },
  { sql: store.add(member("g1", "dee", 7)), memory: memory.add(member("g1", "dee", 7)) },
];
const seedMemberships = () => agree(membershipCalls());

type Keyed = { readonly groupId: string; readonly accountId: string };
const byKey = Order.combine(
  Order.mapInput(String.Order, (row: Keyed) => row.groupId),
  Order.mapInput(String.Order, (row: Keyed) => row.accountId),
);
const storedRows = () =>
  Effect.gen(function* () {
    const rows = yield* run(
      Effect.gen(function* () {
        const db = yield* Db;
        return yield* db.select().from(memberships);
      }),
    );

    return {
      active: Array.sort(
        Array.map(
          Array.filter(rows, (row) => row.status === "active"),
          ({ groupId, accountId, role, at: since }) => ({ groupId, accountId, role, at: since }),
        ),
        byKey,
      ),
      pending: Array.sort(
        Array.map(
          Array.filter(rows, (row) => row.status === "pending"),
          ({ groupId, accountId, role, invitedBy, at: since }) => ({
            groupId,
            accountId,
            role,
            invitedBy: Option.getOrNull(invitedBy),
            at: since,
          }),
        ),
        byKey,
      ),
    };
  });
const expectSameRows = () =>
  Effect.gen(function* () {
    const rows = yield* storedRows();
    expect(rows.active).toEqual(Array.sort(memory.rows(), byKey));
    expect(rows.pending).toEqual(Array.sort(memory.pending(), byKey));
  });
/** The groups `set` holds: every group is a row of `groups`, so none is missed. */
const groupIds = (set: MemberSet) =>
  run(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* loose(db)
        .select({ id: groups.id })
        .from(groups)
        .where(renderWhere(isIn("id", set), { id: groups.id }, store.relations))
        .orderBy(groups.id);

      return Array.map(rows, (row) => row.id);
    }),
  );

describe("MembershipStore over the database agrees with the in-memory store", () => {
  it.live("add, invite and a direct add over an invitation", () =>
    Effect.gen(function* () {
      const answers = yield* seedMemberships();
      expect(answers).toEqual([true, true, false, true, false, false, true, true, true]);
      yield* expectSameRows();
    }),
  );

  it.live("membership reads take active rows alone; invitationOf reads the pending one", () =>
    Effect.gen(function* () {
      yield* seedMemberships();
      yield* agree([
        { sql: store.roleOf("g1", "ana"), memory: memory.roleOf("g1", "ana") },
        { sql: store.roleOf("g1", "cy"), memory: memory.roleOf("g1", "cy") },
      ]);
      yield* agree([
        { sql: store.isMember("ben", "g1"), memory: memory.isMember("ben", "g1") },
        { sql: store.isMember("cy", "g1"), memory: memory.isMember("cy", "g1") },
      ]);
      yield* agree([
        { sql: store.invitationOf("g1", "cy"), memory: memory.invitationOf("g1", "cy") },
        { sql: store.invitationOf("g1", "ben"), memory: memory.invitationOf("g1", "ben") },
      ]);
      expect(yield* run(store.roleOf("g1", "cy"))).toEqual(Option.none());
      expect(yield* groupIds(store.groupsOf("dee"))).toEqual(
        Array.filter(["g1", "g2", "g3", "g4"], (id) =>
          evaluate(isIn("id", memory.groupsOf("dee")), { id }, { now: at(0) }),
        ),
      );
      expect(yield* groupIds(store.groupsOf("dee"))).toEqual(["g1"]);
    }),
  );

  it.live("list and invitations are one page oldest first, with the total", () =>
    Effect.gen(function* () {
      yield* seedMemberships();
      const pages = [
        { limit: 10, offset: 0 },
        { limit: 2, offset: 1 },
        { limit: 5, offset: 9 },
      ];
      yield* agree(
        Array.map(pages, (page) => ({
          sql: store.list({ groupId: "g1", ...page }),
          memory: memory.list({ groupId: "g1", ...page }),
        })),
      );
      yield* agree([
        ...Array.map(pages, (page) => ({
          sql: store.invitations({ by: "group", groupId: "g1", ...page }),
          memory: memory.invitations({ by: "group", groupId: "g1", ...page }),
        })),
        {
          sql: store.invitations({ by: "account", accountId: "dee", limit: 5, offset: 0 }),
          memory: memory.invitations({ by: "account", accountId: "dee", limit: 5, offset: 0 }),
        },
      ]);
      expect((yield* run(store.list({ groupId: "g1", limit: 5, offset: 9 }))).total).toBe(3);
    }),
  );

  it.live("list and invitations can omit the total and report more", () =>
    Effect.gen(function* () {
      yield* seedMemberships();
      const pages = yield* agree([
        {
          sql: store.list({ groupId: "g1", limit: 1, offset: 0, total: false }),
          memory: memory.list({ groupId: "g1", limit: 1, offset: 0, total: false }),
        },
        {
          sql: store.list({ groupId: "g1", limit: 5, offset: 9, total: false }),
          memory: memory.list({ groupId: "g1", limit: 5, offset: 9, total: false }),
        },
        {
          sql: store.invitations({ by: "group", groupId: "g1", limit: 1, offset: 0, total: false }),
          memory: memory.invitations({
            by: "group",
            groupId: "g1",
            limit: 1,
            offset: 0,
            total: false,
          }),
        },
        {
          sql: store.invitations({ by: "group", groupId: "g1", limit: 5, offset: 9, total: false }),
          memory: memory.invitations({
            by: "group",
            groupId: "g1",
            limit: 5,
            offset: 9,
            total: false,
          }),
        },
      ]);
      expect(pages[0]?.more).toBe(true);
      expect(pages[0]?.total).toBeUndefined();
      expect(pages[1]).toEqual({ rows: [], more: false });
      expect(pages[2]?.more).toBe(false);
      expect(pages[2]?.total).toBeUndefined();
      expect(pages[3]).toEqual({ rows: [], more: false });
    }),
  );

  it.live("setRole, remove, accept and removeInvitation change only their status", () =>
    Effect.gen(function* () {
      yield* seedMemberships();
      const answers = yield* agree([
        { sql: store.setRole("g1", "ben", "admin"), memory: memory.setRole("g1", "ben", "admin") },
        { sql: store.setRole("g1", "ben", "admin"), memory: memory.setRole("g1", "ben", "admin") },
        { sql: store.setRole("g1", "cy", "admin"), memory: memory.setRole("g1", "cy", "admin") },
        { sql: store.remove("g1", "cy"), memory: memory.remove("g1", "cy") },
        { sql: store.accept("g1", "cy", at(20)), memory: memory.accept("g1", "cy", at(20)) },
        { sql: store.accept("g1", "cy", at(21)), memory: memory.accept("g1", "cy", at(21)) },
        { sql: store.removeInvitation("g2", "dee"), memory: memory.removeInvitation("g2", "dee") },
        { sql: store.removeInvitation("g1", "ben"), memory: memory.removeInvitation("g1", "ben") },
        { sql: store.remove("g1", "ben"), memory: memory.remove("g1", "ben") },
      ]);
      expect(answers).toEqual([true, false, false, false, true, false, true, false, true]);
      yield* expectSameRows();
    }),
  );

  it.live("removeGroup takes both statuses; eraseAccount counts both against one limit", () =>
    Effect.gen(function* () {
      yield* agree([
        {
          sql: store.invite(invitation("g3", "eve", "fay", 30)),
          memory: memory.invite(invitation("g3", "eve", "fay", 30)),
        },
        { sql: store.add(member("g3", "fay", 31)), memory: memory.add(member("g3", "fay", 31)) },
        {
          sql: store.invite(invitation("g4", "gus", "fay", 32)),
          memory: memory.invite(invitation("g4", "gus", "fay", 32)),
        },
        { sql: store.add(member("g4", "fay", 33)), memory: memory.add(member("g4", "fay", 33)) },
        {
          sql: store.invite(invitation("g2", "fay", "ana", 34)),
          memory: memory.invite(invitation("g2", "fay", "ana", 34)),
        },
      ]);
      expect(
        yield* agree([{ sql: store.removeGroup("g3"), memory: memory.removeGroup("g3") }]),
      ).toEqual([2]);
      expect(
        yield* agree([
          { sql: store.eraseAccount("fay", 2), memory: memory.eraseAccount("fay", 2) },
          { sql: store.eraseAccount("fay", 2), memory: memory.eraseAccount("fay", 2) },
          { sql: store.eraseAccount("fay", 2), memory: memory.eraseAccount("fay", 2) },
        ]),
      ).toEqual([2, 1, 0]);
      expect(yield* run(store.eraseAccount("ana", 0))).toBe(0);
      yield* expectSameRows();
    }),
  );
});

describe("GroupOwnerStore over the database agrees with the in-memory store", () => {
  it.live(
    "reassignOwner moves at most limit of the account's groups, by id, until none is left",
    () =>
      Effect.gen(function* () {
        expect(
          yield* agree([
            {
              sql: owners.reassignOwner("ana", "gus", 2),
              memory: memoryOwners.reassignOwner("ana", "gus", 2),
            },
            {
              sql: owners.reassignOwner("ana", "gus", 2),
              memory: memoryOwners.reassignOwner("ana", "gus", 2),
            },
            {
              sql: owners.reassignOwner("ana", "gus", 2),
              memory: memoryOwners.reassignOwner("ana", "gus", 2),
            },
          ]),
        ).toEqual([2, 1, 0]);
        yield* agree(
          Array.map(["g1", "g2", "g3", "g4", "g9"], (id) => ({
            sql: owners.ownerOf(id),
            memory: memoryOwners.ownerOf(id),
          })),
        );
        expect(yield* run(owners.reassignOwner("ben", "gus", 0))).toBe(0);
      }),
  );
});

describe("beyond the in-memory fakes", () => {
  it.live("deleting a group or an account takes its rows (the foreign keys cascade)", () =>
    Effect.gen(function* () {
      yield* run(store.add(member("g4", "eve", 40)));
      yield* run(store.invite(invitation("g2", "eve", "gus", 41)));
      yield* run(
        Effect.gen(function* () {
          const db = yield* Db;
          yield* db.deleteFrom(groups).where(eq(groups.id, "g4"));
          yield* db.deleteFrom(accounts).where(eq(accounts.id, "gus"));
        }),
      );
      const rows = yield* storedRows();
      expect(Array.filter(rows.active, (row) => row.groupId === "g4")).toEqual([]);
      expect(Array.filter(rows.pending, (row) => row.invitedBy === "gus")).toEqual([]);
    }),
  );

  it.live("isMember propagates a database failure", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        run(
          Effect.gen(function* () {
            const db = yield* Db;
            yield* db.sql`DROP TABLE pulpit_test.membership CASCADE`;
            return yield* store.isMember("ana", "g1");
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(SqlError.isSqlError(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined)).toBe(
        true,
      );
    }),
  );
});
