/**
 * `@thomasfosterau/pulpit` — the versioned-content kernel.
 *
 * Every module is exported as a namespace from the package root, following
 * the convention of `effect` and `@thomasfosterau/effect-jsonapi`; each is
 * also a subpath (`@thomasfosterau/pulpit/Content`, …) for a consumer that
 * wants one module without the barrel. The in-memory fakes are the one
 * exception: they are the subpath `@thomasfosterau/pulpit/testing` only, so
 * that production code never pulls them in through the barrel.
 *
 * @copyright Thomas Foster
 * @module pulpit
 */

/**
 * The Content model fields: `Visibility`, the visibility / draft / timestamp /
 * tombstone spreads, `ownerRef`, the base `content` resource.
 */
export * as Content from "./Content.ts";

/** The optional editorial facet, its resource fields and its chain-derived projection. */
export * as Editorial from "./Editorial.ts";

/**
 * The registry of effect-domain types, its flag vocabulary, and the derived families /
 * branches.
 */
export * as Registry from "./Registry.ts";

/**
 * The append-only node / version chain: create, update, restore, delete,
 * getVersion, compare (with the pure `diffStates`), restoreVersion, history —
 * over a store seam.
 */
export * as VersionChain from "./VersionChain.ts";

/**
 * A leaf as an effect-domain type: the commands it accepts on the
 * application's aggregate (`make`), and its version chain over that
 * aggregate's repository and history (`chain`).
 */
export * as Leaf from "./Leaf.ts";

/**
 * A leaf's axes as effect-domain traits: ownership and visibility, groups,
 * publication, moderation and editorial metadata, with the commands that
 * change them and the declarations derived from them (`declarationOf`,
 * `moderationOf`).
 */
export * as Traits from "./Traits.ts";

/** The list-filter vocabulary the read predicates render into, and its in-memory evaluator. */
export * as Filter from "./Filter.ts";

/**
 * The viewer a request acts for, the role axes (`AccessPolicy`), the follower
 * and group seam, and the two gate errors.
 */
export * as Viewer from "./Viewer.ts";

/** A leaf's access kind (`LeafAccess`), its read filters and predicates, and its write gates. */
export * as Access from "./Access.ts";

/** Lifecycle hooks around a leaf's writes, and `WriteRejected`. */
export * as Hooks from "./Hooks.ts";

/** The subtype operation factory: `defineSubtype` and the `LeafStore` seams it reads through. */
export * as Subtype from "./Subtype.ts";

/** A leaf's operations as handler records, and as effect-jsonapi's `ResourceHandlers`. */
export * as SubtypeHandlers from "./SubtypeHandlers.ts";

/** A leaf's translated columns, and the locale order an `Accept-Language` header asks for. */
export * as Localisation from "./Localisation.ts";

/**
 * The publication axis, the moderation state, and the cache serveability
 * policy (`isPubliclyServeable`, the `serveable` hook).
 */
export * as Publication from "./Publication.ts";

/**
 * The content-addressed document store seam (`DocumentStore`), the
 * `DocumentHash` it is keyed by, and the `documentRef` field spread a version
 * row carries the reference in.
 */
export * as Documents from "./Documents.ts";

/**
 * The edge operations factory: a relation between nodes as its own family
 * (`defineEdgeOps` over an `EdgeStore` seam), readable only when every end
 * is, with declared cardinality limits.
 */
export * as Edges from "./Edges.ts";

/**
 * Suggested edits: a contributor's patch against a node's version, accepted
 * through the target's own update or rejected (`defineProposals` over a
 * `ProposalStore` seam), with its two-tier stale / conflict classification.
 */
export * as Proposals from "./Proposals.ts";

/**
 * File and media leaves: the blob-store seam (`BlobStore`) keyed by the
 * content hash, the file field spread, the commit-ordered byte write
 * (`defineFileWrites`) and the usage index's edge ends.
 */
export * as Blobs from "./Blobs.ts";

/**
 * Byte-store maintenance: finish or report pending uploads, check stored
 * bytes against their hashes, and find bytes nothing references.
 */
export * as BlobMaintenance from "./BlobMaintenance.ts";

/**
 * Routable content: a leaf's path claims tied to its version chain
 * (`routable` over a `PathStore` seam), the aliases a path change leaves
 * behind, and the gated resolution of a path.
 */
export * as Paths from "./Paths.ts";

/**
 * The page recipe: a routable, localised leaf's one resolution read
 * (`resolveLocalised`, a path and a locale to a node in the best locale it
 * carries, a redirect, or not-found) and its `localeFallbacks` order.
 */
export * as Pages from "./Pages.ts";

/**
 * The media library: the media fields, the metadata-recording upload
 * pipeline, the gated renditions and albums (`mediaResourceFields`,
 * `defineMediaUploads`, `defineRenditions`, `defineAlbum`).
 */
export * as Media from "./Media.ts";

/**
 * The moderation workflow: the transition rules as a before hook
 * (`moderationHook`), the decision (`defineModeration`), the review-queue
 * filter, threshold grading (`gradeScores`) and member reports
 * (`defineReports` over a `ReportStore` seam).
 */
export * as Moderation from "./Moderation.ts";

/**
 * The working copy: an editor's autosave buffer outside the version chain
 * (`WorkingCopyStore`), committed as one ordinary version
 * (`defineWorkingCopy`).
 */
export * as WorkingCopy from "./WorkingCopy.ts";

/**
 * The comments family: threaded comments on any node as versioned owned
 * leaves (`defineComments`), behind the target's read gate and the
 * moderation gate.
 */
export * as Comments from "./Comments.ts";

/**
 * Replies: the capability that lets any leaf be a reply (`defineReplies`), for
 * forum replies, social posts and threads of a leaf's own.
 */
export * as Replies from "./Replies.ts";

/**
 * Purge: erasure, the one destructive path through a node's history. It
 * hard-deletes a node's chain and the rows kept for it, then the documents
 * and bytes nothing else references (`definePurge` over a `PurgeStore`).
 */
export * as Purge from "./Purge.ts";

/**
 * Account erasure: when a member's account is deleted, its nodes are
 * purged, reassigned to a tombstone account or anonymised per family, and
 * every relationship row naming it goes, in bounded, resumable batches
 * (`defineAccountErasure` over an `AccountErasureStore`).
 */
export * as Erasure from "./Erasure.ts";

/**
 * The full export: every node a viewer may read, with its history and files,
 * staged in resumable steps and streamed as one zip of Markdown and JSON
 * (`defineExport` over an `exportFamily` per leaf).
 */
export * as Export from "./Export.ts";

/**
 * Hybrid search: reciprocal rank fusion over ranked branches, the reranker
 * and branch seams every branch's scope runs through, and the embedding
 * pipeline as seams (`fuseRankings`, `hybridSearch`, `embedPending`).
 */
export * as Search from "./Search.ts";

/**
 * Image search: finding an image by what it shows, with a model and vectors
 * of its own, fused with the text results as one more branch
 * (`imageSearchBranch`, `sweepImageEmbeddings`).
 */
export * as ImageSearch from "./ImageSearch.ts";

/**
 * Write budgets: a declared ceiling on an account's writes in a rolling
 * window, spent inside the write as a before hook or by a plain-row family,
 * over a `BudgetCounter` seam (`bindBudget`, `budgetHook`).
 */
export * as Budgets from "./Budgets.ts";

/**
 * Reactions: one reaction per account per node, a kind from the family's
 * vocabulary, behind the target's read gate, with a grouped tally
 * (`defineReactions` over a `ReactionStore`).
 */
export * as Reactions from "./Reactions.ts";

/**
 * Tags: free-form labels shared by nodes of any kind, with per-viewer counts,
 * suggestions, renames and merges (`defineTags` over a `TagStore`).
 */
export * as Tags from "./Tags.ts";

/**
 * Share links: a node or a collection shown to anyone who holds the link, as
 * its sharer reads it now (`defineShareLinks` over a `ShareLinkStore`).
 */
export * as ShareLinks from "./ShareLinks.ts";

/**
 * The reference resource cache: the `ResourceCacheSeam`, with a
 * read-through `get`, over a minimal versioned key-value seam
 * (`makeResourceCache` over a `VersionedKv`).
 */
export * as Cache from "./Cache.ts";

/**
 * Ordered collections: positioned members of a parent node, the order kept
 * beside the chain or versioned with the parent (`defineCollection` over a
 * `CollectionStore`).
 */
export * as Collections from "./Collections.ts";

/**
 * Ordered link lists: a localised list of links under a parent node, with
 * nested lists, read for one viewer with every entry whose target they
 * can't follow omitted (`defineLinkList` over a `./Collections` collection).
 */
export * as Links from "./Links.ts";

/**
 * The social graph: follow, mute and block between accounts, the follower
 * seam filled from it, and the opt-in read filter over silenced authors
 * (`defineSocial` over a `SocialStore`).
 */
export * as Social from "./Social.ts";

/**
 * Audiences: named groups a row can be shared with (the `group` visibility
 * state), their membership gates, and the audience seam filled from them
 * (`defineAudience` over a `MembershipStore`).
 */
export * as Audience from "./Audience.ts";

/**
 * Area roles: who holds which role in one part of a site, such as a forum
 * category's moderators, and who may change that (`defineAreaRoles` over an
 * `AreaRoleStore`).
 */
export * as AreaRoles from "./AreaRoles.ts";

/**
 * Many sites on one install: a type's stores kept inside the site a request
 * names (`siteChain`, `siteLeaves`, `siteLiveView`, over `CurrentSite`).
 */
export * as Sites from "./Sites.ts";

/**
 * Discovery: the keyset-paged enumeration of what a leaf's feeds and
 * sitemap list (anonymously readable, publicly serveable, live, routable),
 * the per-family metadata projection, and the purge-hint after hook
 * (`defineDiscovery`, `purgeHintHook`).
 */
export * as Discovery from "./Discovery.ts";

/**
 * UGC relation patterns: reshares with a placeholder for a hidden target,
 * accepted answers gated on the question, and the write gates their edge
 * families take (`defineReshares`, `acceptedAnswerGate`, `nodeWriteGate`).
 */
export * as Relations from "./Relations.ts";

/**
 * Translation: lineage and staleness on a localised leaf's locales, the
 * translator seam, and the sweep that lands machine translations directly
 * or as proposals (`defineTranslation`, `humanLineageHook`).
 */
export * as Translation from "./Translation.ts";

/**
 * AI contribution records: which model did what to which version, locale,
 * field or passage, their reviews, the disclosure roll-up and PROV-O JSON-LD
 * (`defineContributions`, `disclosure`, `toJsonLd`).
 */
export * as Contributions from "./Contributions.ts";

/**
 * Notifications: an outbox of content events written in the triggering
 * write's transaction, a fan-out gated on each subject's read, mute and
 * block and per-account preferences, an inbox, and a delivery seam
 * (`defineNotifications`, `notificationHook`, `emitting`).
 */
export * as Notifications from "./Notifications.ts";

/**
 * External reference import: upserting a reference leaf's nodes by their
 * `(authority, externalId)` identifiers, with per-field merge modes and
 * no-op detection (`defineReferenceImport` over an `ExternalIdStore`).
 */
export * as ReferenceImport from "./ReferenceImport.ts";

/**
 * The stores as services: one for each store seam, with a ready-made store
 * any `define*` accepts and the layer that fills it, so an application can
 * take a whole backend as one layer.
 */
export * as Stores from "./Stores.ts";
