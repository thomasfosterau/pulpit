/**
 * The sections recipe (docs/pages-of-sections.md): what a page's document
 * points to, read as the viewer, the changes between two versions by section
 * id, and the grammar check that keeps those ids fixed.
 *
 * @module tests/pages-of-sections
 */

import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import { ownedAccess } from "../src/Access.ts";
import { checkedDocumentStore, DocumentHash, DocumentViolation } from "../src/Documents.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import type { Viewer } from "../src/Viewer.ts";
import {
  makeInMemoryDocumentStore,
  makeInMemoryFollowers,
  makeInMemoryStores,
} from "../src/testing.ts";
import { gardeneriaPolicy, member, otherMember, textOf } from "./fixtures.ts";

// ── The recipe ────────────────────────────────────────────────────────

const Hero = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal("hero"),
  heading: Schema.String,
  photo: Schema.optionalKey(Schema.String),
});
const Shared = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal("shared"),
  section: Schema.String,
});
const PageBody = Schema.Struct({ sections: Schema.Array(Schema.Union([Hero, Shared])) });
type PageBody = typeof PageBody.Type;

/** A section as the page shows it: what it points to read, or left out. */
type Shown =
  | {
      readonly kind: "hero";
      readonly heading: string;
      readonly photo: Option.Option<{ readonly url: string }>;
    }
  | { readonly kind: "shared"; readonly text: string };

const sectionIds = (body: PageBody) => Array.map(body.sections, (section) => section.id);

/** Every section has an id of its own, so history can follow it. */
const checkBody = (field: string, body: PageBody) =>
  Array.dedupe(sectionIds(body)).length === body.sections.length
    ? Effect.void
    : Effect.fail(new DocumentViolation({ field, message: "two sections share an id" }));

/** What changed between two bodies, by section id. */
const changedSections = (before: PageBody, after: PageBody) => {
  const find = (body: PageBody, id: string) =>
    Array.findFirst(body.sections, (section) => section.id === id);

  return {
    added: Array.difference(sectionIds(after), sectionIds(before)),
    removed: Array.difference(sectionIds(before), sectionIds(after)),
    edited: Array.filter(sectionIds(after), (id) =>
      Option.exists(find(before, id), (was) => !Equal.equals(Option.some(was), find(after, id))),
    ),
  };
};

const world = () => {
  const stores = makeInMemoryStores({
    types: {
      photos: { columns: ["visibility", "url"] },
      sections: { columns: ["visibility", "text"], publishGated: true },
    },
  });
  let viewer: Viewer = Option.none();
  const as = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = who;
      return effect;
    });
  const shared = {
    access: ownedAccess(),
    viewer: Effect.sync(() => viewer),
    policy: gardeneriaPolicy,
    followers: makeInMemoryFollowers([]),
  };
  const { photos: photoStores, sections: sectionStores } = stores.types;
  const photos = defineSubtype({
    ...shared,
    type: "photos",
    chain: photoStores.chain,
    leaves: photoStores.leaves,
    toResource: (row: LeafRow) => ({ url: textOf(row["url"] ?? null) }),
  });
  const sections = defineSubtype({
    ...shared,
    type: "sections",
    chain: sectionStores.chain,
    leaves: sectionStores.view,
    publication: {
      live: sectionStores.publication.live,
      facts: sectionStores.publication.facts,
    },
    toResource: (row: LeafRow) => ({ text: textOf(row["text"] ?? null) }),
  });

  /** The page's sections for this viewer, each reference read by its own leaf. */
  const render = Effect.fnUntraced(function* (body: PageBody) {
    const photoIds = Array.flatMap(body.sections, (section) =>
      section.kind === "hero" && section.photo !== undefined ? [section.photo] : [],
    );
    const sharedIds = Array.flatMap(body.sections, (section) =>
      section.kind === "shared" ? [section.section] : [],
    );
    const found = yield* Effect.all(
      { photos: photos.getMany(photoIds), sections: sections.getMany(sharedIds) },
      { concurrency: "unbounded" },
    );

    return Array.flatMap(body.sections, (section): ReadonlyArray<Shown> => {
      if (section.kind === "hero") {
        const photo = Option.flatMap(Option.fromUndefinedOr(section.photo), (id) =>
          HashMap.get(found.photos, id),
        );
        return [{ kind: section.kind, heading: section.heading, photo }];
      }
      // A shared section this viewer can't read is left out, never an error.
      return Array.map(
        Option.toArray(HashMap.get(found.sections, section.section)),
        ({ text }) => ({ kind: section.kind, text }),
      );
    });
  });

  return { as, photos, sections, render };
};

// ── The cases ─────────────────────────────────────────────────────────

const hero = (id: string, heading: string, photo: string) =>
  ({ id, kind: "hero", heading, photo }) as const;
const pointer = (id: string, section: string) => ({ id, kind: "shared", section }) as const;
const owner = Option.some(member);

describe("the sections recipe", () => {
  it.effect("leaves out a private photo and a draft section, except for those who read them", () =>
    Effect.gen(function* () {
      const { as, photos, sections, render } = world();
      const put = (id: string, visibility: string) =>
        photos.create({ id: Option.some(id), state: { visibility, url: `/${id}` } });
      yield* as(owner, put("open", "public"));
      yield* as(owner, put("hidden", "private"));
      const write = (id: string) =>
        sections.create({ id: Option.some(id), state: { visibility: "public", text: id } });
      yield* as(owner, write("footer"));
      yield* as(owner, write("draft"));
      const publication = yield* Effect.fromOption(sections.publication);
      yield* as(owner, publication.publish("footer"));
      const body: PageBody = {
        sections: [
          hero("a", "Open", "open"),
          hero("b", "Hidden", "hidden"),
          pointer("c", "draft"),
          pointer("d", "footer"),
        ],
      };

      const seenByOthers = [
        { kind: "hero", heading: "Open", photo: Option.some({ url: "/open" }) },
        { kind: "hero", heading: "Hidden", photo: Option.none() },
        { kind: "shared", text: "footer" },
      ];
      expect(yield* as(Option.none(), render(body))).toEqual(seenByOthers);
      expect(yield* as(Option.some(otherMember), render(body))).toEqual(seenByOthers);
      expect(yield* as(owner, render(body))).toEqual([
        { kind: "hero", heading: "Open", photo: Option.some({ url: "/open" }) },
        { kind: "hero", heading: "Hidden", photo: Option.some({ url: "/hidden" }) },
        { kind: "shared", text: "draft" },
        { kind: "shared", text: "footer" },
      ]);

      // An edit to the shared section reaches the page once it is published.
      yield* as(owner, sections.update({ id: "footer", patch: { text: "new footer" } }));
      expect(yield* as(Option.none(), render(body))).toEqual(seenByOthers);
      yield* as(owner, publication.publish("footer"));
      expect(yield* as(Option.none(), render(body))).toContainEqual({
        kind: "shared",
        text: "new footer",
      });
    }),
  );

  it("says which sections changed between two versions, and a move alone is not a change", () => {
    const before: PageBody = {
      sections: [hero("a", "Hello", "p"), hero("b", "Kept", "p"), pointer("c", "footer")],
    };
    const after: PageBody = {
      sections: [hero("b", "Kept", "p"), hero("a", "Hi", "p"), pointer("d", "footer")],
    };

    expect(changedSections(before, after)).toEqual({
      added: ["d"],
      removed: ["c"],
      edited: ["a"],
    });
  });

  it.effect("refuses to store a page whose sections share an id", () =>
    Effect.gen(function* () {
      const bodies = checkedDocumentStore(makeInMemoryDocumentStore<PageBody>(), "body", checkBody);
      const stored = yield* bodies.put({ sections: [pointer("a", "x"), pointer("b", "x")] });
      expect(Schema.is(DocumentHash)(stored.hash)).toBe(true);

      const refused = yield* Effect.flip(
        bodies.put({ sections: [pointer("a", "x"), pointer("a", "y")] }),
      );
      expect(refused).toMatchObject({ _tag: "DocumentViolation", field: "body" });
    }),
  );
});
