# @thomasfosterau/pulpit-pg

## 0.7.0

### Minor Changes

- [#599](https://github.com/thomasfosterau/pulpit/pull/599) [`29a6609`](https://github.com/thomasfosterau/pulpit/commit/29a660940570e93fcafb69fc5162102b95976b65) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **An area's moderators can moderate it.** Give a leaf `areaModerators`, and someone who is a moderator of one forum category can read the unapproved posts there, approve or reject them, and edit or delete any post there that they can read. Nothing outside their area opens, and nor do private rows or drafts in it. `targetModerators` does the same for comments and member reports, by the area of the thing they name. Moving a post to another area sends it back for review. All of it is opt-in: `moderationHook`, `defineModeration`, `defineReports`, `defineComments`, `defineReplies` and `reviewQueueFilter` each take the moderators, and without them nothing changes.

  In pulpit-pg, `makeReportStore` takes `relations`, which the report list needs for this.

- [#597](https://github.com/thomasfosterau/pulpit/pull/597) [`157fd8d`](https://github.com/thomasfosterau/pulpit/commit/157fd8d80252791d8a6b8759e829ddb60ce4a4a0) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **Roles for one part of a site.** The new `./AreaRoles` module stores who holds which role in an area, such as a forum category's moderators, and gates who may change that. The role names are yours, an area's manager can change only roles below their own, and `holds` and `areasWhere` answer who holds what, for one area and for a list. pulpit-pg's `./AreaRoles` is the table and the store. Account erasure deletes the roles an account holds when you pass `areaRoles`.

- [#575](https://github.com/thomasfosterau/pulpit/pull/575) [`153592e`](https://github.com/thomasfosterau/pulpit/commit/153592eb57278a20e032072d695cd7fe498484a3) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **Image search.** The new `./ImageSearch` finds images by what they show, with or without alt text. You supply a model that embeds images and text in one space (an `ImageEmbedder`); `sweepImageEmbeddings` embeds the library a batch at a time from small renditions, and `imageSearchBranch` joins `hybridSearch` as one more branch. Images have their own model and vectors, so text search and its embeddings don't change.

  - `renditionImages` shows the model what your `RenditionTransform` already renders.
  - `withImageEmbeddings` wraps a `PurgeStore` so a purge deletes an image's vector with its bytes. Use it wherever you embed images.

  **On PostgreSQL**, `@thomasfosterau/pulpit-pg/ImageEmbeddings` has `makeImageEmbeddingTable`, `makeImageEmbeddingStore` and `makeImageRanking`, with pgvector or `double precision[]` vectors. The ranking is exact, over every image the viewer may see.

  `./Search` also exports `matchEmbeddings`, the check `embedPending` runs on a model's answer.

- [#601](https://github.com/thomasfosterau/pulpit/pull/601) [`1c3e462`](https://github.com/thomasfosterau/pulpit/commit/1c3e46234fbef5960620f7ab4ceb8ad1594ccaca) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `./Stores`: `makeStores` builds a whole PostgreSQL backend from the tree and tables an application declares, and gives one layer that provides every store to the ready-made stores of `@thomasfosterau/pulpit/Stores`. The layer provides only the stores it has tables for, so a missing one is a type error.

- [#581](https://github.com/thomasfosterau/pulpit/pull/581) [`4f61da7`](https://github.com/thomasfosterau/pulpit/commit/4f61da7f6ae72f04c25953dc1c321b0e84589372) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **The remaining non-tree-bound stores.** `./WorkingCopy` fills the kernel's `WorkingCopyStore` (the autosave buffer) over a `(node_id, user_id)` table: `makeWorkingCopyTable` / `makeWorkingCopyStore`, with the patch as `jsonb`, an upserting `put`, and a bounded `eraseAccount`. `./Notifications` fills the notification seams: `makeOutboxTable` / `makeOutboxStore` (one row per event, `enqueue` minting ids in the caller's transaction, `pending` oldest first, idempotent `markProcessed`), `makeInboxTable` / `makeInboxStore` (keyed by the event's id, `ON CONFLICT DO NOTHING` add, paged newest-first `list`, recipient-scoped `markRead` and `unreadCount`), and `makePreferenceTable` / `makePreferenceStore` (`text[]` channels and muted kinds, upserting `set`). Each database suite runs against the kernel's in-memory fakes on PGlite and on a PostgreSQL server.

### Patch Changes

- [#596](https://github.com/thomasfosterau/pulpit/pull/596) [`553ff3e`](https://github.com/thomasfosterau/pulpit/commit/553ff3e3338184ba1758854851e76d795096bfd8) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **Fixed: a feed's next page could skip posts.** PostgreSQL dates a row to the microsecond, but a page's cursor holds milliseconds. Posts that shared the millisecond of a page's last post, such as posts imported in one transaction, were left out of every later page. Lists now compare and sort timestamps to the millisecond, and order rows of one millisecond by id.

  A list sorted by a timestamp now sorts on `date_trunc('milliseconds', …)`, so PostgreSQL can't read that order from a plain index on the column. Filters on a timestamp can still use one.

- [#586](https://github.com/thomasfosterau/pulpit/pull/586) [`b7fd65a`](https://github.com/thomasfosterau/pulpit/commit/b7fd65a9d18f07f6bb6370b9a281172c44278c8b) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.
- Updated dependencies [[`29a6609`](https://github.com/thomasfosterau/pulpit/commit/29a660940570e93fcafb69fc5162102b95976b65), [`157fd8d`](https://github.com/thomasfosterau/pulpit/commit/157fd8d80252791d8a6b8759e829ddb60ce4a4a0), [`153592e`](https://github.com/thomasfosterau/pulpit/commit/153592eb57278a20e032072d695cd7fe498484a3), [`509cd3b`](https://github.com/thomasfosterau/pulpit/commit/509cd3b32b6e1e67940d781e9cabbe85e8120c47), [`63cb280`](https://github.com/thomasfosterau/pulpit/commit/63cb28091c33e3918c19abc441ba225ccf91024a), [`a3227f9`](https://github.com/thomasfosterau/pulpit/commit/a3227f9156e0f97ea76ebf3fbcc281fa3987aee6), [`b7fd65a`](https://github.com/thomasfosterau/pulpit/commit/b7fd65a9d18f07f6bb6370b9a281172c44278c8b), [`71c82be`](https://github.com/thomasfosterau/pulpit/commit/71c82be19c0357e4f8210062c6faba1e7cc1363d)]:
  - @thomasfosterau/pulpit@0.7.0

## 0.6.0

### Minor Changes

- [#576](https://github.com/thomasfosterau/pulpit/pull/576) [`404e2c1`](https://github.com/thomasfosterau/pulpit/commit/404e2c1fef6535e96dc7b2e712c42243da90c736) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **An image can be cropped, turned and mirrored where it is used, without new bytes.** Each page or album entry stores its own edits, so the image is unchanged everywhere else. `defineRenditions` takes `uses`, which say where each type of node keeps them, and `serve` takes a `use`. `pulpit-media`'s new `./Edits` module has their schema, `ImageEdits`, and `editedSize`.

  A shared album shows its own crops too: `./ShareLinks` has a `dataOf` to give to `uses`.

  **Renditions can be cropped to an aspect ratio.** Name the ratios in the policy's `ratios` and pass `ratio` to `serve`. An edit's focal point says what to keep in view.

  **A collection keeps data about each member.** `setData` records it, `dataOf` and `list` return it, and a versioned collection records it with the order.

  - **Breaking:** add a nullable `jsonb` column `data` to each collection's membership table. `CollectionEntry` has a `data` field, which your own `CollectionStore` must store and return.
  - **Breaking:** a `RenditionTransform` of your own now receives `edits` and `ratio` when you use them, and must apply them or fail.

- [#574](https://github.com/thomasfosterau/pulpit/pull/574) [`e9d9188`](https://github.com/thomasfosterau/pulpit/commit/e9d9188e8abd626ae48239ec90a6502298202842) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **Share links.** The new `./ShareLinks` shows a node, or an album and its items, to anyone who holds a link, with no account. A link shows the album as it is now, limited to what its sharer can still read. Links can be listed, given an expiry date and turned off, and each says whether metadata and original files are shown. `through` narrows a leaf's reads to what a link reaches, for serving its images. It reads a new seam, `ShareLinkStore`, with a fake in `./testing`.

  `defineAccountErasure` takes the store as `shareLinks`, to delete the links an erased account made.

  **On PostgreSQL**, `@thomasfosterau/pulpit-pg/ShareLinks` has `makeShareLinkTable` and `makeShareLinkStore`.

- [#571](https://github.com/thomasfosterau/pulpit/pull/571) [`7cd52ed`](https://github.com/thomasfosterau/pulpit/commit/7cd52ed6435afcabf099ce93bdd96bcc61fd20a7) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **Free-form tags.** The new `./Tags` gives every kind of node one shared vocabulary, with a page per tag. `defineTags` sets a node's tags behind its leaf's write gate, lists the tags on nodes the viewer can read with their counts, suggests tags by prefix, and renames, merges and deletes them. A rename or a merge rewrites no node, and the old key keeps resolving to the surviving tag. `tagged(id)` is a `ListFilter` for a leaf's own `list`.

  It reads two new seams, `TagStore` and `TagBranch`, with fakes in `./testing`.

  **On PostgreSQL**, `@thomasfosterau/pulpit-pg/Tags` has `makeTagTables`, `makeTagStore` and `makeTagBranch`, and a publish-gated leaf's branch is `tagBranch` on its `makePublications` entry. Pass the store's `relations` to each leaf store whose lists you narrow by tag.

### Patch Changes

- [#568](https://github.com/thomasfosterau/pulpit/pull/568) [`bbdac99`](https://github.com/thomasfosterau/pulpit/commit/bbdac99c64aeaf688c985e2d2903876a766b565c) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **`./Subtype` is split into modules.** It held the kernel's shared types as well as the operation factory, so most modules loaded the factory to get a type or a constant. Those types now have their own modules. Nothing behaves differently.

  **Breaking:** import these names from their new module. `./Subtype` no longer exports them.

  | Import from | Names |
  | --- | --- |
  | `./Viewer` | `ViewerAccount`, `Viewer`, `AccessPolicy`, `AccessAxes`, `accessPolicyFromGuards`, `viewerFromGuards`, `FollowerSeam`, `nobodyFollows`, `followersOrNobody`, `Unauthorized`, `Forbidden` |
  | `./Access` | `ReadScope`, `readScopeFor`, `OwnedFacts`, `canViewOwned`, `LeafAccess`, `ownedAccess`, `ownedListFilter`, `softDeleteFilter`, `referencePrivacyFilter`, `requireCreator`, `requireWriter`, `ReadableRule` |
  | `./Filter` | `Page`, `MAX_PAGE_LIMIT`, `pageWindow` |
  | `./Hooks` | `WriteRejected`, `BeforeWriteEvent`, `BeforeWriteHook`, `AfterWriteEvent`, `AfterWriteHook`, `LifecycleHooks`, `noHooks`, `composeHooks` |
  | `./Localisation` | `acceptLanguage`, `localePreferences`, `LocaleLevel`, `LocalisedResource`, `defineLocaleLevel` |
  | `./Publication` | `PublicationFact`, `PublicationStore` |
  | `./Cache` | `ResourceCacheSeam` |
  | `./Search` | `SearchWeight`, `SearchField`, `SearchProjection`, `defineSearchProjection`, `searchScopeFilter`, `searchHeadFor`, `hydrateSearchHits` |
  | `./SubtypeHandlers` | `cacheWriteThrough`, `CommittedWrite`, `SubtypeHandlers`, `SubtypeHandlersConfig`, `subtypeHandlers`, `LocaleWire`, `SubtypeResourceHandlersConfig`, `subtypeResourceHandlers` |

  `./Viewer`, `./Access`, `./Hooks`, `./Localisation` and `./SubtypeHandlers` are new. `./Subtype` keeps `defineSubtype`, its request and operation types, the `LeafStore` and live-pointer seams, `versionMeta`, `versionEtag`, `readableOwners`, `InvalidListOrder` and `SubtypeDeclarationError`.

- Updated dependencies [[`79d5316`](https://github.com/thomasfosterau/pulpit/commit/79d53165550f4ceeb677d47adfcdc7b54cd31c4d), [`d69cb94`](https://github.com/thomasfosterau/pulpit/commit/d69cb94bb45d4a812b4e0d19670c1f71aef79cae), [`7cd52ed`](https://github.com/thomasfosterau/pulpit/commit/7cd52ed6435afcabf099ce93bdd96bcc61fd20a7), [`404e2c1`](https://github.com/thomasfosterau/pulpit/commit/404e2c1fef6535e96dc7b2e712c42243da90c736), [`0b3e3e1`](https://github.com/thomasfosterau/pulpit/commit/0b3e3e10d1b9755bc87b242354543e14c77a2846), [`e9d9188`](https://github.com/thomasfosterau/pulpit/commit/e9d9188e8abd626ae48239ec90a6502298202842), [`bbdac99`](https://github.com/thomasfosterau/pulpit/commit/bbdac99c64aeaf688c985e2d2903876a766b565c), [`7cd52ed`](https://github.com/thomasfosterau/pulpit/commit/7cd52ed6435afcabf099ce93bdd96bcc61fd20a7)]:
  - @thomasfosterau/pulpit@0.6.0

## 0.5.0

### Minor Changes

- [#560](https://github.com/thomasfosterau/pulpit/pull/560) [`ffa2c7b`](https://github.com/thomasfosterau/pulpit/commit/ffa2c7b8f6bdf351a98577eeee594042bb421b75) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **A leaf declared as an effect-domain type can be localised.** `Leaf.make` accepts a type with `FieldRole.translatable` fields and keeps each locale as an effect-domain locale facet, with its own revision and lineage. On PostgreSQL, `makeLeafStore` reads the locale level `OntologyTree.make` derives for it: a locale's row shows the base locale's value for a field it lacks.

  **Breaking: a translation's staleness is the kernel's revision count, not a source hash.** `getVersion` returns `revisions`, how often each locale's text has changed, and a translation is stale when its source has moved past the revision it records.

  - Lineage is three locale columns with fixed names, exported as `lineageColumns`: `derivedFrom` and `derivation` (nullable text) and `derivedFromRevision` (nullable integer). Drop `derivedFromVersion` and `derivedFromHash`. A row with no `derivedFromRevision` reads as an original, so record one when you migrate existing translations.
  - `LineageColumns`, `defaultLineageColumns`, `sourceHashOf`, the declaration's `lineage` and `recordAcceptedTranslation`'s `lineage` are gone. `LocaleLineage` is effect-domain's `Locale.Lineage`, and `lineagePatch` takes one.
  - A `TranslationPair` carries `sourceRevision`.
  - Source text edited and then edited back to its old wording leaves its translations stale; before, they were current again. Restoring a version still makes the translations that were current there current.
  - Only a leaf made with `Leaf.make` counts revisions. Over any other chain, `pending` and `sweep` find missing translations and never stale ones.

### Patch Changes

- Updated dependencies [[`efe9748`](https://github.com/thomasfosterau/pulpit/commit/efe974833051b885d4abd61afcb09600eb99bdb3), [`ffa2c7b`](https://github.com/thomasfosterau/pulpit/commit/ffa2c7b8f6bdf351a98577eeee594042bb421b75)]:
  - @thomasfosterau/pulpit@0.5.0

## 0.4.0

### Minor Changes

- [#555](https://github.com/thomasfosterau/pulpit/pull/555) [`f2ace53`](https://github.com/thomasfosterau/pulpit/commit/f2ace5329c8fdb9e8dcf23659a2dcd805c097474) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Breaking: a `ListFilter` is an expression of effect-ext's `Query`, a new dependency, instead of the kernel's own `kind`-tagged nodes. The constructors (`eq`, `anyOf`, `published`, `and`, …) keep their names and meaning; code that built or matched nodes by hand changes, and a renderer follows the new contract in the `./Filter` guide.

  **Sets are data.** The `Following` type parameter is gone from `ListFilter`, `LeafStore`, `FollowerSeam`, `SocialStore`, `MembershipStore`, `EdgeStore`, `LiveView`, `SearchBranch` and the definitions over them. `following`, `groups`, `followingOf`, `silencedBy`, `groupsOf` and an edge store's `members` return a `MemberSet`: `memberValues(ids)`, or `membersWhere(relation, filter)`, the rows of a relation the store knows by name. effect-auth's `IsFollower.following` returns its own set, so give `following` as `membersWhere("follows", eq("followerId", id))`.

  **`evaluate` takes one context**: `now`, and optionally the view's `columns` and its `relations`. `now` is also a comparand for the comparison constructors.

  **pulpit-pg names its subqueries.** `makeLeafStores`, the publication store and the search branches take `relations`, and the social, membership and edge stores expose the ones their sets name: pass `{ ...social.relations, ...memberships.relations, ...edges.relations }`. A relation a store was not given admits no row, so a list silently hides `followers` and `group` rows without it. `tableRelation(table, key)` makes one from an application's table. `FilterSet` is gone.

- [#555](https://github.com/thomasfosterau/pulpit/pull/555) [`f2ace53`](https://github.com/thomasfosterau/pulpit/commit/f2ace5329c8fdb9e8dcf23659a2dcd805c097474) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `./Leaf` declares a content leaf as an effect-domain type: `make` adds the create, edit, archive and restore commands to the application's aggregate, and `chain` is its version chain over any effect-domain backend. `./testing` gains `makeInMemoryLeafChain`, and `makeInMemoryVersionChain` now runs on effect-domain's in-memory backend. `@thomasfosterau/effect-domain` `^0.2.0` is a new required peer of the kernel, and pulpit-pg's peer moves to it.

- [#541](https://github.com/thomasfosterau/pulpit/pull/541) [`96fa329`](https://github.com/thomasfosterau/pulpit/commit/96fa32939a4b06268ffd8b0e533506185a6aad66) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - First release: the kernel's tree-bound seams on PostgreSQL, over effect-orm 0.7 and the tables and views `@thomasfosterau/effect-orm-domain` derives from an application's tree.

- [#558](https://github.com/thomasfosterau/pulpit/pull/558) [`e88844e`](https://github.com/thomasfosterau/pulpit/commit/e88844ef024c4b91133bebfec4d03451fa5f0c8a) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - A leaf declared as an effect-domain type runs on PostgreSQL. pulpit-pg's new `./Leaf` has `makeLeafLog`, the version log `Leaf.chain` takes beside effect-orm-domain's `InstanceRepository`, and `./LeafStore` gains `makeLeafStore`, the list and read store of one such leaf. pulpit-pg's effect-orm peers (`effect-orm`, `effect-orm-pg` and `effect-orm-domain`) move to `^0.7.0`, which accepts effect-domain 0.2.

  In the kernel, a `Leaf` `Log`'s `versions` returns `LogRow`s, the metadata of each version, and the chain reads their content through effect-domain's `History`. A `versionChainConformance` harness can set `localised: false` for a chain with no locales.

### Patch Changes

- Updated dependencies [[`bdaa30a`](https://github.com/thomasfosterau/pulpit/commit/bdaa30a9c0e944ef609e6990b4f7c97f6e9cc182), [`7a7533a`](https://github.com/thomasfosterau/pulpit/commit/7a7533abfdcb3d07b86137234c8e48426207c436), [`557db3e`](https://github.com/thomasfosterau/pulpit/commit/557db3ec62b2835dc21f761d623e7fbb3e39f717), [`38c7c3e`](https://github.com/thomasfosterau/pulpit/commit/38c7c3e4420cf938023e21b0fa1a82afebe4b52e), [`ec6f31e`](https://github.com/thomasfosterau/pulpit/commit/ec6f31ea9b22be03c1be9d97c36593c5c1ac611b), [`d418ac0`](https://github.com/thomasfosterau/pulpit/commit/d418ac02525641b93aff8bfdecd2cbac606f3c7d), [`0810241`](https://github.com/thomasfosterau/pulpit/commit/081024130f7274d2f3e9cc6d231a0eab35ec71c5), [`50fc73b`](https://github.com/thomasfosterau/pulpit/commit/50fc73bc09959534692b42a302746f99ca6d021b), [`a534f4a`](https://github.com/thomasfosterau/pulpit/commit/a534f4a53033c91d3d56195c4ddfe36f50081b48), [`c53ff18`](https://github.com/thomasfosterau/pulpit/commit/c53ff1821ae48a2123878ba08831d428697cdaea), [`f2ace53`](https://github.com/thomasfosterau/pulpit/commit/f2ace5329c8fdb9e8dcf23659a2dcd805c097474), [`23828d5`](https://github.com/thomasfosterau/pulpit/commit/23828d542ea7182dc1e452d3630a4d43900cbbd9), [`668b0bd`](https://github.com/thomasfosterau/pulpit/commit/668b0bdeb8ff3cd6ed5ae0eeddbebbbfc14d769c), [`127c949`](https://github.com/thomasfosterau/pulpit/commit/127c9494c3ba7c8a8616513bfb840144e1e2325e), [`f2ace53`](https://github.com/thomasfosterau/pulpit/commit/f2ace5329c8fdb9e8dcf23659a2dcd805c097474), [`f2ace53`](https://github.com/thomasfosterau/pulpit/commit/f2ace5329c8fdb9e8dcf23659a2dcd805c097474), [`3b3ef2f`](https://github.com/thomasfosterau/pulpit/commit/3b3ef2f25428a64fa43f7223a09bf859d3ecb91a), [`32719b7`](https://github.com/thomasfosterau/pulpit/commit/32719b7dd87a565c0cdc5d2f0fcff140e8a69683), [`96fa329`](https://github.com/thomasfosterau/pulpit/commit/96fa32939a4b06268ffd8b0e533506185a6aad66), [`f2ace53`](https://github.com/thomasfosterau/pulpit/commit/f2ace5329c8fdb9e8dcf23659a2dcd805c097474), [`7e395d2`](https://github.com/thomasfosterau/pulpit/commit/7e395d2bf30d2a395886fcf74437b1037e31a903), [`96fa329`](https://github.com/thomasfosterau/pulpit/commit/96fa32939a4b06268ffd8b0e533506185a6aad66), [`82fb669`](https://github.com/thomasfosterau/pulpit/commit/82fb669a1e3ed2befa454306b9448af782d25598), [`f2b7810`](https://github.com/thomasfosterau/pulpit/commit/f2b7810134387d9f66a7273a268c1eb65302fe65), [`13c0b23`](https://github.com/thomasfosterau/pulpit/commit/13c0b235ee051b34bc7edc3671d0cd6888c7cc9f), [`e88844e`](https://github.com/thomasfosterau/pulpit/commit/e88844ef024c4b91133bebfec4d03451fa5f0c8a), [`b1d246f`](https://github.com/thomasfosterau/pulpit/commit/b1d246ff13513c717e79d9dfe836bd0b29d223cd)]:
  - @thomasfosterau/pulpit@0.4.0
