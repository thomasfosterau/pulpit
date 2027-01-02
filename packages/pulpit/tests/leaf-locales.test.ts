/**
 * A typed leaf's locales, held as effect-domain's facets: which locale is the
 * base, when a revision moves on, and what a lineage and a restored version
 * count in. The locale rules every chain shares are the conformance suite's,
 * run here over a typed leaf.
 *
 * @module tests/leaf-locales
 */

import { it } from "@effect/vitest";
import { Aggregate, Archive, FieldRole, Ontology, Type } from "@thomasfosterau/effect-domain";
import * as Effect from "effect/Effect";
import { identity } from "effect/Function";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import * as Leaf from "../src/Leaf.ts";
import { makeInMemoryLeafChain, versionChainConformance } from "../src/testing.ts";
import { moderated, Owned } from "../src/Traits.ts";
import type { ChainPatch, ChainState, LocalePatch, LocaleStates } from "../src/VersionChain.ts";

const ACTOR = Option.some("u-author");
const ID = "00000000-0000-4000-8000-00000000abcd";

const Page = Type.make("pages", {
  fields: {
    slug: Schema.String,
    title: FieldRole.translatable(Schema.NonEmptyString),
    body: FieldRole.translatable(Schema.optionalKey(Schema.OptionFromNullOr(Schema.String))),
    ...Archive.fields,
  },
});
const Pages = Aggregate.forRoot(Page, {
  partition: Aggregate.partition(Ontology.make([Page]), { roots: [Page] }),
  id: Schema.String,
  events: [],
});

const derived = (revision: number, from = "en") => ({
  derivedFrom: from,
  derivedFromRevision: revision,
  derivation: "machine",
});

/** A chain of one page created with `state` and `locales`. */
const page = Effect.fnUntraced(function* (state: ChainState, locales: LocaleStates = {}) {
  const chain = makeInMemoryLeafChain(Leaf.make(Pages, Page));
  yield* chain.create({
    id: Option.some(ID),
    state: { slug: "tea", ...state },
    locales,
    actorId: ACTOR,
  });

  const write = (patch: LocalePatch, shared: ChainPatch = {}) =>
    chain.update({ id: ID, patch: shared, locales: patch, actorId: ACTOR });
  const at = (version: bigint) =>
    Effect.map(chain.getVersion(ID, version), ({ state: held, locales: texts, revisions }) => ({
      state: held,
      locales: texts,
      revisions,
    }));
  return { chain, write, at };
});

describe("a typed leaf's locales", () => {
  it.effect("the first locale takes over the text the node had, and gives it back", () =>
    Effect.gen(function* () {
      const { chain, write, at } = yield* page({ title: "Tea", body: "Hot" });
      yield* write({ en: { body: "Cold" } });
      expect(yield* at(1n)).toEqual({
        state: { slug: "tea" },
        locales: { en: { title: "Tea", body: "Cold" } },
        revisions: { en: 0 },
      });
      yield* chain.restoreVersion(ID, 0n, ACTOR);
      expect(yield* at(2n)).toEqual({ state: { slug: "tea", title: "Tea", body: "Hot" } });
    }),
  );

  it.effect("a locale's revision moves on when its text changes, and only then", () =>
    Effect.gen(function* () {
      const { write, at } = yield* page(
        {},
        { en: { title: "Tea" }, fr: { title: "Thé", ...derived(0) } },
      );
      yield* write({ en: { title: "Tea" } }, { slug: "green-tea" });
      yield* write({ fr: { derivation: "human" } });
      expect((yield* at(2n)).revisions).toEqual({ en: 0, fr: 0 });
      yield* write({ en: { title: "Green tea" } });
      expect(yield* at(3n)).toEqual({
        state: { slug: "green-tea" },
        locales: {
          en: { title: "Green tea" },
          fr: { title: "Thé", ...derived(0), derivation: "human" },
        },
        revisions: { en: 1, fr: 0 },
      });
    }),
  );

  it.effect("a locale may lack a field, except the base", () =>
    Effect.gen(function* () {
      const { write, at } = yield* page(
        {},
        { en: { title: "Tea" }, fr: { body: null }, de: { title: "Tee" } },
      );
      // `null` says there is no body in French, where German shows the base's.
      expect((yield* at(0n)).locales).toEqual({
        en: { title: "Tea" },
        fr: { body: null },
        de: { title: "Tee" },
      });
      yield* write({ de: { body: "Heiß" } });
      // French comes first once English is gone, and has no title to stand on.
      expect(yield* Effect.flip(write({ en: null }))).toMatchObject({ _tag: "InvalidContent" });
      yield* write({ en: null, fr: null });
      expect((yield* at(2n)).locales).toEqual({ de: { title: "Tee", body: "Heiß" } });
    }),
  );

  it.effect("the base stays an original: a derived locale takes over only when none is left", () =>
    Effect.gen(function* () {
      const { write, at } = yield* page(
        {},
        { fr: { title: "Thé", ...derived(0) }, en: { title: "Tea" }, de: { title: "Tee" } },
      );
      expect(Record.keys((yield* at(0n)).locales ?? {})).toEqual(["en", "fr", "de"]);
      yield* write({ en: null });
      expect((yield* at(1n)).locales).toEqual({
        de: { title: "Tee" },
        fr: { title: "Thé", ...derived(0) },
      });
      yield* write({ de: null });
      // With nothing left it could be a translation of, it is the original.
      expect((yield* at(2n)).locales).toEqual({ fr: { title: "Thé" } });
    }),
  );

  it.effect("a source dropped and written again counts past its translations", () =>
    Effect.gen(function* () {
      const { write, at } = yield* page({}, { de: { title: "Tee" }, en: { title: "Tea" } });
      yield* write({ en: { title: "Black tea" } });
      yield* write({ fr: { title: "Thé noir", ...derived(1) } });
      yield* write({ en: null });
      yield* write({ en: { title: "Coffee" } });
      expect((yield* at(4n)).revisions).toEqual({ de: 0, en: 2, fr: 0 });
    }),
  );

  it.effect("a restored translation is as current as it was", () =>
    Effect.gen(function* () {
      const { chain, write, at } = yield* page(
        {},
        {
          en: { title: "Tea" },
          fr: { title: "Thé", ...derived(0) },
        },
      );
      yield* write({ en: { title: "Coffee" } });
      yield* chain.restoreVersion(ID, 0n, ACTOR);
      expect(yield* at(2n)).toMatchObject({
        locales: { en: { title: "Tea" }, fr: { title: "Thé", ...derived(2) } },
        revisions: { en: 2, fr: 0 },
      });
      yield* chain.restoreVersion(ID, 1n, ACTOR);
      expect(yield* at(3n)).toMatchObject({
        locales: { en: { title: "Coffee" }, fr: derived(0) },
        revisions: { en: 3 },
      });
    }),
  );

  it.effect("restores a version whose base has since been dropped", () =>
    Effect.gen(function* () {
      const { chain, write, at } = yield* page({}, { fr: { title: "Thé" }, en: { body: "Hot" } });
      yield* write({ fr: null, en: { title: "Tea" } });
      yield* chain.restoreVersion(ID, 0n, ACTOR);
      expect((yield* at(2n)).locales).toEqual({ fr: { title: "Thé" }, en: { body: "Hot" } });
    }),
  );

  it.effect("refuses a locale the type can't hold, writing nothing", () =>
    Effect.gen(function* () {
      const { chain, write } = yield* page({}, { en: { title: "Tea" } });
      const refused = yield* Effect.forEach(
        [
          write({ FR: { title: "Thé" } }),
          write({ fr: { slug: "the" } }),
          write({ fr: { title: "" } }),
          write({ fr: { title: "Thé", derivedFrom: "en" } }),
          write({ fr: { title: "Thé", ...derived(0, "fr") } }),
          // Once in a locale, the text is no longer the node's own.
          write({}, { title: "Tea" }),
        ],
        Effect.flip,
        { concurrency: 1 },
      );
      expect(refused).toMatchObject(refused.map(() => ({ _tag: "InvalidContent" })));
      expect(chain.rows()).toHaveLength(1);
    }),
  );
});

const Review = Type.make("reviews", {
  traits: [Owned, moderated({ reReviewOn: ["title"] })],
  fields: {
    title: FieldRole.translatable(Schema.String),
    body: FieldRole.translatable(Schema.optionalKey(Schema.String)),
    ...Archive.fields,
  },
});
const Reviews = Aggregate.forRoot(Review, {
  partition: Aggregate.partition(Ontology.make([Review]), { roots: [Review] }),
  id: Schema.String,
  events: [],
});

describe("a moderated leaf's locales", () => {
  it.effect.each([
    { edit: { fr: { body: "Chaud" } }, state: "approved" },
    { edit: { fr: { title: "Autre" } }, state: "pending" },
    { edit: { de: { title: "Tee" } }, state: "pending" },
    { edit: { fr: null }, state: "approved" },
  ])("after $edit, approved content is $state", ({ edit, state }) =>
    Effect.gen(function* () {
      const chain = makeInMemoryLeafChain(Leaf.make(Reviews, Review));
      const { id } = yield* chain.create({
        id: Option.none(),
        state: {},
        locales: { en: { title: "Tea" }, fr: { title: "Thé" } },
        actorId: ACTOR,
      });
      yield* chain.update({ id, patch: { moderationState: "approved" }, actorId: ACTOR });
      yield* chain.update({ id, patch: {}, locales: edit, actorId: ACTOR });
      const { state: held } = yield* chain.getVersion(id, 2n);
      expect(held["moderationState"]).toBe(state);
    }),
  );
});

// ── The port's conformance suite, against a typed localised leaf ──────

const Localised = Type.make("posts", {
  fields: {
    title: Schema.optionalKey(Schema.OptionFromNullOr(Schema.String)),
    body: Schema.optionalKey(Schema.OptionFromNullOr(Schema.String)),
    summary: Schema.optionalKey(Schema.OptionFromNullOr(Schema.String)),
    heading: FieldRole.translatable(Schema.optionalKey(Schema.String)),
    ...Archive.fields,
  },
});
const Posts = Aggregate.forRoot(Localised, {
  partition: Aggregate.partition(Ontology.make([Localised]), { roots: [Localised] }),
  id: Schema.String,
  events: [],
});

versionChainConformance<Leaf.InvalidContent, never>(
  {
    type: "posts",
    make: Effect.sync(() => {
      const chain = makeInMemoryLeafChain(Leaf.make(Posts, Localised));
      return {
        chain,
        dropState: (id, version) => Effect.sync(() => chain.dropState(id, version)),
        raceNextAppend: (id) => Effect.sync(() => chain.raceNextAppend(id)),
      };
    }),
    run: identity,
  },
  { describe, it: it.effect },
);
