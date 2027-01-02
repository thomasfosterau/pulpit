/**
 * Moderating one area: `areaModerators` and `targetModerators` through a
 * forum of topics (each in a category), comments on them and reports.
 *
 * - What an area's moderator may do there, and that nothing outside it opens.
 * - A row read by id and listed never disagree, for every row × viewer.
 * - Moving a row between areas never carries an approval with it, nor lets a
 *   moderator decide in an area they don't hold.
 *
 * @module tests/area-moderation
 */

import { it } from "@effect/vitest";
import { Ladder } from "@thomasfosterau/effect-auth";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import { describe, expect } from "vite-plus/test";
import { ownedAccess } from "../src/Access.ts";
import {
  anyModerators,
  areaModerators,
  defineAreaRoles,
  targetModerators,
} from "../src/AreaRoles.ts";
import { defineComments } from "../src/Comments.ts";
import { always } from "../src/Filter.ts";
import {
  defineModeration,
  defineReports,
  moderatedColumns,
  moderationHook,
  reviewQueueFilter,
} from "../src/Moderation.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import {
  makeInMemoryAreaRoleStore,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryReportStore,
  makeInMemoryVersionChain,
} from "../src/testing.ts";
import type { ChainPatch, ChainState } from "../src/VersionChain.ts";
import type { Viewer, ViewerAccount } from "../src/Viewer.ts";
import { admin, gardeneriaPolicy, member, moderator, otherMember } from "./fixtures.ts";

const general: ViewerAccount = { id: "u-general", role: "user" };
const news: ViewerAccount = { id: "u-news", role: "user" };
const both: ViewerAccount = { id: "u-both", role: "user" };
const as = (account: ViewerAccount): Viewer => Option.some(account);
const anonymous: Viewer = Option.none();

/** What a call came to: `"ok"`, or its failure's tag. */
const outcome = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.exit(effect), (exit) =>
    Exit.isFailure(exit)
      ? Option.getOrElse(
          Option.map(Exit.findErrorOption(exit), (error) => error._tag),
          () => "defect",
        )
      : "ok",
  );

const inCategory = (id: string) => ({ type: "category", id });

/** Each node's last version. */
const heads = <Row extends { readonly id: string; readonly version: bigint }>(
  rows: ReadonlyArray<Row>,
) =>
  Array.filter(
    rows,
    (row) => !Array.some(rows, (other) => other.id === row.id && other.version > row.version),
  );

const makeWorld = Effect.fn("forum")(function* () {
  let viewer: Viewer = as(admin);
  const viewerOf = Effect.sync(() => viewer);
  const roles = defineAreaRoles({
    store: makeInMemoryAreaRoleStore(),
    ladder: Ladder.make(["helper", "moderator"]),
    manage: "moderator",
    administers: (account) => account.role === "admin",
    exists: () => Effect.succeed(true),
    viewer: viewerOf,
  });
  const leafOf = {
    policy: gardeneriaPolicy,
    viewer: viewerOf,
    followers: makeInMemoryFollowers([]),
  };
  const declaration = moderatedColumns(["body"]);
  const shared = ["body", "visibility", "draft", "moderationState", "moderatedAt", "moderatedBy"];

  const topicChain = makeInMemoryVersionChain("topics");
  const topicLeaves = makeInMemoryLeafStore(topicChain, { columns: [...shared, "categoryId"] });
  const byCategory = areaModerators({
    roles,
    areaType: "category",
    column: "categoryId",
    min: "moderator",
  });
  const topicArea = { leaves: topicLeaves, moderators: byCategory };
  const topics = defineSubtype({
    ...leafOf,
    type: "topics",
    access: ownedAccess({ draft: true, moderation: true }),
    chain: topicChain,
    leaves: topicLeaves,
    toResource: (row: LeafRow) => row,
    areaModerators: byCategory,
    hooks: Effect.succeed({
      before: [moderationHook(declaration, gardeneriaPolicy, topicArea)],
      after: [],
    }),
  });
  const topicModeration = defineModeration({
    ...leafOf,
    target: topics,
    declaration,
    area: topicArea,
  });

  const relations = {
    topicRows: {
      key: "id",
      columns: topicLeaves.columns,
      rows: () => Array.map(heads(topicChain.rows()), ({ id, state }) => ({ ...state, id })),
    },
  };
  const byTopic = targetModerators({ topics: { ...topicArea, relation: "topicRows" } });
  const commentChain = makeInMemoryVersionChain("comments");
  const commentLeaves = makeInMemoryLeafStore(commentChain, {
    columns: [...shared, "targetId", "targetType", "parentId", "depth"],
    relations,
  });
  const commentArea = { leaves: commentLeaves, moderators: byTopic };
  const commentOps = defineSubtype({
    ...leafOf,
    type: "comments",
    access: ownedAccess({ moderation: true }),
    chain: commentChain,
    leaves: commentLeaves,
    toResource: (row: LeafRow) => row,
    areaModerators: byTopic,
    hooks: Effect.succeed({
      before: [moderationHook(declaration, gardeneriaPolicy, commentArea)],
      after: [],
    }),
  });
  const comments = defineComments({
    ...leafOf,
    comments: commentOps,
    leaves: commentLeaves,
    targets: { topics },
    moderation: declaration,
    authorColumn: "ownerId",
    areaModerators: byTopic,
  });
  const reports = defineReports({
    ...leafOf,
    target: topics,
    reports: makeInMemoryReportStore({ relations }),
    moderation: topicModeration,
    areaModerators: byTopic,
  });

  /** Run a call as an account. */
  const by = <A, E>(who: Viewer, call: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      viewer = who;
      return call;
    });
  /** A topic by `member`, left in the state named. */
  const topic = (state: ChainState, decided: "pending" | "approved" | "rejected" = "pending") =>
    Effect.gen(function* () {
      const { id } = yield* by(
        as(member),
        topics.create({
          id: Option.none(),
          state: { body: "Hello", visibility: "public", draft: false, ...state },
        }),
      );
      if (decided !== "pending") yield* by(as(admin), topicModeration.moderate(id, decided));

      return id;
    });
  const edit = (who: ViewerAccount, id: string, patch: ChainPatch) =>
    by(as(who), topics.update({ id, patch }));
  const stateOf = (id: string) =>
    Effect.map(
      topicLeaves.get(id),
      Option.map((row) => row["moderationState"]),
    );

  yield* roles.assign(inCategory("general"), general.id, "moderator");
  yield* roles.assign(inCategory("news"), news.id, "moderator");
  yield* roles.assign(inCategory("general"), otherMember.id, "helper");
  yield* roles.assign(inCategory("general"), both.id, "moderator");
  yield* roles.assign(inCategory("news"), both.id, "moderator");

  return {
    by,
    byCategory,
    commentOps,
    comments,
    edit,
    reports,
    stateOf,
    topic,
    topicModeration,
    topics,
  };
});

const everyone = [anonymous, ...Array.map([member, otherMember, general, news, moderator], as)];
const page = { limit: 50, offset: 0, includeDeleted: false };

describe("a topic in the moderator's category", () => {
  it.effect("is theirs to decide, edit, delete and read the history of", () =>
    Effect.gen(function* () {
      const forum = yield* makeWorld();
      const id = yield* forum.topic({ categoryId: "general" });
      const gates = (who: Viewer) =>
        Effect.forEach(
          [
            outcome(forum.topics.get(id)),
            outcome(forum.topics.getVersion(id, 0n)),
            outcome(forum.topicModeration.moderate(id, "approved")),
          ],
          (call) => forum.by(who, call),
          { concurrency: 1 },
        );
      const refused = ["NodeNotFound", "Forbidden", "Forbidden"];
      expect(yield* gates(as(news))).toEqual(refused);
      expect(yield* gates(as(otherMember))).toEqual(refused);
      expect(yield* gates(anonymous)).toEqual(["NodeNotFound", "Unauthorized", "Unauthorized"]);
      expect(yield* gates(as(general))).toEqual(["ok", "ok", "ok"]);
      const decided = yield* forum.by(as(general), forum.topics.get(id));
      expect(decided["moderatedBy"]).toBe(general.id);
      expect(yield* outcome(forum.edit(news, id, { body: "Mine" }))).toBe("Forbidden");
      expect(yield* outcome(forum.edit(general, id, { body: "Tidied" }))).toBe("ok");
      expect(yield* forum.stateOf(id)).toEqual(Option.some("pending"));
      expect(yield* outcome(forum.by(as(news), forum.topics.delete(id)))).toBe("Forbidden");
      expect(yield* outcome(forum.by(as(general), forum.topics.delete(id)))).toBe("ok");
      expect(yield* outcome(forum.by(as(general), forum.topics.restore({ id, patch: {} })))).toBe(
        "ok",
      );
    }),
  );

  it.effect("stays closed when private, a draft or in no category", () =>
    Effect.gen(function* () {
      const forum = yield* makeWorld();
      const closed = yield* Effect.forEach(
        [
          { categoryId: "general", visibility: "private" },
          { categoryId: "general", draft: true },
          { categoryId: "general", visibility: "followers" },
          {},
          { categoryId: null },
        ],
        (state) => forum.topic(state),
        { concurrency: 1 },
      );
      const answers = yield* Effect.forEach(
        closed,
        (id) =>
          Effect.all(
            [
              outcome(forum.by(as(general), forum.topics.get(id))),
              outcome(forum.by(as(general), forum.topics.getVersion(id, 0n))),
              outcome(forum.by(as(general), forum.topicModeration.moderate(id, "approved"))),
            ],
            { concurrency: 1 },
          ),
        { concurrency: 1 },
      );
      expect(answers).toEqual(Array.map(closed, () => ["NodeNotFound", "Forbidden", "Forbidden"]));
    }),
  );

  it.effect("reads the same by id and in a list, for every row and viewer", () =>
    Effect.gen(function* () {
      const forum = yield* makeWorld();
      const places = Array.flatMap(["general", "news", null], (categoryId) =>
        Array.map(["public", "private"], (visibility) => ({ categoryId, visibility })),
      );
      const ids = yield* Effect.forEach(
        Array.flatMap(places, (place) =>
          Array.map(
            ["pending", "approved", "rejected"] as const,
            (state) => [place, state] as const,
          ),
        ),
        ([place, state]) => forum.topic(place, state),
        { concurrency: 1 },
      );
      const counts = yield* Effect.forEach(
        everyone,
        (who) =>
          Effect.gen(function* () {
            const shown = yield* forum.by(who, forum.topics.getMany(ids));
            const listed = yield* forum.by(who, forum.topics.list({ ...page, where: always }));
            expect(Array.map(listed.rows, (row) => row.id)).toEqual(
              Array.sort(
                Array.filter(ids, (id) => HashMap.has(shown, id)),
                Order.String,
              ),
            );

            return listed.total;
          }),
        { concurrency: 1 },
      );
      expect(counts).toEqual([3, 18, 3, 5, 5, 18]);
    }),
  );

  it.effect("is in their review queue, and no other area's is", () =>
    Effect.gen(function* () {
      const forum = yield* makeWorld();
      const mine = yield* forum.topic({ categoryId: "general" });
      const theirs = yield* forum.topic({ categoryId: "news" });
      const queues = yield* Effect.forEach(
        everyone,
        (who) =>
          Effect.map(
            forum.by(
              who,
              forum.topics.list({
                ...page,
                where: reviewQueueFilter(who, gardeneriaPolicy, undefined, forum.byCategory),
              }),
            ),
            (queue) => Array.map(queue.rows, (row) => row.id),
          ),
        { concurrency: 1 },
      );
      expect(queues).toEqual([
        [],
        [],
        [],
        [mine],
        [theirs],
        Array.sort([mine, theirs], Order.String),
      ]);
    }),
  );
});

describe("moving a topic to another category", () => {
  it.effect("sends an approved topic back for review, whoever moves it", () =>
    Effect.gen(function* () {
      const forum = yield* makeWorld();
      const movers = [member, general, both, moderator];
      const states = yield* Effect.forEach(
        movers,
        (who) =>
          Effect.gen(function* () {
            const id = yield* forum.topic({ categoryId: "general" }, "approved");
            yield* forum.edit(who, id, { categoryId: "news" });

            return yield* forum.stateOf(id);
          }),
        { concurrency: 1 },
      );
      expect(states).toEqual(Array.map(movers, () => Option.some("pending")));
    }),
  );

  it.effect("can't be decided in the same write without moderating both", () =>
    Effect.gen(function* () {
      const forum = yield* makeWorld();
      const move = { categoryId: "news", moderationState: "approved" };
      const answers = yield* Effect.forEach(
        [general, news, both, moderator],
        (who) =>
          Effect.flatMap(forum.topic({ categoryId: "general" }), (id) =>
            outcome(forum.edit(who, id, move)),
          ),
        { concurrency: 1 },
      );
      expect(answers).toEqual(["WriteRejected", "Forbidden", "ok", "ok"]);
    }),
  );

  it.effect("through an old version brings back no approval from the old category", () =>
    Effect.gen(function* () {
      const forum = yield* makeWorld();
      const restored = (who: ViewerAccount) =>
        Effect.gen(function* () {
          const id = yield* forum.topic({ categoryId: "news" }, "approved");
          yield* forum.edit(member, id, { categoryId: "general" });
          yield* forum.by(as(who), forum.topics.restoreVersion(id, 1n));

          return yield* forum.stateOf(id);
        });
      expect(yield* restored(general)).toEqual(Option.some("pending"));
      expect(yield* restored(both)).toEqual(Option.some("approved"));
    }),
  );
});

describe("comments and reports in the moderator's category", () => {
  it.effect("an unapproved comment follows its topic's category", () =>
    Effect.gen(function* () {
      const forum = yield* makeWorld();
      const topicId = yield* forum.topic({ categoryId: "general" }, "approved");
      const { id } = yield* forum.by(
        as(member),
        forum.comments.create({
          id: Option.none(),
          targetType: "topics",
          targetId: topicId,
          parentId: Option.none(),
          state: { body: "First", visibility: "public" },
        }),
      );
      const seenBy = (who: Viewer) =>
        Effect.gen(function* () {
          const one = yield* outcome(forum.by(who, forum.comments.get(id)));
          const thread = yield* forum.by(
            who,
            forum.comments.listByTarget({
              ...page,
              targetType: "topics",
              targetId: topicId,
              parentId: Option.none(),
            }),
          );
          const queue = yield* forum.by(who, forum.commentOps.list({ ...page, where: always }));
          expect(queue.total).toBe(thread.total);

          return [one, thread.total];
        });
      const hidden = ["NodeNotFound", 0];
      const shown = ["ok", 1];
      expect(yield* Effect.forEach(everyone, seenBy, { concurrency: 1 })).toEqual([
        hidden,
        shown,
        hidden,
        shown,
        hidden,
        shown,
      ]);
      const approve = { id, patch: { moderationState: "approved" } };
      expect(yield* outcome(forum.by(as(news), forum.commentOps.update(approve)))).toBe(
        "Forbidden",
      );
      yield* forum.edit(moderator, topicId, { categoryId: "news" });
      yield* forum.by(as(moderator), forum.topicModeration.moderate(topicId, "approved"));
      expect(yield* seenBy(as(general))).toEqual(hidden);
      expect(yield* seenBy(as(news))).toEqual(shown);
      expect(yield* outcome(forum.by(as(general), forum.commentOps.update(approve)))).toBe(
        "Forbidden",
      );
      expect(yield* outcome(forum.by(as(news), forum.commentOps.update(approve)))).toBe("ok");
    }),
  );

  it.effect("a report is read and resolved by its topic's moderators alone", () =>
    Effect.gen(function* () {
      const forum = yield* makeWorld();
      const topicId = yield* forum.topic({ categoryId: "general" }, "approved");
      const { id } = yield* forum.by(
        as(otherMember),
        forum.reports.file({ targetId: topicId, reason: "spam", details: Option.none() }),
      );
      const counts = yield* Effect.forEach(
        everyone,
        (who) =>
          Effect.gen(function* () {
            const one = yield* outcome(forum.by(who, forum.reports.get(id)));
            const listed = yield* forum.by(
              who,
              forum.reports.list({
                targetId: Option.none(),
                status: Option.none(),
                limit: 10,
                offset: 0,
              }),
            );

            return [one, listed.total];
          }),
        { concurrency: 1 },
      );
      const hidden = ["ReportNotFound", 0];
      const shown = ["ok", 1];
      expect(counts).toEqual([hidden, hidden, shown, shown, hidden, shown]);
      const uphold = (reportId: string) =>
        forum.reports.resolve(reportId, "resolved", Option.none());
      expect(yield* outcome(forum.by(as(otherMember), uphold(id)))).toBe("Forbidden");
      expect(yield* outcome(forum.by(as(news), uphold(id)))).toBe("Forbidden");
      expect(yield* outcome(forum.by(as(news), uphold("no-such-report")))).toBe("Forbidden");
      expect(yield* outcome(forum.by(as(general), uphold(id)))).toBe("ok");
      expect(yield* forum.stateOf(topicId)).toEqual(Option.some("rejected"));
    }),
  );
});

describe("anyModerators", () => {
  it.effect("admits by any rule, and none admits nobody", () =>
    Effect.gen(function* () {
      const forum = yield* makeWorld();
      const starts = anyModerators(forum.byCategory, targetModerators<never, never>({}));
      expect(starts.columns).toEqual(["categoryId", "targetType", "targetId"]);
      expect(yield* starts.admits(as(general), { categoryId: "general" })).toBe(true);
      expect(yield* starts.admits(as(general), { categoryId: "news" })).toBe(false);
      expect(
        yield* anyModerators<never, never>().admits(as(general), { categoryId: "general" }),
      ).toBe(false);
    }),
  );
});
