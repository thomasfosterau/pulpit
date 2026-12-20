---
"@thomasfosterau/pulpit": minor
---

Add `total: false` to leaf, localised-leaf, readable-owner, social, membership, report, proposal and edge list requests and store queries. These pages return `more` instead of an exact `total`, allowing the PostgreSQL stores to read one row past the page without `count(*) OVER ()`; the in-memory fakes match. Discovery, locale fallback reads, readable-owner unions and internal existence-only pagination use the cheaper form, while APIs that publish a total keep the default exact count.
