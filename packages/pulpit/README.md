# @thomasfosterau/pulpit

The kernel of a general-purpose Effect headless CMS: versioned content of any shape, with its history and review, publication, structure and routing, participation and user-generated content, discovery and search, media, localisation and erasure, each a module of its own behind seams the application fills. The kernel names no application type: a `page`, a `post` or an `album` is a leaf the application declares and binds to the capabilities it needs. Optional packages (the WordPress-compatible read API, [`@thomasfosterau/pulpit-wordpress`](https://github.com/thomasfosterau/pulpit/blob/trunk/packages/pulpit-wordpress/README.md), today) build on it; it imports none of them.

**Disclaimer:** This repository and package have been created using Claude Code. The package's API and functionality is in flux, so expect churn and breaking changes.

## Install

```bash
pnpm add @thomasfosterau/pulpit effect @thomasfosterau/effect-jsonapi @thomasfosterau/effect-auth @thomasfosterau/effect-domain @thomasfosterau/effect-l10n
```

`effect` (`^4.2.0`), `@thomasfosterau/effect-jsonapi` (`>=0.20.0`), `@thomasfosterau/effect-auth` (`>=0.3.0`), `@thomasfosterau/effect-domain` (`^0.2.0`) and `@thomasfosterau/effect-l10n` (`>=0.1.1`) are required peer dependencies. Node.js 22 or newer is required.

## Example

A version chain over the in-memory chain from `./testing`; an application binds the same operations to its own `VersionChain` (`@thomasfosterau/pulpit-pg`'s, on PostgreSQL).

```ts
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { defineVersionChain } from "@thomasfosterau/pulpit/VersionChain";
import { makeInMemoryVersionChain } from "@thomasfosterau/pulpit/testing";

const chain = defineVersionChain("posts", makeInMemoryVersionChain("posts"));
const actorId = Option.none<string>();

const program = Effect.gen(function* () {
  const { id } = yield* chain.create({ id: Option.none(), state: { title: "Hello" }, actorId });
  yield* chain.update({ id, patch: { title: "Hi" }, actorId }); // appends version 1
  yield* chain.delete(id, actorId); // a tombstone, version 2
  yield* chain.restoreVersion(id, 0n, actorId); // version 3, with version 0's state
  return yield* chain.compare(id, 0n, 1n); // changes: { title: "Hello" → "Hi" }
});

Effect.runPromise(program).then(({ changes }) => console.log(changes));
```

## Entry points

Every module is a namespace on the root export (`import { Content, Registry } from "@thomasfosterau/pulpit"`) and a subpath of its own, except `./testing`, which is a subpath only, so that nothing imports the fakes by accident.

| Subpath | Contents |
| --- | --- |
| `.` | Every module below as a namespace (`Content`, `Editorial`, `Registry`, `VersionChain`, `Leaf`, `Traits`, `Filter`, `Viewer`, `Access`, `Subtype`, `Hooks`, `Localisation`, `SubtypeHandlers`, `Publication`, `Documents`, `Edges`, `Proposals`, `Blobs`, `BlobMaintenance`, `Paths`, `Pages`, `Moderation`, `WorkingCopy`, `Comments`, `Replies`, `Purge`, `Erasure`, `Export`, `Search`, `Budgets`, `Reactions`, `Cache`, `Collections`, `Links`, `Tags`, `ShareLinks`, `Social`, `AreaRoles`, `Sites`, `Discovery`, `ReferenceImport`, `Notifications`, `Stores`). |
| **Content model** |  |
| [`./Content`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/content-model.md#content) | The Content-axis field spreads (`visibility`, `draft`, timestamps, the tombstone), `ownerRef`, the base `content` resource. |
| [`./Editorial`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/content-model.md#editorial) | Per-leaf status, confidence and importance vocabularies, their versioned resource fields and validation, and their Discovery metadata projection. |
| [`./Registry`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/content-model.md#registry) | The registry flag vocabulary (`owned` ⊕ `referenceData`, `pageable`, `agent`, `searchable`, `routable`, `localised`) over effect-domain types, their ontology (`make`) and the families derived from it. |
| [`./Documents`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/content-model.md#documents) | The content-addressed `DocumentStore` seam and its first-insert hook, the `DocumentHash` it is keyed by, the `documentRef` field spread, and the hash contract's `canonicalText`. |
| [`./Filter`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/content-model.md#filter) | `ListFilter`, the read-predicate tree a store renders to SQL, and its in-memory `evaluate`; and the `Page` a list answers. |
| [`./Viewer`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#viewer) | The viewer, the role axes (`AccessPolicy`), the `FollowerSeam`, and the `Unauthorized` and `Forbidden` errors. |
| [`./Access`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#access) | `LeafAccess`, the read scope and viewer predicates, and the write gates. |
| [`./Subtype`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#subtype) | `defineSubtype`, the operations it returns, and the `LeafStore` and live-pointer seams. |
| [`./Hooks`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#hooks) | The lifecycle hooks before and after every write, and `WriteRejected`. |
| [`./Localisation`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#localisation) | A leaf's translated columns (`defineLocaleLevel`), and the locales an `Accept-Language` header asks for. |
| [`./SubtypeHandlers`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#subtypehandlers) | A leaf's operations as handlers: `subtypeHandlers`, and `subtypeResourceHandlers` for effect-jsonapi. |
| **History and review** |  |
| [`./VersionChain`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/history-and-review.md#version-chain) | The append-only node/version chain: the operation-level `VersionChain` port, the before-append hook layer over it (`defineVersionChain`), raw newest-first version enumeration with change notes and derived dates, and the field-level version compare (`diffStates`, `compare`). |
| [`./Leaf`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/history-and-review.md#leaf) | A leaf as an effect-domain `Type`: the create, edit, archive and restore commands on the application's aggregate, and its `VersionChain` over any effect-domain backend. |
| [`./Traits`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/history-and-review.md#traits) | A leaf's ownership, visibility, group, publication, moderation and editorial metadata as effect-domain traits, with their commands and the `./Subtype` and `./Moderation` declarations they give. |
| [`./WorkingCopy`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/history-and-review.md#working-copy) | An editor's autosave buffer outside the version chain (`WorkingCopyStore`), committed as one ordinary version (`defineWorkingCopy`). |
| [`./Proposals`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/history-and-review.md#proposals) | `defineProposals`, suggested edits over a `ProposalStore` seam: a contributor's patch against a base version, its two-tier stale / conflict classification, and accept (through the target's own update, recording `proposedBy`), reject and withdraw. |
| [`./Moderation`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/history-and-review.md#moderation) | The moderation workflow: the transition rules as a before hook, the decision, the review-queue filter, threshold grading and member reports over a `ReportStore` seam. |
| **Publication** |  |
| [`./Publication`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#publication) | The publication and moderation predicates, the scheduled-publication sweep window, and the cache serveability policy. |
| [`./Cache`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#cache) | The reference resource cache (`makeResourceCache` over a `VersionedKv` seam): the kernel's compare-on-set `ResourceCacheSeam` with a read-through `get`, serveability checked on write and read, decode-or-evict and a TTL backstop. |
| **Structure and routing** |  |
| [`./Edges`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/structure.md#edges) | `defineEdgeOps`, the edge operations factory over an `EdgeStore` seam: relations between nodes, readable only when every end is, with declared cardinality limits. |
| [`./BlobMaintenance`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/media.md#blobmaintenance) | Scheduled byte-store checks: finish or report pending uploads, find missing or altered bytes, find bytes nothing references. |
| [`./Paths`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/structure.md#paths) | Routable content: `routable`, a leaf's path claims tied to its chain over a `PathStore` seam, the aliases a path change leaves behind, and the gated `resolve`. |
| [`./Pages`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/structure.md#pages) | The page recipe: `resolveLocalised`, a routable, localised leaf's one resolution read (a path and a locale to the node in the best locale it carries, a redirect from an alias, or not-found), and its `localeFallbacks` order. |
| [`./Collections`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/structure.md#collections) | Ordered collections (`defineCollection` over a `CollectionStore` seam): positioned members of a parent node, with the order kept beside the chain (the default) or versioned with the parent. |
| [`./Links`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/structure.md#links) | Ordered link lists (`defineLinkList`): a localised list of links under a parent node (a navigation menu, say) over a `./Collections` collection, with nested lists (sub-menus), read for one viewer with every entry whose target they can't follow omitted. |
| **Participation and user-generated content** |  |
| [`./Budgets`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#budgets) | Write budgets: a declared ceiling on an account's writes of one kind in a rolling window, spent inside the write (`budgetHook` on a chain write; `bindBudget`'s `spend` on a proposal's `submit` or a report's `file`) over a `BudgetCounter` seam, refused as a rate-limited `WriteRejected` (the wire's 429). |
| [`./Comments`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#comments) | The comments family: threaded comments on any node as versioned owned leaves (`defineComments`), behind the target's read gate and the moderation gate, with a configurable reply depth. |
| [`./Replies`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#replies) | Replies for any leaf (`defineReplies`): forum replies under a topic, and social posts that answer each other, with the thread's root, parent and depth kept by the kernel. |
| [`./Reactions`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#reactions) | Reactions (`defineReactions` over a `ReactionStore` seam): one per account per node, a kind from the family's own vocabulary, behind the target's read gate, with a grouped tally for a page of nodes. |
| [`./Tags`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/structure.md#tags) | Free-form tags shared across kinds (`defineTags` over a `TagStore` and a `TagBranch` per leaf): a page per tag, counts of the nodes the viewer can read, prefix suggestions, and renames and merges that rewrite no node. |
| [`./Translation`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#translation) | Translation lineage and staleness on a localised leaf (`lineageOf`, `defineTranslation`'s `pending`), the `TranslationCandidates` seam, the sweep that translates through effect-l10n's `Translator` and lands directly or as proposals, and `humanLineageHook`. |
| [`./Contributions`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#contributions) | AI contribution records per version, locale, field or passage, their reviews, the IETF AI-Disclosure roll-up (`disclosure`) and PROV-O JSON-LD (`toJsonLd`), over the `ContributionStore` seam. |
| [`./Discovery`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/discovery-and-search.md#discovery) | Discovery (`defineDiscovery`): the keyset-paged feed and sitemap enumeration of a leaf's anonymously readable, publicly serveable, live, routable nodes, the per-family metadata projection, the purge-hint after hook (`purgeHintHook`), and the site-wide newest-first public-version changelog (`defineRecentChanges`). |
| [`./ReferenceImport`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#reference-import) | External reference import (`defineReferenceImport` over an `ExternalIdStore` seam): upserting a reference leaf's nodes from a feed by `(authority, externalId)` identifiers, as ordinary chain writes made as a declared bot, with per-field merge modes (`overwrite`, `coalesce`, `curated-wins`), no-op detection, a pre-attached id and a per-batch summary. |
| [`./Social`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#social) | The social graph (`defineSocial` over a `SocialStore` seam): follow, mute and block between accounts, the follower seam filled from it (`socialFollowers`), and the opt-in read filter over the authors a viewer silenced. |
| [`./Audience`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#audience) | Audiences (`defineAudience` over a `MembershipStore` seam): named groups a row can be shared with (the `group` visibility), who manages and who may leave them, and the audience seam filled from them (`audienceSeam`). |
| [`./AreaRoles`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#arearoles) | Roles held in one area (`defineAreaRoles` over an `AreaRoleStore` seam), such as a forum category's moderators: the application's own role names, who may give and take them away, and the check and the list filter that read them. |
| [`./Sites`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/sites.md) | Many sites on one install: a type's chain and views kept inside the site a request names (`siteChain`, `siteLeaves`, `siteLiveView`, `CurrentSite`). |
| [`./ShareLinks`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#sharelinks) | Share links (`defineShareLinks` over a `ShareLinkStore` seam): a node, or an album and its items, shown to anyone who holds the link as its sharer reads it now, with an expiry date, a list, and a way to turn it off. |
| [`./Relations`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/structure.md#relations) | UGC relation patterns over `./Edges` and `./Collections`: reshares whose hidden target shows as a placeholder (`defineReshares`), accepted answers gated on the question (`acceptedAnswerGate`), an edge gate on one end's node (`nodeWriteGate`), and credit-only bylines. |
| [`./Notifications`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#notifications) | Notifications (`defineNotifications`): an outbox of content events written in the triggering write's own transaction (`notificationHook` on a chain write, `emitting` around any other write), the kernel kinds derived from comments, moderation, reports, proposals, follows and the new mentions in a write's documents (`mentionCreatedHook` over the application's `MentionExtractor`), a fan-out gated on each subject's read, mute, block and per-account preferences, an inbox, and a delivery seam. |
| **Media** |  |
| [`./Blobs`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/media.md#blobs) | File and media leaves: the `BlobStore` seam keyed by content hash, the file field spread, the commit-ordered byte write (`defineFileWrites`, with its `bytesPending` marker), uploads straight to storage (`defineDirectUploads`) and the usage index's edge ends. |
| [`./Media`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/media.md#media) | The media library: the media field spread (editorial fields and extracted metadata), the upload pipeline that records an extractor's metadata (`defineMediaUploads`, EXIF location kept unless a family strips it), gated renditions by width bucket and negotiated format (`defineRenditions`), and albums over `./Collections` (`defineAlbum`). |
| **Erasure and export** |  |
| [`./Purge`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/erasure.md#purge) | Erasure (`definePurge` over a `PurgeStore` seam): the one destructive path, which hard-deletes a node's chain and the rows kept for it, then the documents and bytes no other version references. |
| [`./Erasure`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/erasure.md#erasure) | Account erasure (`defineAccountErasure` over an `AccountErasureStore` seam): a deleted member's nodes purged, reassigned to a tombstone account or anonymised per family, and every row naming them erased, in bounded, resumable batches. |
| [`./Export`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/erasure.md#export) | A full export (`defineExport` over an `exportFamily` per leaf): every node the viewer may read as Markdown and lossless JSON, with its history and files, staged in resumable steps and streamed as one zip. |
| **Discovery and search** |  |
| [`./Search`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/discovery-and-search.md#search) | Hybrid search: reciprocal rank fusion (`fuseRankings`), a reranker seam, `hybridSearch` over `SearchBranch` seams that each apply the leaf's read scope, and the embedding pipeline (`enqueueEmbeddings`, `embedPending`, `sweepEmbeddings`) over `EmbeddingStore` and `Embedder` seams. |
| **Testing** |  |
| [`./ImageSearch`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/discovery-and-search.md#imagesearch) | Finding images by what they show: a branch for `hybridSearch` (`imageSearchBranch`) and the sweep that embeds the library (`sweepImageEmbeddings`), over an `ImageEmbedder`, an `ImageEmbeddingStore` and an `ImageRanking`. |
| [`./Stores`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/seams.md#stores) | The stores as Effect services: a ready-made store for each store seam that any `define*` accepts, and the layer that fills it, so an application can take a whole backend as one layer. |
| [`./testing`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/seams.md#testing) | In-memory fakes of the seams (the chain, leaf, document, edge, proposal, blob, path, report, publication, working-copy, purge, account-erasure, embedding, reaction, tag, share link, collection, social, membership, outbox, inbox and preference stores, the budget counter and write counts, a versioned KV, an endpoint view, a follower seam, a search branch and its scope check, a tag branch), for tests only. Not on the root export. |

**Discovery and search**: `./Search`'s searchable projection, read scope and hit hydration are described in [Read model → Search](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#subtype).

The operations are written against seams that the application fills; their expected shapes, with a SQL sketch of each, are in [docs/seams.md](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/seams.md).

## Links

- [docs/](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/README.md): the module guides each subpath above links to, and [the seams](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/seams.md), each with its expected shape and SQL sketch.
- The API reference is each export's TSDoc: its contract, its error channel and the invariant IDs it honours.
- [SECURITY.md](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/SECURITY.md): reporting a vulnerability, and the invariant IDs with their rationale.
- [CHANGELOG.md](https://github.com/thomasfosterau/pulpit/blob/trunk/packages/pulpit/CHANGELOG.md), and the repository's [README](https://github.com/thomasfosterau/pulpit/blob/trunk/README.md) and [CONTRIBUTING.md](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/CONTRIBUTING.md).

## License

MIT
