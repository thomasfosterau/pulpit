---
"@thomasfosterau/pulpit-pg": minor
---

**The remaining non-tree-bound stores.** `./WorkingCopy` fills the kernel's `WorkingCopyStore` (the autosave buffer) over a `(node_id, user_id)` table: `makeWorkingCopyTable` / `makeWorkingCopyStore`, with the patch as `jsonb`, an upserting `put`, and a bounded `eraseAccount`. `./Notifications` fills the notification seams: `makeOutboxTable` / `makeOutboxStore` (one row per event, `enqueue` minting ids in the caller's transaction, `pending` oldest first, idempotent `markProcessed`), `makeInboxTable` / `makeInboxStore` (keyed by the event's id, `ON CONFLICT DO NOTHING` add, paged newest-first `list`, recipient-scoped `markRead` and `unreadCount`), and `makePreferenceTable` / `makePreferenceStore` (`text[]` channels and muted kinds, upserting `set`). Each database suite runs against the kernel's in-memory fakes on PGlite and on a PostgreSQL server.
