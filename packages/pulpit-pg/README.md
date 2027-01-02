# @thomasfosterau/pulpit-pg

The tree-bound seams of [`@thomasfosterau/pulpit`](https://github.com/thomasfosterau/pulpit/blob/trunk/packages/pulpit/README.md) over the tables and views [`@thomasfosterau/effect-orm-domain`](https://github.com/thomasfosterau/effect-orm) derives from an application's tree, on PostgreSQL. An application declares its versioned ontology once with `VersionTree.define`, derives its tables with `VersionTree.tables`, and gets the kernel's ports for every leaf from this package.

**Disclaimer:** This repository and package have been created using Claude Code. The package's API and functionality is in flux, so expect churn and breaking changes.

What has landed is in [docs/pulpit-pg.md → Status](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#status).

## Install

```bash
pnpm add @thomasfosterau/pulpit-pg @thomasfosterau/pulpit \
  @thomasfosterau/effect-orm @thomasfosterau/effect-orm-pg \
  @thomasfosterau/effect-orm-domain @thomasfosterau/effect-domain \
  @effect/sql-pg effect
```

`@thomasfosterau/pulpit`, `@thomasfosterau/effect-orm`, `@thomasfosterau/effect-orm-pg` and `@thomasfosterau/effect-orm-domain` (`^0.7.0`), `@thomasfosterau/effect-domain` (`^0.2.0`) and `effect` are required peer dependencies, and so are their own peers (the kernel's). The SQL client is the application's: `@effect/sql-pg` for a server, or any other `SqlClient` that speaks PostgreSQL. Node.js 22.18 or newer is required.

## Example

One tree, its ports, and the kernel's leaf operations over them. `makePublications`' `@example` is the complete, runnable program (docgen type-checks and runs it); [docs/pulpit-pg.md → End to end](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#end-to-end) covers the ungated and localised variants.

```ts
const core = PgSchema.make("core");
const tables = VersionTree.tables(tree, { schema: core, root: { pointers: ["live"] } });
const views = VersionTree.views(tree, tables, { schema: core, pointers: { live: ["post"] } });
const owners = makeNodeOwnerTable({ schema: core, identity: tables.root.identity });
const app = Database.make("app", core, VersionTree.group(tables, views), owners);
class Db extends Client.Service<Db>()("app/Db", [app]) {}

const chains = makeVersionChains({ tree, tables, client: Db });
const gated = makePublications({
  views,
  pointer: "live",
  log: tables.pointers.live,
  live: views.pointers.live.leaves,
  owners: owners.table,
  client: Db,
});

const posts = defineSubtype({
  type: "post",
  access: ownedAccess({ draft: true }),
  chain: chains.post,
  leaves: gated.post.leaves,
  publication: { live: gated.post.live, facts: gated.post.facts },
  viewer,
  policy,
  followers,
  toResource,
});
// Every operation needs `Db`: run it inside the application's `db.transaction`.
```

## Entry points

Every module is a namespace on the root export (`import { VersionChain } from "@thomasfosterau/pulpit-pg"`) and a subpath of its own.

| Subpath | Contents |
| --- | --- |
| [`./VersionChain`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#version-chain) | `makeVersionChains`: the kernel's `VersionChain` port for every leaf of a tree. |
| [`./Leaf`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#leaf) | `makeLeafLog`: the version log and purge of a leaf declared as an effect-domain type. |
| [`./LeafStore`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#leaf-store) | `makeLeafStores`: the kernel's `LeafStore` for every leaf view of a tree; `makeLeafStore`, for one leaf declared as an effect-domain type; `makeNodeOwnerTable`, the owner table. |
| [`./Publication`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#publication) | `makePublications`: the live pointer (`PublicationStore`, `LiveView`, the gated store) for every leaf of a pointer. |
| [`./Documents`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#documents) | `makeDocumentTable` / `makeDocumentStore`: the kernel's content-addressed `DocumentStore`, one table per family. |
| [`./Paths`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#paths) | `makePathTable` / `makePathStore`: the kernel's `PathStore`, one table per routable namespace. |
| [`./Proposals`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#proposals) | `makeProposalTable` / `makeProposalStore`: the kernel's `ProposalStore` (suggested edits) over one proposal table. |
| [`./Embeddings`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#embeddings) | `makeEmbeddingTables` / `makeEmbeddingStore`: the kernel's `EmbeddingStore`, a queue and a vector table per document family. |
| [`./ImageEmbeddings`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#imageembeddings) | `makeImageEmbeddingTable` / `makeImageEmbeddingStore` / `makeImageRanking`: the kernel's `ImageEmbeddingStore` and `ImageRanking`, one vector per content hash. |
| [`./Reactions`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#reactions) | `makeReactionTable` / `makeReactionStore`: the kernel's `ReactionStore`, one account's reaction to one node per row. |
| [`./Tags`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#tags) | `makeTagTables` / `makeTagStore` / `makeTagBranch`: the kernel's `TagStore` and `TagBranch`, over tag, alias and tagging tables. |
| [`./ShareLinks`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#sharelinks) | `makeShareLinkTable` / `makeShareLinkStore`: the kernel's `ShareLinkStore`, one row per link under the hash of its token. |
| [`./Reports`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#reports) | `makeReportTable` / `makeReportStore`: the kernel's `ReportStore`, member reports against a tree's nodes (the moderation queue). |
| [`./Budgets`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#budgets) | `makeWriteCountStore`: the kernel's `WriteCountStore`, an advisory-locked count over a family's own rows. |
| [`./WorkingCopy`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#workingcopy) | `makeWorkingCopyTable` / `makeWorkingCopyStore`: the kernel's `WorkingCopyStore`, one editor's autosave buffer per node. |
| [`./Notifications`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#notifications) | `makeOutboxTable` / `makeOutboxStore`, `makeInboxTable` / `makeInboxStore`, `makePreferenceTable` / `makePreferenceStore`: the kernel's notification tables. |
| [`./Search`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#search) | `makeSearchBranch` / `fullTextRank`: the kernel's `SearchBranch`, one ranked and scoped statement over a view. |
| [`./Edges`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#edges) | `makeEdgeTable` / `makeEdgeStore`: the kernel's `EdgeStore`, one table per edge family, its ends joined to the tree's views. |
| [`./Collections`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#collections) | `makeCollectionTable` / `makeCollectionStore`: the kernel's `CollectionStore`, one membership table per ordered family. |
| [`./ExternalIds`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#external-ids) | `makeExternalIdTable` / `makeExternalIdStore`: the kernel's `ExternalIdStore`, an authority's identifiers linked to nodes. |
| [`./Social`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#social) | `makeRelationshipTable` / `makeSocialStore`: the kernel's `SocialStore`, follows, mutes and blocks over one relationship table. |
| [`./Memberships`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#memberships) | `makeMembershipTable` / `makeMembershipStore` / `makeGroupOwners`: the kernel's `MembershipStore` (members and pending invitations) and `GroupOwnerStore`. |
| [`./AreaRoles`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#arearoles) | `makeAreaRoleTable` / `makeAreaRoleStore`: the kernel's `AreaRoleStore`, the role one account holds in one area. |
| [`./Stores`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#stores) | `makeStores`: every store above in one layer, for the kernel's store services (`@thomasfosterau/pulpit/Stores`). |
| [`./Erasure`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#erasure) | `makePurgeStore` / `makeAccountErasureStore`: the kernel's erasure seams, the purge's references and dependents and the account erasure's owner records and redaction marker. |
| [`./Filter`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#filter) | `renderListFilter` / `renderListOrder`: the kernel's `ListFilter` and list order as effect-orm expressions. |

## Links

- [docs/pulpit-pg.md](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md): the module guide, each module's tables, statements and guarantees.
- The API reference is each export's TSDoc.
- The kernel: [`@thomasfosterau/pulpit`](https://github.com/thomasfosterau/pulpit/blob/trunk/packages/pulpit/README.md), and the [seams](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/seams.md) this package fills.
- [`@thomasfosterau/effect-orm-domain`](https://github.com/thomasfosterau/effect-orm), which derives the tables and views.

## License

MIT
