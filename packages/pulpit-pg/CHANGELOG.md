# @thomasfosterau/pulpit-pg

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
