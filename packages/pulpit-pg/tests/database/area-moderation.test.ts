/**
 * An area's moderators over the database: `areaModerators`' filter on a leaf
 * view and `targetModerators`' on the report table, whose subquery reads the
 * leaf view and, inside it, the area role table. Each list must hold exactly
 * the rows `admits` is true of.
 */

import { beforeEach, it } from "@effect/vitest";
import {
  areaModerators,
  targetModerators,
  type AreaRolesOps,
} from "@thomasfosterau/pulpit/AreaRoles";
import { always, noMembers } from "@thomasfosterau/pulpit/Filter";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { makeAreaRoleStore } from "../../src/AreaRoles.ts";
import { tableRelation } from "../../src/Filter.ts";
import { makeLeafStores, type StoreError } from "../../src/LeafStore.ts";
import { makeReportStore } from "../../src/Reports.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate, withDb } from "../fixtures/database.ts";
import { accounts, areaRoles, Db, owners, reports, tables, tree, views } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const areaRoleStore = makeAreaRoleStore({ table: areaRoles, client: Db });
const relations = {
  ...areaRoleStore.relations,
  postRows: tableRelation(views.leaves.posts, "id"),
};
const chains = makeVersionChains({ tree, tables, client: Db });
const leaves = makeLeafStores({ tree, tables, views, owners, relations, client: Db });
const reportStore = makeReportStore({
  table: reports,
  identity: tables.root.identity,
  relations,
  client: Db,
});

const since = DateTime.toDate(DateTime.makeUnsafe(0));
/** `defineAreaRoles`' two reads for one role, straight off the store under test. */
const roles: Pick<AreaRolesOps<"moderator", StoreError, Db>, "holds" | "areasWhere"> = {
  holds: (viewer, area) =>
    Option.match(viewer, {
      onNone: () => Effect.succeed(false),
      onSome: ({ id }) => Effect.map(areaRoleStore.roleOf(area, id), Option.contains("moderator")),
    }),
  areasWhere: (viewer, areaType) =>
    Option.match(viewer, {
      onNone: () => noMembers,
      onSome: ({ id }) => areaRoleStore.areasOf(id, areaType, ["moderator"]),
    }),
};
// The post tree's `groupId` stands in for a category column.
const byGroup = areaModerators({
  roles,
  areaType: "group",
  column: "groupId",
  min: "moderator",
});
const byPost = targetModerators({
  posts: { leaves: leaves.posts, moderators: byGroup, relation: "postRows" },
});

const ids = (prefix: string) => (count: number) =>
  `00000000-0000-4000-${prefix}-${String(count).padStart(12, "0")}`;
const node = ids("8000");
const reportId = ids("a000");
const groupsOfPosts = ["general", "news", "general", null];

const give = (type: string, id: string, accountId: string, role: string) =>
  areaRoleStore.assign({ area: { type, id }, accountId, role, at: since }, Option.none());

beforeEach(() =>
  Effect.gen(function* () {
    yield* run(truncate);
    yield* run(
      Effect.gen(function* () {
        yield* withDb((db) =>
          db.insert(accounts).values([{ id: "ana" }, { id: "ben" }, { id: "cy" }]),
        );
        yield* give("group", "general", "ana", "moderator");
        yield* give("group", "news", "ana", "helper");
        yield* give("group", "news", "ben", "moderator");
        yield* give("category", "general", "cy", "moderator");
        yield* Effect.forEach(
          groupsOfPosts,
          (groupId, index) =>
            Effect.andThen(
              chains.posts.create({
                id: Option.some(node(index)),
                state: { title: "Post", visibility: "public", draft: false, groupId },
                actorId: Option.none(),
              }),
              reportStore.insert({
                id: reportId(index),
                targetId: node(index),
                targetType: "posts",
                reporterId: "u-1",
                reason: "spam",
                details: Option.none(),
                status: "open",
                filedAt: since,
                resolvedAt: Option.none(),
                resolvedBy: Option.none(),
                resolutionNote: Option.none(),
              }),
            ),
          { concurrency: 1 },
        );
      }),
    );
  }),
);

/** The posts an account moderates, each list checked against its one-by-one reading. */
const read = (who: string) =>
  run(
    Effect.gen(function* () {
      const viewer = Option.some({ id: who, role: "user" });
      const page = { limit: 10, offset: 0 };
      const posts = yield* leaves.posts.list({
        ...page,
        orderBy: [],
        where: byGroup.filter(viewer),
      });
      const everyPost = yield* leaves.posts.list({ ...page, orderBy: [], where: always });
      const admittedPosts = yield* Effect.filter(everyPost.rows, (row) =>
        byGroup.admits(viewer, row),
      );
      const listed = yield* reportStore.list({ ...page, where: byPost.filter(viewer) });
      const everyReport = yield* reportStore.list({ ...page, where: always });
      const admittedReports = yield* Effect.filter(everyReport.rows, (row) =>
        byPost.admits(viewer, { targetId: row.targetId, targetType: row.targetType }),
      );
      expect(posts.rows).toEqual(admittedPosts);
      expect(listed.rows).toEqual(admittedReports);
      expect(Array.map(admittedReports, (row) => row.targetId).toReversed()).toEqual(
        Array.map(admittedPosts, (row) => row.id),
      );

      return Array.map(posts.rows, (row) => row.id);
    }),
  );

describe("an area's moderators, listed and one by one", () => {
  it.live("agree for posts and for the reports against them", () =>
    Effect.gen(function* () {
      expect(yield* read("ana")).toEqual([node(0), node(2)]);
      expect(yield* read("ben")).toEqual([node(1)]);
      expect(yield* read("cy")).toEqual([]);
    }),
  );
});
