---
"@thomasfosterau/pulpit": minor
---

Add per-leaf editorial status, confidence and importance metadata, including validation, filtering, Discovery projections, and derived creation and last-substantive-modified dates. Version writes can now record a change note and minor flag.

Add `defineRecentChanges` for a keyset-paged, site-wide newest-first enumeration of public version changes across Discovery families, with canonical paths, feed-ready projections, privacy guards, and minor-edit filtering. PostgreSQL chains read change metadata from root `changeNote` and `minor` version columns when declared, and refuse writes carrying metadata those columns cannot record.
