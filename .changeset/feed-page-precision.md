---
"@thomasfosterau/pulpit-pg": patch
---

**Fixed: a feed's next page could skip posts.** PostgreSQL dates a row to the microsecond, but a page's cursor holds milliseconds. Posts that shared the millisecond of a page's last post, such as posts imported in one transaction, were left out of every later page. Lists now compare and sort timestamps to the millisecond, and order rows of one millisecond by id.

A list sorted by a timestamp now sorts on `date_trunc('milliseconds', …)`, so PostgreSQL can't read that order from a plain index on the column. Filters on a timestamp can still use one.
