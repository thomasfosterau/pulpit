/**
 * Editorial facets over the in-memory seams: per-version writes and reads,
 * list filters, vocabulary validation after hooks, and Discovery's derived
 * created / last-substantive-change projection.
 *
 * @module tests/editorial
 */

import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";
import { defineDiscovery, type DiscoveryMetadataProjection } from "../src/Discovery.ts";
import { editorialResourceFields, type EditorialFacet } from "../src/Editorial.ts";
import { and, eq, LOCALE_COLUMN } from "../src/Filter.ts";
import { ownedAccess } from "../src/Access.ts";
import type { BeforeWriteHook } from "../src/Hooks.ts";
import { defineLocaleLevel } from "../src/Localisation.ts";
import { defineSubtype, type LeafRow, type SubtypeDefinition } from "../src/Subtype.ts";
import type { Viewer } from "../src/Viewer.ts";
import {
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryPathStore,
  makeInMemoryVersionChain,
} from "../src/testing.ts";
import type { ChainState } from "../src/VersionChain.ts";
import { gardeneriaPolicy, member, NOW } from "./fixtures.ts";

const facet = {
  status: ["draft", "in-progress", "finished", "abandoned"],
  confidence: ["low", "medium", "high"],
  importance: ["low", "medium", "high"],
} as const satisfies EditorialFacet;

const COLUMNS = [
  "title",
  "visibility",
  "draft",
  "moderationState",
  "createdAt",
  "status",
  "confidence",
  "importance",
] as const;

interface Resource {
  readonly id: string;
  readonly attributes: { readonly [column: string]: LeafRow[string] };
}

const toResource = (row: LeafRow): Resource => {
  const { id, version: _version, action: _action, ownerId: _ownerId, ...attributes } = row;
  return { id, attributes };
};

const project = (resource: Resource): DiscoveryMetadataProjection => ({
  title: Option.getOrElse(
    Option.liftPredicate(resource.attributes["title"], Predicate.isString),
    () => "",
  ),
  summary: Option.none(),
  image: Option.none(),
  schemaType: "Article",
  published: Option.none(),
  modified: Option.none(),
});

const later = (minutes: number) =>
  DateTime.toDate(DateTime.makeUnsafe(NOW.getTime() + minutes * 60_000));

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.andThen(TestClock.setTime(NOW.getTime()), effect);

const publicState = (title: string): ChainState => ({
  title,
  visibility: "public",
  draft: false,
  moderationState: "approved",
  createdAt: NOW,
  status: "draft",
  confidence: "high",
  importance: "medium",
});

const fixture = (before?: ReadonlyArray<BeforeWriteHook<never, never>>) => {
  const chain = makeInMemoryVersionChain("posts");
  const leaves = makeInMemoryLeafStore(chain, { columns: COLUMNS });
  const paths = makeInMemoryPathStore();
  const viewer: Viewer = Option.some(member);
  const leaf: SubtypeDefinition<LeafRow, Resource, never, never> = {
    type: "posts",
    access: ownedAccess({ draft: true, moderation: true }),
    chain,
    leaves,
    viewer: Effect.succeed(viewer),
    policy: gardeneriaPolicy,
    followers: makeInMemoryFollowers([]),
    toResource,
    editorial: facet,
    hooks: Effect.succeed({ before: before ?? [], after: [] }),
  };
  const ops = defineSubtype(leaf);
  const create = (id: string, state: ChainState) =>
    Effect.gen(function* () {
      yield* ops.create({ id: Option.some(id), state });
      yield* paths.claim(id, `/${id}`);
    });
  return { chain, leaf, leaves, paths, ops, create };
};

describe("editorial metadata", () => {
  it.effect("sets and reads the facet per version and filters lists on all three axes", () =>
    Effect.gen(function* () {
      const { ops, create } = fixture();
      yield* create("a", publicState("A"));
      yield* ops.update({
        id: "a",
        patch: { status: "finished", confidence: "low", importance: "high" },
        changeNote: "Finished",
        minor: true,
      });
      yield* create("b", publicState("B"));
      const snapshot = yield* ops.getVersion("a", 1n);
      expect(snapshot.state).toMatchObject({
        status: "finished",
        confidence: "low",
        importance: "high",
      });
      expect(snapshot.changeNote).toEqual(Option.some("Finished"));
      expect(snapshot.minor).toBe(true);
      const page = yield* ops.list({
        limit: 10,
        offset: 0,
        includeDeleted: false,
        where: and(eq("status", "finished"), eq("confidence", "low"), eq("importance", "high")),
        orderBy: [],
      });
      expect(Array.map(page.rows, (resource) => resource.id)).toEqual(["a"]);
    }),
  );

  it.effect("rejects a vocabulary violation after before hooks and writes nothing", () =>
    Effect.gen(function* () {
      const hook: BeforeWriteHook<never, never> = {
        name: "invalid-editorial",
        run: (event) =>
          Effect.succeed(
            event.action === "create" ? event.patch : { ...event.patch, status: "unknown" },
          ),
      };
      const { chain, ops, create } = fixture([hook]);
      yield* create("a", publicState("A"));
      const exit = yield* Effect.exit(ops.update({ id: "a", patch: { title: "Changed" } }));
      expect(Option.map(Exit.findErrorOption(exit), (error) => error._tag)).toEqual(
        Option.some("WriteRejected"),
      );
      expect(yield* chain.history("a")).toHaveLength(1);
    }),
  );

  it.effect("Discovery projects the facet and does not move modifiedAt for a minor edit", () =>
    Effect.gen(function* () {
      const page = yield* run(
        Effect.gen(function* () {
          const { leaf, paths, ops, create } = fixture();
          yield* create("a", publicState("A"));
          yield* TestClock.setTime(later(1).getTime());
          yield* ops.update({ id: "a", patch: { status: "finished" }, changeNote: "Finish" });
          yield* TestClock.setTime(later(2).getTime());
          yield* ops.update({
            id: "a",
            patch: { confidence: "low" },
            changeNote: "Typo",
            minor: true,
          });
          return yield* defineDiscovery({
            leaf,
            paths,
            feedColumn: "createdAt",
            project,
          }).feed({ limit: 10 });
        }),
      );
      const item = Array.head(page.items);
      expect(Option.map(item, (listed) => listed.metadata.editorial)).toEqual(
        Option.some(
          Option.some({
            status: Option.some("finished"),
            confidence: Option.some("low"),
            importance: Option.some("medium"),
            createdAt: NOW,
            modifiedAt: later(1),
          }),
        ),
      );
    }),
  );

  it("refuses missing or translated editorial columns at declaration", () => {
    const { chain, leaf } = fixture();
    expect(() =>
      defineSubtype({
        ...leaf,
        leaves: makeInMemoryLeafStore(chain, { columns: ["title"] }),
      }),
    ).toThrow(/editorial column/u);
    expect(() =>
      defineSubtype({
        ...leaf,
        leaves: makeInMemoryLeafStore(chain, {
          columns: [...COLUMNS, LOCALE_COLUMN],
          localised: true,
        }),
        locales: defineLocaleLevel({ columns: ["status"] }),
      }),
    ).toThrow(/must be shared/u);
  });

  it("builds resource fields that accept vocabulary values and null clears only", () => {
    const fields = editorialResourceFields(facet);
    expect(Schema.decodeOption(fields.status)("finished")).toEqual(Option.some("finished"));
    expect(Schema.decodeUnknownOption(fields.status)("unknown")).toEqual(Option.none());
    expect(Schema.decodeOption(fields.status)(null)).toEqual(Option.some(null));
  });
});
