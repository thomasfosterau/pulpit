/**
 * The registry's two contracts, on a fixture tree: the **derived wire
 * identity** (the branch and flag projections list exactly the registered
 * leaves, in registry order) and the **construction-time validation** (each
 * invariant throws on the minimal malformed fixture that trips it; an
 * application's own check runs after the generic ones).
 *
 * The fixture cases are gardeneria's `packages/models/tests/registry.test.ts`,
 * with a local `comments` / `gardens` / `taxa` tree standing in for the
 * app's registry.
 *
 * @module tests/registry
 */

import { describe, expect, it } from "vite-plus/test";
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Type from "@thomasfosterau/effect-domain/Type";
import { Resource } from "@thomasfosterau/effect-jsonapi";
import {
  branchMembers,
  flaggedMembers,
  identifiersOf,
  make,
  RegistryDeclarationError,
  registryWireTypes,
  resourceOf,
  type RegistryCheck,
  type RegistryEntry,
} from "../src/Registry.ts";
import { decodes } from "./fixtures.ts";

const UUID = "00000000-0000-4000-8000-000000000000";

// ── The fixture tree ──────────────────────────────────────────────────

const NodeId = Schema.String.pipe(Schema.brand("NodeId"));
const EntityId = NodeId.pipe(Schema.brand("EntityId"));
const ContentId = NodeId.pipe(Schema.brand("ContentId"));
const CommentId = ContentId.pipe(Schema.brand("CommentId"));
const GardenId = EntityId.pipe(Schema.brand("GardenId"));
const TaxonId = EntityId.pipe(Schema.brand("TaxonId"));

const CommentResource = Resource.make("comments", {
  id: CommentId,
  attributes: { body: Schema.String },
});
const GardenResource = Resource.make("gardens", {
  id: GardenId,
  attributes: { name: Schema.String },
});
const TaxonResource = Resource.make("taxa", {
  id: TaxonId,
  attributes: { name: Schema.String },
});

const Node = Type.make("node");
const Entity = Type.make("entity", { supertypes: [Node] });
const Content = Type.make("content", { supertypes: [Node] });
const Place = Type.make("place", { supertypes: [Entity] });
const Garden = Type.make("gardens", { supertypes: [Place], fields: { name: Schema.String } });
const Taxon = Type.make("taxa", { supertypes: [Entity], fields: { name: Schema.String } });
const Comment = Type.make("comments", { supertypes: [Content], fields: { body: Schema.String } });

const REGISTRY = make([
  { type: Node, id: NodeId },
  { type: Entity, id: EntityId },
  { type: Content, id: ContentId },
  { type: Place, id: EntityId },
  {
    type: Garden,
    resource: GardenResource,
    id: GardenId,
    owned: true,
    pageable: true,
    searchable: true,
  },
  {
    type: Taxon,
    resource: TaxonResource,
    id: TaxonId,
    referenceData: true,
    pageable: true,
    routable: true,
    localised: true,
  },
  { type: Comment, resource: CommentResource, id: CommentId, owned: true },
]);

// ── Derived wire identity ─────────────────────────────────────────────

describe("registry — derived wire identity", () => {
  const wire = registryWireTypes(REGISTRY, [Entity, Content]);

  it("projects each branch from the tree walk, a marker level included", () => {
    // A leaf hanging off the `place` marker is an entity exactly as one
    // hanging off `entity` is.
    expect(HashMap.get(wire.branches, "entity")).toEqual(Option.some(["gardens", "taxa"]));
    expect(HashMap.get(wire.branches, "content")).toEqual(Option.some(["comments"]));
  });

  it("projects the capability subsets in registry order", () => {
    expect(wire.owned).toEqual(["gardens", "comments"]);
    expect(wire.referenceData).toEqual(["taxa"]);
    expect(wire.pageable).toEqual(["gardens", "taxa"]);
    expect(wire.searchable).toEqual(["gardens"]);
    expect(wire.routable).toEqual(["taxa"]);
    expect(wire.localised).toEqual(["taxa"]);
    expect(wire.agent).toEqual([]);
  });

  it("keeps the two trust-model subsets disjoint", () => {
    expect(Array.intersection(wire.owned, wire.referenceData)).toEqual([]);
  });

  it("flaggedMembers / branchMembers return the resources themselves, typed as the member tuple", () => {
    expect(flaggedMembers(REGISTRY, "owned")).toEqual([GardenResource, CommentResource]);
    const content = branchMembers(REGISTRY, Content);
    expect(content).toEqual([CommentResource]);
    const ContentBranchRef = Schema.Union(identifiersOf(content));
    expect(decodes(ContentBranchRef, { type: "comments", id: UUID })).toBe(true);
    expect(decodes(ContentBranchRef, { type: "gardens", id: UUID })).toBe(false);
  });

  it("lists a leaf with supertypes in two branches in both, and reads the ontology", () => {
    const Herbarium = Type.make("herbaria", { supertypes: [Place, Content] });
    const HerbariumResource = Resource.make("herbaria", { attributes: {} });
    const registry = make([
      { type: Node },
      { type: Entity },
      { type: Content },
      { type: Place },
      { type: Herbarium, resource: HerbariumResource, id: HerbariumResource.Id },
    ]);
    expect(branchMembers(registry, Entity)).toEqual([HerbariumResource]);
    expect(branchMembers(registry, Content)).toEqual([HerbariumResource]);
    expect(registry.ontology.extent(Place)).toEqual([Place, Herbarium]);
    expect(Option.map(registry.get("herbaria"), ({ type }) => type)).toEqual(
      Option.some(Herbarium),
    );
    expect(registry.get("nowhere")).toEqual(Option.none());
  });
});

// Each fixture is the *minimal* malformed registry that trips one invariant;
// `make` throws on the first violation.
const run = (entries: readonly RegistryEntry[], checks: ReadonlyArray<RegistryCheck> = []) =>
  make(entries, { checks });

// gardeneria's `searchType` ⇔ `searchable` pairing, restated as a check.
const searchPairing: RegistryCheck = (entry, get) =>
  entry.searchable === true && Option.isNone(get(`${entry.type.name}_search_view`))
    ? Option.some(`'${entry.type.name}' is searchable but declares no search view`)
    : Option.none();

const Remark = Type.make("comments");
const leaf = { type: Remark, resource: CommentResource, id: CommentId } as const;

// ── Construction-time validation ──────────────────────────────────────

describe("registry — construction-time validation", () => {
  it("reads an omitted resource or id as absent", () => {
    const marker: RegistryEntry = { type: Node };
    expect(resourceOf(marker)).toEqual(Option.none());
    expect(resourceOf(leaf)).toEqual(Option.some(CommentResource));
    expect(() => run([marker, leaf])).not.toThrow();
  });

  it("throws a tagged declaration error", () => {
    expect(() => run([{ type: Node, agent: true }])).toThrow(RegistryDeclarationError);
  });

  it("rejects two types of one name, and a supertype that is no entry", () => {
    expect(() => run([{ type: Node }, { type: Type.make("node") }])).toThrow(/node/);
    expect(() => run([{ type: Entity }])).toThrow(/node/);
  });

  it("rejects a capability flag with no resource", () => {
    expect(() => run([{ type: Node, agent: true }])).toThrow(
      /flagged 'agent' but declares no resource/,
    );
  });

  it("rejects a leaf flagged both owned and referenceData", () => {
    expect(() => run([{ ...leaf, owned: true, referenceData: true }])).toThrow(
      /both 'owned' and 'referenceData'/,
    );
  });

  it("rejects a resource leaf with no ids.ts brand", () => {
    expect(() => run([{ type: Remark, resource: CommentResource }])).toThrow(
      /declares a resource but no ids.ts brand/,
    );
  });

  it("rejects an id brand that is not the resource's own id", () => {
    expect(() => run([{ ...leaf, id: EntityId }])).toThrow(/ids.ts drift/);
  });

  it("rejects a type whose name is not the resource wire type", () => {
    expect(() => run([{ ...leaf, type: Type.make("remarks") }])).toThrow(
      /name does not match its resource wire type 'comments'/,
    );
  });

  it("runs an application's own checks after the generic ones, with the lookup", () => {
    const searchable: RegistryEntry = { ...leaf, searchable: true };
    expect(() => run([searchable], [searchPairing])).toThrow(/declares no search view/);
    expect(() =>
      run([searchable, { type: Type.make("comments_search_view") }], [searchPairing]),
    ).not.toThrow();
    // The generic checks run first.
    expect(() => run([{ ...searchable, id: EntityId }], [searchPairing])).toThrow(/ids.ts drift/);
  });
});
