# Media

File and media leaves over a content-addressed byte store (`./Blobs`), its upkeep (`./BlobMaintenance`), and the media library over it (`./Media`).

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
- **Nothing garbage-collects bytes.** They stay for as long as any version references them; purge is the one removal path. `eraseBytes(blobs, hash)` is what it deletes a hash with, cached renditions included, and how to retry what a purge left in `bytesLeft`.
- **Usage is an edge family.** "Where is this file used" is answered by `./Edges`, using `fileUsageEnds({ user, file })` as a family's ends, so `EDGE-001` hides every use whose content the viewer can't read. Maintaining the edges is the referencing leaf's job, or an after hook's. Key the edge table uniquely on `(user_id, file_id)` and declare `onConflict: "ignore"`.
- **The writes bypass `subtypeHandlers`.** They go through the leaf's operations, so its gates, preconditions and before hooks apply, but not the handlers' cache write-through and after hooks.
- **Stays in the app:** the adapters, image transforms, EXIF extraction and video streaming.

**Entry points:** `defineFileWrites` for the commit-ordered writes, `fileUrl` for a version's URL, `fileResourceFields` for the attribute spread, `defineDirectUploads` for uploads sent straight to storage, and the `BlobStore` and `BlobStaging` seams ([Seams](seams.md#seams)). Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./BlobMaintenance`

Scheduled checks over the byte store. Each does one page and returns `next`, the `after` of the next one, so a host can run it from a cron job or a workflow and resume it. They report; none deletes bytes.

```ts
import * as Option from "effect/Option";
import { checkBytes, findUnreferenced, sweepPending } from "@thomasfosterau/pulpit/BlobMaintenance";

const page = { after: Option.none(), limit: 100 };
sweepPending({ files, pending }, { ...page, before: anHourAgo }); // { confirmed, missing, skipped, next }
checkBytes({ references, blobs: r2 }, { ...page, read: true }); // { checked, missing, altered, next }
findUnreferenced({ blobs: r2, store: purgeStore }, page); // { unreferenced, next }
```

- **`sweepPending`** finds versions left `bytesPending` by a failed byte write. It confirms those whose bytes have arrived and reports the rest as `missing`, for the file to be uploaded again. Set `before` well past the longest upload. Bind `files` with a service account that may update every node: a sweep that isn't allowed to write fails rather than skipping everything.
- **`checkBytes`** reports referenced bytes that are missing from the store or no longer match their hash. By default it relies on the store's own checksum, which costs one lookup each. `read: true` downloads and hashes every object, one at a time.
- **`findUnreferenced`** lists the store and reports the hashes that no version references, an original's or a rendition's. Pass each to `eraseBytes` once you have decided it should go.

**Entry points:** the three functions, over the `PendingFiles` and `ReferencedHashes` seams ([Seams](seams.md#seams)), `BlobStore.list` and `PurgeStore`.

## `./Media`

The media library, after gardeneria's media and album operations and website's image renditions. A media item is a `./Blobs` file leaf that also spreads `mediaResourceFields`; the kernel records what an upload's metadata says, gates its renditions, and orders albums. Parsing the bytes, transforming them and the transport (multipart, tus) are the application's; [`@thomasfosterau/pulpit-media`](pulpit-media.md) does the first two for images.

```ts
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { defineFileWrites } from "@thomasfosterau/pulpit/Blobs";
import {
  cachedRenditions,
  defineAlbum,
  defineMediaUploads,
  defineRenditions,
} from "@thomasfosterau/pulpit/Media";

const media = defineMediaUploads({
  files: defineFileWrites({ leaf: imageOps, blobs: r2, transact, identify: identifyMediaType }),
  extractor: exifReader, // the app's MetadataExtractor
  // keepLocation: true, // opt-in: record EXIF location (omitted: stripped)
});
const renditions = defineRenditions({
  policy: { widths: [320, 640, 1280, 2560], formats: ["image/avif", "image/webp", "image/jpeg"] },
  references: imageReferences, // which nodes reference a content hash
  leaves: [{ ops: imageOps, fileOf: (image) => Option.some(image.attributes) }],
  transform: cachedRenditions({
    transform: imageRenditions({ blobs: r2 }), // from @thomasfosterau/pulpit-media, or the app's own
    blobs: r2, // the store the originals are in, which purge is given too
    version: "v1",
    sizeOf: imageSize, // from @thomasfosterau/pulpit-media
  }),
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
  const { size, format, rendition } = yield* renditions.serve({
    contentHash: written.contentHash,
    node: { type: "images", id: written.id }, // where the reader found it
    width: 500,
    accept: request.headers.accept,
  }); // at most 640 wide, format image/avif; RenditionNotFound (404) for bytes the viewer can't reach
  yield* album.append(albumId, written.id);
  return rendition;
});
```

- **The fields.** `mediaResourceFields` is the spread beside `fileResourceFields`. The editorial fields `altText`, `caption` and `license` are the writer's, optional at create and clearable with `null`. The extracted fields are read-only on the wire: `mediaKind` (`image | video | audio | other`), `width` / `height`, `durationSeconds` and `exif` (`MediaExif`: capture time, camera, lens, orientation, `location`), each `null` when the extractor found nothing.
- **The capture time sorts and filters.** `capturedAt` is the local date and time where the photo was taken, as ISO 8601 text with no offset, and `capturedOffset` is its offset from UTC when the camera recorded one. Most don't, so nothing converts it to an instant.
  - List by it with `orderBy: [{ column: "capturedAt", direction: "desc" }]`, and take a month with `gte("capturedAt", "2026-05-01")` and `lt("capturedAt", "2026-06-01")`. An item with no capture time comes last in either direction. Store both as `text`, and index `capturedAt` under `COLLATE "C"`.
  - The writer may correct both, for a scan or a camera whose clock was wrong. Set the offset with the time. `exif.capturedAt` keeps what the file said.
- **A leaf that stores fewer fields** names them: `fields: ["width", "height", "exif"]` for an image-only leaf records those and nothing else. Leave the others out of the spread too.
- **The upload pipeline.** `defineMediaUploads({ files, extractor, keepLocation, fields })` runs the extractor over the upload first (its failure writes nothing), turns the metadata into columns with `mediaColumns`, and writes them with the file columns in the one version `./Blobs`' commit-ordered write appends. `replace` re-records the metadata for the new bytes; the editorial fields carry forward unless its `patch` sets them. A `capturedAt` given in `state` or `patch` is kept over the file's own.
- **EXIF location: stripped by default, kept per family.** A photo's GPS coordinates can reveal where its author lives, so the kernel drops them unless a family for whom location is the point (a species observation, a press photo) declares `keepLocation: true`. Know what each setting does and doesn't do:
  - Omitting `keepLocation` drops `location` from what the kernel _records_ in `exif`, so it is never on the resource, in search, or in a feed.
  - `keepLocation: true` records the location on the resource, where every reader of the node sees it. Gate the node accordingly.
  - Neither setting changes the bytes. The original file's own EXIF block still holds the coordinates, and anyone who can fetch the original can read them. Stripping them from the bytes is the application's: wrap `files` in [`withoutLocation`](pulpit-media.md#uploads) (`@thomasfosterau/pulpit-media`), or serve only transformed renditions (most image services drop metadata) and never the original.
- **Renditions.** `defineRenditions({ policy, references, leaves, transform })` serves a variant only through its gate:
  1. **The gate.** Some node the viewer can read must reference the bytes, with them confirmed. The `MediaReferences` index lists the nodes that reference a hash, each is re-read through its own leaf's `getMany` (so its access, tombstone and live-version rules apply), and the resource that read returns must point at exactly these bytes (`fileOf`), not pending. Otherwise, and for a malformed hash or a ref to an undeclared leaf, the answer is `RenditionNotFound` (404), never a 403 (`SEC-AUTH-ENUM-001`). `readable(contentHash, { node? })` is the gate alone, for a route serving the original.

     Put the node in the image's URL and pass it as `node`. It is checked first, through the same gate, which is one read in the common case. Without it the index is read a page at a time, up to 10,000 nodes, so a reader could be refused a public image whose bytes many private nodes also hold.

  2. **The width** is `renditionWidth(widths, requested)`: the smallest declared width at or above the request, capped at the largest, and the smallest for a non-positive or missing width. Only declared widths are ever rendered, so a client can't fill a cache with arbitrary sizes. When `fileOf` gives the original's `width`, buckets wider than the original are served as the first that already fits it.
  3. **The format** is `renditionFormat(formats, accept)`: the family's format the `Accept` header weights highest (each by its most specific matching range; ties go to the family's order), the first format with no header, and the last (the baseline, such as `image/jpeg`) when the header accepts none, rather than a 406 an `<img>` can't act on. Vary the response on `Accept`.
  4. **The transform** (`RenditionTransform.render({ contentHash, width, format, ratio?, edits? })`) is called only once the gate has passed. It returns `{ rendition, size }`, and `serve` passes on that `size`: the rendition's real width and height, or none when the transform can't tell.
  5. **The cache** (`cachedRenditions`) wraps a transform and keeps what it renders in the byte store, under `renditions/<hash>/<version>/`. The gate still runs on every request. A purge given the same store deletes a hash's renditions with the original, and a rendition still being made when its original is erased is not kept. Change `version` whenever the transform would produce something different; renditions under the old one stay until their original is purged, as do those of edits since changed. It needs a store with `list`.

  A policy with no widths or formats, widths that aren't strictly ascending positive integers, a repeated or empty format, or a ratio whose sides aren't positive integers throws `MediaDeclarationError` when declared. A rendition served to a signed-in viewer may be one an anonymous reader can't have: let a shared cache hold it only when the anonymous gate passes too (`CACHE-AUTH-005`).

- **Edits, for each place an image is used.** A page can crop an image, or an album turn one, without changing it anywhere else and without new bytes. The edits are a JSON object the using node stores; the kernel doesn't read them. [`ImageEdits`](pulpit-media.md#edits) is the schema `@thomasfosterau/pulpit-media` applies.

  ```ts
  const renditions = defineRenditions({
    policy: { widths, formats, ratios: { square: { width: 1, height: 1 } } },
    // …
    uses: [
      {
        type: "pages", // a page keeps them in a column of its own
        editsOf: (use) =>
          Effect.flatMap(pageOps.get(use.id), (page) =>
            page.coverId === use.image.id
              ? Effect.succeed(Option.fromNullOr(page.coverEdits))
              : Effect.fail(new NodeNotFound({ type: "pages", id: use.id })),
          ),
      },
      { type: "albums", editsOf: (use) => album.dataOf(use.id, use.image.id) },
    ],
  });
  album.setData(albumId, imageId, Option.some({ rotate: 90 })); // Option.none() clears it
  renditions.serve({
    contentHash,
    width: 500,
    ratio: "square",
    use: { type: "albums", id: albumId, image },
  });
  ```

  - **Undo is the using node's history.** A page column is part of each page version. An album's edits are too in the `versioned` model: `restoreVersion`, then `resync`. A `mutable` album keeps only the latest.
  - **The gate is both nodes.** `use.image` must open the bytes and the using node must be readable. Otherwise, and for an undeclared type of use, the answer is `RenditionNotFound`.
  - **Edits hide nothing.** Whoever can read the image can ask for it whole. Upload a cropped file to keep something out of view.
  - **They come from the store, never from the request**, so a client can't fill the cache with crops of its own. Decode an editor's input before storing it.
  - **Change the image's URL when they change**, with the page's version or a hash of the edits in it, or caches keep the old picture.
  - **A ratio** crops to one of the policy's `ratios`, by name, after the edits. It works without a use too.
  - **The recorded `width` and `height` stay the original's.** `editedSize` gives the size where it is used.

- **Albums.** `defineAlbum({ type, parent, media, store, mode? })` is `./Collections`' `defineCollection` with its members drawn from the declared media leaves: each id is looked up through every media leaf's own `getMany`, and a member reads as `{ type, resource }`. A node of any other leaf is one the album can't find (`append` fails `NodeNotFound`, confirming nothing), and a member the viewer can't read is omitted from `list` and its total. Declaring a leaf twice throws `MediaDeclarationError`.

**Entry points:** `mediaResourceFields`, `defineMediaUploads`, `defineRenditions`, `cachedRenditions` and `defineAlbum`, with the `MetadataExtractor`, `RenditionTransform`, `MediaReferences` and `MediaUses` seams ([Seams](seams.md#seams)). Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).
