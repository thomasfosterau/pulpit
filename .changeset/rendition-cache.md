---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-media": minor
---

**A rendition cache.** `./Media`'s `cachedRenditions` wraps a `RenditionTransform` and keeps what it renders in the byte store, so an original is decoded once per width and format. A purge given the same store deletes the renditions with the original. `./Blobs`' `eraseBytes` does the same when you retry a purge's `bytesLeft`.

**Renditions report their real size.** `renditions.serve` returned the width bucket, which was wrong for a smaller original. It now returns the rendition's own size, and serves an original narrower than a bucket once rather than once per bucket.

- **Breaking:** a `RenditionTransform` returns `{ rendition, size }`, with `size` an `Option` of `{ width, height }`. `imageRenditions` already does; `imageSize` reads one from bytes.
- **Breaking:** `serve` returns `{ rendition, size, format }`, without `width`.
- Return the original's `width` from `fileOf` to avoid rendering a small image more than once.

**Byte-store maintenance.** The new `./BlobMaintenance` has three resumable checks that report and never delete: `sweepPending` finishes or reports failed uploads, `checkBytes` finds missing or altered bytes, and `findUnreferenced` finds bytes no version references. `BlobStore` gains an optional `list`, which the cache and `findUnreferenced` need.
