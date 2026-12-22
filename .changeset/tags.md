---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-pg": minor
---

**Free-form tags.** The new `./Tags` gives every kind of node one shared vocabulary, with a page per tag. `defineTags` sets a node's tags behind its leaf's write gate, lists the tags on nodes the viewer can read with their counts, suggests tags by prefix, and renames, merges and deletes them. A rename or a merge rewrites no node, and the old key keeps resolving to the surviving tag. `tagged(id)` is a `ListFilter` for a leaf's own `list`.

It reads two new seams, `TagStore` and `TagBranch`, with fakes in `./testing`.

**On PostgreSQL**, `@thomasfosterau/pulpit-pg/Tags` has `makeTagTables`, `makeTagStore` and `makeTagBranch`, and a publish-gated leaf's branch is `tagBranch` on its `makePublications` entry. Pass the store's `relations` to each leaf store whose lists you narrow by tag.
