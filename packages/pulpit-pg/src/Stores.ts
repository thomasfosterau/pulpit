/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#stores.
 *
 * @copyright Thomas Foster
 *
 * One layer for a whole PostgreSQL backend: the kernel's store services
 * (`@thomasfosterau/pulpit/Stores`), filled from the tree and tables an
 * application already declares.
 *
 * @since 0.7.0
 */

import type * as Table from "@thomasfosterau/effect-orm/Table";
import {
  VersionTreeError,
  type AnyTables,
  type Tree,
} from "@thomasfosterau/effect-orm-domain/VersionTree";
import * as Services from "@thomasfosterau/pulpit/Stores";
import * as Array from "effect/Array";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import type * as Schema from "effect/Schema";
import { makeAreaRoleStore, type AreaRoleTable } from "./AreaRoles.ts";
import { makeWriteCountStore } from "./Budgets.ts";
import { makeCollectionStore, type CollectionTable } from "./Collections.ts";
import { makeDocumentStore, type DocumentTable } from "./Documents.ts";
import { makeEdgeStore } from "./Edges.ts";
import { makeEmbeddingStore } from "./Embeddings.ts";
import { makeAccountErasureStore, makePurgeStore } from "./Erasure.ts";
import { makeExternalIdStore, type ExternalIdTable } from "./ExternalIds.ts";
import { tableRelation, type FilterRelations } from "./Filter.ts";
import { makeImageEmbeddingStore } from "./ImageEmbeddings.ts";
import {
  makeLeafStores,
  type ClientKey,
  type LeafStores,
  type NodeOwnerTable,
  type StoreError,
} from "./LeafStore.ts";
import { makeGroupOwners, makeMembershipStore, type MembershipTable } from "./Memberships.ts";
import {
  makeInboxStore,
  makeOutboxStore,
  makePreferenceStore,
  type InboxTable,
  type OutboxTable,
  type PreferenceTable,
} from "./Notifications.ts";
import { makePathStore, type PathTable } from "./Paths.ts";
import { makeProposalStore, type ProposalTable } from "./Proposals.ts";
import { makePublications, type Publications } from "./Publication.ts";
import { makeReactionStore, type ReactionTable } from "./Reactions.ts";
import { makeReportStore, type ReportTable } from "./Reports.ts";
import { makeShareLinkStore, type ShareLinkTable } from "./ShareLinks.ts";
import { makeSocialStore, type RelationshipTable } from "./Social.ts";
import { makeTagStore, type TagTables } from "./Tags.ts";
import { makeVersionChains } from "./VersionChain.ts";
import { makeWorkingCopyStore, type WorkingCopyTable } from "./WorkingCopy.ts";

/** What one of this package's constructors takes, without what {@link makeStores} gives it. */
type Given<Make extends (config: never) => object> = Omit<
  Parameters<Make>[0],
  "client" | "identity" | "owners" | "relations"
>;

/**
 * The tables behind the seams with one store for the site. Give those the
 * application has: the layer provides exactly their services, so an operation
 * that needs another is a type error. What each takes is its own
 * constructor's: a table, or what `makeWriteCountStore` and the like read.
 *
 * @since 0.7.0
 */
export interface SiteTables {
  readonly proposals: ProposalTable;
  readonly reports: ReportTable;
  readonly reactions: ReactionTable;
  readonly tags: TagTables;
  readonly shareLinks: ShareLinkTable;
  readonly workingCopies: WorkingCopyTable;
  /** The follows, mutes and blocks. */
  readonly social: RelationshipTable;
  readonly memberships: MembershipTable;
  readonly areaRoles: AreaRoleTable;
  readonly preferences: PreferenceTable;
  readonly externalIds: ExternalIdTable;
  /** The application's own group table. */
  readonly groupOwners: Given<typeof makeGroupOwners>;
  /** The rows a write budget counts. */
  readonly writeCounts: Given<typeof makeWriteCountStore>;
  readonly embeddings: Given<typeof makeEmbeddingStore>;
  readonly imageEmbeddings: Given<typeof makeImageEmbeddingStore>;
  /** The columns that reference a document or a blob. What you leave out is never deleted. */
  readonly purge: Given<typeof makePurgeStore>;
}

/** The service each of {@link SiteTables} fills. */
interface SiteSeams {
  readonly proposals: "Proposals";
  readonly reports: "Reports";
  readonly reactions: "Reactions";
  readonly tags: "Tags";
  readonly shareLinks: "ShareLinks";
  readonly workingCopies: "WorkingCopies";
  readonly social: "Social";
  readonly memberships: "Memberships";
  readonly areaRoles: "AreaRoles";
  readonly preferences: "Preferences";
  readonly externalIds: "ExternalIds";
  readonly groupOwners: "GroupOwners";
  readonly writeCounts: "WriteCounts";
  readonly embeddings: "Embeddings";
  readonly imageEmbeddings: "ImageEmbeddings";
  readonly purge: "Purge";
}

/** One pointer's views, or the current versions': a view per leaf, and per localised leaf one keyed by locale. */
interface LeafViews {
  readonly leaves: { readonly [leaf: string]: Table.AnyTable };
  readonly keyed?: { readonly [leaf: string]: Table.AnyTable };
}

/**
 * The views {@link makeStores} reads: `VersionTree.views`' result.
 *
 * @since 0.7.0
 */
export interface TreeViews extends LeafViews {
  readonly pointers?: { readonly [pointer: string]: LeafViews };
}

/** The pointers the views resolve. */
type PointerOf<Views extends TreeViews> = keyof NonNullable<Views["pointers"]> & string;

/** The leaves published through `Pointer`. */
type LiveLeaves<Views extends TreeViews, Pointer extends string> = Views extends {
  readonly pointers: { readonly [P in Pointer]: { readonly leaves: infer Live } };
}
  ? [Pointer] extends [never]
    ? never
    : keyof Live & string
  : never;

/** The service of each seam, for each name. */
type Named<Seam extends string, Name extends string> = Seam extends string
  ? Name extends string
    ? Services.Store<Seam, Name>
    : never
  : never;

/** The services of the site tables given for certain: one that may be absent doesn't count. */
type SiteServices<Site> = {
  [K in keyof Site & keyof SiteSeams]: undefined extends Site[K]
    ? never
    : Services.Store<SiteSeams[K]>;
}[keyof Site & keyof SiteSeams];

/**
 * Every service {@link makeStores}' layer provides.
 *
 * @since 0.7.0
 */
export type PgServices<
  Leaf extends string,
  Live extends string,
  Site,
  Namespace extends string,
  Family extends string,
  Collection extends string,
  Name extends string,
  Document,
  Kind extends string,
> =
  | Named<"VersionChain" | "Leaves", Leaf>
  | Named<"LiveView" | "Publication", Live>
  | Services.Store<"AccountErasure">
  | SiteServices<Site>
  | Named<"Paths", Namespace>
  | Named<"Edges" | "EdgeValidity", Family>
  | Named<"Collection", Collection>
  | ([Name] extends [never] ? never : Services.Store<"Documents", Name, Document>)
  | ([Kind] extends [never]
      ? never
      : Services.Store<"Outbox", never, Kind> | Services.Store<"Inbox", never, Kind>);

/**
 * What {@link makeStores} takes: the tree's tables and views as
 * `VersionTree` derives them, the owner table, and the tables of the other
 * stores the application has.
 *
 * @since 0.7.0
 */
export interface StoresConfig<
  S,
  Views extends TreeViews,
  Pointer extends PointerOf<Views>,
  Site extends Partial<SiteTables>,
  Namespace extends string,
  Family extends string,
  Collection extends string,
  Name extends string,
  Document extends Schema.Json,
  Kind extends string,
  I,
> {
  readonly tree: Tree<S>;
  readonly tables: AnyTables;
  readonly views: Views;
  readonly owners: NodeOwnerTable;
  readonly client: ClientKey<I>;
  /**
   * The pointer that publishes: its leaves are read publish-gated, and have a
   * live view and a publication log. Without it every leaf is ungated.
   */
  readonly published?: Pointer;
  readonly site?: Site;
  /** The path table of each routable namespace. */
  readonly paths?: { readonly [N in Namespace]: PathTable };
  /** Each edge family's table and ends. */
  readonly edges?: { readonly [F in Family]: Given<typeof makeEdgeStore> };
  /** The membership table of each collection family. */
  readonly collections?: { readonly [C in Collection]: CollectionTable };
  /** The document family. Merge a layer for each further one. */
  readonly documents?: {
    readonly service: Services.DocumentsService<Name, Document>;
    readonly table: DocumentTable;
    readonly document: Schema.Codec<Document>;
  };
  /** The notification tables, and the kinds they carry (`KernelNotificationKind.literals`). */
  readonly notifications?: {
    readonly outbox: OutboxTable;
    readonly inbox: InboxTable;
    readonly kinds: ReadonlyArray<Kind>;
  };
  /**
   * Further sets a list's filter reads by name: the application's own, and
   * the `relation` of a `targetModerators`.
   */
  readonly relations?: FilterRelations;
}

/** The sets the site's stores are read by: each under the kernel's name for it, and its store's own. */
const siteRelations = <I>(site: Partial<SiteTables>, client: ClientKey<I>): FilterRelations => {
  const { areaRoles, memberships, relationships, taggings } = Services.relations;
  const given = Option.fromUndefinedOr;

  return Array.reduce(
    Array.getSomes([
      Option.map(given(site.social), (table) => ({
        ...makeSocialStore({ table, client }).relations,
        [relationships.name]: tableRelation(table, relationships.key),
      })),
      Option.map(given(site.memberships), (table) => ({
        ...makeMembershipStore({ table, client }).relations,
        [memberships.name]: tableRelation(table, memberships.key),
      })),
      Option.map(given(site.areaRoles), (table) => ({
        ...makeAreaRoleStore({ table, client }).relations,
        [areaRoles.name]: tableRelation(table, areaRoles.key),
      })),
      Option.map(given(site.tags), (tables) => ({
        ...makeTagStore({ tables, client }).relations,
        [taggings.name]: tableRelation(tables.taggings, taggings.key),
      })),
    ]),
    Record.empty<string, FilterRelations[string]>(),
    (merged, relations) => ({ ...merged, ...relations }),
  );
};

/** The layer of each site store whose table is given. */
const siteLayers = <I>(
  site: Partial<SiteTables>,
  shared: {
    readonly root: AnyTables["root"];
    readonly owners: NodeOwnerTable;
    readonly relations: FilterRelations;
    readonly client: ClientKey<I>;
  },
): ReadonlyArray<Layer.Layer<never, never, I>> => {
  const { client, owners, relations, root } = shared;
  const given = Option.fromUndefinedOr;

  const layers: ReadonlyArray<Option.Option<Layer.Layer<never, never, I>>> = [
    Option.map(given(site.proposals), (table) =>
      Services.Proposals.layer(makeProposalStore({ table, root, owners, client })),
    ),
    Option.map(given(site.reports), (table) =>
      Services.Reports.layer(
        makeReportStore({ table, identity: root.identity, relations, client }),
      ),
    ),
    Option.map(given(site.reactions), (table) =>
      Services.Reactions.layer(makeReactionStore({ table, client })),
    ),
    Option.map(given(site.tags), (tables) => Services.Tags.layer(makeTagStore({ tables, client }))),
    Option.map(given(site.shareLinks), (table) =>
      Services.ShareLinks.layer(makeShareLinkStore({ table, client })),
    ),
    Option.map(given(site.workingCopies), (table) =>
      Services.WorkingCopies.layer(makeWorkingCopyStore({ table, client })),
    ),
    Option.map(given(site.social), (table) =>
      Services.Social.layer(makeSocialStore({ table, client })),
    ),
    Option.map(given(site.memberships), (table) =>
      Services.Memberships.layer(makeMembershipStore({ table, client })),
    ),
    Option.map(given(site.areaRoles), (table) =>
      Services.AreaRoles.layer(makeAreaRoleStore({ table, client })),
    ),
    Option.map(given(site.preferences), (table) =>
      Services.Preferences.layer(makePreferenceStore({ table, client })),
    ),
    Option.map(given(site.externalIds), (table) =>
      Services.ExternalIds.layer(makeExternalIdStore({ table, client })),
    ),
    Option.map(given(site.groupOwners), (groups) =>
      Services.GroupOwners.layer(makeGroupOwners({ ...groups, client })),
    ),
    Option.map(given(site.writeCounts), (writes) =>
      Services.WriteCounts.layer(makeWriteCountStore({ ...writes, client })),
    ),
    Option.map(given(site.embeddings), (family) =>
      Services.Embeddings.layer(makeEmbeddingStore({ ...family, client })),
    ),
    Option.map(given(site.imageEmbeddings), (family) =>
      Services.ImageEmbeddings.layer(makeImageEmbeddingStore({ ...family, client })),
    ),
    Option.map(given(site.purge), (references) =>
      Services.Purge.layer(makePurgeStore({ ...references, client })),
    ),
  ];

  return Array.getSomes(layers);
};

/** The publish-gated leaves of `pointer`, or none. */
const gatedBy = <I>(
  pointer: Option.Option<string>,
  config: {
    readonly tables: AnyTables;
    readonly views: TreeViews;
    readonly owners: NodeOwnerTable;
    readonly relations: FilterRelations;
    readonly client: ClientKey<I>;
  },
): Publications<string, StoreError, I> =>
  Option.match(pointer, {
    onNone: () => ({}),
    onSome: (name) => {
      const { tables, views, ...shared } = config;
      const log = Record.get(tables.pointers, name);
      const live = Record.get(views.pointers ?? {}, name);
      if (Option.isNone(log) || Option.isNone(live)) {
        throw new VersionTreeError({
          message: `makeStores: the tree has no pointer "${name}" in both its tables and its views`,
        });
      }

      return makePublications({
        ...shared,
        views,
        pointer: name,
        log: log.value,
        live: live.value.leaves,
        keyed: { views: views.keyed ?? {}, live: live.value.keyed ?? {} },
      });
    },
  });

/**
 * A whole PostgreSQL backend: every store the given tables hold, and the one
 * layer that provides them to the ready-made stores of
 * `@thomasfosterau/pulpit/Stores`. Each store is the one its own module
 * builds, in the caller's transaction.
 *
 * The layer requires the application's client. It provides only what it has a
 * table for, so an operation that needs another store is a type error where
 * the layer is provided.
 *
 * It also gives what you need to pass a store by hand beside it: `chains`,
 * `leaves` and `publications` by leaf, and `relations`, the sets by name that
 * a search branch's scope takes.
 *
 * A leaf declared as an effect-domain type brings its own chain, which
 * refuses a write with its own errors. Provide that type's services over this
 * layer: `Stores.chain(type, { refuses }).layer(chain)`, and
 * `Stores.leaves(type, columns).layer(leaves[level])`.
 *
 * Throws `VersionTreeError` at module load when `published` names no pointer
 * of the tree, and where the stores' own constructors do.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { Client, Database } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import * as Stores from "@thomasfosterau/pulpit/Stores";
 * import { defineVersionChain } from "@thomasfosterau/pulpit/VersionChain";
 * import { makeNodeOwnerTable } from "@thomasfosterau/pulpit-pg/LeafStore";
 * import { makeStores } from "@thomasfosterau/pulpit-pg/Stores";
 * import { makeTagTables } from "@thomasfosterau/pulpit-pg/Tags";
 *
 * // Where the type is declared: no database in sight.
 * const posts = defineVersionChain("post", Stores.chain("post").store);
 *
 * // Where the application starts.
 * const core = PgSchema.make("core");
 * const tree = VersionTree.define({ post: { leaf: { title: Column.text().nullable() } } });
 * const tables = VersionTree.tables(tree, { schema: core });
 * const views = VersionTree.views(tree, tables, { schema: core });
 * const identity = tables.root.identity;
 * const owners = makeNodeOwnerTable({ schema: core, identity });
 * const tags = makeTagTables({ schema: core, identity });
 * const app = Database.make("app", core, VersionTree.group(tables, views), owners, tags);
 * class Db extends Client.Service<Db>()("app/Db", [app]) {}
 *
 * const backend = makeStores({
 *   tree,
 *   tables,
 *   views,
 *   owners: owners.table,
 *   client: Db,
 *   site: { tags: tags.tables },
 * });
 *
 * // An effect that needs only the application's `Db`.
 * const program = posts
 *   .create({ id: Option.none(), state: { title: "Hello" }, actorId: Option.none() })
 *   .pipe(Effect.provide(backend.layer));
 * deepStrictEqual(Effect.isEffect(program), true);
 * deepStrictEqual(Object.keys(backend.leaves), ["post"]);
 * ```
 *
 * @since 0.7.0
 */
export const makeStores = <
  S,
  const Views extends TreeViews,
  I,
  const Pointer extends PointerOf<Views> = never,
  const Site extends Partial<SiteTables> = Partial<SiteTables>,
  const Namespace extends string = never,
  const Family extends string = never,
  const Collection extends string = never,
  Name extends string = never,
  Document extends Schema.Json = never,
  const Kind extends string = never,
>(
  config: StoresConfig<
    S,
    Views,
    Pointer,
    Site,
    Namespace,
    Family,
    Collection,
    Name,
    Document,
    Kind,
    I
  >,
) => {
  type Leaf = keyof Views["leaves"] & string;
  type Live = LiveLeaves<Views, Pointer>;
  const { client, documents, notifications, owners, tables, tree, views } = config;
  const { identity } = tables.root;
  const site: Partial<SiteTables> = config.site ?? {};

  const families: Record.ReadonlyRecord<string, Given<typeof makeEdgeStore>> = config.edges ?? {};
  const namespaces: Record.ReadonlyRecord<string, PathTable> = config.paths ?? {};
  const collections: Record.ReadonlyRecord<string, CollectionTable> = config.collections ?? {};

  const named: FilterRelations = { ...siteRelations(site, client), ...config.relations };
  const edges = Record.map(families, (family) =>
    makeEdgeStore({ ...family, identity, owners, relations: named, client }),
  );
  const relations = Array.reduce(Record.values(edges), named, (merged, store) => ({
    ...merged,
    ...store.relations,
  }));

  const shared = { owners, relations, client };
  const chains = makeVersionChains({ tree, tables, client });
  const publications = gatedBy(Option.fromUndefinedOr(config.published), {
    ...shared,
    tables,
    views,
  });
  const leaves = {
    ...makeLeafStores({ ...shared, tree, tables, views }),
    ...Record.map(publications, (gated) => gated.leaves),
  };

  const layers: ReadonlyArray<Layer.Layer<never, never, I>> = [
    ...Array.map(Record.toEntries(chains), ([leaf, chain]) => Services.chain(leaf).layer(chain)),
    ...Array.map(Record.toEntries(leaves), ([leaf, store]) =>
      Services.leaves(leaf, []).layer(store),
    ),
    ...Array.flatMap(Record.toEntries(publications), ([leaf, { live, facts }]) => [
      Services.liveView(leaf).layer(live),
      Services.publication(leaf).layer(facts),
    ]),
    ...Array.map(Record.toEntries(namespaces), ([namespace, table]) =>
      Services.paths(namespace).layer(makePathStore({ table, client })),
    ),
    ...Array.flatMap(Record.toEntries(edges), ([family, store]) => [
      Services.edges(family).layer(store),
      Services.edgeValidity(family).layer(store),
    ]),
    ...Array.map(Record.toEntries(collections), ([family, table]) =>
      Services.collection(family).layer(makeCollectionStore({ table, client })),
    ),
    ...(documents === undefined
      ? []
      : [documents.service.layer(makeDocumentStore({ ...documents, client }))]),
    ...(notifications === undefined
      ? []
      : [
          Services.outbox<Kind>().layer(
            makeOutboxStore<I, Kind>({ table: notifications.outbox, client }),
          ),
          Services.inbox<Kind>().layer(
            makeInboxStore<I, Kind>({
              outbox: notifications.outbox,
              table: notifications.inbox,
              client,
            }),
          ),
        ]),
    ...siteLayers(site, { ...shared, root: tables.root }),
  ];

  return {
    /** Each leaf's version chain. */
    chains,
    /** Each leaf's current-version view, publish-gated for a published leaf. */
    // SAFETY: a store for each of `views.leaves`.
    leaves: leaves as LeafStores<Leaf, I>,
    /** Each published leaf's live view and publication log. */
    // SAFETY: an entry for each leaf the published pointer's views resolve.
    publications: publications as Publications<Live, StoreError, I>,
    /** Every set a list's filter may read by name. */
    relations,
    /** Every service, over these stores. */
    // SAFETY: one layer above for each of `PgServices`: a leaf, a published
    // leaf, and each name and site table that was given.
    layer: Layer.mergeAll(
      Services.AccountErasure.layer(makeAccountErasureStore({ root: tables.root, owners, client })),
      ...layers,
    ) as Layer.Layer<
      PgServices<Leaf, Live, Site, Namespace, Family, Collection, Name, Document, Kind>,
      never,
      I
    >,
  };
};
