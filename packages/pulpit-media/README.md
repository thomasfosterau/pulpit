# @thomasfosterau/pulpit-media

The media seams of [`@thomasfosterau/pulpit`](https://github.com/thomasfosterau/pulpit/blob/trunk/packages/pulpit/README.md), filled by [`@thomasfosterau/effect-media`](https://github.com/thomasfosterau/effect-media): what an image upload records about itself, the location removed from its stored bytes, and the renditions readers are served.

**Disclaimer:** This repository and package have been created using Claude Code. The package's API and functionality is in flux, so expect churn and breaking changes.

## Install

```bash
pnpm add @thomasfosterau/pulpit-media @thomasfosterau/pulpit @thomasfosterau/effect-media effect
```

`@thomasfosterau/pulpit`, `@thomasfosterau/effect-media` and `effect` are required peer dependencies, and so are the kernel's own peers. Add an effect-media backend for renditions: `@thomasfosterau/effect-media-wasm` for any runtime, or `@thomasfosterau/effect-media-sharp` for Node.js. Node.js 22 or newer is required.

## Example

The leaf, the byte store and the references index are the application's.

```ts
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

const uploads = defineMediaUploads({
  files: withoutLocation(
    defineFileWrites({ leaf: imageOps, blobs, transact, identify: identifyMediaType }),
  ),
  extractor: imageExtractor,
});

const renditions = defineRenditions({
  policy: { widths: [320, 640, 1280], formats: ["image/webp", "image/jpeg"] },
  references,
  leaves: [{ ops: imageOps, fileOf }],
  transform: cachedRenditions({
    transform: imageRenditions({ blobs }), // serve() then needs an ImageBackend
    blobs,
    version: "v1",
    sizeOf: imageSize,
  }),
});
```

## Entry points

Every module is a namespace on the root export (`import { Uploads } from "@thomasfosterau/pulpit-media"`) and a subpath of its own.

| Subpath | Contents |
| --- | --- |
| `.` | Every module below as a namespace (`Uploads`, `Edits`, `Renditions`). |
| [`./Uploads`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-media.md#uploads) | `imageExtractor`, the `MetadataExtractor` over an upload's bytes, `identifyMediaType` for the type a file is stored under, and `withoutLocation`, file writes that remove the location from them. |
| [`./Edits`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-media.md#edits) | `ImageEdits`, the schema of a crop, turn and focal point stored where an image is used, and `editedSize`. |
| [`./Renditions`](https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-media.md#renditions) | `imageRenditions`, the `RenditionTransform` over an effect-media backend, and `imageSize`, which reads a rendition's size for the kernel's cache. |

## License

[MIT](LICENSE.md)
