/**
 * The replies family over a leaf that starts its own threads (a social post)
 * and one that always has a root (a forum reply): where `create` places a
 * node, and the root, moderation and leaf gates composed.
 *
 * @module tests/replies
 */

import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import { ownedAccess } from "../src/Access.ts";
import { moderatedColumns, moderationHook } from "../src/Moderation.ts";
import {
  defineReplies,
  ReplyDeclarationError,
  type RepliesDefinition,
  type ReplyTarget,
} from "../src/Replies.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import {
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryVersionChain,
} from "../src/testing.ts";
import type { Viewer, ViewerAccount } from "../src/Viewer.ts";
import { gardeneriaPolicy, member, moderator, NOW, otherMember } from "./fixtures.ts";

const as = (account: ViewerAccount): Viewer => Option.some(account);
const anonymous: Viewer = Option.none();
const moderation = moderatedColumns(["body"]);

const tagOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

/** A `topics` leaf, and a `posts` leaf bound as a replies family. */
const world = (
  options: Partial<
    Pick<RepliesDefinition<LeafRow, never, never>, "startsThreads" | "maxDepth" | "targets">
  > & { readonly moderated?: boolean } = {},
) => {
  const { moderated = false, ...family } = options;
  let viewer: Viewer = anonymous;
  const viewerOf = Effect.sync(() => viewer);
  const leaf = (type: string, columns: ReadonlyArray<string>, hooked: boolean) => {
    const chain = makeInMemoryVersionChain(type);
    const leaves = makeInMemoryLeafStore(chain, { columns: ["visibility", ...columns], now: NOW });
    const ops = defineSubtype<LeafRow, LeafRow, never, never>({
      type,
      access: ownedAccess(),
      chain,
      leaves,
      viewer: viewerOf,
      policy: gardeneriaPolicy,
      followers: makeInMemoryFollowers([]),
      toResource: (row) => row,
      hooks: Effect.succeed({
        before: hooked ? [moderationHook(moderation, gardeneriaPolicy)] : [],
        after: [],
      }),
    });
    return { ops, leaves };
  };
  const topics = leaf("topics", [], false);
  const posts = leaf(
    "posts",
    [
      "body",
      "targetType",
      "targetId",
      "parentId",
      "depth",
      "moderationState",
      "moderatedAt",
      "moderatedBy",
    ],
    moderated,
  );
  const definition: RepliesDefinition<LeafRow, never, never> = {
    replies: posts.ops,
    leaves: posts.leaves,
    targets: { topics: topics.ops },
    viewer: viewerOf,
    policy: gardeneriaPolicy,
    ...family,
  };
  const replies = defineReplies(
    moderated
      ? {
          ...definition,
          moderation: { authorColumn: "ownerId", stateColumn: moderation.column },
        }
      : definition,
  );
  const actAs = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = who;
      return effect;
    });
  const topic = (visibility = "public") =>
    Effect.map(
      actAs(as(member), topics.ops.create({ id: Option.none(), state: { visibility } })),
      ({ id }) => id,
    );
  const answer = (
    replyTo: Option.Option<{ readonly type: string; readonly id: string }>,
    who: ViewerAccount = member,
    visibility = "public",
  ) =>
    Effect.map(
      actAs(as(who), replies.create({ id: Option.none(), replyTo, state: { visibility } })),
      ({ id }) => id,
    );
  const start = (visibility = "public") => answer(Option.none(), member, visibility);
  const toPost = (id: string, who?: ViewerAccount) =>
    answer(Option.some({ type: "posts", id }), who);
  const place = (id: string) =>
    Effect.map(actAs(as(moderator), replies.get(id)), (row) => ({
      targetType: row["targetType"],
      targetId: row["targetId"],
      parentId: row["parentId"],
      depth: row["depth"],
    }));
  const thread = (
    who: Viewer,
    targetType: string,
    targetId: string,
    parentId: Option.Option<Option.Option<string>> = Option.none(),
  ) =>
    Effect.map(
      actAs(
        who,
        replies.listByTarget({
          targetType,
          targetId,
          parentId,
          limit: 50,
          offset: 0,
          includeDeleted: false,
        }),
      ),
      (page) => Array.map(page.rows, (row) => row["id"]),
    );

  return { replies, posts, topics, actAs, topic, answer, start, toPost, place, thread };
};

describe("where a reply sits", () => {
  it.effect("a leaf that starts threads: start, answer, answer to the answer", () =>
    Effect.gen(function* () {
      const forum = world({ startsThreads: true });
      const root = yield* forum.start();
      const first = yield* forum.toPost(root, otherMember);
      const second = yield* forum.toPost(first);
      const nowhere = { targetType: null, targetId: null, parentId: null, depth: 0 };
      const inThread = { targetType: "posts", targetId: root };
      expect(yield* forum.place(root)).toEqual(nowhere);
      expect(yield* forum.place(first)).toEqual({ ...inThread, parentId: null, depth: 0 });
      expect(yield* forum.place(second)).toEqual({ ...inThread, parentId: first, depth: 1 });
      expect(HashSet.fromIterable(yield* forum.thread(anonymous, "posts", root))).toEqual(
        HashSet.make(first, second),
      );
      expect(yield* forum.thread(anonymous, "posts", root, Option.some(Option.none()))).toEqual([
        first,
      ]);
      expect(
        yield* forum.thread(anonymous, "posts", root, Option.some(Option.some(first))),
      ).toEqual([second]);
    }),
  );

  it.effect("an answer keeps its parent's root when that is another leaf's node", () =>
    Effect.gen(function* () {
      const forum = world({ startsThreads: true });
      const topic = yield* forum.topic();
      const first = yield* forum.answer(Option.some({ type: "topics", id: topic }));
      const second = yield* forum.toPost(first);
      expect(yield* forum.place(second)).toEqual({
        targetType: "topics",
        targetId: topic,
        parentId: first,
        depth: 1,
      });
    }),
  );

  it.effect("the state can't claim another place", () =>
    Effect.gen(function* () {
      const forum = world({ startsThreads: true });
      const hidden = yield* forum.topic("private");
      const { id } = yield* forum.actAs(
        as(otherMember),
        forum.replies.create({
          id: Option.none(),
          replyTo: Option.none(),
          state: { visibility: "public", targetType: "topics", targetId: hidden, depth: 7 },
        }),
      );
      expect(yield* forum.place(id)).toMatchObject({ targetType: null, targetId: null, depth: 0 });
    }),
  );

  it.effect("only a thread's start is a root", () =>
    Effect.gen(function* () {
      const forum = world({ startsThreads: true });
      const first = yield* forum.toPost(yield* forum.start());
      expect(yield* tagOf(forum.thread(anonymous, "posts", first))).toBe("NodeNotFound");
    }),
  );

  it.effect("maxDepth counts from an answer to the root; without one there is no limit", () =>
    Effect.gen(function* () {
      const flat = world({ startsThreads: true, maxDepth: 0 });
      const first = yield* flat.toPost(yield* flat.start());
      expect(yield* tagOf(flat.toPost(first))).toBe("ReplyDepthExceeded");
      const deep = world({ startsThreads: true });
      const root = yield* deep.start();
      const last = yield* Effect.reduce(
        Array.range(1, 20),
        () => root,
        (parent) => deep.toPost(parent),
      );
      expect(yield* deep.place(last)).toMatchObject({ depth: 19 });
    }),
  );
});

describe("the gates", () => {
  it.effect("a reply under a root the viewer can't read is missing to them", () =>
    Effect.gen(function* () {
      const forum = world({ startsThreads: true });
      const root = yield* forum.start();
      const first = yield* forum.toPost(root, otherMember);
      const second = yield* forum.toPost(first, otherMember);
      yield* forum.actAs(
        as(member),
        forum.posts.ops.update({ id: root, patch: { visibility: "private" } }),
      );
      const reads = yield* Effect.forEach(
        [root, first, second],
        (id) => tagOf(forum.actAs(as(otherMember), forum.replies.get(id))),
        { concurrency: 1 },
      );
      const answers = yield* Effect.forEach(
        [root, first, second],
        (id) => tagOf(forum.toPost(id, otherMember)),
        { concurrency: 1 },
      );
      expect(Array.dedupe([...reads, ...answers])).toEqual(["NodeNotFound"]);
      expect(yield* tagOf(forum.thread(as(otherMember), "posts", root))).toBe("NodeNotFound");
      expect(yield* forum.thread(as(member), "posts", root)).toHaveLength(2);
    }),
  );

  it.effect(
    "an unapproved thread start hides its replies from everyone but those who read it",
    () =>
      Effect.gen(function* () {
        const forum = world({ startsThreads: true, moderated: true });
        const root = yield* forum.start();
        const first = yield* forum.toPost(root);
        yield* forum.actAs(
          as(moderator),
          forum.posts.ops.update({ id: first, patch: { moderationState: "approved" } }),
        );
        expect(yield* tagOf(forum.actAs(anonymous, forum.replies.get(first)))).toBe("NodeNotFound");
        expect(yield* tagOf(forum.thread(anonymous, "posts", root))).toBe("NodeNotFound");
        yield* forum.actAs(
          as(moderator),
          forum.posts.ops.update({ id: root, patch: { moderationState: "approved" } }),
        );
        const second = yield* forum.toPost(root);
        expect(yield* forum.thread(anonymous, "posts", root)).toEqual([first]);
        expect(yield* tagOf(forum.actAs(anonymous, forum.replies.get(second)))).toBe(
          "NodeNotFound",
        );
      }),
  );

  it.effect(
    "a leaf that always has a root refuses to start a thread, and hides a stray start",
    () =>
      Effect.gen(function* () {
        const forum = world();
        expect(yield* tagOf(forum.start())).toBe("ReplyTargetRequired");
        const stray = yield* forum.actAs(
          as(member),
          forum.posts.ops.create({ id: Option.none(), state: { visibility: "public" } }),
        );
        expect(yield* tagOf(forum.actAs(as(member), forum.replies.get(stray.id)))).toBe(
          "NodeNotFound",
        );
        expect(yield* tagOf(forum.thread(as(member), "posts", stray.id))).toBe("NodeNotFound");
      }),
  );

  it.effect.each(["nothing", "constructor", "__proto__"])(
    "an undeclared type, %s, is missing",
    (type) =>
      Effect.gen(function* () {
        const forum = world({ startsThreads: true });
        expect(yield* tagOf(forum.thread(as(member), type, "x"))).toBe("NodeNotFound");
        expect(yield* tagOf(forum.answer(Option.some({ type, id: "x" })))).toBe("NodeNotFound");
      }),
  );
});

describe("the declaration", () => {
  const self: ReplyTarget<never, never> = { get: () => Effect.void };
  it.each([
    ["a negative depth", { startsThreads: true, maxDepth: -1 }],
    ["a fractional depth", { startsThreads: true, maxDepth: 0.5 }],
    ["the leaf among its own targets", { targets: { posts: self } }],
    ["nothing to answer and no thread to start", { targets: {} }],
  ])("refuses %s", (_name, options) => {
    expect(() => world(options)).toThrow(ReplyDeclarationError);
  });
});
