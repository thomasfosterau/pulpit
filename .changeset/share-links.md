---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-pg": minor
---

**Share links.** The new `./ShareLinks` shows a node, or an album and its items, to anyone who holds a link, with no account. A link shows the album as it is now, limited to what its sharer can still read. Links can be listed, given an expiry date and turned off, and each says whether metadata and original files are shown. `through` narrows a leaf's reads to what a link reaches, for serving its images. It reads a new seam, `ShareLinkStore`, with a fake in `./testing`.

`defineAccountErasure` takes the store as `shareLinks`, to delete the links an erased account made.

**On PostgreSQL**, `@thomasfosterau/pulpit-pg/ShareLinks` has `makeShareLinkTable` and `makeShareLinkStore`.
