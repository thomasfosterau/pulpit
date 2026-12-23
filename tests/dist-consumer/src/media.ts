/**
 * A consumer's view of `@thomasfosterau/pulpit-media` through its EMITTED
 * declarations, each export asserted exactly, as `wordpress.ts` is for the
 * WordPress adapter. Never executed; type-checked only.
 */

import type { EncodedImage } from "@thomasfosterau/effect-media/Encoded";
import type { WriteError } from "@thomasfosterau/effect-media/Exif";
import type { ImageError } from "@thomasfosterau/effect-media/Image";
import type { ImageBackend } from "@thomasfosterau/effect-media/ImageBackend";
import type { BlobStore, FileWriteOps } from "@thomasfosterau/pulpit/Blobs";
import {
  defineRenditions,
  type MediaReferences,
  type MetadataExtractor,
  type RenditionNotFound,
  type RenditionTransform,
} from "@thomasfosterau/pulpit/Media";
import * as PulpitMedia from "@thomasfosterau/pulpit-media";
import {
  imageRenditions,
  type ImageRenditionOptions,
} from "@thomasfosterau/pulpit-media/Renditions";
import {
  imageExtractor,
  withoutLocation,
  type UploadWrites,
} from "@thomasfosterau/pulpit-media/Uploads";
import type * as Effect from "effect/Effect";

/** A compile-time assertion: `T` must be exactly `true`. */
type Assert<T extends true> = T;
type Equals<A, B> =
  (<X>(value: X) => X extends A ? 1 : 2) extends <X>(value: X) => X extends B ? 1 : 2
    ? true
    : false;

class StoreError {
  readonly _tag = "StoreError";
}
interface StoreDb {
  readonly db: true;
}

export type _Root = Assert<Equals<keyof typeof PulpitMedia, "Uploads" | "Edits" | "Renditions">>;

// ── ./Uploads ────────────────────────────────────────────────────────────

export type _Extractor = Assert<Equals<typeof imageExtractor, MetadataExtractor<never, never>>>;
export type _UploadWrites = Assert<
  Equals<
    UploadWrites<StoreError, StoreDb>,
    Pick<FileWriteOps<StoreError, StoreDb>, "create" | "replace">
  >
>;
export type _WithoutLocation = Assert<
  Equals<
    ReturnType<typeof withoutLocation<StoreError, StoreDb>>,
    UploadWrites<StoreError | WriteError, StoreDb>
  >
>;

// ── ./Renditions ─────────────────────────────────────────────────────────

export type _Options = Assert<
  Equals<
    ImageRenditionOptions<StoreError, StoreDb>["blobs"],
    Pick<BlobStore<StoreError, StoreDb>, "get">
  >
>;
export type _Transform = Assert<
  Equals<
    ReturnType<typeof imageRenditions<StoreError, StoreDb>>,
    RenditionTransform<
      EncodedImage,
      StoreError | RenditionNotFound | ImageError,
      StoreDb | ImageBackend
    >
  >
>;

/** The transform infers beside an application's own seams, whose errors and requirements differ. */
class IndexError {
  readonly _tag = "IndexError";
}
declare const references: MediaReferences<IndexError, StoreDb>;
declare const blobs: BlobStore<StoreError, StoreDb>;
const renditions = defineRenditions({
  policy: { widths: [320], formats: ["image/webp"] },
  references,
  leaves: [],
  transform: imageRenditions({ blobs }),
});
type Served = ReturnType<typeof renditions.serve>;
export type _ServedError = Assert<
  Equals<Effect.Error<Served>, IndexError | StoreError | RenditionNotFound | ImageError>
>;
export type _ServedServices = Assert<Equals<Effect.Services<Served>, StoreDb | ImageBackend>>;
type Readable = ReturnType<typeof renditions.readable>;
export type _GateNeedsNoBackend = Assert<
  Equals<[Effect.Error<Readable>, Effect.Services<Readable>], [IndexError, StoreDb]>
>;
