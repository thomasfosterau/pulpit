# Media on effect-media

`@thomasfosterau/pulpit-media` fills two of the kernel's [media seams](media.md#media) with [effect-media](https://github.com/thomasfosterau/effect-media), and wraps the file writes so stored photos don't say where they were taken. The gate, the policy and the media fields stay the kernel's.

## Status

It covers images. Audio and video are stored and given a kind, with no duration or size: effect-media doesn't read them yet.

## Wiring

```ts
import * as WasmBackend from "@thomasfosterau/effect-media-wasm/WasmBackend";
import * as Limits from "@thomasfosterau/effect-media/Limits";
import { defineFileWrites } from "@thomasfosterau/pulpit/Blobs";
import {
  cachedRenditions,
  defineMediaUploads,
  defineRenditions,
} from "@thomasfosterau/pulpit/Media";
import { imageRenditions, imageSize } from "@thomasfosterau/pulpit-media/Renditions";
import {
  identifyMediaType,
  imageExtractor,
  withoutLocation,
} from "@thomasfosterau/pulpit-media/Uploads";
import * as Effect from "effect/Effect";

const uploads = defineMediaUploads({
  files: withoutLocation(
    defineFileWrites({ leaf: imageOps, blobs: r2, transact, identify: identifyMediaType }),
  ),
  extractor: imageExtractor,
});
const renditions = defineRenditions({
  policy: { widths: [320, 640, 1280], formats: ["image/webp", "image/jpeg"] },
  references: imageReferences,
  leaves: [{ ops: imageOps, fileOf }],
  transform: cachedRenditions({
    transform: imageRenditions({ blobs: r2 }),
    blobs: r2,
    version: "v1",
    sizeOf: imageSize,
  }),
});

const serve = renditions.serve({ contentHash, width: 500, accept }).pipe(
  Effect.provide(WasmBackend.layer),
  Effect.provideService(Limits.Limits, { maxPixels: 8_000_000 }), // on a Worker
);
```

## Uploads

`imageExtractor` reads the upload's own bytes and never fails.

- **The kind comes from the bytes.** A file that only claims to be an image is `other`. Audio and video effect-media can't identify keep the kind the client claimed.
- **`identifyMediaType` does the same for the stored `mediaType`**: give it to `defineFileWrites` as `identify`. Bytes it doesn't know are stored as `application/octet-stream`, and an SVG gets no `fileUrl` by default. Without it every file is stored as `application/octet-stream`.
- **`width` and `height` are the displayed size**, turned by the EXIF orientation, or by the rotation an AVIF or HEIF file carries, as an `<img>`'s attributes need. BMP, JPEG XL, SVG and TIFF give none.
- **`exif`** is the capture time (with its offset when the camera wrote one), the camera, the lens, the orientation and the location. `defineMediaUploads` drops the location unless `keepLocation` is set, and records the capture time in columns of its own, `capturedAt` and `capturedOffset`, for [sorting and filtering](media.md#media).

`withoutLocation(files)` removes the location from the bytes themselves, before they are hashed and stored: the EXIF GPS directory, and the XMP and IPTC location. It doesn't re-encode the image, and it keeps the rest of the metadata, since the orientation is needed to show the photo upright.

- The extractor sees the upload as it arrived. With `keepLocation: true` the resource records the location and the original doesn't carry it.
- It fails closed. An image whose location can't be removed, such as a TIFF with GPS tags, fails the upload with effect-media's error, and nothing is written.
- **Audio and video pass through unchanged**, and a phone's video usually carries its location. Refuse them, or serve them only transcoded, where that matters.
- The content hash is of the stored bytes, so it differs from the hash of the file the client sent.

## Edits

`ImageEdits` is the schema of what one use of an image does to it. It is plain JSON, kept [where the image is used](media.md#media): in a page's column, or as an album entry's data.

```ts
import { ImageEdits, editedSize } from "@thomasfosterau/pulpit-media/Edits";

const edits: ImageEdits = {
  rotate: 90, // clockwise: 90, 180 or 270
  mirror: "horizontal", // left to right; or "vertical"
  crop: { x: 0.1, y: 0, width: 0.8, height: 1 }, // fractions of the turned image
  focalPoint: { x: 0.5, y: 0.3 }, // fractions of the cropped image
};
editedSize({ width: 4000, height: 3000 }, edits); // { width: 2400, height: 4000 }
```

- **The order is fixed**: upright, rotate, mirror, crop. An editor shows and saves one state, not a list of steps.
- **Fractions, not pixels**, so a crop still fits when the image's file is replaced by one of another size. A crop that runs past an edge stops there.
- **The focal point** counts only when a rendition is cropped to one of the policy's `ratios`. Without one the centre is kept.
- **Straightening by a few degrees isn't supported.** effect-media turns by quarters only.
- **`editPipeline`** gives the effect-media steps, for a transform of your own.

## Renditions

`imageRenditions({ blobs, quality? })` reads the original from the byte store, turns it upright, applies the use's edits and the crop to a ratio, scales it down to the policy's width and encodes it in the negotiated format. A narrower original keeps its size. The result is an effect-media `EncodedImage` (`bytes` and `mediaType`), with none of the original's metadata.

- **The backend is the application's.** `render` needs an `ImageBackend` in context. `effect-media-wasm` runs everywhere, and `effect-media-sharp` is faster on Node.js. Each lists the formats it can read and write; a policy format the backend can't write fails with `UnsupportedFormat`, so declare only formats it has.
- **Memory.** A rendition with no edits and no ratio renders through effect-media's fused `Image.thumbnail`: upright, inside the width, never enlarged, encoded once. A backend that shrinks as it reads — `effect-media-sharp`, Cloudflare Images — does it in one step, without the full-size pixels reaching the process, so a 12-megapixel phone photo renders on a Worker. Backends without that fused operation (`effect-media-wasm`, and the Cloudflare backend's own `decode`) still decode the whole original at 4 bytes a pixel, as does any rendition with edits or a ratio crop. effect-media's `Limits` default to 50 megapixels, which is more than a Worker's 128 MB holds, so set it lower there: about 8 megapixels. A larger original then fails with `ResourceLimitExceeded` on those paths.
- **Cache the result.** Wrap it in the kernel's [`cachedRenditions`](media.md#media), with `imageSize` as its `sizeOf`, so the original is rendered once per width, format, ratio and edits. Give it a new `version` when you change the quality or the backend. Serve a rendition from a shared cache only when the anonymous gate passes (`CACHE-AUTH-005`).
- **Errors.** `RenditionNotFound` when the store has no such bytes, the same answer as the kernel's gate; otherwise the store's own error or effect-media's.
