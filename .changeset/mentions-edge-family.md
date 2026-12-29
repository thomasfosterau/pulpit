---
"@thomasfosterau/pulpit": minor
---

**Mentions as an edge family, and node references in the extractor.** "Where was I mentioned" is now a gated edge list, and the reference seam knows about backlinks.

- `mentionEdgesHook` (in `./Notifications`) is a sibling before hook of `mentionCreatedHook` that keeps a mention edge family (node → account) in step with the head's documents inside the write's transaction: one edge inserted per account the resulting documents newly mention, and a hard delete (`EDGE-002`) per mention they no longer hold. The diff is over the head the write extends, across every declared field and locale, so an edit that keeps or moves a mention changes nothing and a `restoreVersion` re-adds a restored mention. Declare the family with `./Edges`' `defineEdgeOps` (ends `node` and `account`); `EDGE-001` on the node end then guarantees a mention on a node the viewer can't read is never listed — "where was I mentioned" is just that family's `list` at the account end.
- The extractor seam is widened to `DocumentReferencesExtractor<Document>` (`(document) => { accounts, nodes }`) alongside `MentionExtractor`: a document's node references (backlinks) are now extractable too. `mentionsOf` derives a `MentionExtractor` from it, `referencesFromMentions` widens one into it, and `./testing`'s `jsonDocumentReferencesExtractor` is the new reference fake (mention atoms → `accounts`, `node-ref` atoms → `nodes`).
- `./testing`'s `makeInMemoryEdgeStore` gains a `transact` test hook that rolls a failed effect's writes back, as the caller's transaction does in SQL.
