---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-pg": patch
---

**`./Subtype` is split into modules.** It held the kernel's shared types as well as the operation factory, so most modules loaded the factory to get a type or a constant. Those types now have their own modules. Nothing behaves differently.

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
