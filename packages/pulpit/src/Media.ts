/**
 * **The media library** — the editorial fields a media leaf
 * carries, the upload pipeline that records what an upload's metadata says,
 * the renditions gate, and albums.
 *
 * The behavioural spec is gardeneria's `packages/models/src/models/media.ts`
 * and `apps/api/src/operations/media.ts` (image and video file leaves with
 * licence, alt text, caption and EXIF; albums in `operations/albums.ts`) and
 * website's `apps/api/src/operations/images.ts` with
 * `apps/web/src/routes/images/[id=uuid]/+server.ts` (width-bucketed
 * renditions in an `Accept`-negotiated format, served only for an image
 * some readable node references).
 *
 * ## The model
 *
 * - **A media item is a file leaf** (`./Blobs`) that also spreads
 *   {@link mediaResourceFields}: the editorial fields (alt text, caption,
 *   licence) the writer sets, the extracted ones (kind, dimensions,
 *   duration, an EXIF subset) the upload pipeline records, and the capture
 *   time, which the pipeline records and the writer may correct.
 * - **The upload pipeline** ({@link defineMediaUploads}) runs the
 *   application's {@link MetadataExtractor} over the upload, records what
 *   it found, and stores the bytes through `./Blobs`' commit-ordered write,
 *   so the version and its metadata land together and the bytes follow the
 *   commit. The transport (multipart, tus) is the application's.
 * - **EXIF location is stripped by default**.
 *   A family opts in with `keepLocation: true` to record the GPS fields.
 *   This does not touch the bytes: an image's own EXIF block still carries
 *   its coordinates unless the file writes it is declared over strip them. See the package docs/media.md → `./Media` for
 *   the trade-off.
 * - **A rendition is served only for bytes a node the viewer can read
 *   references** ({@link defineRenditions}): the kernel owns the width
 *   buckets, the format negotiation and that gate, and answers a blob no
 *   readable node references, or one whose bytes are still pending, with
 *   {@link RenditionNotFound} (the wire's 404), never a 403
 *   (`SEC-AUTH-ENUM-001`). The transform (Cloudflare Images, sharp, a CDN)
 *   is the application's seam.
 * - **An album is an ordered collection of media items** ({@link defineAlbum},
 *   over `./Collections`), its members drawn only from the declared media
 *   leaves: anything else is not a member it can find (`NodeNotFound`), and
 *   a member the viewer can't read is omitted from the read.
 * - **Edits belong to a use, not to the image** ({@link MediaUses}): a page
 *   or an album entry stores its own crop, and the original never changes.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/media.md#media.
 *
 * @copyright Thomas Foster
 * @module pulpit/media
 * @since 0.2.0
 */

import { Resource } from "@thomasfosterau/effect-jsonapi";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import {
  blobKey,
  ContentHash,
  renditionPrefix,
  sha256Hex,
  type FileWrite,
  type FileWriteOps,
  type ListableBlobStore,
  type ReplaceInput,
  type Upload,
} from "./Blobs.ts";
import { defineCollection, type CollectionDefinition, type CollectionOps } from "./Collections.ts";
import { qOf } from "./internal/qvalue.ts";
import { MAX_PAGE_LIMIT } from "./Filter.ts";
import type { SubtypeOps } from "./Subtype.ts";
import {
  NodeNotFound,
  type ChainPatch,
  type ChainState,
  type ColumnValue,
} from "./VersionChain.ts";

// ── Vocabulary ────────────────────────────────────────────────────────

/**
 * What a media item is, as its extractor reads it: the broad kind its
 * renditions and players branch on. The precise type is the file's
 * `mediaType` (`./Blobs`).
 *
 * @since 0.2.0
 */
export const MediaKind = Schema.Literals(["image", "video", "audio", "other"]);
/**
 * The {@link MediaKind} literal union.
 *
 * @since 0.2.0
 */
export type MediaKind = typeof MediaKind.Type;

/**
 * Where a photo or video was taken, as its EXIF GPS block records it:
 * decimal degrees, and metres above sea level when recorded.
 *
 * @since 0.2.0
 */
export const GeoLocation = Schema.Struct({
  latitude: Schema.Finite,
  longitude: Schema.Finite,
  altitude: Schema.optional(Schema.Finite),
});
/**
 * The {@link GeoLocation} struct.
 *
 * @since 0.2.0
 */
export type GeoLocation = typeof GeoLocation.Type;

/**
 * The subset of EXIF a media item records: when and with what it was
 * captured, its orientation, and its location. Each field is present only
 * when the extractor found it; `location` is absent unless the family
 * declares `keepLocation`.
 *
 * @since 0.2.0
 */
export const MediaExif = Schema.Struct({
  /** The capture time as the camera recorded it (ISO 8601). */
  capturedAt: Schema.optional(Schema.String),
  cameraMake: Schema.optional(Schema.String),
  cameraModel: Schema.optional(Schema.String),
  lens: Schema.optional(Schema.String),
  /** The EXIF orientation tag, 1–8. */
  orientation: Schema.optional(Schema.Int),
  location: Schema.optional(GeoLocation),
});
/**
 * The {@link MediaExif} struct.
 *
 * @since 0.2.0
 */
export type MediaExif = typeof MediaExif.Type;

/**
 * When a photo or video was taken, as the clock there read: an ISO 8601
 * local date and time to the second or finer, with no offset
 * (`2026-05-01T14:30:00`). Its text sorts and filters in time order, so
 * `gte("capturedAt", "2026-05-01")` and `lt("capturedAt", "2026-06-01")` are
 * the photos of May, wherever each was taken.
 *
 * @since 0.6.0
 */
export const CapturedAt = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/, {
    description: "an ISO 8601 local date and time with no offset, such as 2026-05-01T14:30:00",
  }),
);
/**
 * The {@link CapturedAt} string.
 *
 * @since 0.6.0
 */
export type CapturedAt = typeof CapturedAt.Type;

/**
 * The offset from UTC where a photo or video was taken, such as `+10:00`.
 * Most cameras record none.
 *
 * @since 0.6.0
 */
export const CapturedOffset = Schema.String.check(
  Schema.isPattern(/^[+-]\d{2}:\d{2}$/, { description: "an offset from UTC, such as +10:00" }),
);
/**
 * The {@link CapturedOffset} string.
 *
 * @since 0.6.0
 */
export type CapturedOffset = typeof CapturedOffset.Type;

/**
 * The attributes a media leaf's resource carries beside `./Blobs`'
 * `fileResourceFields`:
 *
 * - the editorial fields, which the writer sets and may clear (`null`):
 *   `altText`, `caption`, `license` (a licence name or SPDX id);
 * - the extracted fields, server-set by {@link defineMediaUploads} and
 *   read-only on the wire: `mediaKind`, `width` / `height` (pixels),
 *   `durationSeconds`, and `exif`, each `null` when the extractor found
 *   nothing;
 * - the capture time, `capturedAt` ({@link CapturedAt}) and `capturedOffset`
 *   ({@link CapturedOffset}), recorded from the file and open to the writer's
 *   correction. `exif.capturedAt` keeps what the file said.
 *
 * Spread into the media leaf's `Resource.make({ attributes })`. A leaf that
 * stores fewer names them as {@link defineMediaUploads}' `fields`, and leaves
 * the rest out of the spread.
 *
 * @since 0.2.0
 */
export const mediaResourceFields = {
  mediaKind: Resource.readOnlyAttribute(MediaKind),
  altText: Resource.attribute(Schema.NullOr(Schema.String), { create: "optional" }),
  caption: Resource.attribute(Schema.NullOr(Schema.String), { create: "optional" }),
  license: Resource.attribute(Schema.NullOr(Schema.String), { create: "optional" }),
  width: Resource.readOnlyAttribute(Schema.NullOr(Schema.Int)),
  height: Resource.readOnlyAttribute(Schema.NullOr(Schema.Int)),
  durationSeconds: Resource.readOnlyAttribute(Schema.NullOr(Schema.Finite)),
  exif: Resource.readOnlyAttribute(Schema.NullOr(MediaExif)),
  capturedAt: Resource.attribute(Schema.NullOr(CapturedAt), { create: "optional" }),
  capturedOffset: Resource.attribute(Schema.NullOr(CapturedOffset), { create: "optional" }),
} as const;

// ── Errors ────────────────────────────────────────────────────────────

/**
 * A media declaration against the rules: an empty, unsorted, duplicated or
 * non-positive width list, an empty or duplicated format list, or an album
 * with no media leaves or a leaf type twice. Thrown when the family is
 * declared, never an Effect failure, like `./Edges`' `EdgeDeclarationError`.
 *
 * @since 0.2.0
 */
export class MediaDeclarationError extends Schema.TaggedError<
  MediaDeclarationError,
  { readonly brand: unique symbol }
>()("MediaDeclarationError", { message: Schema.String }) {}

/**
 * No rendition for these bytes, for this viewer: no node the viewer can
 * read references them, or their bytes are still pending, or the hash is
 * malformed. The wire's 404, never a 403, so it confirms no blob
 * (`SEC-AUTH-ENUM-001`).
 *
 * @since 0.2.0
 */
export class RenditionNotFound extends Schema.TaggedError<
  RenditionNotFound,
  { readonly brand: unique symbol }
>()("RenditionNotFound", { contentHash: Schema.String }) {}

// ── The upload pipeline ───────────────────────────────────────────────

/**
 * What an extractor reads off an upload. Every measurement is optional; an
 * extractor that can't parse the bytes returns the kind alone.
 *
 * @since 0.2.0
 */
export interface MediaMetadata {
  readonly kind: MediaKind;
  readonly width: Option.Option<number>;
  readonly height: Option.Option<number>;
  readonly durationSeconds: Option.Option<number>;
  readonly exif: Option.Option<MediaExif>;
}

/**
 * The metadata seam the application fills (an EXIF parser, `ffprobe`, a
 * media service's probe). It reads the upload and applies no policy; a
 * failure (its `E`) fails the upload before anything is written.
 *
 * @since 0.2.0
 */
export interface MetadataExtractor<E, R> {
  readonly extract: (upload: Upload) => Effect.Effect<MediaMetadata, E, R>;
}

/** Drop the `undefined` entries, so the value is a JSON object. */
const compact = (
  // oxlint-disable-next-line effect/prefer-option-over-null -- the input is an object literal whose optional fields read `undefined` when absent; dropping those keys is this function's whole job
  entries: Readonly<Record<string, Schema.Json | undefined>>,
): { readonly [key: string]: Schema.Json } =>
  Record.filter(entries, (value): value is Schema.Json => value !== undefined);

/**
 * A column {@link defineMediaUploads} records from an upload.
 *
 * @since 0.6.0
 */
export type ExtractedMediaField =
  | "mediaKind"
  | "width"
  | "height"
  | "durationSeconds"
  | "exif"
  | "capturedAt"
  | "capturedOffset";

const EXIF_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:\d{2})?$/;

/** The recorded capture time as its local time and offset, each `null` when not recorded in that form. */
const captureColumns = (exif: Option.Option<MediaExif>) => {
  const parts = Option.flatMap(exif, ({ capturedAt = "" }) =>
    Option.fromNullishOr(EXIF_TIME.exec(capturedAt)),
  );
  return {
    capturedAt: Option.getOrNull(Option.flatMapNullishOr(parts, ([, local]) => local)),
    capturedOffset: Option.getOrNull(
      Option.flatMapNullishOr(parts, ([, , offset]) => (offset === "Z" ? "+00:00" : offset)),
    ),
  };
};

/**
 * The columns a media version records for `metadata`: `exif` as a JSON
 * object (`null` when the extractor found none), without `location` unless
 * `keepLocation` is true, its capture time split into `capturedAt` and
 * `capturedOffset`, and `null` for each measurement it didn't find. With
 * `fields`, only those columns.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { mediaColumns } from "@thomasfosterau/pulpit/Media";
 *
 * const metadata = {
 *   kind: "image" as const,
 *   width: Option.some(1200),
 *   height: Option.some(800),
 *   durationSeconds: Option.none(),
 *   exif: Option.some({ cameraModel: "X100", location: { latitude: -33.86, longitude: 151.21 } }),
 * };
 * deepStrictEqual(mediaColumns(metadata, { keepLocation: false }), {
 *   mediaKind: "image",
 *   width: 1200,
 *   height: 800,
 *   durationSeconds: null,
 *   exif: { cameraModel: "X100" },
 *   capturedAt: null,
 *   capturedOffset: null,
 * });
 * ```
 *
 * @since 0.2.0
 */
export const mediaColumns = (
  metadata: MediaMetadata,
  options: {
    readonly keepLocation: boolean;
    readonly fields?: ReadonlyArray<ExtractedMediaField>;
  },
): ChainState => {
  const columns = everyColumn(metadata, options.keepLocation);
  const { fields } = options;
  return fields === undefined
    ? columns
    : Record.filter(columns, (_, name) => fields.includes(name));
};

/** Every extracted column. */
const everyColumn = (metadata: MediaMetadata, keepLocation: boolean) =>
  ({
    mediaKind: metadata.kind,
    width: Option.getOrNull(metadata.width),
    height: Option.getOrNull(metadata.height),
    durationSeconds: Option.getOrNull(metadata.durationSeconds),
    exif: Option.match(metadata.exif, {
      onNone: () => null,
      onSome: (exif) =>
        compact({
          capturedAt: exif.capturedAt,
          cameraMake: exif.cameraMake,
          cameraModel: exif.cameraModel,
          lens: exif.lens,
          orientation: exif.orientation,
          location:
            !keepLocation || exif.location === undefined
              ? undefined
              : compact({
                  latitude: exif.location.latitude,
                  longitude: exif.location.longitude,
                  altitude: exif.location.altitude,
                }),
        }),
    }),
    ...captureColumns(metadata.exif),
  }) satisfies { readonly [Field in ExtractedMediaField]: ColumnValue };

/**
 * The extracted columns, less the capture time where the writer gives one:
 * theirs then stands, with the offset they give or none.
 */
const underWriter = (extracted: ChainState, written: ChainPatch): ChainState => {
  const { capturedAt = null, capturedOffset = null } = written;
  if (capturedAt === null || !Record.has(extracted, "capturedAt")) return extracted;
  const kept = { ...extracted, capturedAt };
  return Record.has(extracted, "capturedOffset") ? { ...kept, capturedOffset } : kept;
};

/**
 * The operations {@link defineMediaUploads} produces: `./Blobs`' file
 * writes, with the upload's metadata recorded in the same version.
 *
 * @since 0.2.0
 */
export interface MediaUploadOps<FE, XE, R> {
  /**
   * Create a media node from an upload, its editorial fields (and any other
   * leaf column) in `state`. A `capturedAt` given there is kept over the
   * file's own. Fails with the extractor's `XE` before anything
   * is written, and as the file write's `create` does.
   */
  readonly create: (
    input: Parameters<FileWriteOps<FE, R>["create"]>[0],
  ) => Effect.Effect<FileWrite, Effect.Error<ReturnType<FileWriteOps<FE, R>["create"]>> | XE, R>;
  /**
   * Replace a media node's bytes, re-recording their metadata in the same
   * version; the editorial fields carry forward unless `patch` sets them.
   * The capture time is the new file's, unless `patch` gives a `capturedAt`.
   * Fails with the extractor's `XE`, and as the file write's `replace` does.
   */
  readonly replace: (
    input: ReplaceInput,
  ) => Effect.Effect<FileWrite, Effect.Error<ReturnType<FileWriteOps<FE, R>["replace"]>> | XE, R>;
}

/**
 * Bind a media leaf's upload pipeline over its file writes: extract the
 * upload's metadata, record it (stripped of its location unless the family
 * opts in), then write the version and its bytes through `files`' commit
 * ordering. Traced as `media.create` / `media.replace`.
 *
 * @since 0.2.0
 */
export const defineMediaUploads = <FE, XE, R>(definition: {
  readonly files: Pick<FileWriteOps<FE, R>, "create" | "replace">;
  readonly extractor: MetadataExtractor<XE, R>;
  /** Record EXIF location (stripped by default). */
  readonly keepLocation?: true;
  /**
   * The extracted columns the leaf stores, for one without them all: an
   * image-only leaf has no use for `durationSeconds`. Default: every one.
   *
   * @since 0.6.0
   */
  readonly fields?: ReadonlyArray<ExtractedMediaField>;
}): MediaUploadOps<FE, XE, R> => {
  const { files, extractor, fields } = definition;
  const options = {
    keepLocation: definition.keepLocation === true,
    ...(fields !== undefined && { fields }),
  };
  const columnsOf = (upload: Upload) =>
    Effect.map(extractor.extract(upload), (metadata) => mediaColumns(metadata, options));

  const create = Effect.fn("media.create")(function* (input: {
    readonly id: Option.Option<string>;
    readonly state: ChainState;
    readonly upload: Upload;
  }) {
    const columns = yield* columnsOf(input.upload);
    return yield* files.create({
      ...input,
      state: { ...input.state, ...underWriter(columns, input.state) },
    });
  });

  const replace = Effect.fn("media.replace")(function* (input: ReplaceInput) {
    const columns = yield* columnsOf(input.upload);
    return yield* files.replace({
      ...input,
      patch: { ...input.patch, ...underWriter(columns, input.patch ?? {}) },
    });
  });

  return { create, replace };
};

// ── Renditions ────────────────────────────────────────────────────────

/**
 * A family's rendition policy: the widths it renders (pixels, strictly
 * ascending) and the formats it serves (media types, in its order of
 * preference, the last being the baseline every client takes, such as
 * `image/jpeg`). `ratios` names the aspect ratios a layout can ask an image
 * to be cropped to, such as `{ square: { width: 1, height: 1 } }`: whole
 * numbers, of which only the ratio counts.
 *
 * @since 0.2.0
 */
export interface RenditionPolicy {
  readonly widths: Array.NonEmptyReadonlyArray<number>;
  readonly formats: Array.NonEmptyReadonlyArray<string>;
  readonly ratios?: Readonly<Record<string, RenditionSize>>;
}

/**
 * Check a {@link RenditionPolicy}, throwing {@link MediaDeclarationError}
 * for one against the rules.
 */
const checkPolicy = (policy: RenditionPolicy): RenditionPolicy => {
  const { widths, formats } = policy;
  // The types say non-empty; a declaration built at runtime may not be.
  if (Array.isReadonlyArrayEmpty(widths) || Array.isReadonlyArrayEmpty(formats)) {
    throw new MediaDeclarationError({ message: "a rendition policy needs a width and a format" });
  }
  if (!Array.every(widths, (width) => Number.isInteger(width) && width > 0)) {
    throw new MediaDeclarationError({ message: "rendition widths must be positive integers" });
  }
  if (!Array.every(Array.zip(widths, Array.drop(widths, 1)), ([lower, upper]) => upper > lower)) {
    throw new MediaDeclarationError({ message: "rendition widths must be strictly ascending" });
  }
  if (Array.dedupe(formats).length !== formats.length || !Array.every(formats, String.isNonEmpty)) {
    throw new MediaDeclarationError({ message: "rendition formats must be distinct media types" });
  }
  const sides = Array.flatMap(Record.values(policy.ratios ?? {}), ({ width, height }) => [
    width,
    height,
  ]);
  if (!Array.every(sides, (side) => Number.isInteger(side) && side > 0)) {
    throw new MediaDeclarationError({
      message: "rendition ratios must have positive integer sides",
    });
  }
  return policy;
};

/**
 * The width bucket a request renders at: the smallest declared width at or
 * above `requested`, capped at the largest. A requested width that isn't a
 * positive number (absent, `0`, `NaN`) takes the smallest, so the bucket
 * set is the only set of variants ever rendered.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { renditionWidth } from "@thomasfosterau/pulpit/Media";
 *
 * const widths = [320, 640, 1280] as const;
 * strictEqual(renditionWidth(widths, 500), 640);
 * strictEqual(renditionWidth(widths, 640), 640);
 * strictEqual(renditionWidth(widths, 4000), 1280);
 * strictEqual(renditionWidth(widths, Number.NaN), 320);
 * ```
 *
 * @since 0.2.0
 */
export const renditionWidth = (
  widths: Array.NonEmptyReadonlyArray<number>,
  requested: number,
): number =>
  requested > 0
    ? Option.getOrElse(
        Array.findFirst(widths, (width) => width >= requested),
        () => Array.lastNonEmpty(widths),
      )
    : Array.headNonEmpty(widths);

/** One media range of an `Accept` header: its type, subtype and weight. */
interface MediaRange {
  readonly type: string;
  readonly subtype: string;
  readonly q: number;
}

/** Parse one `Accept` media range; malformed ranges are skipped. */
const mediaRange = (range: string): Option.Option<MediaRange> => {
  const [value = "", ...parameters] = Array.map(range.split(";"), String.trim);
  const [type = "", subtype = ""] = Array.map(value.toLowerCase().split("/"), String.trim);
  if (type === "" || subtype === "") return Option.none();
  const qOfValue = qOf(parameters);
  return Number.isNaN(qOfValue) ? Option.none() : Option.some({ type, subtype, q: qOfValue });
};

/**
 * How well `range` matches `format`: 2 for an exact match, 1 for
 * `type/*`, 0 for `*\/*`, none otherwise.
 */
const specificity = (range: MediaRange, format: string): Option.Option<number> => {
  const [type = "", subtype = ""] = format.toLowerCase().split("/");
  if (range.type === "*" && range.subtype === "*") return Option.some(0);
  if (range.type !== type) return Option.none();
  if (range.subtype === "*") return Option.some(1);
  return range.subtype === subtype ? Option.some(2) : Option.none();
};

/**
 * The format a request renders in: of the family's `formats`, the one the
 * `Accept` header weights highest, each format taking the weight of its
 * most specific matching range (exact, then `type/*`, then `*\/*`), ties
 * going to the family's order. With no `Accept` header the family's first
 * (preferred) format; when the header accepts none of them, its last (the
 * baseline), rather than a 406 an `<img>` can't act on.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { renditionFormat } from "@thomasfosterau/pulpit/Media";
 *
 * const formats = ["image/avif", "image/webp", "image/jpeg"] as const;
 * strictEqual(renditionFormat(formats, "image/webp,image/*;q=0.8"), "image/webp");
 * strictEqual(renditionFormat(formats, undefined), "image/avif");
 * strictEqual(renditionFormat(formats, "text/html"), "image/jpeg");
 * ```
 *
 * @since 0.2.0
 */
export const renditionFormat = (
  formats: Array.NonEmptyReadonlyArray<string>,
  // oxlint-disable-next-line effect/prefer-option-over-null -- an HTTP header read off a request is `string | undefined`; the parameter takes it as it comes
  accept: string | undefined,
): string => {
  if (accept === undefined || String.trim(accept) === "") return Array.headNonEmpty(formats);
  const ranges = Array.getSomes(Array.map(accept.split(","), mediaRange));
  const weighted = Array.map(formats, (format) => {
    const matches = Array.getSomes(
      Array.map(ranges, (range) =>
        Option.map(specificity(range, format), (score) => ({ score, q: range.q })),
      ),
    );
    const best = Array.reduce(matches, Option.none<{ score: number; q: number }>(), (acc, match) =>
      Option.match(acc, {
        onNone: () => Option.some(match),
        onSome: (current) => (match.score > current.score ? Option.some(match) : acc),
      }),
    );
    return { format, q: Option.match(best, { onNone: () => 0, onSome: (match) => match.q }) };
  });
  const chosen = Array.reduce(
    weighted,
    Option.none<{ format: string; q: number }>(),
    (acc, entry) =>
      entry.q > 0 && Option.match(acc, { onNone: () => true, onSome: (best) => entry.q > best.q })
        ? Option.some(entry)
        : acc,
  );
  return Option.match(chosen, {
    onNone: () => Array.lastNonEmpty(formats),
    onSome: (entry) => entry.format,
  });
};

/**
 * A node that may reference a blob: its leaf type and id.
 *
 * @since 0.2.0
 */
export interface NodeRef {
  readonly type: string;
  readonly id: string;
}

/**
 * The reference index the application supplies: which nodes' versions
 * reference a content hash (a `file_versions.content_hash` index, or the
 * file-usage edges). It applies no policy; the gate re-reads each node
 * through its own leaf. Each node once, however many of its versions hold
 * the hash, in one stable order: at most `limit` of those after `after`.
 *
 * @since 0.2.0
 */
export interface MediaReferences<E, R> {
  readonly referencing: (
    contentHash: ContentHash,
    page: { readonly after: Option.Option<NodeRef>; readonly limit: number },
  ) => Effect.Effect<ReadonlyArray<NodeRef>, E, R>;
}

/**
 * The bytes a readable media resource points at: its `contentHash`, and
 * whether its bytes are still pending (`./Blobs`' `bytesPending`).
 *
 * @since 0.2.0
 */
export interface MediaFile {
  readonly contentHash: string;
  readonly bytesPending: boolean;
  /**
   * The original's displayed width, as {@link mediaResourceFields} carries
   * it. Given, every wider bucket is served as the first that already fits
   * the whole original, so a small image is rendered once and not once per
   * bucket.
   */
  readonly width?: (typeof mediaResourceFields)["width"]["Type"];
}

/**
 * One media leaf the rendition gate reads through: its gated batch read
 * and how to find the file a resource it returns points at.
 *
 * @since 0.2.0
 */
export interface MediaLeaf<Resource, E, R> {
  readonly ops: Pick<SubtypeOps<Resource, E, R>, "type" | "getMany">;
  readonly fileOf: (resource: Resource) => Option.Option<MediaFile>;
}

/**
 * An image's width and height, in pixels.
 *
 * @since 0.5.0
 */
export interface RenditionSize {
  readonly width: number;
  readonly height: number;
}

/**
 * What a transform rendered, and its real size: none when the transform
 * can't tell (it answers with a URL).
 *
 * @since 0.5.0
 */
export interface Rendered<A> {
  readonly rendition: A;
  readonly size: Option.Option<RenditionSize>;
}

/**
 * The transform seam the application fills: render the original's bytes no
 * wider than `width` in `format`, returning whatever its transport serves (a
 * URL, a response, bytes) and its size. It applies no policy; it is called only once the gate
 * has passed.
 *
 * Given `edits`, it applies them to the upright original first; given a
 * `ratio`, it then crops to that aspect ratio. One that can't must fail
 * rather than serve the image without them.
 *
 * @since 0.2.0
 */
export interface RenditionTransform<A, E, R> {
  readonly render: (request: {
    readonly contentHash: ContentHash;
    readonly width: number;
    readonly format: string;
    readonly ratio?: RenditionSize;
    /** As the use stores them: decode them with the schema they were written with. */
    readonly edits?: Schema.JsonObject;
  }) => Effect.Effect<Rendered<A>, E, R>;
}

/**
 * One place an image is used: the node that uses it (a page, an album), which
 * of that node's images it is when it has several (`slot`), and the media
 * node the image is.
 *
 * @since 0.6.0
 */
export interface ImageUse extends NodeRef {
  readonly slot?: string;
  readonly image: NodeRef;
}

/**
 * Where one type of node keeps the edits it makes to the images it uses: a
 * column of its own, or an album's `dataOf`. The edits belong to the use, so
 * the same image elsewhere is unchanged.
 *
 * `editsOf` reads the using node through its own gate and fails
 * `NodeNotFound` when the viewer can't read it, or when it doesn't use
 * `use.image`. None is a use with no edits.
 *
 * @since 0.6.0
 */
export interface MediaUses<E, R> {
  readonly type: string;
  readonly editsOf: (
    use: ImageUse,
  ) => Effect.Effect<Option.Option<Schema.JsonObject>, NodeNotFound | E, R>;
}

/**
 * Where a reader found an image: the node whose resource named its hash.
 *
 * @since 0.5.0
 */
export interface FoundOn {
  /**
   * Checked before the reference index, so a node the reader can see always
   * opens its own bytes. It only ever opens the gate, never closes it.
   */
  readonly node?: NodeRef;
}

/**
 * A rendition request: the bytes' hash, the width asked for, the request's
 * `Accept` header, and the node the image was found on. Name the node in the
 * image's URL: without it, bytes that more than 10,000 unreadable nodes also
 * reference may answer not-found.
 *
 * @since 0.2.0
 */
export interface RenditionRequest extends FoundOn {
  readonly contentHash: string;
  readonly width: number;
  /** The request's `Accept` header; omitted, no header. */
  readonly accept?: string;
  /** The name of one of the policy's ratios, to crop to; one it doesn't declare is not found. */
  readonly ratio?: string;
  /**
   * Where the image is used, to serve it with that use's edits. The gate is
   * then `use.image` alone, and `node` isn't read. The edits are always read
   * from the use, never taken from a request, so a client can't have
   * arbitrary ones rendered.
   *
   * The same request answers differently once the edits change, so put
   * something that changes with them in the image's URL.
   */
  readonly use?: ImageUse;
}

/**
 * The operations {@link defineRenditions} produces: `E` and `R` are the
 * gate's, from the reference index and the leaves' reads; `TE` and `TR` are
 * the transform's, which only `serve` runs.
 *
 * @since 0.2.0
 */
export interface RenditionOps<A, E, R, TE = E, TR = R> {
  /**
   * Whether some node the viewer can read references these bytes, with
   * them confirmed (not `bytesPending`): the gate alone, for a route that
   * serves the original. Never fails but with the stores' `E`.
   */
  readonly readable: (contentHash: string, found?: FoundOn) => Effect.Effect<boolean, E, R>;
  /**
   * The rendition at the request's width bucket and negotiated format,
   * through the transform, once the gate has passed; {@link RenditionNotFound}
   * otherwise (`SEC-AUTH-ENUM-001`). `size` is the rendition's own, which is
   * smaller than the bucket for an original narrower than it.
   */
  readonly serve: (
    request: RenditionRequest,
  ) => Effect.Effect<Rendered<A> & { readonly format: string }, RenditionNotFound | E | TE, R | TR>;
}

const isContentHash = Schema.is(ContentHash);

/** Check that no two of `types` are the same, throwing {@link MediaDeclarationError} for `what`. */
const checkDistinct = (types: ReadonlyArray<string>, what: string): void => {
  if (Array.dedupe(types).length !== types.length) {
    throw new MediaDeclarationError({ message: `${what} twice` });
  }
};

const isNodeNotFound = Schema.is(NodeNotFound);

/** The most index pages one request reads: the bound on its work. */
const MAX_REFERENCE_PAGES = 10;

/**
 * Bind a media family's renditions: the bucket and format policy (checked
 * when declared, {@link MediaDeclarationError}), the gate over the
 * reference index and each media leaf's own read, and the application's
 * transform. A ref to a leaf type not in `leaves` never opens the gate, and a
 * use of a type not in `uses` is not found.
 *
 * Edits don't hide anything: a reader of the image can ask for it without
 * them, so what a crop leaves out is not secret.
 *
 * A rendition served to a signed-in viewer may be one an anonymous reader
 * can't have: put it in a shared cache only when the anonymous gate passes
 * too (as `CACHE-AUTH-005` puts it for resources).
 *
 * @since 0.2.0
 */
export const defineRenditions = <Resource, A, E, R, TE = E, TR = R>(definition: {
  readonly policy: RenditionPolicy;
  readonly references: MediaReferences<E, R>;
  readonly leaves: ReadonlyArray<MediaLeaf<Resource, E, R>>;
  readonly transform: RenditionTransform<A, TE, TR>;
  readonly uses?: ReadonlyArray<MediaUses<E, R>>;
}): RenditionOps<A, E, R, TE, TR> => {
  const policy = checkPolicy(definition.policy);
  const { references, leaves, transform, uses = [] } = definition;
  checkDistinct(
    Array.map(uses, (source) => source.type),
    "renditions declare a use",
  );

  /** The file a node of `refs` the viewer can read points these bytes at, confirmed. */
  const opens = Effect.fnUntraced(function* (
    contentHash: ContentHash,
    refs: ReadonlyArray<NodeRef>,
  ) {
    const checks = Array.map(leaves, (leaf) => {
      const ids = Array.dedupe(
        Array.map(
          Array.filter(refs, (ref) => ref.type === leaf.ops.type),
          (ref) => ref.id,
        ),
      );
      return Array.isReadonlyArrayNonEmpty(ids)
        ? Effect.map(leaf.ops.getMany(ids), (found) =>
            Array.findFirst(
              Array.getSomes(Array.map(Array.fromIterable(HashMap.values(found)), leaf.fileOf)),
              (file) => file.contentHash === contentHash && !file.bytesPending,
            ),
          )
        : Effect.succeedNone;
    });
    return Option.firstSomeOf(yield* Effect.all(checks, { concurrency: "unbounded" }));
  });

  /** {@link opens} over the index's next `pages` pages after `after`. */
  const anyOpens = (
    contentHash: ContentHash,
    after: Option.Option<NodeRef>,
    pages: number,
  ): Effect.Effect<Option.Option<MediaFile>, E, R> =>
    Effect.gen(function* () {
      const refs = yield* references.referencing(contentHash, { after, limit: MAX_PAGE_LIMIT });
      const file = yield* opens(contentHash, refs);
      if (Option.isSome(file) || pages === 1 || refs.length < MAX_PAGE_LIMIT) return file;
      return yield* anyOpens(contentHash, Array.last(refs), pages - 1);
    });

  /** The gate: the readable file with these bytes, or none. */
  const gate = Effect.fnUntraced(function* (contentHash: ContentHash, found: FoundOn) {
    const named = found.node === undefined ? [] : [found.node];
    const file = yield* opens(contentHash, named);

    return Option.isSome(file)
      ? file
      : yield* anyOpens(contentHash, Option.none(), MAX_REFERENCE_PAGES);
  });

  const readable = Effect.fn("renditions.readable")(function* (
    contentHash: string,
    found?: FoundOn,
  ) {
    return isContentHash(contentHash) && Option.isSome(yield* gate(contentHash, found ?? {}));
  });

  /** The use's edits, once its image has opened the gate; outer none when either isn't found. */
  const usedAs = Effect.fnUntraced(function* (contentHash: ContentHash, use: ImageUse) {
    const file = yield* opens(contentHash, [use.image]);
    const source = Array.findFirst(uses, ({ type }) => type === use.type);
    if (Option.isNone(file) || Option.isNone(source)) return Option.none();
    const edits = yield* source.value.editsOf(use).pipe(
      Effect.asSome,
      Effect.catchIf(isNodeNotFound, () => Effect.succeedNone),
    );

    return Option.map(edits, (found) => ({ file: file.value, edits: found }));
  });

  const serve = Effect.fn("renditions.serve")(function* (request: RenditionRequest) {
    const { contentHash, use } = request;
    const missing = new RenditionNotFound({ contentHash });
    if (!isContentHash(contentHash)) return yield* missing;
    const ratio = Option.flatMap(Option.fromUndefinedOr(request.ratio), (name) =>
      Record.get(policy.ratios ?? {}, name),
    );
    if (request.ratio !== undefined && Option.isNone(ratio)) return yield* missing;
    const found =
      use === undefined
        ? Option.map(yield* gate(contentHash, request), (file) => ({ file, edits: Option.none() }))
        : yield* usedAs(contentHash, use);
    if (Option.isNone(found)) return yield* missing;
    const { file, edits } = found.value;
    // A turned image can be wider than its original, so only an unedited one is capped by it.
    const original = Option.filter(
      Option.fromNullishOr(file.width),
      (width) => width > 0 && Option.isNone(edits),
    );
    const width = Math.min(
      renditionWidth(policy.widths, request.width),
      Option.match(original, {
        onNone: () => Infinity,
        onSome: (value) => renditionWidth(policy.widths, value),
      }),
    );
    const format = renditionFormat(policy.formats, request.accept);
    const rendered = yield* transform.render({
      contentHash,
      width,
      format,
      ...(Option.isSome(ratio) && { ratio: ratio.value }),
      ...(Option.isSome(edits) && { edits: edits.value }),
    });

    return { ...rendered, format };
  });

  return { readable, serve };
};

// ── The rendition cache ───────────────────────────────────────────────

/**
 * A rendition as bytes and their media type, which is what can be cached.
 *
 * @since 0.5.0
 */
export interface RenditionImage {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}

/**
 * What {@link cachedRenditions} wraps, and where it keeps the results.
 *
 * @since 0.5.0
 */
export interface RenditionCacheDefinition<A extends RenditionImage, E, R, EB, RB> {
  /** The transform to run on a miss. Its bytes must be in the format asked for. */
  readonly transform: RenditionTransform<A, E, R>;
  /** The store the originals are in, and the one purge is given: purge deletes both together. */
  readonly blobs: ListableBlobStore<EB, RB>;
  /**
   * Names what the transform does, such as `"q80"`. Change it with the
   * quality, the backend or the steps, and every rendition is made anew. It
   * is part of a key: letters, digits, `.`, `_` and `-` only.
   */
  readonly version: string;
  /** The size of a cached image, read from its bytes. */
  readonly sizeOf: (image: RenditionImage) => Option.Option<RenditionSize>;
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.JsonObject));
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/**
 * A `RenditionTransform` that keeps what it renders in the byte store, so
 * the original is decoded once per width, format, ratio and edits. It sits behind
 * {@link defineRenditions}' gate, which still runs on every request.
 *
 * A purge given the same store deletes a hash's renditions with it. A store
 * failure never fails the request: the rendition is made again. Throws
 * {@link MediaDeclarationError} for a `version` that can't be part of a key.
 * Renditions of edits since changed stay until the hash is purged, so undoing
 * a change finds them again.
 *
 * @since 0.5.0
 */
export const cachedRenditions = <A extends RenditionImage, E, R, EB, RB>(
  definition: RenditionCacheDefinition<A, E, R, EB, RB>,
): RenditionTransform<RenditionImage, E, R | RB> => {
  const { transform, blobs, version, sizeOf } = definition;
  if (!/^[\w.-]+$/.test(version)) {
    throw new MediaDeclarationError({ message: `rendition cache version "${version}"` });
  }

  /** Run a step against the store, answering `otherwise` when the store fails. */
  const orElse = <B>(step: Effect.Effect<B, EB, RB>, otherwise: B) =>
    step.pipe(
      Effect.catch((error) =>
        Effect.as(Effect.logWarning("rendition cache: the byte store failed", error), otherwise),
      ),
    );

  /** Keep a rendition, unless its original was erased while it was being made. */
  const keep = Effect.fnUntraced(function* (
    contentHash: ContentHash,
    key: string,
    { bytes, mediaType }: RenditionImage,
  ) {
    yield* orElse(blobs.put(key, bytes, { byteSize: bytes.byteLength, mediaType }), undefined);
    const original = yield* orElse(blobs.head(blobKey(contentHash)), Option.none());
    if (Option.isNone(original)) yield* orElse(blobs.delete(key), undefined);
  });

  const render = Effect.fn("renditions.cached")(function* (
    request: Parameters<RenditionTransform<A, E, R>["render"]>[0],
  ) {
    const { contentHash, width, format, ratio, edits } = request;
    const variant = Array.join(
      [
        globalThis.String(width),
        ...(ratio === undefined ? [] : [`${ratio.width}x${ratio.height}`]),
        ...(edits === undefined
          ? []
          : [yield* sha256Hex(utf8(yield* Effect.orDie(encodeJson(edits))))]),
      ],
      "-",
    );
    const name = `${version}/${variant}.${format.replaceAll(/[^\w.-]/g, "-")}`;
    const key = `${renditionPrefix(contentHash)}${name}`;
    const cached = yield* orElse(blobs.get(key), Option.none());
    if (Option.isSome(cached)) {
      const rendition: RenditionImage = { bytes: cached.value, mediaType: format };
      return { rendition, size: sizeOf(rendition) };
    }
    const rendered: Rendered<RenditionImage> = yield* transform.render(request);
    yield* keep(contentHash, key, rendered.rendition);

    return rendered;
  });

  return { render };
};

// ── Albums ────────────────────────────────────────────────────────────

/**
 * One album member as a read returns it: the media leaf it belongs to and
 * its resource.
 *
 * @since 0.2.0
 */
export interface MediaItem<Resource> {
  readonly type: string;
  readonly resource: Resource;
}

/**
 * One album family: `./Collections`' declaration, its members drawn from
 * the declared media leaves (each read through its own gate) rather than
 * one member leaf.
 *
 * @since 0.2.0
 */
export interface AlbumDefinition<Parent, Item, E, R> extends Omit<
  CollectionDefinition<Parent, MediaItem<Item>, E, R>,
  "members"
> {
  readonly media: Array.NonEmptyReadonlyArray<Pick<SubtypeOps<Item, E, R>, "type" | "getMany">>;
}

/**
 * Bind an album: an ordered collection whose members are media items
 * (`./Collections`' `defineCollection`, with its gates and order model).
 * A member is looked up in each declared media leaf in turn, through that
 * leaf's own `getMany`, so a node of any other leaf is a member the album
 * can't find (`append` fails `NodeNotFound`, confirming nothing) and a
 * member the viewer can't read is omitted from `list`. Throws
 * {@link MediaDeclarationError} for an album declaring a leaf type twice.
 *
 * @since 0.2.0
 */
export const defineAlbum = <Parent, Item, E, R>(
  definition: AlbumDefinition<Parent, Item, E, R>,
): CollectionOps<MediaItem<Item>, E, R> => {
  const { media, ...collection } = definition;
  const types = Array.map(media, (leaf) => leaf.type);
  checkDistinct(types, `album ${definition.type} declares a leaf`);
  const getMany = (ids: ReadonlyArray<string>) =>
    Effect.map(
      Effect.all(
        Array.map(media, (leaf) =>
          Effect.map(leaf.getMany(ids), (found) =>
            HashMap.map(found, (resource): MediaItem<Item> => ({ type: leaf.type, resource })),
          ),
        ),
        { concurrency: "unbounded" },
      ),
      // The first leaf that finds an id wins; ids are node ids, so at most one does.
      (maps) =>
        Array.reduce(maps, HashMap.empty<string, MediaItem<Item>>(), (acc, map) =>
          HashMap.union(map, acc),
        ),
    );
  return defineCollection({ ...collection, members: { getMany } });
};
