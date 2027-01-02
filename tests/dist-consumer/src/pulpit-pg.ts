/**
 * A consumer's view of `@thomasfosterau/pulpit-pg` through its
 * EMITTED declarations (`paths` in tsconfig.check.json points the name at
 * `dist/*.d.ts`), as `wordpress.ts` is for the WordPress adapter. Each export
 * is asserted EXACTLY (`Equals`, two-way) against a tree built the way an
 * application builds one, because a one-way check passes `any`. Never
 * executed; type-checked only.
 */

import { Client, Database, Expr, Table } from "@thomasfosterau/effect-orm";
import type { AnyExpr, AnySubquery, OrderTerm, Predicate } from "@thomasfosterau/effect-orm/Expr";
import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
import { VersionTree } from "@thomasfosterau/effect-orm-domain";
import type { ChainError as PgChainError } from "@thomasfosterau/effect-orm-domain/VersionChain";
import type * as Layer from "effect/Layer";
import * as PulpitPg from "@thomasfosterau/pulpit-pg";
import {
  makeVersionChains,
  type ChainError,
  type VersionChains,
} from "@thomasfosterau/pulpit-pg/VersionChain";
import type { VersionChain } from "@thomasfosterau/pulpit/VersionChain";
import type { ListFilter } from "@thomasfosterau/pulpit/Filter";
import type { PublicationStore } from "@thomasfosterau/pulpit/Publication";
import type { LeafRow, LeafStore, ListOrder, LiveView } from "@thomasfosterau/pulpit/Subtype";
import { makeLeafLog } from "@thomasfosterau/pulpit-pg/Leaf";
import type { Log } from "@thomasfosterau/pulpit/Leaf";
import {
  makePublications,
  type Publications,
  type PublishGated,
} from "@thomasfosterau/pulpit-pg/Publication";
import {
  makeLeafStore,
  makeLeafStores,
  makeNodeOwnerTable,
  OWNER_COLUMN,
  type ClientKey,
  type LeafStores,
  type NodeOwnerTable,
  type StoreError,
} from "@thomasfosterau/pulpit-pg/LeafStore";
import {
  distinctKey,
  renderListFilter,
  renderListOrder,
  renderWhere,
  tableRelation,
  type FilterColumn,
  type FilterColumns,
  type FilterPredicate,
  type FilterRelation,
  type FilterRelations,
} from "@thomasfosterau/pulpit-pg/Filter";
import { makePathStore, makePathTable, type PathTable } from "@thomasfosterau/pulpit-pg/Paths";
import type { PathStore } from "@thomasfosterau/pulpit/Paths";
import {
  makeDocumentStore,
  makeDocumentTable,
  type DocumentTable,
} from "@thomasfosterau/pulpit-pg/Documents";
import type { DocumentStore } from "@thomasfosterau/pulpit/Documents";
import type { CloseValidity, EdgeRow, EdgeStore } from "@thomasfosterau/pulpit/Edges";
import { makeEdgeStore, makeEdgeTable, type EdgeStoreEnd } from "@thomasfosterau/pulpit-pg/Edges";
import type { EmbeddingStore, SearchBranch } from "@thomasfosterau/pulpit/Search";
import type { ProposalStore } from "@thomasfosterau/pulpit/Proposals";
import type { ExternalIdStore } from "@thomasfosterau/pulpit/ReferenceImport";
import {
  makeExternalIdStore,
  makeExternalIdTable,
  type ExternalIdTable,
} from "@thomasfosterau/pulpit-pg/ExternalIds";
import type { SocialStore } from "@thomasfosterau/pulpit/Social";
import {
  makeRelationshipTable,
  makeSocialStore,
  type RelationshipTable,
} from "@thomasfosterau/pulpit-pg/Social";
import { makeStores } from "@thomasfosterau/pulpit-pg/Stores";
import type * as Stores from "@thomasfosterau/pulpit/Stores";
import type { AccountErasureStore } from "@thomasfosterau/pulpit/Erasure";
import type { PurgeStore } from "@thomasfosterau/pulpit/Purge";
import {
  makeAccountErasureStore,
  makePurgeStore,
  type DocumentReferences,
  type ErasureRoot,
  type HashColumn,
} from "@thomasfosterau/pulpit-pg/Erasure";
import type { CollectionStore } from "@thomasfosterau/pulpit/Collections";
import {
  makeCollectionStore,
  makeCollectionTable,
  type CollectionTable,
} from "@thomasfosterau/pulpit-pg/Collections";
import type { ReactionStore } from "@thomasfosterau/pulpit/Reactions";
import {
  makeReactionStore,
  makeReactionTable,
  type ReactionTable,
} from "@thomasfosterau/pulpit-pg/Reactions";
import type { ShareLinkStore } from "@thomasfosterau/pulpit/ShareLinks";
import {
  makeShareLinkStore,
  makeShareLinkTable,
  type ShareLinkTable,
} from "@thomasfosterau/pulpit-pg/ShareLinks";
import type { TagBranch, TagStore } from "@thomasfosterau/pulpit/Tags";
import {
  makeTagBranch,
  makeTagStore,
  makeTagTables,
  type PgTagStore,
  type TagTables,
} from "@thomasfosterau/pulpit-pg/Tags";
import type { ReportStore } from "@thomasfosterau/pulpit/Moderation";
import {
  makeReportStore,
  makeReportTable,
  type ReportTable,
} from "@thomasfosterau/pulpit-pg/Reports";
import type { WriteCountStore } from "@thomasfosterau/pulpit/Budgets";
import { makeWriteCountStore } from "@thomasfosterau/pulpit-pg/Budgets";
import type {
  GroupOwnerStore,
  GroupOwnership,
  MembershipStore,
} from "@thomasfosterau/pulpit/Audience";
import type { AreaRoleStore } from "@thomasfosterau/pulpit/AreaRoles";
import {
  makeAreaRoleStore,
  makeAreaRoleTable,
  type AreaRoleTable,
} from "@thomasfosterau/pulpit-pg/AreaRoles";
import {
  makeGroupOwners,
  makeMembershipStore,
  makeMembershipTable,
  type MembershipTable,
} from "@thomasfosterau/pulpit-pg/Memberships";
import {
  makeEmbeddingStore,
  makeEmbeddingTables,
  makeModelIndex,
  modelMatches,
  type EmbeddingTables,
  type VectorKind,
} from "@thomasfosterau/pulpit-pg/Embeddings";
import type { ImageEmbeddingStore, ImageRanking } from "@thomasfosterau/pulpit/ImageSearch";
import {
  makeImageEmbeddingStore,
  makeImageEmbeddingTable,
  makeImageRanking,
  type ImageColumns,
  type ImageEmbeddingTable,
} from "@thomasfosterau/pulpit-pg/ImageEmbeddings";
import {
  makeProposalStore,
  makeProposalTable,
  type ProposalTable,
} from "@thomasfosterau/pulpit-pg/Proposals";
import {
  fullTextRank,
  makeSearchBranch,
  type SearchBranchOptions,
  type SearchRank,
} from "@thomasfosterau/pulpit-pg/Search";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A compile-time assertion: `T` must be exactly `true`. */
type Assert<T extends true> = T;
type Equals<A, B> =
  (<X>(value: X) => X extends A ? 1 : 2) extends <X>(value: X) => X extends B ? 1 : 2
    ? true
    : false;
/** Whether `A` is assignable to `B`. */
type Satisfies<A, B> = [A] extends [B] ? true : false;

// ── the root barrel ──────────────────────────────────────────────────────

export type _Root = Assert<
  Equals<
    keyof typeof PulpitPg,
    | "VersionChain"
    | "Leaf"
    | "LeafStore"
    | "Filter"
    | "Publication"
    | "Documents"
    | "Paths"
    | "Search"
    | "Edges"
    | "Proposals"
    | "Embeddings"
    | "ImageEmbeddings"
    | "ExternalIds"
    | "Social"
    | "Stores"
    | "Erasure"
    | "Collections"
    | "Reactions"
    | "Tags"
    | "ShareLinks"
    | "Reports"
    | "Budgets"
    | "Memberships"
    | "AreaRoles"
    | "WorkingCopy"
    | "Notifications"
  >
>;
export type _RootChains = Assert<
  Equals<typeof PulpitPg.VersionChain.makeVersionChains, typeof makeVersionChains>
>;
export type _RootBudgets = Assert<
  Equals<typeof PulpitPg.Budgets.makeWriteCountStore, typeof makeWriteCountStore>
>;

// ── ./version-chain ──────────────────────────────────────────────────────

const tree = VersionTree.define({
  post: { leaf: { title: Column.text().nullable() } },
  page: { leaf: { slug: Column.text().nullable() } },
});
const schema = PgSchema.make("content");
const tables = VersionTree.tables(tree, { schema, root: { pointers: ["live"] } });
const treeViews = VersionTree.views(tree, tables, { schema, pointers: { live: ["post"] } });
const database = Database.make("content", VersionTree.group(tables, treeViews));
class Db extends Client.Service<Db>()("consumer/Db", [database]) {}

const chains = makeVersionChains({ tree, tables, client: Db });

export type _ClientKey = Assert<Satisfies<typeof Db, ClientKey<Db>>>;
export type _ChainError = Assert<Equals<ChainError, PgChainError>>;
export type _StoreError = Assert<Equals<StoreError, PgChainError>>;
export type _Chains = Assert<Equals<typeof chains, VersionChains<"post" | "page", Db>>>;
export type _Port = Assert<Equals<(typeof chains)["post"], VersionChain<ChainError, Db>>>;
export type _VersionChains = Assert<
  Equals<VersionChains<"a", never>, { readonly a: VersionChain<ChainError, never> }>
>;

// ── ./leaf-store ─────────────────────────────────────────────────────────

const owners = makeNodeOwnerTable({ schema, identity: tables.root.identity }).table;
const stores = makeLeafStores({ tree, tables, views: treeViews, owners, client: Db });

export type _Owners = Assert<Equals<typeof owners, NodeOwnerTable>>;
export type _OwnerColumn = Assert<Equals<typeof OWNER_COLUMN, "ownerId">>;
export type _Stores = Assert<Equals<typeof stores, LeafStores<"post" | "page", Db>>>;
export type _Store = Assert<Equals<(typeof stores)["post"], LeafStore<LeafRow, StoreError, Db>>>;

const oneStore = makeLeafStore({
  type: "post",
  tree,
  tables,
  views: treeViews,
  owners,
  client: Db,
});
export type _OneStore = Assert<Equals<typeof oneStore, LeafStore<LeafRow, StoreError, Db>>>;

// ── ./leaf ───────────────────────────────────────────────────────────────

const leafLog = makeLeafLog({ type: "post", tables, client: Db });
export type _LeafLog = Assert<Equals<typeof leafLog, Log<StoreError, Db>>>;

// A localised leaf's store reads its keyed view (`VersionTree.views`' `keyed`).
export type _KeyedViews = Assert<
  Equals<
    Required<Parameters<typeof makeLeafStores>[0]["views"]>["keyed"],
    { readonly [leaf: string]: Table.AnyTable }
  >
>;

// ── ./filter ─────────────────────────────────────────────────────────────

export type _FilterColumn = Assert<Equals<FilterColumn, AnyExpr>>;
export type _FilterRelation = Assert<
  Equals<
    FilterRelation,
    {
      readonly columns: FilterColumns;
      readonly members: (where: FilterPredicate) => AnySubquery | AnyExpr;
    }
  >
>;
export type _FilterRelations = Assert<
  Equals<FilterRelations, { readonly [name: string]: FilterRelation }>
>;
export type _TableRelation = Assert<
  Equals<typeof tableRelation, (table: Table.AnyTable, key: string) => FilterRelation>
>;
export type _FilterPredicate = Assert<Equals<FilterPredicate, Predicate<string>>>;
export type _Render = Assert<
  Equals<
    typeof renderListFilter,
    (
      filter: ListFilter,
      columns: FilterColumns,
      relations?: FilterRelations,
    ) => Option.Option<FilterPredicate>
  >
>;
export type _RenderWhere = Assert<
  Equals<
    typeof renderWhere,
    (filter: ListFilter, columns: FilterColumns, relations?: FilterRelations) => FilterPredicate
  >
>;
export type _RenderOrder = Assert<
  Equals<
    typeof renderListOrder,
    (
      orderBy: ReadonlyArray<ListOrder>,
      columns: FilterColumns,
      id: FilterColumn,
    ) => ReadonlyArray<OrderTerm<string>>
  >
>;
export type _DistinctKey = Assert<
  Equals<typeof distinctKey, (column: FilterColumn) => Option.Option<AnyExpr>>
>;

// ── ./publication ────────────────────────────────────────────────────────

const publications = makePublications({
  views: treeViews,
  pointer: "live",
  log: tables.pointers.live,
  live: treeViews.pointers.live.leaves,
  owners,
  client: Db,
});

// A localised gated leaf names its keyed head and pointer views.
export type _PublicationsKeyed = Assert<
  Equals<
    Required<Parameters<typeof makePublications>[0]>["keyed"],
    {
      readonly views: { readonly [leaf: string]: Table.AnyTable };
      readonly live: { readonly [leaf: string]: Table.AnyTable };
    }
  >
>;
export type _Publications = Assert<
  Equals<typeof publications, Publications<"post", StoreError, Db>>
>;
export type _PublishGated = Assert<
  Equals<
    PublishGated<StoreError, Db>,
    {
      readonly facts: PublicationStore<StoreError, Db>;
      readonly live: LiveView<LeafRow, StoreError, Db>;
      readonly leaves: LeafStore<LeafRow, StoreError, Db>;
      readonly searchBranch: (options: SearchBranchOptions) => SearchBranch<StoreError, Db>;
      readonly tagBranch: (tables: TagTables) => TagBranch<StoreError, Db>;
    }
  >
>;

// ── ./documents ──────────────────────────────────────────────────────────

const blocks = makeDocumentTable({ schema, name: "block_documents" }).table;
const Block = Schema.Struct({ type: Schema.String });
const blockStore = makeDocumentStore({ table: blocks, document: Block, client: Db });

export type _DocumentTable = Assert<Equals<typeof blocks, DocumentTable>>;
export type _DocumentStore = Assert<
  Equals<typeof blockStore, DocumentStore<typeof Block.Type, StoreError, Db>>
>;

// ── ./paths ──────────────────────────────────────────────────────────────

const pagePaths = makePathTable({ schema, name: "page_paths", identity: tables.root.identity });
const pathStore = makePathStore({ table: pagePaths.table, client: Db });

export type _PathTable = Assert<Equals<typeof pagePaths.table, PathTable>>;
// A store table is a migration group: the table and its indexes.
export type _PathGroup = Assert<Satisfies<typeof pagePaths, Database.Group>>;
export type _PathStore = Assert<Equals<typeof pathStore, PathStore<StoreError, Db>>>;

// ── ./search ─────────────────────────────────────────────────────────────

const textBranch = makeSearchBranch({
  view: treeViews.leaves.post,
  owners,
  name: "text",
  rank: fullTextRank({ vector: () => Expr.sql`to_tsvector('simple', '')`.as(Schema.String) }),
  client: Db,
});

export type _SearchBranch = Assert<Equals<typeof textBranch, SearchBranch<StoreError, Db>>>;
export type _SearchBranchOptions = Assert<
  Equals<
    SearchBranchOptions,
    { readonly name: string; readonly weight?: number; readonly rank: SearchRank }
  >
>;

// ── ./edges ──────────────────────────────────────────────────────────────

const related = makeEdgeTable({
  schema,
  name: "related",
  identity: tables.root.identity,
  ends: { fromId: "from_id", toId: "to_id" },
  columns: { role: Column.text() },
  uniqueKey: ["fromId", "toId", "role"],
}).table;
const edgeStore = makeEdgeStore({
  table: related,
  ends: {
    from: { column: "fromId", view: treeViews.leaves.post },
    to: { column: "toId", view: treeViews.leaves.post },
  },
  uniqueKey: ["fromId", "toId", "role"],
  identity: tables.root.identity,
  owners,
  client: Db,
});

export type _EdgeStore = Assert<
  Equals<
    typeof edgeStore,
    EdgeStore<EdgeRow, StoreError, Db> & {
      readonly closeValidity: CloseValidity<StoreError, Db>;
      readonly relations: FilterRelations;
    }
  >
>;
export type _EdgeStoreEnd = Assert<
  Equals<EdgeStoreEnd, { readonly column: string; readonly view: Table.AnyTable }>
>;

// ── ./proposals ──────────────────────────────────────────────────────────

const proposalTable = makeProposalTable({ schema, root: tables.root }).table;
const proposalStore = makeProposalStore({
  table: proposalTable,
  root: tables.root,
  owners,
  client: Db,
});

export type _ProposalTable = Assert<Equals<typeof proposalTable, ProposalTable>>;
export type _ProposalStore = Assert<Equals<typeof proposalStore, ProposalStore<StoreError, Db>>>;

// ── ./embeddings ─────────────────────────────────────────────────────────

const embeddingTables = makeEmbeddingTables({
  schema,
  name: "block_embedding",
  documents: blocks,
  vector: { kind: "pgvector" },
});
const embeddingStore = makeEmbeddingStore({
  tables: embeddingTables,
  documents: blocks,
  client: Db,
});

export type _EmbeddingTables = Assert<Equals<typeof embeddingTables, EmbeddingTables>>;
export type _EmbeddingStore = Assert<Equals<typeof embeddingStore, EmbeddingStore<StoreError, Db>>>;
const embeddingModel = { model: "embed-test", provider: "test", dimensions: 3 } as const;
const modelIndex = makeModelIndex(
  "block_embedding_test_hnsw",
  embeddingTables,
  embeddingModel,
  "cosine",
);
export const modelIndexValue = modelIndex;
export const modelMatchesValue = modelMatches(embeddingTables, embeddingModel);
export type _VectorKind = Assert<
  Equals<VectorKind, { readonly kind: "pgvector" } | { readonly kind: "float8" }>
>;

// ── ./image-embeddings ───────────────────────────────────────────────────

const imageTable = makeImageEmbeddingTable({
  schema,
  name: "image_embedding",
  vector: { kind: "pgvector" },
});
declare const imageColumns: ImageColumns;
const imageStore = makeImageEmbeddingStore({
  table: imageTable,
  images: [imageColumns],
  client: Db,
});
declare const imageBranchOf: (rank: SearchRank) => SearchBranch<StoreError, Db>;
const imageRanking = makeImageRanking({ table: imageTable, branch: imageBranchOf });

export type _ImageEmbeddingTable = Assert<Equals<typeof imageTable, ImageEmbeddingTable>>;
export type _ImageEmbeddingStore = Assert<
  Equals<typeof imageStore, ImageEmbeddingStore<StoreError, Db>>
>;
export type _ImageRanking = Assert<Equals<typeof imageRanking, ImageRanking<StoreError, Db>>>;

// ── ./external-ids ───────────────────────────────────────────────────────

const externalIdTable = makeExternalIdTable({ schema, identity: tables.root.identity }).table;
const externalIdStore = makeExternalIdStore({ table: externalIdTable, client: Db });

export type _ExternalIdTable = Assert<Equals<typeof externalIdTable, ExternalIdTable>>;
export type _ExternalIdStore = Assert<
  Equals<typeof externalIdStore, ExternalIdStore<StoreError, Db>>
>;

// ── ./collections ────────────────────────────────────────────────────────

const collectionTable = makeCollectionTable({
  schema,
  name: "list_item",
  identity: tables.root.identity,
}).table;
const collectionStore = makeCollectionStore({ table: collectionTable, client: Db });

export type _CollectionTable = Assert<Equals<typeof collectionTable, CollectionTable>>;
export type _CollectionStore = Assert<
  Equals<typeof collectionStore, CollectionStore<StoreError, Db>>
>;

// ── ./reactions ──────────────────────────────────────────────────────────

const reactionTable = makeReactionTable({ schema, identity: tables.root.identity }).table;
const reactionStore = makeReactionStore({ table: reactionTable, client: Db });

export type _ReactionTable = Assert<Equals<typeof reactionTable, ReactionTable>>;
export type _ReactionStore = Assert<Equals<typeof reactionStore, ReactionStore<StoreError, Db>>>;

// ── ./tags ───────────────────────────────────────────────────────────────

const tagTables = makeTagTables({ schema, identity: tables.root.identity }).tables;
const tagStore = makeTagStore({ tables: tagTables, client: Db });
const tagBranch = makeTagBranch({
  name: "posts",
  view: treeViews.leaves.post,
  owners,
  tables: tagTables,
  client: Db,
});

export type _TagTables = Assert<Equals<typeof tagTables, TagTables>>;
export type _TagStore = Assert<Equals<typeof tagStore, PgTagStore<Db>>>;
export type _TagStoreSeam = Assert<Satisfies<typeof tagStore, TagStore<StoreError, Db>>>;
export type _TagBranch = Assert<Equals<typeof tagBranch, TagBranch<StoreError, Db>>>;

// ── ./share-links ────────────────────────────────────────────────────────

const shareLinkTable = makeShareLinkTable({ schema, identity: tables.root.identity }).table;
const shareLinkStore = makeShareLinkStore({ table: shareLinkTable, client: Db });

export type _ShareLinkTable = Assert<Equals<typeof shareLinkTable, ShareLinkTable>>;
export type _ShareLinkStore = Assert<Equals<typeof shareLinkStore, ShareLinkStore<StoreError, Db>>>;

// ── ./reports ────────────────────────────────────────────────────────────

const reportTable = makeReportTable({ schema, identity: tables.root.identity }).table;
const reportStore = makeReportStore({
  table: reportTable,
  identity: tables.root.identity,
  client: Db,
});

export type _ReportTable = Assert<Equals<typeof reportTable, ReportTable>>;
export type _ReportStore = Assert<Equals<typeof reportStore, ReportStore<StoreError, Db>>>;

// ── ./budgets ────────────────────────────────────────────────────────────

const budgetTable = schema.table("comment", {
  authorId: Column.text().named("author_id"),
  createdAt: Column.custom("timestamp with time zone", Schema.Date).named("created_at"),
});
const writeCountStore = makeWriteCountStore({
  table: budgetTable,
  accountId: budgetTable.authorId,
  createdAt: budgetTable.createdAt,
  client: Db,
});

export type _WriteCountStore = Assert<
  Equals<typeof writeCountStore, WriteCountStore<StoreError, Db>>
>;

// ── ./social ─────────────────────────────────────────────────────────────

const relationshipTable = makeRelationshipTable({ schema }).table;
const socialStore = makeSocialStore({ table: relationshipTable, client: Db });

export type _RelationshipTable = Assert<Equals<typeof relationshipTable, RelationshipTable>>;
export type _SocialStore = Assert<
  Equals<typeof socialStore, SocialStore<StoreError, Db> & { readonly relations: FilterRelations }>
>;

/** The one layer provides a service for each leaf and each table it is given, and needs the client. */
const backend = makeStores({
  tree,
  tables,
  views: treeViews,
  owners,
  client: Db,
  site: { social: relationshipTable },
});
export const socialLayer: Layer.Layer<Stores.Store<"Social">, never, Db> = backend.layer;

// ── ./memberships ────────────────────────────────────────────────────────

const membershipTable = makeMembershipTable({ schema }).table;
const membershipStore = makeMembershipStore({ table: membershipTable, client: Db });
const groupTable = schema.table("groups", {
  id: Column.text().primaryKey(),
  owner: Column.text(),
});
const groupOwners = makeGroupOwners({
  table: groupTable,
  id: groupTable.id,
  owner: groupTable.owner,
  client: Db,
});

export type _MembershipTable = Assert<Equals<typeof membershipTable, MembershipTable>>;
export type _MembershipStore = Assert<
  Equals<
    typeof membershipStore,
    MembershipStore<StoreError, Db> & { readonly relations: FilterRelations }
  >
>;
export type _GroupOwners = Assert<
  Equals<typeof groupOwners, GroupOwnership<StoreError, Db> & GroupOwnerStore<StoreError, Db>>
>;

// ── ./area-roles ─────────────────────────────────────────────────────────

const areaRoleTable = makeAreaRoleTable({ schema }).table;
const areaRoleStore = makeAreaRoleStore({ table: areaRoleTable, client: Db });

export type _AreaRoleTable = Assert<Equals<typeof areaRoleTable, AreaRoleTable>>;
export type _AreaRoleStore = Assert<
  Equals<
    typeof areaRoleStore,
    AreaRoleStore<StoreError, Db> & { readonly relations: FilterRelations }
  >
>;

// ── ./erasure ────────────────────────────────────────────────────────────

const attachments = schema.table("post_attachment", {
  id: Column.text(),
  body: Column.text().nullable(),
  file: Column.text().nullable(),
});
const purgeStore = makePurgeStore({
  documents: {
    tables: [blocks],
    references: [{ table: attachments, id: attachments.id, column: attachments.body }],
  },
  blobs: [{ table: attachments, id: attachments.id, column: attachments.file }],
  client: Db,
});
const accountErasureStore = makeAccountErasureStore({ root: tables.root, owners, client: Db });

export type _ErasureRoot = Assert<Satisfies<typeof tables.root, ErasureRoot>>;
// A document table comes with at least one reference column: the guard is never empty.
export type _DocumentReferences = Assert<
  Equals<DocumentReferences["references"], readonly [HashColumn, ...HashColumn[]]>
>;
export type _PurgeStore = Assert<Equals<typeof purgeStore, PurgeStore<StoreError, Db>>>;
export type _AccountErasureStore = Assert<
  Equals<typeof accountErasureStore, AccountErasureStore<StoreError, Db>>
>;
