# Media

File and media leaves over a content-addressed byte store (`./Blobs`), and the media library over it (`./Media`).

## `./Blobs`

File and media leaves. A file is an ordinary leaf (owned, like a member's image, or reference material) whose version row carries `fileResourceFields`: the `contentHash` of its bytes, their `byteSize` and `mediaType`, the original `filename`, and `bytesPending`. The bytes live behind a `BlobStore` the application supplies (R2, S3), under `blobKey(contentHash)`, so a version's bytes are immutable. New bytes are a new hash and a new version, `restoreVersion` restores the reference to the old bytes, and equal bytes are stored once.

```ts
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { defineFileWrites, fileUrl } from "@thomasfosterau/pulpit/Blobs";

const files = defineFileWrites({
  leaf: imageOps,
  blobs: r2,
  transact,
  identify: identifyMediaType, // from @thomasfosterau/pulpit-media/Uploads
});
const upload = Effect.gen(function* () {
  const written = yield* files.create({
    id: Option.none(),
    state: { visibility: "public" },
    upload: { bytes, mediaType: "image/png", filename: "fern.png" },
  });
  // written.bytesPending: true when the post-commit byte write failed
  return written;
});
fileUrl(row, r2); // none while the row's bytesPending is anything but false, and for SVG or HTML
```

- **Bytes are written after the chain commits.** `create` and `replace`:
  1. hash the upload (`sha256Hex`);
  2. append the version through the leaf's own operations inside `transact`, with `bytesPending: true` unless the store already holds those bytes;
  3. put the bytes once `transact` has returned;
  4. append `bytesPending: false` over exactly that version.
- **A failed byte write leaves the node pending.** If the put, or its confirmation, fails, the node stays `bytesPending` and the write still succeeds, reporting `bytesPending: true`. `fileUrl` gives no URL for it, so no reader is pointed at missing bytes.
- **`confirmBytes({ id, version, contentHash })` finishes a pending version** once the bytes are there (a retry). It checks that the stored bytes hash to `contentHash`, by the store's own checksum or by reading them, so other bytes at the key are never confirmed. It never lands over a later version (`StaleVersion`).
- **The stored media type comes from the bytes, not the client.** A member can call an HTML page `image/png`, or send it honestly as `text/html`, and either would run on the store's origin if it were served that way.
  - `identify` names the type from the bytes. `@thomasfosterau/pulpit-media`'s `identifyMediaType` does so for images and most audio and video.
  - Without it, or for bytes it can't name, the type stored is `application/octet-stream`.
  - `trustDeclaredType: true` stores the client's claim for bytes `identify` can't name. Declare it only for a family whose uploaders you trust.
  - `fileUrl` gives no URL for an active type (`isActiveMediaType`: HTML, XML and SVG, JavaScript) unless called with `{ serveActive: true }`. Serve those from an origin that holds nothing else.
- **Direct uploads go through staging.** `defineDirectUploads({ leaf, blobs, staging, transact, identify })` is for files too large to pass through the application. `begin(head)` signs an address in a `BlobStaging` area, the client sends its bytes there, and `create` or `replace` with `{ uploadId, mediaType, filename }` then runs the same commit-ordered write.
  - The hash is taken from the bytes that arrived, never from the client. So no one can put other bytes under a file's hash, get a file by naming its hash, or learn from the upload whether it is stored.
  - No version exists until the bytes have arrived. An abandoned upload leaves only a staged object, for the staging area to expire.
  - A store that reports a SHA-256 of its own has the bytes copied within it. Otherwise they are read into memory to be hashed.
  - `begin` runs no gate: decide who may upload, and how much, before calling it.
  - A media pipeline needs the bytes to read their metadata or strip a location. Give it `read(staged)` as its `upload`.
  - To skip an upload of bytes already stored, ask `./Media`'s `renditions.readable(hash)`, which answers only for bytes the viewer can already read.
- **Nothing garbage-collects bytes.** They stay for as long as any version references them; purge is the one removal path, and `BlobStore.delete` is there for it.
- **Usage is an edge family.** "Where is this file used" is answered by `./Edges`, using `fileUsageEnds({ user, file })` as a family's ends, so `EDGE-001` hides every use whose content the viewer can't read. Maintaining the edges is the referencing leaf's job, or an after hook's. Key the edge table uniquely on `(user_id, file_id)` and declare `onConflict: "ignore"`.
- **The writes bypass `subtypeHandlers`.** They go through the leaf's operations, so its gates, preconditions and before hooks apply, but not the handlers' cache write-through and after hooks.
- **Stays in the app:** the adapters, image transforms, EXIF extraction and video streaming.

**Entry points:** `defineFileWrites` for the commit-ordered writes, `fileUrl` for a version's URL, `fileResourceFields` for the attribute spread, `defineDirectUploads` for uploads sent straight to storage, and the `BlobStore` and `BlobStaging` seams ([Seams](seams.md#seams)). Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Media`

The media library, after gardeneria's media and album operations and website's image renditions. A media item is a `./Blobs` file leaf that also spreads `mediaResourceFields`; the kernel records what an upload's metadata says, gates its renditions, and orders albums. Parsing the bytes, transforming them and the transport (multipart, tus) are the application's; [`@thomasfosterau/pulpit-media`](pulpit-media.md) does the first two for images.

```ts
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { defineFileWrites } from "@thomasfosterau/pulpit/Blobs";
import { defineAlbum, defineMediaUploads, defineRenditions } from "@thomasfosterau/pulpit/Media";

const media = defineMediaUploads({
  files: defineFileWrites({ leaf: imageOps, blobs: r2, transact, identify: identifyMediaType }),
  extractor: exifReader, // the app's MetadataExtractor
  // keepLocation: true, // opt-in: record EXIF location (omitted: stripped)
});
const renditions = defineRenditions({
  policy: { widths: [320, 640, 1280, 2560], formats: ["image/avif", "image/webp", "image/jpeg"] },
  references: imageReferences, // which nodes reference a content hash
  leaves: [{ ops: imageOps, fileOf: (image) => Option.some(image.attributes) }],
  transform: cloudflareImages, // the app's RenditionTransform
});
const album = defineAlbum({
  type: "album-items",
  parent: albumOps,
  media: [imageOps, videoOps],
  store,
});

const program = Effect.gen(function* () {
  const written = yield* media.create({
    id: Option.none(),
    state: { visibility: "public", altText: "A fern unfurling" },
    upload: { bytes, mediaType: "image/jpeg", filename: "fern.jpg" },
  });
  // GET /images/:id/:hash?w=500 with Accept: image/avif,image/webp,*/*
  const { width, format, rendition } = yield* renditions.serve({
    contentHash: written.contentHash,
    node: { type: "images", id: written.id }, // where the reader found it
    width: 500,
    accept: request.headers.accept,
  }); // width 640, format image/avif; RenditionNotFound (404) for bytes the viewer can't reach
  yield* album.append(albumId, written.id);
  return rendition;
});
```

- **The fields.** `mediaResourceFields` is the spread beside `fileResourceFields`. The editorial fields `altText`, `caption` and `license` are the writer's, optional at create and clearable with `null`. The extracted fields are read-only on the wire: `mediaKind` (`image | video | audio | other`), `width` / `height`, `durationSeconds` and `exif` (`MediaExif`: capture time, camera, lens, orientation, `location`), each `null` when the extractor found nothing.
- **The upload pipeline.** `defineMediaUploads({ files, extractor, keepLocation })` runs the extractor over the upload first (its failure writes nothing), turns the metadata into columns with `mediaColumns`, and writes them with the file columns in the one version `./Blobs`' commit-ordered write appends. `replace` re-records the metadata for the new bytes; the editorial fields carry forward unless its `patch` sets them.
- **EXIF location: stripped by default, kept per family.** A photo's GPS coordinates can reveal where its author lives, so the kernel drops them unless a family for whom location is the point (a species observation, a press photo) declares `keepLocation: true`. Know what each setting does and doesn't do:
  - Omitting `keepLocation` drops `location` from what the kernel _records_ in `exif`, so it is never on the resource, in search, or in a feed.
  - `keepLocation: true` records the location on the resource, where every reader of the node sees it. Gate the node accordingly.
  - Neither setting changes the bytes. The original file's own EXIF block still holds the coordinates, and anyone who can fetch the original can read them. Stripping them from the bytes is the application's: wrap `files` in [`withoutLocation`](pulpit-media.md#uploads) (`@thomasfosterau/pulpit-media`), or serve only transformed renditions (most image services drop metadata) and never the original.
- **Renditions.** `defineRenditions({ policy, references, leaves, transform })` serves a variant only through its gate:
  1. **The gate.** Some node the viewer can read must reference the bytes, with them confirmed. The `MediaReferences` index lists the nodes that reference a hash, each is re-read through its own leaf's `getMany` (so its access, tombstone and live-version rules apply), and the resource that read returns must point at exactly these bytes (`fileOf`), not pending. Otherwise, and for a malformed hash or a ref to an undeclared leaf, the answer is `RenditionNotFound` (404), never a 403 (`SEC-AUTH-ENUM-001`). `readable(contentHash, { node? })` is the gate alone, for a route serving the original.

     Put the node in the image's URL and pass it as `node`. It is checked first, through the same gate, which is one read in the common case. Without it the index is read a page at a time, up to 10,000 nodes, so a reader could be refused a public image whose bytes many private nodes also hold.

  2. **The width** is `renditionWidth(widths, requested)`: the smallest declared width at or above the request, capped at the largest, and the smallest for a non-positive or missing width. Only declared widths are ever rendered, so a client can't fill a cache with arbitrary sizes.
  3. **The format** is `renditionFormat(formats, accept)`: the family's format the `Accept` header weights highest (each by its most specific matching range; ties go to the family's order), the first format with no header, and the last (the baseline, such as `image/jpeg`) when the header accepts none, rather than a 406 an `<img>` can't act on. Vary the response on `Accept`.
  4. **The transform** (`RenditionTransform.render({ contentHash, width, format })`) is called only once the gate has passed.

  A policy with no widths or formats, widths that aren't strictly ascending positive integers, or a repeated or empty format throws `MediaDeclarationError` when declared. A rendition served to a signed-in viewer may be one an anonymous reader can't have: let a shared cache hold it only when the anonymous gate passes too (`CACHE-AUTH-005`).

- **Albums.** `defineAlbum({ type, parent, media, store, mode? })` is `./Collections`' `defineCollection` with its members drawn from the declared media leaves: each id is looked up through every media leaf's own `getMany`, and a member reads as `{ type, resource }`. A node of any other leaf is one the album can't find (`append` fails `NodeNotFound`, confirming nothing), and a member the viewer can't read is omitted from `list` and its total. Declaring a leaf twice throws `MediaDeclarationError`.

**Entry points:** `mediaResourceFields`, `defineMediaUploads`, `defineRenditions` and `defineAlbum`, with the `MetadataExtractor`, `RenditionTransform` and `MediaReferences` seams ([Seams](seams.md#seams)). Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).
