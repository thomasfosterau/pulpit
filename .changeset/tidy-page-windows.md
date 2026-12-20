---
"@thomasfosterau/pulpit": minor
---

Unify the `SEC-INPUT-003` page clamps in `pageWindow`. List limits and offsets now behave consistently across the kernel and PostgreSQL search: finite inputs are truncated and bounded, a non-finite limit reads as `MAX_PAGE_LIMIT`, and a non-finite offset reads as 0.
