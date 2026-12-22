---
"@thomasfosterau/pulpit": minor
---

A leaf can narrow its own reads and take part in its writes' transaction, with three new optional members of `SubtypeDefinition`:

- `readable(viewer, { includeDeleted })`: a `ListFilter` every read of the leaf applies, by id or in a list, so a row whose parent is deleted or private is missing everywhere. Pass it to `searchScopeFilter` too.
- `lock(id)`: runs after a write's gate and before its head is read, for a row lock.
- `appended({ id, version, action })`: runs after a version is appended, for rows that must commit with it.

`toResource` is now given the viewer as its second argument; a mapper that takes only the row still works. `hideRecordedOrder` passes it on.

**The resource cache now holds the anonymous reader's resource on every leaf**, as it already did on a publish-gated one. A write used to cache the writer's own re-read. Each cached write now costs one more read, and a row the public can't read is evicted even if the cache's policy would have served it.

`./testing`: `InMemoryLeafStore` has a `relations` member, which a hand-written one must add; `makeInMemoryPublication` reads its filters' relations from it.
