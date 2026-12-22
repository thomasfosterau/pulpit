---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-media": minor
---

Media uploads and renditions no longer trust the client.

**The stored media type comes from the bytes.** `defineFileWrites` takes `identify`, which names a file's type from its bytes; `@thomasfosterau/pulpit-media/Uploads` has one, `identifyMediaType`. Without it, or for bytes it can't name, a file is stored as `application/octet-stream`. `fileUrl` gives no URL for a type a browser runs, SVG included.

- **Breaking:** pass `identify: identifyMediaType`, or `trustDeclaredType: true` to keep storing what the client claims.
- **Breaking:** `fileUrl` needs the file's `mediaType`. Pass `{ serveActive: true }` to keep serving SVG, HTML or XML.

**Direct uploads.** `defineDirectUploads` lets a client send bytes straight to storage, through a `BlobStaging` area, and takes the content hash from what arrived. `confirmBytes` now confirms only bytes that hash to the version's `contentHash`.

- **Breaking:** `BlobStore.signedUploadUrl` is gone: implement `BlobStaging` instead. If you signed uploads to a `blobKey`, check that the objects stored there match their keys.
- **Breaking:** `BlobStore.head` returns a `contentHash`: the store's own SHA-256 of the object, or none.

**A public image can't be hidden by private copies of it.** `renditions.serve` and `readable` take the `node` the image was found on and check it first; otherwise they page through the nodes that reference the bytes.

- **Breaking:** `MediaReferences.referencing` takes `{ after, limit }` and returns each node once, in a stable order.
