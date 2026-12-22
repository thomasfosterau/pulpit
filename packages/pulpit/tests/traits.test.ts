/**
 * The traits a leaf's type includes: what a write that leaves their columns
 * out stores, the review rule on every way content changes, their commands,
 * and the declarations derived from them.
 *
 * @module tests/traits
 */

import { layer } from "@effect/vitest";
import {
  Aggregate,
  Archive,
  Audit,
  Ontology,
  Transaction,
  Type,
} from "@thomasfosterau/effect-domain";
import * as DomainTesting from "@thomasfosterau/effect-domain/Testing";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, test } from "vite-plus/test";
import * as Leaf from "../src/Leaf.ts";
import { moderatedColumns } from "../src/Moderation.ts";
import { ownedAccess } from "../src/Subtype.ts";
import * as Traits from "../src/Traits.ts";

const ACTOR = Option.some("u-author");
const AT = DateTime.makeUnsafe(86_400_000);

const facet = {
  status: ["seedling", "evergreen"],
  confidence: ["low", "high"],
  importance: ["minor", "major"],
} as const;

const Content = Type.make("content", {
  fields: { title: Schema.String, ...Audit.fields, ...Archive.fields },
});
const Comment = Type.make("comments", {
  supertypes: [Content],
  fields: { body: Schema.optionalKey(Schema.String) },
  traits: [Traits.Owned, Traits.moderated({ reReviewOn: ["body"] })],
});
const Post = Type.make("posts", {
  supertypes: [Content],
  traits: [
    Traits.Owned,
    Traits.Grouped,
    Traits.Drafted,
    Traits.moderated({ reReviewOn: ["title"] }),
    Traits.editorial(facet),
  ],
});
const Contents = Aggregate.forRoot(Content, {
  partition: Aggregate.partition(Ontology.make([Content, Comment, Post]), { roots: [Content] }),
  id: Schema.String,
  events: [],
});
const CommentLeaf = Leaf.make(Contents, Comment);
const PostLeaf = Leaf.make(Contents, Post);

// The chains and the commands share one repository, so each test writes its own node.
const log = {
  versions: () => Effect.succeed({ rows: [], more: false }),
  purge: () => Effect.void,
};
const comments = Leaf.chain(CommentLeaf, { log });
const posts = Leaf.chain(PostLeaf, { log });

const Backend = DomainTesting.repository(Contents).pipe(Layer.provideMerge(DomainTesting.layer));

const approve = new Traits.Moderate({ to: "approved", by: "u-moderator", at: AT });

const newPost = Effect.map(
  posts.create({ id: Option.none(), state: { title: "Post" }, actorId: ACTOR }),
  ({ id }) => id,
);

const approvedComment = Effect.fnUntraced(function* () {
  const { id } = yield* comments.create({
    id: Option.none(),
    state: { title: "First", body: "Hello" },
    actorId: ACTOR,
  });
  yield* Transaction.atomically(Aggregate.execute(CommentLeaf.aggregate, id, approve));
  return id;
});

const createPost = (state: { readonly [column: string]: string }) =>
  Effect.flip(posts.create({ id: Option.none(), state: { title: "x", ...state }, actorId: ACTOR }));

layer(Backend)("a leaf with traits", (it) => {
  it.effect("stores the closed default of every column a create leaves out", () =>
    Effect.gen(function* () {
      const id = yield* newPost;
      expect((yield* posts.getVersion(id, 0n)).state).toEqual({
        title: "Post",
        visibility: "private",
        groupId: null,
        draft: true,
        publishedAt: null,
        moderationState: "pending",
        moderatedAt: null,
        moderatedBy: null,
        status: null,
        confidence: null,
        importance: null,
      });
    }),
  );

  it.effect("refuses a create that is already approved, and a value outside the facet", () =>
    Effect.gen(function* () {
      const invalid = { _tag: "InvalidContent", type: "posts" };
      expect(yield* createPost({ moderationState: "approved" })).toMatchObject(invalid);
      expect(yield* createPost({ status: "withered" })).toMatchObject(invalid);
    }),
  );

  it.effect("stamps a decision, and refuses one that changes nothing", () =>
    Effect.gen(function* () {
      const id = yield* approvedComment();
      expect((yield* comments.getVersion(id, 1n)).state).toMatchObject({
        moderationState: "approved",
        moderatedAt: DateTime.toDate(AT),
        moderatedBy: "u-moderator",
      });
      expect(
        yield* Effect.flip(
          Transaction.atomically(Aggregate.execute(CommentLeaf.aggregate, id, approve)),
        ),
      ).toMatchObject({ _tag: "AlreadyModerated", state: "approved" });
    }),
  );

  it.effect("sends approved content back for review only when a reviewed field changes", () =>
    Effect.gen(function* () {
      const id = yield* approvedComment();
      const stateAfter = (patch: { readonly [column: string]: string }) =>
        comments.update({ id, patch, actorId: ACTOR }).pipe(
          Effect.flatMap(({ version }) => comments.getVersion(id, version)),
          Effect.map(({ state }) => state["moderationState"]),
        );
      expect(yield* stateAfter({ title: "Second" })).toBe("approved");
      expect(yield* stateAfter({ body: "Hello" })).toBe("approved");
      expect(yield* stateAfter({ body: "Edited" })).toBe("pending");
    }),
  );

  it.effect("re-reviews a restored version and a restored node alike", () =>
    Effect.gen(function* () {
      const id = yield* approvedComment();
      yield* comments.delete(id, ACTOR);
      yield* comments.restore({ id, patch: { body: "Edited" }, actorId: ACTOR });
      expect((yield* comments.getVersion(id, 3n)).state["moderationState"]).toBe("pending");

      yield* Transaction.atomically(Aggregate.execute(CommentLeaf.aggregate, id, approve));
      // Version 1 was approved with another body.
      yield* comments.restoreVersion(id, 1n, ACTOR);
      expect((yield* comments.getVersion(id, 5n)).state).toMatchObject({
        body: "Hello",
        moderationState: "pending",
      });
    }),
  );

  it.effect("each leaf of an aggregate is reviewed on its own fields", () =>
    Effect.gen(function* () {
      const id = yield* newPost;
      yield* Transaction.atomically(Aggregate.execute(PostLeaf.aggregate, id, approve));
      yield* posts.update({ id, patch: { title: "Edited" }, actorId: ACTOR });
      expect((yield* posts.getVersion(id, 2n)).state["moderationState"]).toBe("pending");
    }),
  );

  it.effect("publishes and withdraws as one version each", () =>
    Effect.gen(function* () {
      const id = yield* newPost;
      const run = (command: Traits.Publish | Traits.Unpublish) =>
        Transaction.atomically(Aggregate.execute(PostLeaf.aggregate, id, command));
      yield* run(new Traits.Unpublish());
      yield* run(new Traits.Publish({ at: AT }));
      yield* run(new Traits.Unpublish());
      const publishedAt = DateTime.toDate(AT);
      const states = yield* Effect.forEach(
        [0n, 1n, 2n],
        (version) => posts.getVersion(id, version),
        {
          concurrency: 1,
        },
      );
      expect(states.map(({ state }) => [state["draft"], state["publishedAt"]])).toEqual([
        [true, null],
        [false, publishedAt],
        [true, publishedAt],
      ]);
    }),
  );
});

describe("the declarations traits give", () => {
  test("derive the access the columns' conventional names declare", () => {
    expect(Traits.declarationOf(Post)).toEqual({
      type: "posts",
      access: ownedAccess({ draft: true, moderation: true, group: true }),
      editorial: facet,
    });
    expect(Traits.declarationOf(Comment)).toEqual({
      type: "comments",
      access: ownedAccess({ moderation: true }),
    });
    const Place = Type.make("places", { traits: [Traits.Visible, Traits.Grouped] });
    expect(Traits.declarationOf(Place)).toEqual({
      type: "places",
      access: { kind: "reference", groupColumn: "groupId" },
    });
    expect(Traits.moderationOf(Comment)).toEqual(Option.some(moderatedColumns(["body"])));
    expect(Traits.moderationOf(Place)).toEqual(Option.none());
  });

  test("reach a subtype from its supertype", () => {
    const Reply = Type.make("replies", { supertypes: [Comment] });
    expect(Traits.declarationOf(Reply).access).toEqual(ownedAccess({ moderation: true }));
    expect(Traits.moderationOf(Reply)).toEqual(Option.some(moderatedColumns(["body"])));
  });

  test("refuse a draft or moderated type no read would gate, and an unknown reviewed field", () => {
    expect(() => Traits.declarationOf(Type.make("a", { traits: [Traits.Drafted] }))).toThrow(
      /must include Owned/,
    );
    expect(() =>
      Traits.declarationOf(Type.make("b", { traits: [Traits.moderated({ reReviewOn: [] })] })),
    ).toThrow(/must include Owned/);
    expect(() =>
      Traits.moderationOf(Type.make("c", { traits: [Traits.moderated({ reReviewOn: ["bdy"] })] })),
    ).toThrow(/bdy/);
    expect(() => Type.make("d", { traits: [Traits.Owned, Traits.Visible] })).toThrow(/visibility/);
  });
});
