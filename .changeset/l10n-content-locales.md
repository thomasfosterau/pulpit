---
"@thomasfosterau/pulpit": minor
---

Build content locales and translation on effect-l10n, a new required peer (`@thomasfosterau/effect-l10n` `>=0.1.1`).

**Locale fallback follows CLDR.** `localePreferences` and `localeFallbacks` try a tag's CLDR ancestors instead of its shorter prefixes: `en-AU` reads `en-001` then `en`, `es-MX` reads `es-419` then `es`, and `zh-TW` reads `zh-Hant`. Tags are canonicalised and malformed ones dropped. `zh-Hant` no longer falls back to `zh`.

**Written locale tags must be canonical BCP 47.** A write or proposal naming `en-au` fails with the spelling to use; `Content-Language` is canonicalised for you. Rows already stored under another spelling are no longer found by a fallback read: rename them before upgrading.

**Translation staleness is a source hash.** `LineageColumns` gains `sourceHash` (`derivedFromHash` by default), a nullable text column every localised leaf that is translated must add to its locale level. `LocaleLineage` gains `sourceHash`. Rows with no hash are compared by source version as before; backfill them with the new `sourceHashOf`.

**The translator is effect-l10n's `Translator` service.** Pulpit's own `Translator` interface and `defineTranslation`'s `translator` option are gone: provide the service to `sweep`, which now also requires `Translator` and can fail with `TranslatorError`. A column that isn't plain text takes a `ColumnTranslator` in `documents`; without one the node is an `UNTRANSLATABLE_COLUMN` conflict (`TRANSLATOR_COLUMNS` is gone). The direct landing's `contributions.agent` becomes `agentOf`, called with the provider and model that answered, and a proposal landing's `submit` is given `agents` by locale.
