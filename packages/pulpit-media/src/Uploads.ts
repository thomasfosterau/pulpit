/**
 * **Image uploads**: the metadata extractor `defineMediaUploads` records an
 * image's size and EXIF with, and file writes that remove a photo's location
 * from its bytes before they are stored. Both read the file's own structure,
 * so neither needs an image backend.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-media.md#uploads.
 *
 * @copyright Thomas Foster
 * @module pulpit-media/uploads
 * @since 0.1.0
 */

import * as Encoded from "@thomasfosterau/effect-media/Encoded";
import * as Exif from "@thomasfosterau/effect-media/Exif";
import * as MediaType from "@thomasfosterau/effect-media/MediaType";
import type { FileWriteOps, Upload } from "@thomasfosterau/pulpit/Blobs";
import type {
  GeoLocation,
  MediaExif,
  MediaKind,
  MediaMetadata,
  MetadataExtractor,
} from "@thomasfosterau/pulpit/Media";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";

// ── The extractor ─────────────────────────────────────────────────────

const locationOf = (exif: Exif.Exif): Option.Option<GeoLocation> =>
  Option.map(Exif.location(exif), ({ latitude, longitude, altitude }) => ({
    latitude,
    longitude,
    altitude: Option.getOrUndefined(altitude),
  }));

/** The recorded subset of a file's EXIF, or none when it holds none of it. */
const exifOf = (exif: Exif.Exif): Option.Option<MediaExif> => {
  const recorded: MediaExif = {
    capturedAt: Exif.captureTime(exif).pipe(
      Option.map(({ local, offset }) => `${local}${Option.getOrElse(offset, () => "")}`),
      Option.getOrUndefined,
    ),
    cameraMake: Option.getOrUndefined(Exif.make(exif)),
    cameraModel: Option.getOrUndefined(Exif.model(exif)),
    lens: Option.getOrUndefined(Exif.lensModel(exif)),
    orientation: Option.getOrUndefined(Exif.orientation(exif)),
    location: Option.getOrUndefined(locationOf(exif)),
  };
  return Arr.some(R.values<string, unknown>(recorded), P.isNotUndefined)
    ? Option.some(recorded)
    : Option.none();
};

/** Whether `bytes` hold an `irot` property. A chance match in the pixel data only costs the size. */
const hasRotationProperty = (bytes: Uint8Array): boolean =>
  new TextDecoder("latin1").decode(bytes).includes("irot");

/**
 * The size an image is displayed at: its stored size, turned as a reader
 * sees it. AVIF and HEIF turn an image with a property of their own, which
 * effect-media does not report, so one that has it gives no size rather than
 * one that may have its sides swapped.
 */
const displaySize = (
  image: Encoded.EncodedImage,
  exif: Option.Option<Exif.Exif>,
): Option.Option<{ readonly width: number; readonly height: number }> => {
  const isoMedia = Option.exists(
    Encoded.format(image),
    (format) => format === "avif" || format === "heif",
  );
  if (isoMedia) {
    return hasRotationProperty(image.bytes) ? Option.none() : Encoded.dimensions(image);
  }
  // Orientations 5 to 8 are the quarter turns.
  const turned = Option.exists(Option.flatMap(exif, Exif.orientation), (value) => value >= 5);
  return Option.map(Encoded.dimensions(image), ({ width, height }) =>
    turned ? { width: height, height: width } : { width, height },
  );
};

const kindOf = (mediaType: Option.Option<MediaType.MediaType>): MediaKind =>
  Option.match(mediaType, { onNone: () => "other", onSome: MediaType.kind });

/** The kind the client claims, for bytes effect-media doesn't know: never `image`, all of which it does. */
const claimedKind = (upload: Upload): MediaKind => {
  const kind = kindOf(MediaType.parse(upload.mediaType));
  return kind === "image" ? "other" : kind;
};

/**
 * The kernel's `MetadataExtractor` over an upload's own bytes:
 *
 * - `kind` comes from the bytes, so a file that only claims to be an image is
 *   not recorded as one. Audio and video that effect-media can't identify
 *   keep the kind the client claimed.
 * - `width` and `height` are the size the image is displayed at, after its
 *   EXIF orientation, for an `<img>`'s own attributes. They are none for
 *   BMP, JPEG XL, SVG and TIFF, and for an AVIF or HEIF file that carries a
 *   rotation of its own.
 * - `exif` is the file's EXIF, location included: `defineMediaUploads` drops
 *   the location unless its `keepLocation` is set.
 *
 * It never fails: bytes it can't read give the kind alone. It reads no size
 * or metadata from audio and video.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
 * import { imageExtractor } from "@thomasfosterau/pulpit-media/Uploads";
 *
 * // A GIF's header: its signature, then a width of 3 and a height of 2.
 * const bytes = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 3, 0, 2, 0, 0, 0, 0]);
 * const upload = { bytes, mediaType: "image/gif", filename: "dot.gif" };
 * deepStrictEqual(Effect.runSync(imageExtractor.extract(upload)), {
 *   kind: "image",
 *   width: Option.some(3),
 *   height: Option.some(2),
 *   durationSeconds: Option.none(),
 *   exif: Option.none(),
 * });
 * ```
 *
 * @since 0.1.0
 */
export const imageExtractor: MetadataExtractor<never, never> = {
  extract: (upload) =>
    Effect.sync((): MediaMetadata => {
      const mediaType = MediaType.sniff(upload.bytes);
      const image = Option.map(
        Option.filter(mediaType, (sniffed) => MediaType.kind(sniffed) === "image"),
        (sniffed) => new Encoded.EncodedImage({ bytes: upload.bytes, mediaType: sniffed }),
      );
      const exif = Option.flatMap(image, ({ bytes }) => Exif.read(bytes));
      const size = Option.flatMap(image, (encoded) => displaySize(encoded, exif));
      return {
        kind: Option.isSome(mediaType) ? kindOf(mediaType) : claimedKind(upload),
        width: Option.map(size, ({ width }) => width),
        height: Option.map(size, ({ height }) => height),
        durationSeconds: Option.none(),
        exif: Option.flatMap(exif, exifOf),
      };
    }),
};

/**
 * The media type of a file, read from its first bytes, for the file writes'
 * `identify`: what is stored is then what the bytes are, not what the client
 * claims. None for bytes effect-media doesn't know, HTML and plain text
 * among them, which the kernel stores as `application/octet-stream`. An SVG
 * is identified as one, and the kernel's `fileUrl` gives it no address by
 * default.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { identifyMediaType } from "@thomasfosterau/pulpit-media/Uploads";
 *
 * const html = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
 * deepStrictEqual(identifyMediaType(html), Option.none());
 * ```
 *
 * @since 0.5.0
 */
export const identifyMediaType = (bytes: Uint8Array): Option.Option<string> =>
  MediaType.sniff(bytes);

// ── The stored bytes ──────────────────────────────────────────────────

/**
 * The file writes `defineMediaUploads` takes.
 *
 * @since 0.1.0
 */
export type UploadWrites<E, R> = Pick<FileWriteOps<E, R>, "create" | "replace">;

const stripLocation = (upload: Upload) =>
  Effect.map(Effect.fromResult(Exif.stripLocation(upload.bytes)), (bytes) => ({
    ...upload,
    bytes,
  }));

/**
 * File writes that remove where a photo was taken from its bytes before they
 * are hashed and stored, without re-encoding it: the EXIF, XMP and IPTC
 * location, keeping the rest. The kernel strips the location only from what
 * it records, so without this a reader who can fetch the original still
 * finds it there.
 *
 * Pass the result to `defineMediaUploads` as its `files`. The extractor still
 * reads the upload as it arrived, so `keepLocation` can record a location the
 * stored bytes no longer carry.
 *
 * An image whose location can't be removed (a TIFF with GPS tags) fails with
 * effect-media's error before anything is written. Audio and video pass
 * through unchanged, and a video can carry a location of its own.
 *
 * @example
 * ```ts
 * import type { FileWriteOps } from "@thomasfosterau/pulpit/Blobs";
 * import { defineMediaUploads } from "@thomasfosterau/pulpit/Media";
 * import { imageExtractor, withoutLocation } from "@thomasfosterau/pulpit-media/Uploads";
 *
 * export const uploads = <E, R>(files: FileWriteOps<E, R>) =>
 *   defineMediaUploads({ files: withoutLocation(files), extractor: imageExtractor });
 * ```
 *
 * @since 0.1.0
 */
export const withoutLocation = <E, R>(
  files: UploadWrites<E, R>,
): UploadWrites<E | Exif.WriteError, R> => ({
  create: (input) =>
    Effect.flatMap(stripLocation(input.upload), (upload) => files.create({ ...input, upload })),
  replace: (input) =>
    Effect.flatMap(stripLocation(input.upload), (upload) => files.replace({ ...input, upload })),
});
