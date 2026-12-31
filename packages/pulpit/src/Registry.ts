/**
 * **The resource registry: an application's ontology, with the capability
 * flags and construction-time checks a kernel needs beside it.**
 *
 * An application declares its Node type tree as one ordered list of
 * {@link RegistryEntry}, each over an effect-domain `Type` whose supertypes
 * place it: marker levels (`node`, `entity`, `content`, …) carry no
 * `resource`; concrete leaves carry their `Resource.make` definition, their
 * id brand and their capability flags. {@link make} collects them into one
 * `Ontology`, and everything else (the branch unions, the per-flag families,
 * the wire-type lists) derives from that one list.
 *
 * **Capability subsets, not tree levels.** The flags:
 *
 * - `pageable` — has a `/type/<id>` route and is a page-family member;
 * - `agent` — an agent-family member (a person, an organisation, a team, a
 *   bot, a group);
 * - `owned` — a multi-tenant leaf: `owner_id` on the stable row, a
 *   `visibility` on the version row, writes gated by owner-or-rung, reads by
 *   the viewer predicate (`./Access`);
 * - `referenceData` — corpus material: written directly at the corpus-write
 *   rung, proposed by anyone signed in, publicly readable;
 * - `searchable` — a search plane emits it;
 * - `routable` — addressed by a path claim on its root node (`./Paths`);
 * - `localised` — carries a locale level in its chain: its
 *   translated columns per locale, declared beside the entry with
 *   `./Localisation`'s `defineLocaleLevel`.
 *
 * `owned` and `referenceData` are mutually exclusive: a leaf sits on one
 * side of the trust model or the other, and the subtype factory reads the
 * same fact from the leaf declaration's `access` (`./Access`). The flags
 * cross-cut the tree, so none can be derived from tree position alone. What
 * IS derived from it is branch membership: every resource-bearing leaf among
 * the branch root's subtypes ({@link branchMembers}).
 *
 * Client-safe (no database code) and module-load-time static.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/content-model.md#registry.
 *
 * @copyright Thomas Foster
 * @module pulpit/registry
 * @since 0.1.0
 */

import * as Ontology from "@thomasfosterau/effect-domain/Ontology";
import * as Type from "@thomasfosterau/effect-domain/Type";
import type { Resource } from "@thomasfosterau/effect-jsonapi";
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

// ── Entry shape ───────────────────────────────────────────────────────

/**
 * Any branded-id schema (a UUID string on the wire) an application's ids module declares.
 *
 * @since 0.1.0
 */
export type BrandedId = Schema.Codec<unknown, string>;

/**
 * The capability flags, in the order the derived families list them.
 *
 * @since 0.1.0
 */
export const RESOURCE_FLAGS = [
  "pageable",
  "agent",
  "owned",
  "referenceData",
  "searchable",
  "routable",
  "localised",
] as const;

/**
 * One of {@link RESOURCE_FLAGS}.
 *
 * @since 0.1.0
 */
export type RegistryFlag = (typeof RESOURCE_FLAGS)[number];

/**
 * One type of an application's registry. A marker level omits `resource` and
 * `id` rather than passing `undefined`. The capability flags are the
 * membership predicates the families / unions filter on; they must be literal
 * `true` (or absent) so the type-level derivation ({@link PickResources}) can
 * select them.
 *
 * @since 0.1.0
 */
export interface RegistryEntry {
  /**
   * The entry's type. Its name is the JSON:API wire `type` for a resource
   * leaf, and its supertypes, each an entry of its own, are its place in the
   * tree.
   *
   * @since 0.5.0
   */
  readonly type: Type.Any;
  /** The `Resource.make` definition; omitted for marker levels. */
  readonly resource?: Resource.Any;
  /** The application's id brand for this level. For resource leaves it must equal `resource.Id`. */
  readonly id?: BrandedId;
  /** Page-able: has a `/type/<id>` route and is a page-family member. */
  readonly pageable?: true;
  /** Agent: an agent-family member. */
  readonly agent?: true;
  /** Owned: `owner_id` + `visibility`, gated per viewer (never `referenceData`). */
  readonly owned?: true;
  /** Reference data: corpus-written, proposable, publicly readable (never `owned`). */
  readonly referenceData?: true;
  /** Searchable: a search plane emits it. */
  readonly searchable?: true;
  /** Routable: addressed by a path claim on its root node (`./Paths`). */
  readonly routable?: true;
  /** Localised: a locale level in its chain, its translated columns per locale. */
  readonly localised?: true;
}

/**
 * An entry's resource: `Option.none()` for a marker level, which omits
 * `resource`. Every reader in this module goes through it,
 * and an application's {@link RegistryCheck} can too.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Type } from "@thomasfosterau/effect-domain";
 * import { Resource } from "@thomasfosterau/effect-jsonapi";
 * import { Registry } from "@thomasfosterau/pulpit";
 * import * as Option from "effect/Option";
 * import * as Schema from "effect/Schema";
 *
 * const PostResource = Resource.make("posts", { attributes: { title: Schema.String } });
 *
 * const Content = Type.make("content");
 * const marker = { type: Content };
 * const leaf = {
 *   type: Type.make("posts", { supertypes: [Content] }),
 *   resource: PostResource,
 * };
 *
 * strictEqual(Option.isNone(Registry.resourceOf(marker)), true);
 * strictEqual(Option.contains(Registry.resourceOf(leaf), PostResource), true);
 * ```
 *
 * @since 0.2.0
 */
export const resourceOf = (entry: RegistryEntry): Option.Option<Resource.Any> =>
  Option.fromUndefinedOr(entry.resource);

/** An entry's id brand: `Option.none()` when `id` is omitted. */
const idOf = (entry: RegistryEntry): Option.Option<BrandedId> => Option.fromUndefinedOr(entry.id);

/**
 * A construction-time registry violation, thrown at module load by
 * {@link make}, never an Effect failure: no runtime exists yet
 * when a registry is declared, and a malformed tree must stop the module
 * from loading at all rather than surface as a wrong wire contract later.
 *
 * @since 0.1.0
 */
export class RegistryDeclarationError extends Schema.TaggedError<
  RegistryDeclarationError,
  { readonly brand: unique symbol }
>()("RegistryDeclarationError", { message: Schema.String }) {}

/**
 * An application's registry: its entries in declaration order, and the
 * ontology of their types. Build one with {@link make}.
 *
 * Every entry's type is in the ontology, the marker levels included, since a
 * type's supertypes must be; which types a node may have is the leaves', the
 * entries that carry a resource.
 *
 * @since 0.5.0
 */
export interface Registry<in out Entries extends ReadonlyArray<RegistryEntry>> {
  readonly entries: Entries;
  readonly ontology: Ontology.Ontology<Entries[number]["type"]>;
  /** The entry whose type is named `name`. */
  readonly get: (name: string) => Option.Option<Entries[number]>;
}

/**
 * Any registry, as the derivations read one.
 *
 * @since 0.5.0
 */
export interface Any {
  readonly entries: ReadonlyArray<RegistryEntry>;
}

/**
 * An application-supplied per-entry invariant, run by {@link make}
 * after the generic checks: `Option.some(message)` fails the registry with
 * that message, `Option.none()` passes. `get` finds an entry by its type's
 * name.
 *
 * @since 0.1.0
 */
export type RegistryCheck = (
  entry: RegistryEntry,
  get: (name: string) => Option.Option<RegistryEntry>,
) => Option.Option<string>;

// ── Construction-time checks ──────────────────────────────────────────

const fail = (message: string): never => {
  throw new RegistryDeclarationError({ message });
};

/** A capability flag implies a resource: a marker level cannot be pageable / owned / …. */
const checkFlagsHaveResource = (entry: RegistryEntry): void => {
  if (Option.isSome(resourceOf(entry))) return;
  Option.map(
    Array.findFirst(RESOURCE_FLAGS, (flag) => entry[flag] === true),
    (flag) => fail(`'${entry.type.name}' is flagged '${flag}' but declares no resource`),
  );
};

/** `owned` ⊕ `referenceData`: a leaf sits on one side of the trust model, never both. */
const checkTrustAxis = (entry: RegistryEntry): void => {
  if (entry.owned === true && entry.referenceData === true) {
    fail(
      `'${entry.type.name}' is flagged both 'owned' and 'referenceData' (a leaf is one or the other)`,
    );
  }
};

/** Id lockstep: a leaf's declared brand IS the resource's id, and its type's name IS the wire type. */
const checkIdLockstep = (entry: RegistryEntry): void => {
  const resource = resourceOf(entry);
  if (Option.isNone(resource)) return;
  const id = idOf(entry);
  if (Option.isNone(id)) {
    fail(`leaf '${entry.type.name}' declares a resource but no ids.ts brand`);
  } else if (!Object.is(id.value, resource.value.Id)) {
    fail(
      `'${entry.type.name}' declares an id brand that is not the resource's own id (ids.ts drift)`,
    );
  } else if (resource.value.type !== entry.type.name) {
    fail(
      `'${entry.type.name}' name does not match its resource wire type '${resource.value.type}'`,
    );
  }
};

/**
 * Collect `entries` into a registry, throwing on the first violation:
 *
 * - effect-domain's `DeclarationError` when two types share a name or a
 *   supertype is not an entry of its own;
 * - {@link RegistryDeclarationError} when a capability flag is on an entry
 *   with no resource; `owned` and `referenceData` coincide; a leaf's id brand
 *   isn't its resource's own, or its type's name isn't its resource's wire
 *   `type`; or one of the application's `checks` fails.
 *
 * An application calls it once, at module load.
 *
 * @example
 * ```ts
 * import { deepStrictEqual, throws } from "node:assert";
 * import { Type } from "@thomasfosterau/effect-domain";
 * import { Resource } from "@thomasfosterau/effect-jsonapi";
 * import { Registry } from "@thomasfosterau/pulpit";
 * import * as Option from "effect/Option";
 * import * as Schema from "effect/Schema";
 *
 * const Node = Type.make("node");
 * const Content = Type.make("content", { supertypes: [Node] });
 * const Post = Type.make("posts", {
 *   supertypes: [Content],
 *   fields: { title: Schema.String },
 * });
 * const PostResource = Resource.make("posts", { attributes: { title: Schema.String } });
 *
 * const leaf = { type: Post, resource: PostResource, id: PostResource.Id, owned: true } as const;
 * const registry = Registry.make([{ type: Node }, { type: Content }, leaf]);
 *
 * deepStrictEqual(Registry.branchMembers(registry, Content), [PostResource]);
 *
 * // A supertype that is not an entry is thrown at load, not returned.
 * throws(() => Registry.make([leaf]));
 *
 * // So is an application's own check: here, every leaf must be pageable.
 * throws(
 *   () =>
 *     Registry.make([{ type: Node }, { type: Content }, leaf], {
 *       checks: [
 *         (entry) =>
 *           Option.isSome(Registry.resourceOf(entry)) && entry.pageable !== true
 *             ? Option.some(`leaf '${entry.type.name}' is not pageable`)
 *             : Option.none(),
 *       ],
 *     }),
 *   Registry.RegistryDeclarationError,
 * );
 * ```
 *
 * @since 0.5.0
 */
export const make = <const Entries extends ReadonlyArray<RegistryEntry>>(
  entries: Entries,
  options: { readonly checks?: ReadonlyArray<RegistryCheck> } = {},
): Registry<Entries> => {
  const all: ReadonlyArray<Entries[number]> = entries;
  const ontology = Ontology.make(Array.map(all, (entry): Entries[number]["type"] => entry.type));
  const byName = HashMap.fromIterable(Array.map(all, (entry) => [entry.type.name, entry] as const));
  const get = (name: string) => HashMap.get(byName, name);
  Array.forEach(all, (entry) => {
    checkFlagsHaveResource(entry);
    checkTrustAxis(entry);
    checkIdLockstep(entry);
    Array.forEach(options.checks ?? [], (check) => Option.map(check(entry, get), fail));
  });
  return { entries, ontology, get };
};

// ── Type-level member selection ───────────────────────────────────────
//
// `Schema.Union` preserves its members as a tuple (the `const Members`
// inference), so a derived union keeps the precise member union types. A
// runtime `.filter().map()` erases that tuple to `Resource.Any[]`, so the
// exact sub-tuple is recovered at the type level and the runtime array is
// bridged onto it with a single cast — the array and the type follow the same
// (registry-declaration) order.

/**
 * The resources of every entry whose `Flag` capability is literally `true`, as a tuple.
 *
 * @since 0.1.0
 */
export type PickResources<
  T extends readonly RegistryEntry[],
  Flag extends RegistryFlag,
  Acc extends readonly Resource.Any[] = readonly [],
> = T extends readonly [
  infer Head extends RegistryEntry,
  ...infer Rest extends readonly RegistryEntry[],
]
  ? Head extends Record<Flag, true>
    ? Head extends { readonly resource: infer R extends Resource.Any }
      ? PickResources<Rest, Flag, readonly [...Acc, R]>
      : PickResources<Rest, Flag, Acc>
    : PickResources<Rest, Flag, Acc>
  : Acc;

/**
 * The resources of every entry whose type is `Root` or descends from it, as a
 * tuple: the type-side counterpart of {@link branchMembers}.
 *
 * @since 0.5.0
 */
export type PickBranch<
  T extends readonly RegistryEntry[],
  Root extends string,
  Acc extends readonly Resource.Any[] = readonly [],
> = T extends readonly [
  infer Head extends RegistryEntry,
  ...infer Rest extends readonly RegistryEntry[],
]
  ? Root extends Head["type"]["ancestors"][number]
    ? Head extends { readonly resource: infer R extends Resource.Any }
      ? PickBranch<Rest, Root, readonly [...Acc, R]>
      : PickBranch<Rest, Root, Acc>
    : PickBranch<Rest, Root, Acc>
  : Acc;

/**
 * The `identifier` (linkage-ref) schema of each resource in a member tuple.
 *
 * @since 0.1.0
 */
export type Identifiers<Members extends readonly Resource.Any[]> = {
  readonly [K in keyof Members]: Members[K]["identifier"];
};

/** The resources of the entries `isMember` admits, in registry order. */
const membersOf = (
  registry: Any,
  isMember: (entry: RegistryEntry) => boolean,
): ReadonlyArray<Resource.Any> =>
  Array.filterMap(registry.entries, (entry) =>
    isMember(entry) ? Result.fromOption(resourceOf(entry), () => undefined) : Result.failVoid,
  );

/**
 * Runtime counterpart of {@link PickResources}: the resources flagged `flag`,
 * in registry order, typed as the precise member tuple.
 *
 * @since 0.1.0
 */
export const flaggedMembers = <T extends readonly RegistryEntry[], Flag extends RegistryFlag>(
  registry: Registry<T>,
  flag: Flag,
): PickResources<T, Flag> => {
  const members: ReadonlyArray<Schema.Top> = membersOf(registry, (entry) => entry[flag] === true);
  // SAFETY: `members` filters the same entries the tuple type was derived
  // from, in the same (registry-declaration) order.
  return members as PickResources<T, Flag>;
};

/**
 * Every resource-bearing leaf of the branch under `branchRoot`, itself
 * included, in registry order and typed as the precise member tuple. A leaf
 * hanging off a marker level beneath the root is a member as one hanging off
 * the root is, and a leaf with supertypes in two branches is in both.
 *
 * @since 0.1.0
 */
export const branchMembers = <T extends readonly RegistryEntry[], Root extends T[number]["type"]>(
  registry: Registry<T>,
  branchRoot: Root,
): PickBranch<T, Root["name"]> => {
  const members: ReadonlyArray<Schema.Top> = membersOf(registry, ({ type }) =>
    Type.isSubtypeOf(type, branchRoot),
  );
  // SAFETY: `members` filters the same entries the tuple type was derived
  // from, in the same (registry-declaration) order, by the same ancestry.
  return members as PickBranch<T, Root["name"]>;
};

/**
 * The `identifier` schemas of a member tuple, for a branch's linkage-ref union.
 *
 * @since 0.1.0
 */
export const identifiersOf = <const Members extends readonly Resource.Any[]>(
  members: Members,
): Identifiers<Members> => {
  const identifiers = Array.map(members, (member) => member.identifier);
  // SAFETY: `Arr.map` keeps the tuple's length and order, member for member,
  // which its `Array` return type cannot say.
  return identifiers as Identifiers<Members>;
};

// ── Derived wire identity ─────────────────────────────────────────────

/**
 * The wire `type` literals of the derived families and branches — what a
 * wire-identity pinning test asserts against the frozen contract, and what a
 * subtype factory checks its per-leaf `access` declaration against
 * (`owned` / `referenceData`).
 *
 * @since 0.1.0
 */
export interface RegistryWireTypes<Root extends string> {
  readonly pageable: ReadonlyArray<string>;
  readonly agent: ReadonlyArray<string>;
  readonly owned: ReadonlyArray<string>;
  readonly referenceData: ReadonlyArray<string>;
  readonly searchable: ReadonlyArray<string>;
  readonly routable: ReadonlyArray<string>;
  readonly localised: ReadonlyArray<string>;
  /** Each root's branch, keyed by the root's name (every one of `roots` is present). */
  readonly branches: HashMap.HashMap<Root, ReadonlyArray<string>>;
}

/**
 * Project the wire types of every flag family and every branch of `roots`.
 *
 * @since 0.1.0
 */
export const registryWireTypes = <Root extends Type.Any>(
  registry: Any,
  roots: ReadonlyArray<Root>,
): RegistryWireTypes<Root["name"]> => {
  const typesOf = (isMember: (entry: RegistryEntry) => boolean): ReadonlyArray<string> =>
    Array.map(membersOf(registry, isMember), (resource) => resource.type);
  const flagged = (flag: RegistryFlag): ReadonlyArray<string> =>
    typesOf((entry) => entry[flag] === true);
  const branches = HashMap.fromIterable(
    Array.map(roots, (root): readonly [Root["name"], ReadonlyArray<string>] => [
      root.name,
      typesOf(({ type }) => Type.isSubtypeOf(type, root)),
    ]),
  );
  return {
    pageable: flagged("pageable"),
    agent: flagged("agent"),
    owned: flagged("owned"),
    referenceData: flagged("referenceData"),
    searchable: flagged("searchable"),
    routable: flagged("routable"),
    localised: flagged("localised"),
    branches,
  };
};
