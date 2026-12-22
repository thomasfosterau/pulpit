/**
 * A leaf declared as an effect-domain type: what `Leaf.make` adds to the
 * chain's own suite (`version-chain.test.ts`) once the content has a type.
 *
 * @module tests/leaf
 */

import { layer } from "@effect/vitest";
import {
  Aggregate,
  Archive,
  Audit,
  FieldRole,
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
import { expect } from "vite-plus/test";
import * as Leaf from "../src/Leaf.ts";
import { makeInMemoryLeafChain } from "../src/testing.ts";

const ACTOR = Option.some("u-author");
const ID = "00000000-0000-4000-8000-00000000abcd";

const Content = Type.make("content", {
  fields: { title: Schema.NonEmptyString, ...Audit.fields, ...Archive.fields },
});
const Comment = Type.make("comments", {
  supertypes: [Content],
  fields: {
    body: Schema.optionalKey(Schema.String),
    postedAt: Schema.optionalKey(Schema.DateTimeUtcFromDate),
    target: FieldRole.writeOnce(Schema.String),
  },
});
const Post = Type.make("posts", {
  supertypes: [Content],
  fields: { summary: Schema.optionalKey(Schema.String) },
});
const Contents = Aggregate.forRoot(Content, {
  partition: Aggregate.partition(Ontology.make([Content, Comment, Post]), { roots: [Content] }),
  id: Schema.String,
  events: [],
});

const comments = () => makeInMemoryLeafChain(Leaf.make(Contents, Comment));

const create = (
  chain: ReturnType<typeof comments>,
  state: { readonly title: string; readonly body?: string } = { title: "First" },
) => chain.create({ id: Option.some(ID), state, stable: { target: "p-1" }, actorId: ACTOR });

const Backend = DomainTesting.repository(Contents).pipe(Layer.provideMerge(DomainTesting.layer));

layer(Backend)("a typed leaf's chain", (it) => {
  it.effect("holds the declared fields alone: no stamp, and the permanent column on its own", () =>
    Effect.gen(function* () {
      const chain = comments();
      yield* create(chain);
      yield* chain.update({ id: ID, patch: { body: "Hello" }, actorId: ACTOR });
      expect(chain.rows()).toMatchObject([
        { version: 0n, state: { title: "First" }, stable: { target: "p-1" }, actorId: ACTOR },
        { version: 1n, state: { title: "First", body: "Hello" }, actorId: ACTOR },
      ]);
      expect(chain.rows()[1]?.state).toEqual({ title: "First", body: "Hello" });
      expect((yield* chain.getVersion(ID, 0n)).state).toEqual({ title: "First" });
    }),
  );

  it.effect("carries a timestamp column as the Date a row holds", () =>
    Effect.gen(function* () {
      const chain = comments();
      const postedAt = DateTime.toDate(DateTime.makeUnsafe(86_400_000));
      yield* create(chain);
      yield* chain.update({ id: ID, patch: { postedAt }, actorId: ACTOR });
      expect((yield* chain.getVersion(ID, 1n)).state).toEqual({ title: "First", postedAt });
    }),
  );

  it.effect("refuses content the type does not accept, writing nothing", () =>
    Effect.gen(function* () {
      const chain = comments();
      const invalid = { _tag: "InvalidContent", type: "comments" };
      expect(yield* Effect.flip(create(chain, { title: "" }))).toMatchObject(invalid);
      expect(
        yield* Effect.flip(
          chain.create({ id: Option.some(ID), state: { title: "x" }, actorId: ACTOR }),
        ),
      ).toMatchObject(invalid);
      yield* create(chain);
      const patches = [
        { title: "" },
        { undeclared: 1 },
        { target: "p-2" },
        // A stamp is the kernel's to write.
        { archivedAt: DateTime.toDate(DateTime.makeUnsafe(0)) },
        { createdBy: "someone-else" },
      ];
      const refusals = yield* Effect.forEach(
        patches,
        (patch) => Effect.flip(chain.update({ id: ID, patch, actorId: ACTOR })),
        { concurrency: 1 },
      );
      expect(refusals).toMatchObject(patches.map(() => invalid));
      expect(chain.rows()).toHaveLength(1);
    }),
  );

  it.effect("archives and restores as one version each, the restore carrying its edit", () =>
    Effect.gen(function* () {
      const chain = comments();
      yield* create(chain, { title: "First", body: "Hello" });
      expect(yield* chain.delete(ID, ACTOR)).toEqual({
        id: ID,
        version: 1n,
        alreadyDeleted: false,
      });
      expect(
        yield* Effect.flip(chain.update({ id: ID, patch: { title: "x" }, actorId: ACTOR })),
      ).toMatchObject({ _tag: "NodeNotFound", type: "comments" });
      yield* chain.restore({ id: ID, patch: { title: "Again" }, actorId: ACTOR });
      expect((yield* chain.history(ID)).map(({ version, action }) => [version, action])).toEqual([
        [0n, "create"],
        [1n, "delete"],
        [2n, "update"],
      ]);
      expect((yield* chain.getVersion(ID, 2n)).state).toEqual({ title: "Again", body: "Hello" });
      expect((yield* chain.delete(ID, ACTOR)).version).toBe(3n);
    }),
  );

  it.effect("restores a version whole, dropping a column it did not hold", () =>
    Effect.gen(function* () {
      const chain = comments();
      yield* create(chain);
      yield* chain.update({ id: ID, patch: { title: "Second", body: "Hello" }, actorId: ACTOR });
      yield* chain.restoreVersion(ID, 0n, ACTOR);
      expect(chain.rows()[2]?.state).toEqual({ title: "First" });
    }),
  );

  it.effect("stores an id again after a purge, from version 0", () =>
    Effect.gen(function* () {
      const chain = comments();
      yield* create(chain);
      yield* chain.purge(ID);
      expect(yield* chain.head(ID)).toEqual(Option.none());
      expect((yield* create(chain)).version).toBe(0n);
      yield* chain.purge(ID);
      expect((yield* create(chain)).version).toBe(0n);
    }),
  );
});

layer(Backend)("two leaves of one aggregate", (it) => {
  // Each is made from the same aggregate, and so stored through its one repository.
  const log = {
    versions: () => Effect.succeed({ rows: [], more: false }),
    purge: () => Effect.void,
  };
  const postChain = Leaf.chain(Leaf.make(Contents, Post), { log });
  const commentChain = Leaf.chain(Leaf.make(Contents, Comment), { log });

  it.effect("each reads and writes its own nodes only, and both commit together", () =>
    Effect.gen(function* () {
      const post = yield* postChain.create({
        id: Option.some(ID),
        state: { title: "Post", summary: "s" },
        actorId: ACTOR,
      });
      expect(yield* commentChain.head(ID)).toEqual(Option.none());
      expect(
        yield* Effect.flip(commentChain.update({ id: ID, patch: { title: "x" }, actorId: ACTOR })),
      ).toMatchObject({ _tag: "NodeNotFound", type: "comments" });
      expect(yield* Effect.flip(commentChain.getVersion(ID, 0n))).toMatchObject({
        _tag: "VersionNotFound",
      });

      const failed = yield* Effect.exit(
        Transaction.atomically(
          Effect.gen(function* () {
            yield* postChain.update({ id: post.id, patch: { title: "Lost" }, actorId: ACTOR });
            return yield* commentChain.create({
              id: Option.none(),
              state: { title: "" },
              stable: { target: post.id },
              actorId: ACTOR,
            });
          }),
        ),
      );
      expect(failed._tag).toBe("Failure");
      expect(Option.map(yield* postChain.head(ID), ({ version }) => version)).toEqual(
        Option.some(0n),
      );
    }),
  );
});
