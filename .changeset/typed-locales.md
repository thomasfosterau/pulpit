---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-pg": minor
---

**A leaf declared as an effect-domain type can be localised.** `Leaf.make` accepts a type with `FieldRole.translatable` fields and keeps each locale as an effect-domain locale facet, with its own revision and lineage. On PostgreSQL, `makeLeafStore` reads the locale level `OntologyTree.make` derives for it: a locale's row shows the base locale's value for a field it lacks.

**Breaking: a translation's staleness is the kernel's revision count, not a source hash.** `getVersion` returns `revisions`, how often each locale's text has changed, and a translation is stale when its source has moved past the revision it records.

- Lineage is three locale columns with fixed names, exported as `lineageColumns`: `derivedFrom` and `derivation` (nullable text) and `derivedFromRevision` (nullable integer). Drop `derivedFromVersion` and `derivedFromHash`. A row with no `derivedFromRevision` reads as an original, so record one when you migrate existing translations.
- `LineageColumns`, `defaultLineageColumns`, `sourceHashOf`, the declaration's `lineage` and `recordAcceptedTranslation`'s `lineage` are gone. `LocaleLineage` is effect-domain's `Locale.Lineage`, and `lineagePatch` takes one.
- A `TranslationPair` carries `sourceRevision`.
- Source text edited and then edited back to its old wording leaves its translations stale; before, they were current again. Restoring a version still makes the translations that were current there current.
- Only a leaf made with `Leaf.make` counts revisions. Over any other chain, `pending` and `sweep` find missing translations and never stale ones.
