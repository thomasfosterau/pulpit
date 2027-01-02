/**
 * **The stores as services**: one service for each of the kernel's store
 * seams, so an application can take a whole backend as one Effect layer
 * instead of handing each family its store.
 *
 * Each entry here has the same three parts:
 *
 * - `store`: a ready-made store that reads the service on each call. Any
 *   `define*` accepts it where it accepts a store, and the operations then
 *   require the service.
 * - `layer(store)`: the service, from a store you already have.
 * - `key`: the service itself, for code that wants the store's operations
 *   directly.
 *
 * Passing a store by hand still works, and one application can do both. A
 * store nobody provides is a type error: its {@link Store} stays in the
 * program's requirements.
 *
 * A seam with one store per content type is a function of the type's name
 * ({@link chain}, {@link leaves}, …), and two types' stores are two services.
 *
 * **Several services in one family.** A definition has one requirement type,
 * and TypeScript won't combine two stores' services into it by itself. Declare
 * one of the definition's members, such as the viewer, with everything the
 * family needs, and the rest follow: see {@link ServiceOf}.
 *
 * **Errors.** A service has one error type, so `layer` turns whatever the
 * store fails with into a {@link StoreFailure} carrying it as its `cause`.
 * The refusals a seam itself names (`PathTaken`, `StaleVersion`, …) pass
 * through as they are.
 *
 * **Transactions.** `layer` takes what the store requires (a database client)
 * when the layer is built. Each call still runs in the caller's context,
 * which wins where both have a service, so a store joins the caller's
 * transaction as it does when passed by hand.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Layer from "effect/Layer";
 * import * as Option from "effect/Option";
 * import * as Stores from "@thomasfosterau/pulpit/Stores";
 * import { defineVersionChain } from "@thomasfosterau/pulpit/VersionChain";
 * import { makeInMemoryVersionChain } from "@thomasfosterau/pulpit/testing";
 *
 * // Where the type is declared: no store in sight.
 * const Notes = Stores.chain("notes");
 * const notes = defineVersionChain("notes", Notes.store);
 *
 * // Where the application starts: the backend, as a layer.
 * const backend = Layer.suspend(() => Notes.layer(makeInMemoryVersionChain("notes")));
 *
 * const program = Effect.gen(function* () {
 *   const { id } = yield* notes.create({
 *     id: Option.none(),
 *     state: { title: "Hello" },
 *     actorId: Option.none(),
 *   });
 *
 *   return yield* notes.getVersion(id, 0n);
 * });
 * const first = Effect.runSync(program.pipe(Effect.provide(backend)));
 * deepStrictEqual(first.state, { title: "Hello" });
 * ```
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/seams.md#stores.
 *
 * @copyright Thomas Foster
 * @module pulpit/Stores
 * @since 0.7.0
 */

import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import type * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { AreaRoleStore } from "./AreaRoles.ts";
import type { GroupOwnership, GroupOwnerStore, MembershipStore } from "./Audience.ts";
import type { BlobStore, ListableBlobStore } from "./Blobs.ts";
import type { WriteCountStore } from "./Budgets.ts";
import type { CollectionStore } from "./Collections.ts";
import type { ContributionStore } from "./Contributions.ts";
import type { DocumentStore } from "./Documents.ts";
import type { CloseValidity, EdgeRow, EdgeStore } from "./Edges.ts";
import type { AccountErasureStore } from "./Erasure.ts";
import { and, anyOf, eq, isIn, membersWhere } from "./Filter.ts";
import { storeService, type Operations } from "./internal/store-service.ts";
import type { ImageEmbeddingStore } from "./ImageSearch.ts";
import type { ReportStore } from "./Moderation.ts";
import type { InboxStore, OutboxStore, PreferenceStore } from "./Notifications.ts";
import { PathTaken, type PathStore } from "./Paths.ts";
import type { ProposalStore } from "./Proposals.ts";
import type { PublicationStore } from "./Publication.ts";
import type { PurgeStore } from "./Purge.ts";
import type { ReactionStore } from "./Reactions.ts";
import type { ExternalIdStore } from "./ReferenceImport.ts";
import type { EmbeddingStore } from "./Search.ts";
import type { ShareLinkStore } from "./ShareLinks.ts";
import { hasAny, type RelationshipKind, type SocialStore } from "./Social.ts";
import type { LeafRow, LeafStore, LiveView } from "./Subtype.ts";
import type { TagStore } from "./Tags.ts";
import {
  NodeAlreadyExists,
  NodeNotFound,
  StaleVersion,
  VersionConflict,
  VersionNotFound,
  type VersionChain,
} from "./VersionChain.ts";
import type { WorkingCopyStore } from "./WorkingCopy.ts";

// ── Errors ────────────────────────────────────────────────────────────

/**
 * What every store service fails with besides its seam's own refusals: the
 * backend's error, as `cause`, with the store and the operation it came
 * from. `cause` can hold a query and its parameters, so log it and never
 * send it to a client.
 *
 * @since 0.7.0
 */
export class StoreFailure extends Schema.TaggedError<
  StoreFailure,
  { readonly brand: unique symbol }
>()("StoreFailure", {
  store: Schema.String,
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * What a store fails with for an operation its backend can't do: one with no
 * history, or one that can't delete for good. It belongs in that store's own
 * error type, so an application whose stores do everything never sees it. A
 * store service wraps it in a {@link StoreFailure} like any other error, and
 * {@link unsupportedOf} finds it either way.
 *
 * Fail with it before changing anything. Never answer with less instead: an
 * empty history reads as "nothing happened".
 *
 * @since 0.7.0
 */
export class Unsupported extends Schema.TaggedError<
  Unsupported,
  { readonly brand: unique symbol }
>()("Unsupported", {
  store: Schema.String,
  operation: Schema.String,
}) {}

/**
 * The defect {@link leaves}' layer dies with when the store's view lacks a
 * column the declaration names.
 *
 * @since 0.7.0
 */
export class StoreDeclarationError extends Schema.TaggedError<
  StoreDeclarationError,
  { readonly brand: unique symbol }
>()("StoreDeclarationError", { message: Schema.String }) {}

// ── The services' shapes ──────────────────────────────────────────────

/**
 * Each seam's operations, as its service holds them: the store interface
 * without the members that answer outside Effect, which can't read a service
 * (`columns`, `publicUrl`, and the member sets {@link relations} names).
 *
 * @since 0.7.0
 */
export interface Seams<E, R> {
  readonly Leaves: Omit<LeafStore<LeafRow, E, R>, "columns">;
  readonly LiveView: LiveView<LeafRow, E, R>;
  readonly Publication: PublicationStore<E, R>;
  readonly Paths: PathStore<E, R>;
  readonly Edges: Omit<EdgeStore<EdgeRow, E, R>, "closeValidity">;
  readonly EdgeValidity: { readonly closeValidity: CloseValidity<E, R> };
  readonly Collection: CollectionStore<E, R>;
  readonly Proposals: ProposalStore<E, R>;
  readonly Reports: ReportStore<E, R>;
  readonly Reactions: ReactionStore<E, R>;
  readonly Tags: Omit<TagStore<E, R>, "tagged">;
  readonly ShareLinks: ShareLinkStore<E, R>;
  readonly WriteCounts: WriteCountStore<E, R>;
  readonly WorkingCopies: WorkingCopyStore<E, R>;
  readonly Social: Omit<SocialStore<E, R>, "followingOf" | "silencedBy">;
  readonly Memberships: Omit<MembershipStore<E, R>, "groupsOf">;
  readonly GroupOwners: GroupOwnership<E, R> & GroupOwnerStore<E, R>;
  readonly AreaRoles: Omit<AreaRoleStore<E, R>, "areasOf">;
  readonly Preferences: PreferenceStore<E, R>;
  readonly AccountErasure: AccountErasureStore<E, R>;
  readonly Purge: PurgeStore<E, R>;
  readonly ExternalIds: ExternalIdStore<E, R>;
  readonly Embeddings: EmbeddingStore<E, R>;
  readonly ImageEmbeddings: ImageEmbeddingStore<E, R>;
  readonly Contributions: ContributionStore<E, R>;
  readonly Blobs: Omit<BlobStore<E, R>, "publicUrl" | "list">;
  readonly BlobListing: Pick<ListableBlobStore<E, R>, "list">;
}

/**
 * A store service's identity, as it appears in an operation's requirements:
 * the seam, the content type (or namespace, or family) for a seam with one
 * store each, and `Of`, what the store is generic over.
 *
 * @since 0.7.0
 */
export interface Store<
  in out Seam extends string,
  in out Name extends string = never,
  in out Of = never,
> {
  readonly seam: (seam: Seam) => Seam;
  readonly name: (name: Name) => Name;
  readonly of: (of: Of) => Of;
}

/**
 * One store service: see the module doc for its three parts.
 *
 * @since 0.7.0
 */
export interface StoreService<
  Seam extends keyof Seams<never, never>,
  Ready,
  Name extends string = never,
> {
  readonly key: Context.Key<Store<Seam, Name>, Seams<StoreFailure, never>[Seam]>;
  /** The ready-made store: reads the service on each call. */
  readonly store: Ready;
  /** The service, from a store. */
  readonly layer: <E, R>(store: Seams<E, R>[Seam]) => Layer.Layer<Store<Seam, Name>, never, R>;
}

/**
 * The identity of a store service, or of each in a union. Declare what a
 * family's stores need together with it, on any one member of the
 * definition:
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import * as Stores from "@thomasfosterau/pulpit/Stores";
 * import { defineSubtype, type LeafRow } from "@thomasfosterau/pulpit/Subtype";
 * import { nobodyFollows, type Viewer } from "@thomasfosterau/pulpit/Viewer";
 * import { makeInMemoryStores } from "@thomasfosterau/pulpit/testing";
 *
 * const Terms = Stores.chain("terms");
 * const TermRows = Stores.leaves("terms", ["name"]);
 *
 * type Backend = Stores.ServiceOf<typeof Terms | typeof TermRows>;
 * const viewer: Effect.Effect<Viewer, never, Backend> = Effect.succeedSome({
 *   id: "u-editor",
 *   role: "editor",
 * });
 *
 * const terms = defineSubtype({
 *   type: "terms",
 *   access: { kind: "reference" },
 *   chain: Terms.store,
 *   leaves: TermRows.store,
 *   viewer,
 *   policy: {
 *     canViewPrivate: () => false,
 *     canViewDeleted: () => false,
 *     canModerate: () => false,
 *     canWriteCorpus: (account) => account.role === "editor",
 *   },
 *   followers: nobodyFollows,
 *   toResource: (row: LeafRow) => ({ name: row["name"] }),
 * });
 *
 * const { layer } = makeInMemoryStores({ types: { terms: { columns: ["name"] } } });
 * const program = Effect.gen(function* () {
 *   const { id } = yield* terms.create({ id: Option.none(), state: { name: "Ferns" } });
 *
 *   return yield* terms.get(id);
 * });
 * deepStrictEqual(Effect.runSync(program.pipe(Effect.provide(layer))), { name: "Ferns" });
 * ```
 *
 * @since 0.7.0
 */
export type ServiceOf<Service extends { readonly key: { readonly Identifier: unknown } }> =
  Service["key"]["Identifier"];

const isStoreFailure = Schema.is(StoreFailure);

const isUnsupported = Schema.is(Unsupported);

/**
 * The {@link Unsupported} in an operation's failure, whether the store was
 * passed by hand or reached through its service. Use it where a failure
 * becomes a response, to answer "this site can't do that" (HTTP 501) rather
 * than "something broke".
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import * as Stores from "@thomasfosterau/pulpit/Stores";
 *
 * const cause = new Stores.Unsupported({ store: "notes", operation: "history" });
 * const failure = new Stores.StoreFailure({ store: "notes", operation: "history", cause });
 *
 * deepStrictEqual(Stores.unsupportedOf(failure), Option.some(cause));
 * deepStrictEqual(Stores.unsupportedOf(cause), Option.some(cause));
 * ```
 *
 * @since 0.7.0
 */
export const unsupportedOf = Match.type<unknown>().pipe(
  Match.withReturnType<Option.Option<Unsupported>>(),
  Match.when(isUnsupported, (error) => Option.some(error)),
  Match.when(isStoreFailure, ({ cause }) => Option.liftPredicate(cause, isUnsupported)),
  Match.orElse(() => Option.none()),
);
const never = () => false;

/** The service under `name`: a failure `isRefusal` doesn't know is a {@link StoreFailure}'s cause. */
const service = <I, Held extends object>(
  name: string,
  operations: Operations<Held>,
  isRefusal: Predicate.Predicate<unknown> = never,
) =>
  storeService<I, Held>(name, operations, (operation, cause) =>
    isRefusal(cause) || isStoreFailure(cause)
      ? cause
      : new StoreFailure({ store: name, operation, cause }),
  );

// ── The relations a ready-made store's filters read ───────────────────

/**
 * The relations the ready-made stores' filters name. `SocialStore`'s
 * `followingOf` and `silencedBy`, `MembershipStore`'s `groupsOf`,
 * `AreaRoleStore`'s `areasOf` and `TagStore`'s `tagged` answer outside Effect,
 * so a ready-made store can't ask its backend for them. It answers a
 * `membersWhere` over one of these instead.
 *
 * A backend's leaf stores must read each one under its `name`: `key` is the
 * column holding the ids, and `columns` are the ones filtered on. A leaf store
 * without the relation reads the filter as false, so a missing one hides rows
 * and never shows one.
 *
 * @since 0.7.0
 */
export const relations = {
  /** The stored relationships, follows, mutes and blocks alike; the filter names the kinds. */
  relationships: { name: "pulpit.relationships", key: "toId", columns: ["kind", "fromId"] },
  /** The memberships, a pending invitation's `status` being other than `active`. */
  memberships: { name: "pulpit.memberships", key: "groupId", columns: ["accountId", "status"] },
  areaRoles: {
    name: "pulpit.area_roles",
    key: "areaId",
    columns: ["accountId", "areaType", "role"],
  },
  taggings: { name: "pulpit.taggings", key: "nodeId", columns: ["tagId"] },
} as const;

const relatedBy = (from: string, kinds: ReadonlyArray<RelationshipKind>) =>
  membersWhere(relations.relationships.name, and(anyOf("kind", kinds), eq("fromId", from)));

// ── One store per content type ────────────────────────────────────────

const isChainRefusal = Schema.is(
  Schema.Union([NodeAlreadyExists, NodeNotFound, StaleVersion, VersionConflict, VersionNotFound]),
);

/**
 * {@link chain}'s service.
 *
 * @since 0.7.0
 */
export interface ChainService<Type extends string, Refusal> {
  readonly key: Context.Key<
    Store<"VersionChain", Type, Refusal>,
    VersionChain<StoreFailure | Refusal, never>
  >;
  /** The ready-made chain: reads the service on each call. */
  readonly store: VersionChain<StoreFailure | Refusal, Store<"VersionChain", Type, Refusal>>;
  /** The service, from a chain. */
  readonly layer: <E, R>(
    store: VersionChain<E, R>,
  ) => Layer.Layer<Store<"VersionChain", Type, Refusal>, never, R>;
}

/**
 * The version chain of the content type `type`.
 *
 * A leaf declared with `./Leaf` refuses a write with its own errors
 * (`InvalidContent`, and any your commands fail with). Name them in
 * `refuses`, or they arrive wrapped in a {@link StoreFailure}, which a caller
 * reads as the backend's fault and not the writer's.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Schema from "effect/Schema";
 * import { InvalidContent } from "@thomasfosterau/pulpit/Leaf";
 * import * as Stores from "@thomasfosterau/pulpit/Stores";
 *
 * const Posts = Stores.chain("posts", { refuses: Schema.is(InvalidContent) });
 * strictEqual(Posts.key.key, "@thomasfosterau/pulpit/Stores/VersionChain/posts");
 * ```
 *
 * @since 0.7.0
 */
export const chain = <const Type extends string, Refusal = never>(
  type: Type,
  options: { readonly refuses?: Predicate.Refinement<unknown, Refusal> } = {},
): ChainService<Type, Refusal> => {
  const refuses = options.refuses ?? never;
  const { key, reading, layer } = service<
    Store<"VersionChain", Type, Refusal>,
    VersionChain<StoreFailure | Refusal, never>
  >(
    `VersionChain/${type}`,
    {
      create: "call",
      update: "call",
      restore: "call",
      delete: "call",
      restoreVersion: "call",
      getVersion: "call",
      history: "call",
      head: "call",
      versions: "call",
      purge: "call",
    },
    (error) => isChainRefusal(error) || refuses(error),
  );

  return { key, store: reading, layer };
};

/**
 * {@link leaves}' service.
 *
 * @since 0.7.0
 */
export interface LeavesService<Type extends string> extends Omit<
  StoreService<"Leaves", LeafStore<LeafRow, StoreFailure, Store<"Leaves", Type>>, Type>,
  "layer"
> {
  /** The service, from a leaf store. Dies {@link StoreDeclarationError} when its view lacks a declared column. */
  readonly layer: <E, R>(
    store: LeafStore<LeafRow, E, R>,
  ) => Layer.Layer<Store<"Leaves", Type>, never, R>;
}

/**
 * The current-version view of the content type `type`. `columns` are the
 * view's own columns (`ownerId` among them for an owned type); `id`,
 * `version` and `action` are always there. They are declared here because
 * `defineSubtype` checks its declaration against them when the module loads,
 * before any service exists. The layer checks that the real view has them.
 *
 * @since 0.7.0
 */
export const leaves = <const Type extends string>(
  type: Type,
  columns: ReadonlyArray<string>,
): LeavesService<Type> => {
  const declared = HashSet.make("id", "version", "action", ...columns);
  const { key, reading, layer } = service<
    Store<"Leaves", Type>,
    Seams<StoreFailure, never>["Leaves"]
  >(`Leaves/${type}`, {
    get: "call",
    getMany: "call",
    list: "call",
    listLocalised: "call",
    distinct: "call",
    ownerOf: "call",
    stampOwner: "call",
  });

  return {
    key,
    store: { columns: declared, ...reading },
    layer: <E, R>(store: LeafStore<LeafRow, E, R>) => {
      const missing = Array.fromIterable(HashSet.difference(declared, store.columns));

      return Array.isReadonlyArrayEmpty(missing)
        ? layer<R>(store)
        : Layer.effectDiscard(
            Effect.die(
              new StoreDeclarationError({
                message: `${type}: the store's view has no column ${missing.join(", ")}`,
              }),
            ),
          ).pipe(Layer.provideMerge(layer<R>(store)));
    },
  };
};

/**
 * The live-version view of the publish-gated content type `type`.
 *
 * @since 0.7.0
 */
export const liveView = <const Type extends string>(
  type: Type,
): StoreService<"LiveView", LiveView<LeafRow, StoreFailure, Store<"LiveView", Type>>, Type> => {
  const { key, reading, layer } = service<
    Store<"LiveView", Type>,
    Seams<StoreFailure, never>["LiveView"]
  >(`LiveView/${type}`, {
    get: "call",
    getMany: "call",
    list: "call",
    listLocalised: "call",
    distinct: "call",
  });

  return { key, store: reading, layer };
};

/**
 * The publication log of the publish-gated content type `type`.
 *
 * @since 0.7.0
 */
export const publication = <const Type extends string>(
  type: Type,
): StoreService<
  "Publication",
  PublicationStore<StoreFailure, Store<"Publication", Type>>,
  Type
> => {
  const { key, reading, layer } = service<
    Store<"Publication", Type>,
    Seams<StoreFailure, never>["Publication"]
  >(`Publication/${type}`, {
    record: "call",
    effective: "call",
    facts: "call",
    scheduled: "call",
  });

  return { key, store: reading, layer };
};

/** `canonicalOfMany` over a store that may lack it, one read at a time. */
const canonicalPaths = <E>(store: PathStore<E, never>, nodeIds: ReadonlyArray<string>) =>
  store.canonicalOfMany !== undefined
    ? store.canonicalOfMany(nodeIds)
    : Effect.reduce(
        Array.dedupe(nodeIds),
        () => HashMap.empty<string, string>(),
        (paths, id) =>
          Effect.map(
            store.canonicalOf(id),
            Option.match({
              onNone: () => paths,
              onSome: (path) => HashMap.set(paths, id, path),
            }),
          ),
      );

/**
 * The path table of the routable namespace `namespace`. Its
 * `canonicalOfMany` reads one path at a time over a store without one.
 *
 * @since 0.7.0
 */
export const paths = <const Namespace extends string>(
  namespace: Namespace,
): StoreService<"Paths", PathStore<StoreFailure, Store<"Paths", Namespace>>, Namespace> => {
  const { key, reading, layer } = service<
    Store<"Paths", Namespace>,
    Seams<StoreFailure, never>["Paths"]
  >(
    `Paths/${namespace}`,
    {
      lookup: "call",
      canonicalOf: "call",
      canonicalOfMany: "call",
      claim: "call",
      release: "call",
    },
    Schema.is(PathTaken),
  );

  return {
    key,
    store: {
      ...reading,
      canonicalOfMany: (nodeIds) => key.use((store) => canonicalPaths(store, nodeIds)),
    },
    layer,
  };
};

/**
 * The edge table of the edge family `type`. A family with a validity period
 * also takes {@link edgeValidity}.
 *
 * @since 0.7.0
 */
export const edges = <const Type extends string>(
  type: Type,
): StoreService<"Edges", EdgeStore<EdgeRow, StoreFailure, Store<"Edges", Type>>, Type> => {
  const { key, reading, layer } = service<
    Store<"Edges", Type>,
    Seams<StoreFailure, never>["Edges"]
  >(`Edges/${type}`, {
    get: "call",
    list: "call",
    countAt: "call",
    existing: "call",
    insert: "call",
    delete: "call",
    members: "call",
    countBy: "call",
  });

  return { key, store: reading, layer };
};

/**
 * `closeValidity` for the edge family `type`, apart from {@link edges} so that
 * a family which needs it can't be given a store without it:
 * `{ ...edges(type).store, ...edgeValidity(type).store }`.
 *
 * @since 0.7.0
 */
export const edgeValidity = <const Type extends string>(
  type: Type,
): StoreService<
  "EdgeValidity",
  Seams<StoreFailure, Store<"EdgeValidity", Type>>["EdgeValidity"],
  Type
> => {
  const { key, reading, layer } = service<
    Store<"EdgeValidity", Type>,
    Seams<StoreFailure, never>["EdgeValidity"]
  >(`EdgeValidity/${type}`, { closeValidity: "call" });

  return { key, store: reading, layer };
};

/**
 * The membership table of the collection family `type`.
 *
 * @since 0.7.0
 */
export const collection = <const Type extends string>(
  type: Type,
): StoreService<"Collection", CollectionStore<StoreFailure, Store<"Collection", Type>>, Type> => {
  const { key, reading, layer } = service<
    Store<"Collection", Type>,
    Seams<StoreFailure, never>["Collection"]
  >(`Collection/${type}`, { entries: "call", replace: "call" });

  return { key, store: reading, layer };
};

/**
 * {@link documents}' service.
 *
 * @since 0.7.0
 */
export interface DocumentsService<Name extends string, Document> {
  readonly key: Context.Key<
    Store<"Documents", Name, Document>,
    DocumentStore<Document, StoreFailure, never>
  >;
  /** The ready-made document store: reads the service on each call. */
  readonly store: DocumentStore<Document, StoreFailure, Store<"Documents", Name, Document>>;
  /** The service, from a document store. */
  readonly layer: <E, R>(
    store: DocumentStore<Document, E, R>,
  ) => Layer.Layer<Store<"Documents", Name, Document>, never, R>;
}

/**
 * The document store of the document family `name`:
 * `documents<Body>()("bodies")`. The document type is part of the service, so
 * a layer for another grammar's documents doesn't fill it.
 *
 * @since 0.7.0
 */
export const documents =
  <Document>() =>
  <const Name extends string>(name: Name): DocumentsService<Name, Document> => {
    const { key, reading, layer } = service<
      Store<"Documents", Name, Document>,
      DocumentStore<Document, StoreFailure, never>
    >(`Documents/${name}`, { put: "call", get: "call", getMany: "call" });

    return { key, store: reading, layer };
  };

// ── One store for the site ────────────────────────────────────────────

/** {@link service} for a seam with one store, whose every operation a service can read. */
const single = <Seam extends keyof Seams<never, never>>(
  seam: Seam,
  operations: Operations<Seams<StoreFailure, never>[Seam]>,
) => service<Store<Seam>, Seams<StoreFailure, never>[Seam]>(seam, operations);

const proposals = single("Proposals", {
  mintId: "effect",
  insert: "call",
  get: "call",
  lock: "call",
  close: "call",
  eraseAuthor: "call",
  list: "call",
});

/**
 * The proposal table.
 *
 * @since 0.7.0
 */
export const Proposals: StoreService<
  "Proposals",
  ProposalStore<StoreFailure, Store<"Proposals">>
> = { key: proposals.key, store: proposals.reading, layer: proposals.layer };

const reports = single("Reports", {
  mintId: "effect",
  insert: "call",
  get: "call",
  lock: "call",
  close: "call",
  closeOpen: "call",
  eraseReporter: "call",
  list: "call",
});

/**
 * The member report table.
 *
 * @since 0.7.0
 */
export const Reports: StoreService<"Reports", ReportStore<StoreFailure, Store<"Reports">>> = {
  key: reports.key,
  store: reports.reading,
  layer: reports.layer,
};

const reactions = single("Reactions", {
  upsert: "call",
  delete: "call",
  tally: "call",
  byAccount: "call",
  eraseAccount: "call",
});

/**
 * The reaction table.
 *
 * @since 0.7.0
 */
export const Reactions: StoreService<
  "Reactions",
  ReactionStore<StoreFailure, Store<"Reactions">>
> = { key: reactions.key, store: reactions.reading, layer: reactions.layer };

const tags = single("Tags", {
  byKey: "call",
  byId: "call",
  ensure: "call",
  replace: "call",
  ofNodes: "call",
  list: "call",
  rename: "call",
  merge: "call",
  delete: "call",
});

/**
 * The tag tables. `tagged` reads {@link relations}' `taggings`.
 *
 * @since 0.7.0
 */
export const Tags: StoreService<"Tags", TagStore<StoreFailure, Store<"Tags">>> = {
  key: tags.key,
  store: {
    ...tags.reading,
    tagged: (tagId) => isIn("id", membersWhere(relations.taggings.name, eq("tagId", tagId))),
  },
  layer: tags.layer,
};

const shareLinks = single("ShareLinks", {
  insert: "call",
  byToken: "call",
  byId: "call",
  list: "call",
  setExpiry: "call",
  delete: "call",
  eraseAccount: "call",
});

/**
 * The share link table.
 *
 * @since 0.7.0
 */
export const ShareLinks: StoreService<
  "ShareLinks",
  ShareLinkStore<StoreFailure, Store<"ShareLinks">>
> = { key: shareLinks.key, store: shareLinks.reading, layer: shareLinks.layer };

const writeCounts = single("WriteCounts", { lock: "call", countSince: "call" });

/**
 * The write counts a budget reads.
 *
 * @since 0.7.0
 */
export const WriteCounts: StoreService<
  "WriteCounts",
  WriteCountStore<StoreFailure, Store<"WriteCounts">>
> = { key: writeCounts.key, store: writeCounts.reading, layer: writeCounts.layer };

const workingCopies = single("WorkingCopies", {
  put: "call",
  get: "call",
  discard: "call",
  eraseAccount: "call",
});

/**
 * The autosave buffer.
 *
 * @since 0.7.0
 */
export const WorkingCopies: StoreService<
  "WorkingCopies",
  WorkingCopyStore<StoreFailure, Store<"WorkingCopies">>
> = { key: workingCopies.key, store: workingCopies.reading, layer: workingCopies.layer };

const social = single("Social", {
  add: "call",
  addFollow: "call",
  approveFollow: "call",
  addBlock: "call",
  remove: "call",
  has: "call",
  anyOf: "call",
  list: "call",
  isFollowing: "call",
  eraseAccount: "call",
});

/**
 * The relationship table. `followingOf` and `silencedBy` read
 * {@link relations}' `relationships`. `anyOf` asks one pair at a time over a
 * store without one.
 *
 * @since 0.7.0
 */
export const Social: StoreService<"Social", SocialStore<StoreFailure, Store<"Social">>> = {
  key: social.key,
  store: {
    ...social.reading,
    anyOf: (relationships) => social.key.use((store) => hasAny(store, relationships)),
    followingOf: (follower) => relatedBy(follower, ["follow"]),
    silencedBy: (viewer) => relatedBy(viewer, ["mute", "block"]),
  },
  layer: social.layer,
};

const memberships = single("Memberships", {
  add: "call",
  setRole: "call",
  remove: "call",
  roleOf: "call",
  list: "call",
  removeGroup: "call",
  isMember: "call",
  eraseAccount: "call",
  invite: "call",
  invitationOf: "call",
  accept: "call",
  removeInvitation: "call",
  invitations: "call",
});

/**
 * The group membership table. `groupsOf` reads {@link relations}'
 * `memberships`.
 *
 * @since 0.7.0
 */
export const Memberships: StoreService<
  "Memberships",
  MembershipStore<StoreFailure, Store<"Memberships">>
> = {
  key: memberships.key,
  store: {
    ...memberships.reading,
    groupsOf: (accountId) =>
      membersWhere(
        relations.memberships.name,
        and(eq("accountId", accountId), eq("status", "active")),
      ),
  },
  layer: memberships.layer,
};

const groupOwners = single("GroupOwners", { ownerOf: "call", reassignOwner: "call" });

/**
 * Who owns each group: what `defineAudience` reads and account erasure
 * reassigns.
 *
 * @since 0.7.0
 */
export const GroupOwners: StoreService<
  "GroupOwners",
  Seams<StoreFailure, Store<"GroupOwners">>["GroupOwners"]
> = { key: groupOwners.key, store: groupOwners.reading, layer: groupOwners.layer };

const areaRoles = single("AreaRoles", {
  roleOf: "call",
  assign: "call",
  remove: "call",
  list: "call",
  removeArea: "call",
  eraseAccount: "call",
});

/**
 * The area role table. `areasOf` reads {@link relations}' `areaRoles`.
 *
 * @since 0.7.0
 */
export const AreaRoles: StoreService<
  "AreaRoles",
  AreaRoleStore<StoreFailure, Store<"AreaRoles">>
> = {
  key: areaRoles.key,
  store: {
    ...areaRoles.reading,
    areasOf: (accountId, areaType, roles) =>
      membersWhere(
        relations.areaRoles.name,
        and(eq("accountId", accountId), eq("areaType", areaType), anyOf("role", roles)),
      ),
  },
  layer: areaRoles.layer,
};

const accountErasure = single("AccountErasure", {
  ownedNodes: "call",
  setOwner: "call",
  unredactedNodes: "call",
});

/**
 * The owner records and redaction marker account erasure works through.
 *
 * @since 0.7.0
 */
export const AccountErasure: StoreService<
  "AccountErasure",
  AccountErasureStore<StoreFailure, Store<"AccountErasure">>
> = { key: accountErasure.key, store: accountErasure.reading, layer: accountErasure.layer };

const purge = single("Purge", {
  eraseNode: "call",
  deleteUnreferencedDocuments: "call",
  unreferencedBlobs: "call",
});

/**
 * What a purge erases besides the chain.
 *
 * @since 0.7.0
 */
export const Purge: StoreService<"Purge", PurgeStore<StoreFailure, Store<"Purge">>> = {
  key: purge.key,
  store: purge.reading,
  layer: purge.layer,
};

const externalIds = single("ExternalIds", {
  lookup: "call",
  link: "call",
  recordBaseline: "call",
});

/**
 * The external identifier table a reference import matches on.
 *
 * @since 0.7.0
 */
export const ExternalIds: StoreService<
  "ExternalIds",
  ExternalIdStore<StoreFailure, Store<"ExternalIds">>
> = { key: externalIds.key, store: externalIds.reading, layer: externalIds.layer };

const embeddings = single("Embeddings", {
  enqueue: "call",
  pending: "call",
  write: "call",
  discard: "call",
});

/**
 * The text embedding queue and vectors.
 *
 * @since 0.7.0
 */
export const Embeddings: StoreService<
  "Embeddings",
  EmbeddingStore<StoreFailure, Store<"Embeddings">>
> = { key: embeddings.key, store: embeddings.reading, layer: embeddings.layer };

const imageEmbeddings = single("ImageEmbeddings", {
  pending: "call",
  write: "call",
  discard: "call",
  erase: "call",
});

/**
 * The image embedding vectors.
 *
 * @since 0.7.0
 */
export const ImageEmbeddings: StoreService<
  "ImageEmbeddings",
  ImageEmbeddingStore<StoreFailure, Store<"ImageEmbeddings">>
> = { key: imageEmbeddings.key, store: imageEmbeddings.reading, layer: imageEmbeddings.layer };

const contributions = single("Contributions", {
  mintId: "effect",
  insert: "call",
  review: "call",
  forNode: "call",
});

/**
 * The AI contribution tables.
 *
 * @since 0.7.0
 */
export const Contributions: StoreService<
  "Contributions",
  ContributionStore<StoreFailure, Store<"Contributions">>
> = { key: contributions.key, store: contributions.reading, layer: contributions.layer };

const preferences = single("Preferences", { get: "call", set: "call" });

/**
 * The notification preferences.
 *
 * @since 0.7.0
 */
export const Preferences: StoreService<
  "Preferences",
  PreferenceStore<StoreFailure, Store<"Preferences">>
> = { key: preferences.key, store: preferences.reading, layer: preferences.layer };

/**
 * {@link outbox}'s service.
 *
 * @since 0.7.0
 */
export interface OutboxService<Kind extends string> {
  readonly key: Context.Key<Store<"Outbox", never, Kind>, OutboxStore<Kind, StoreFailure, never>>;
  /** The ready-made outbox: reads the service on each call. */
  readonly store: OutboxStore<Kind, StoreFailure, Store<"Outbox", never, Kind>>;
  /** The service, from an outbox store. */
  readonly layer: <E, R>(
    store: OutboxStore<Kind, E, R>,
  ) => Layer.Layer<Store<"Outbox", never, Kind>, never, R>;
}

/**
 * The notification outbox, over the application's notification kinds.
 *
 * @since 0.7.0
 */
export const outbox = <Kind extends string>(): OutboxService<Kind> => {
  const { key, reading, layer } = service<
    Store<"Outbox", never, Kind>,
    OutboxStore<Kind, StoreFailure, never>
  >("Outbox", { enqueue: "call", pending: "call", markProcessed: "call" });

  return { key, store: reading, layer };
};

/**
 * {@link inbox}'s service.
 *
 * @since 0.7.0
 */
export interface InboxService<Kind extends string> {
  readonly key: Context.Key<Store<"Inbox", never, Kind>, InboxStore<Kind, StoreFailure, never>>;
  /** The ready-made inbox: reads the service on each call. */
  readonly store: InboxStore<Kind, StoreFailure, Store<"Inbox", never, Kind>>;
  /** The service, from an inbox store. */
  readonly layer: <E, R>(
    store: InboxStore<Kind, E, R>,
  ) => Layer.Layer<Store<"Inbox", never, Kind>, never, R>;
}

/**
 * The notification inbox, over the application's notification kinds.
 *
 * @since 0.7.0
 */
export const inbox = <Kind extends string>(): InboxService<Kind> => {
  const { key, reading, layer } = service<
    Store<"Inbox", never, Kind>,
    InboxStore<Kind, StoreFailure, never>
  >("Inbox", { add: "call", list: "call", markRead: "call", unreadCount: "call" });

  return { key, store: reading, layer };
};

const bytes = service<Store<"Blobs">, Seams<StoreFailure, never>["Blobs"]>("Blobs", {
  put: "call",
  get: "call",
  head: "call",
  delete: "call",
});

/**
 * The byte store. `publicUrl` answers outside Effect, so you give it here:
 * where a key's bytes are public, or none. Byte-store maintenance, which
 * lists keys, also takes {@link BlobListing}.
 *
 * @since 0.7.0
 */
export const blobs = (
  publicUrl: BlobStore<never, never>["publicUrl"],
): StoreService<"Blobs", BlobStore<StoreFailure, Store<"Blobs">>> => ({
  key: bytes.key,
  store: { ...bytes.reading, publicUrl },
  layer: bytes.layer,
});

const blobListing = single("BlobListing", { list: "call" });

/**
 * The byte store's `list`, apart from {@link blobs} so that maintenance can't
 * be given a byte store that has no listing:
 * `{ ...blobs(publicUrl).store, ...BlobListing.store }`.
 *
 * @since 0.7.0
 */
export const BlobListing: StoreService<
  "BlobListing",
  Seams<StoreFailure, Store<"BlobListing">>["BlobListing"]
> = { key: blobListing.key, store: blobListing.reading, layer: blobListing.layer };
