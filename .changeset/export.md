---
"@thomasfosterau/pulpit": minor
---

**A full export.** The new `./Export` takes everything an account may read out as one zip: each node as Markdown with front matter and as lossless JSON, with its translations, documents, files and, if asked for, its history. `defineExport` stages the export in resumable steps for a background job, then streams the archive. Each leaf joins with `exportFamily` over its own `defineSubtype` declaration.

`toImportRecord` turns an exported node into a record for `./ReferenceImport`.
