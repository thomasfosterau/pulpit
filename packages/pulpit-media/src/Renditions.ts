/**
 * **Image renditions**: the transform `defineRenditions` serves a variant
 * with, through whichever effect-media backend the application provides.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-media.md#renditions.
 *
 * @copyright Thomas Foster
 * @module pulpit-media/renditions
 * @since 0.1.0
 */

import * as Encoded from "@thomasfosterau/effect-media/Encoded";
import * as Image from "@thomasfosterau/effect-media/Image";
import type { EncodeOptions, ImageBackend } from "@thomasfosterau/effect-media/ImageBackend";
import { Limits } from "@thomasfosterau/effect-media/Limits";
import { UnsupportedFormat } from "@thomasfosterau/effect-media/MediaError";
import * as MediaType from "@thomasfosterau/effect-media/MediaType";
import * as Transform from "@thomasfosterau/effect-media/Transform";
import { blobKey, type BlobStore } from "@thomasfosterau/pulpit/Blobs";
import {
  RenditionNotFound,
  type RenditionImage,
  type RenditionSize,
  type RenditionTransform,
} from "@thomasfosterau/pulpit/Media";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { editPipeline, ImageEdits } from "./Edits.ts";

const decodeEdits = Schema.decodeUnknownEffect(ImageEdits);

/**
 * What {@link imageRenditions} reads and how it encodes.
 *
 * @since 0.1.0
 */
export interface ImageRenditionOptions<E, R> {
  /** The store the originals are in. */
  readonly blobs: Pick<BlobStore<E, R>, "get">;
  /** 1 to 100, for the lossy formats; each backend has its own default. */
  readonly quality?: number;
}

/**
 * A rendition's size, read from its own header without decoding it: the
 * `sizeOf` of the kernel's `cachedRenditions`. None for a format effect-media
 * reads no size from (BMP, JPEG XL, TIFF).
 *
 * @since 0.5.0
 */
export const imageSize = ({ bytes, mediaType }: RenditionImage): Option.Option<RenditionSize> =>
  Option.flatMap(MediaType.parse(mediaType), (parsed) =>
    Option.map(
      Encoded.dimensions(new Encoded.EncodedImage({ bytes, mediaType: parsed })),
      ({ width, height }) => ({ width, height }),
    ),
  );

/**
 * The kernel's `RenditionTransform` over effect-media: reads the original
 * from the blob store, turns it upright, applies the use's `ImageEdits` and
 * the crop to the policy's ratio, scales it down to the width (an
 * image already narrower keeps its size) and encodes it. The result holds
 * the rendition's bytes and media type, and none of the original's metadata.
 *
 * A rendition with no edits and no ratio renders through effect-media's
 * fused `Image.thumbnail`: upright, inside the width, never enlarged,
 * encoded once, and on a backend that shrinks as it reads (sharp, Cloudflare
 * Images) without the full-size pixels ever reaching this process, so a
 * 12-megapixel phone photo renders on a Worker. A rendition with edits or
 * a ratio needs the pixels, so it decodes the whole original; on a backend
 * without a fused thumbnail the plain rendition does too.
 *
 * It needs an `ImageBackend`, which decides the formats it can read and
 * write. Fails with the kernel's `RenditionNotFound` when the store has no
 * such original, with `UnsupportedFormat` for a policy format that names no
 * image format, and with effect-media's own errors otherwise:
 * `ResourceLimitExceeded` for an original over its `Limits` on the
 * paths that decode it.
 *
 * Wrap it in the kernel's `cachedRenditions`, with {@link imageSize} as its
 * `sizeOf`, so the original is rendered once per width, format, ratio and
 * edits.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import * as WasmNode from "@thomasfosterau/effect-media-wasm/WasmNode";
 * import { sha256Hex } from "@thomasfosterau/pulpit/Blobs";
 * import { imageRenditions } from "@thomasfosterau/pulpit-media/Renditions";
 *
 * const transform = imageRenditions({ blobs: { get: () => Effect.succeed(Option.none()) } });
 * const program = Effect.gen(function* () {
 *   const contentHash = yield* sha256Hex(new Uint8Array());
 *   return yield* transform.render({ contentHash, width: 640, format: "image/webp" });
 * }).pipe(Effect.flip, Effect.provide(WasmNode.layer));
 *
 * strictEqual((await Effect.runPromise(program))._tag, "RenditionNotFound");
 * ```
 *
 * @since 0.1.0
 */
export const imageRenditions = <E, R>(
  options: ImageRenditionOptions<E, R>,
): RenditionTransform<
  Encoded.EncodedImage,
  E | RenditionNotFound | Image.ImageError,
  R | ImageBackend
> => {
  const encoding = options.quality === undefined ? {} : { quality: options.quality };

  const render = Effect.fn("renditions.render")(function* ({
    contentHash,
    width,
    format,
    ratio,
    edits = {},
  }: Parameters<RenditionTransform<Encoded.EncodedImage, E, R>["render"]>[0]) {
    const target = Option.flatMap(MediaType.parse(format), MediaType.toImageFormat);
    if (Option.isNone(target)) {
      return yield* new UnsupportedFormat({
        backend: "core",
        mediaType: format,
        direction: "encode",
      });
    }
    const original = yield* options.blobs.get(blobKey(contentHash));
    if (Option.isNone(original)) return yield* new RenditionNotFound({ contentHash });
    // Written through `ImageEdits`, so a stored value that doesn't decode is a defect.
    const parsed = yield* Effect.orDie(decodeEdits(edits));
    const plain =
      parsed.rotate === undefined &&
      parsed.mirror === undefined &&
      parsed.crop === undefined &&
      ratio === undefined;
    if (plain) {
      // Fused: upright, inside the width, never enlarged, encoded once. A backend that
      // shrinks as it reads never holds the full-size pixels; one without the operation
      // falls back to decoding, under `Limits`.
      const rendition = yield* Image.thumbnail(
        original.value,
        { width },
        { ...encoding, format: target.value },
      );
      return { rendition, size: imageSize(rendition) };
    }
    const request: { width: number; ratio?: RenditionSize; edits: ImageEdits } = {
      width,
      edits: parsed,
    };
    if (ratio !== undefined) request.ratio = ratio;
    const rendition = yield* editedRendition(
      original.value,
      { ...encoding, format: target.value },
      request,
    );
    return { rendition, size: imageSize(rendition) };
  });

  return { render };
};

/** The pixel path: decode the whole original, apply `edits` and the `ratio` crop, scale to `width`, encode. */
const editedRendition = (
  bytes: Uint8Array,
  options: EncodeOptions,
  request: {
    readonly width: number;
    readonly ratio?: RenditionSize;
    readonly edits: ImageEdits;
  },
): Effect.Effect<Encoded.EncodedImage, Image.ImageError, ImageBackend> =>
  Effect.gen(function* () {
    const { raster, orientation } = yield* Image.decode(bytes);
    // Edits are fractions of the upright image, whose size only its header and orientation give.
    const upright = yield* Effect.fromResult(
      Transform.plan(raster, [Transform.autoOrient()], orientation, yield* Limits),
    );
    const pipeline = editPipeline(upright, request.edits, request.ratio);
    const edited = yield* Image.transform(
      raster,
      [
        Transform.autoOrient(),
        ...pipeline,
        Transform.resize({ width: request.width, withoutEnlargement: true }),
      ],
      orientation,
    );
    return yield* Image.encode(edited, options);
  });
