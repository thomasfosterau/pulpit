/**
 * The media library.
 *
 * - The media fields: editorial fields writable and clearable, extracted
 *   fields read-only, EXIF decoding.
 * - The upload pipeline: the extractor's metadata recorded in the version
 *   the bytes are written with, EXIF location stripped by default and kept
 *   under `keepLocation`, a replace re-recording it with the editorial
 *   fields carried forward, an extractor failure writing nothing.
 * - Renditions: width buckets (round up, cap, the smallest for a
 *   non-positive request), format negotiation, the declaration checks, and
 *   the gate (`SEC-AUTH-ENUM-001`): not-found for a private node, a
 *   tombstoned node, an unreferenced blob, a blob only a hidden node
 *   references, pending bytes, a ref to an undeclared leaf and a malformed
 *   hash.
 * - Albums: media members from every declared leaf, a non-media node
 *   refused as `NodeNotFound`, a hidden item omitted, a leaf declared twice
 *   thrown.
 *
 * @module tests/media
 */

import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { blobKey, defineFileWrites, eraseBytes, sha256Hex, type Upload } from "../src/Blobs.ts";
import {
  cachedRenditions,
  defineAlbum,
  defineMediaUploads,
  defineRenditions,
  MediaDeclarationError,
  MediaExif,
  CapturedAt,
  CapturedOffset,
  mediaColumns,
  mediaResourceFields,
  renditionFormat,
  renditionWidth,
  type ExtractedMediaField,
  type FoundOn,
  type MediaMetadata,
  type RenditionPolicy,
} from "../src/Media.ts";
import { always, and, gte, lt, type ListFilter } from "../src/Filter.ts";
import { ownedAccess } from "../src/Access.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import { NodeNotFound } from "../src/VersionChain.ts";
import type { Viewer } from "../src/Viewer.ts";
import {
  makeInMemoryBlobStore,
  makeInMemoryVersionChain,
  makeInMemoryCollectionStore,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryMediaReferences,
} from "../src/testing.ts";
import { decodes, gardeneriaPolicy, member, moderator, NOW, otherMember } from "./fixtures.ts";

const tagOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);

    return Exit.isFailure(exit)
      ? Option.map(Exit.findErrorOption(exit), (value) => value._tag)
      : Option.none();
  });
const bytesOf = (text: string) => new TextEncoder().encode(text);
const upload = (text: string): Upload => ({
  bytes: bytesOf(text),
  mediaType: "image/jpeg",
  filename: "photo.jpg",
});

const SYDNEY = { latitude: -33.8688, longitude: 151.2093, altitude: 58 };
const photo: MediaMetadata = {
  kind: "image",
  width: Option.some(4000),
  height: Option.some(3000),
  durationSeconds: Option.none(),
  exif: Option.some({ cameraModel: "X100V", orientation: 1, location: SYDNEY }),
};

const MEDIA_COLUMNS = [
  "visibility",
  "contentHash",
  "byteSize",
  "mediaType",
  "filename",
  "bytesPending",
  "mediaKind",
  "altText",
  "caption",
  "license",
  "width",
  "height",
  "durationSeconds",
  "exif",
  "capturedAt",
  "capturedOffset",
] as const;

/** One owned media leaf per type, sharing a switchable viewer. */
const setup = () => {
  let viewer: Viewer = Option.some(member);
  const viewerOf = Effect.sync(() => viewer);
  const leaf = (type: string, columns: ReadonlyArray<string> = MEDIA_COLUMNS) => {
    const chain = makeInMemoryVersionChain(type);
    const ops = defineSubtype({
      type,
      access: ownedAccess(),
      chain,
      leaves: makeInMemoryLeafStore(chain, { columns, now: NOW }),
      viewer: viewerOf,
      policy: gardeneriaPolicy,
      followers: makeInMemoryFollowers([]),
      toResource: (row: LeafRow) => row,
    });
    return { chain, ops };
  };
  const as = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = who;
      return effect;
    });
  return { leaf, as };
};

const anonymous: Viewer = Option.none();
const owner: Viewer = Option.some(member);
const stranger: Viewer = Option.some(otherMember);
const rung: Viewer = Option.some(moderator);

// ── The fields ────────────────────────────────────────────────────────

describe("mediaResourceFields", () => {
  it("names the editorial and extracted fields", () => {
    expect(Record.keys(mediaResourceFields)).toEqual([
      "mediaKind",
      "altText",
      "caption",
      "license",
      "width",
      "height",
      "durationSeconds",
      "exif",
      "capturedAt",
      "capturedOffset",
    ]);
  });

  it.each([
    {
      label: "a full EXIF subset",
      value: { cameraMake: "Fujifilm", orientation: 6, location: SYDNEY },
      ok: true,
    },
    { label: "no EXIF fields", value: {}, ok: true },
    { label: "a location without longitude", value: { location: { latitude: 1 } }, ok: false },
    { label: "a fractional orientation", value: { orientation: 1.5 }, ok: false },
  ])("MediaExif decodes $label: $ok", ({ value, ok }) => {
    expect(decodes(MediaExif, value)).toBe(ok);
  });

  it("the editorial fields are nullable strings", () => {
    const altText = Schema.toType(mediaResourceFields.altText);
    expect(decodes(altText, "a fern")).toBe(true);
    expect(decodes(altText, null)).toBe(true);
    expect(decodes(altText, 3)).toBe(false);
  });
});

describe("mediaColumns", () => {
  it("strips the location unless keepLocation is true", () => {
    expect(mediaColumns(photo, { keepLocation: false })).toEqual({
      mediaKind: "image",
      width: 4000,
      height: 3000,
      durationSeconds: null,
      exif: { cameraModel: "X100V", orientation: 1 },
      capturedAt: null,
      capturedOffset: null,
    });
    expect(mediaColumns(photo, { keepLocation: true })["exif"]).toEqual({
      cameraModel: "X100V",
      orientation: 1,
      location: SYDNEY,
    });
  });

  it("records null for what the extractor didn't find", () => {
    expect(
      mediaColumns(
        {
          kind: "audio",
          width: Option.none(),
          height: Option.none(),
          durationSeconds: Option.some(184.5),
          exif: Option.none(),
        },
        { keepLocation: false },
      ),
    ).toEqual({
      mediaKind: "audio",
      width: null,
      height: null,
      durationSeconds: 184.5,
      exif: null,
      capturedAt: null,
      capturedOffset: null,
    });
  });

  it("omits an absent altitude rather than recording undefined", () => {
    const columns = mediaColumns(
      { ...photo, exif: Option.some({ location: { latitude: 1, longitude: 2 } }) },
      { keepLocation: true },
    );
    expect(columns["exif"]).toEqual({ location: { latitude: 1, longitude: 2 } });
  });
});

describe("the capture time's columns", () => {
  it.each([
    { recorded: "2026-05-01T14:30:00", at: "2026-05-01T14:30:00", offset: null },
    { recorded: "2026-05-01T14:30:00.25+10:00", at: "2026-05-01T14:30:00.25", offset: "+10:00" },
    { recorded: "2026-05-01T14:30:00Z", at: "2026-05-01T14:30:00", offset: "+00:00" },
    { recorded: "2026:05:01 14:30:00", at: null, offset: null },
  ])("$recorded → $at, $offset", ({ recorded, at, offset }) => {
    const exif = Option.some({ capturedAt: recorded });
    const columns = mediaColumns({ ...photo, exif }, { keepLocation: false });
    expect(columns).toMatchObject({
      capturedAt: at,
      capturedOffset: offset,
      exif: { capturedAt: recorded },
    });
    expect(decodes(Schema.NullOr(CapturedAt), at)).toBe(true);
    expect(decodes(Schema.NullOr(CapturedOffset), offset)).toBe(true);
  });

  it("a writer's correction is a local time, its offset apart", () => {
    expect(decodes(CapturedAt, "2026-05-01T14:30:00+10:00")).toBe(false);
    expect(decodes(CapturedAt, "2026-05-01")).toBe(false);
  });
});

// ── The upload pipeline ───────────────────────────────────────────────

const uploads = (options: { readonly keepLocation?: true } = {}) => {
  const { leaf, as } = setup();
  const images = leaf("images");
  const blobs = makeInMemoryBlobStore();
  const files = defineFileWrites({ leaf: images.ops, blobs, transact: (effect) => effect });
  const extracted: Array<string> = [];
  const declaration = {
    files,
    extractor: {
      extract: (file: Upload) =>
        Effect.sync(() => {
          extracted.push(file.filename);
          return photo;
        }),
    },
  };
  const media = defineMediaUploads(
    options.keepLocation === true ? { ...declaration, keepLocation: true } : declaration,
  );
  return { images, media, blobs, extracted, as };
};

/** Uploads whose EXIF capture time is the file's name. */
const takenAt = (fields?: ReadonlyArray<ExtractedMediaField>) => {
  const { leaf } = setup();
  const images = leaf("images");
  const media = defineMediaUploads({
    files: defineFileWrites({
      leaf: images.ops,
      blobs: makeInMemoryBlobStore(),
      transact: (effect) => effect,
    }),
    extractor: {
      extract: ({ filename }) =>
        Effect.succeed({ ...photo, exif: Option.some({ capturedAt: filename }) }),
    },
    ...(fields !== undefined && { fields }),
  });
  return { images, media };
};

describe("defineMediaUploads", () => {
  it.effect("records the metadata in the version the bytes land with, location stripped", () =>
    Effect.gen(function* () {
      const { images, media, extracted } = uploads();
      const written = yield* media.create({
        id: Option.none(),
        state: { visibility: "public", altText: "Harbour at dusk" },
        upload: upload("jpeg"),
      });
      expect(written.bytesPending).toBe(false);
      expect(extracted).toEqual(["photo.jpg"]);
      const head = yield* images.ops.get(written.id);
      expect(head).toMatchObject({
        altText: "Harbour at dusk",
        mediaKind: "image",
        width: 4000,
        height: 3000,
        bytesPending: false,
        exif: { cameraModel: "X100V", orientation: 1 },
      });
    }),
  );

  it.effect("records the location under keepLocation", () =>
    Effect.gen(function* () {
      const { images, media } = uploads({ keepLocation: true });
      const written = yield* media.create({
        id: Option.none(),
        state: { visibility: "public" },
        upload: upload("jpeg"),
      });
      const head = yield* images.ops.get(written.id);
      expect(head["exif"]).toEqual({ cameraModel: "X100V", orientation: 1, location: SYDNEY });
    }),
  );

  it.effect("a replace re-records the metadata and carries the editorial fields forward", () =>
    Effect.gen(function* () {
      const { images, media } = uploads();
      const created = yield* media.create({
        id: Option.none(),
        state: { visibility: "public", caption: "First" },
        upload: upload("one"),
      });
      const replaced = yield* media.replace({
        id: created.id,
        upload: upload("two"),
        patch: { license: "CC-BY-4.0" },
      });
      const head = yield* images.ops.get(created.id);
      expect(head).toMatchObject({
        caption: "First",
        license: "CC-BY-4.0",
        contentHash: replaced.contentHash,
        mediaKind: "image",
      });
      expect(replaced.contentHash).toBe(yield* sha256Hex(bytesOf("two")));
    }),
  );

  it.effect("lists photos in capture order and by date, those without a time last", () =>
    Effect.gen(function* () {
      const { images, media } = takenAt();
      const add = (name: string) =>
        media.create({
          id: Option.none(),
          state: { visibility: "public", caption: name },
          upload: { ...upload(name), filename: name },
        });
      yield* Effect.forEach(
        ["2026-06-01T00:00:00", "unknown", "2026-05-31T23:59:59.5-08:00", "2026-05-31T23:59:59"],
        add,
        { concurrency: 1 },
      );
      const list = (where: ListFilter = always) =>
        Effect.map(
          images.ops.list({
            limit: 10,
            offset: 0,
            orderBy: [{ column: "capturedAt", direction: "asc" }],
            includeDeleted: false,
            where,
          }),
          ({ rows }) => rows.map((row) => row["caption"]),
        );
      expect(yield* list()).toEqual([
        "2026-05-31T23:59:59",
        "2026-05-31T23:59:59.5-08:00",
        "2026-06-01T00:00:00",
        "unknown",
      ]);
      expect(
        yield* list(and(gte("capturedAt", "2026-05-01"), lt("capturedAt", "2026-06-01"))),
      ).toEqual(["2026-05-31T23:59:59", "2026-05-31T23:59:59.5-08:00"]);
    }),
  );

  it.effect("a capture time the writer gives stands over the file's, offset and all", () =>
    Effect.gen(function* () {
      const { images, media } = takenAt();
      const scan = { ...upload("scan"), filename: "2026-05-01T14:30:00+10:00" };
      const { id } = yield* media.create({
        id: Option.none(),
        state: { visibility: "public", capturedAt: "1974-08-09T12:00:00" },
        upload: scan,
      });
      expect(yield* images.ops.get(id)).toMatchObject({
        capturedAt: "1974-08-09T12:00:00",
        capturedOffset: null,
        exif: { capturedAt: "2026-05-01T14:30:00+10:00" },
      });
      // New bytes are a new photo: its own time is recorded unless the patch gives one.
      yield* media.replace({ id, upload: scan });
      expect(yield* images.ops.get(id)).toMatchObject({
        capturedAt: "2026-05-01T14:30:00",
        capturedOffset: "+10:00",
      });
    }),
  );

  it.effect("records only the fields the leaf stores", () =>
    Effect.gen(function* () {
      const { images, media } = takenAt(["width", "height"]);
      yield* media.create({
        id: Option.none(),
        state: { visibility: "public", capturedAt: "1974-08-09T12:00:00" },
        upload: upload("one"),
      });
      const state = images.chain.rows()[0]?.state ?? {};
      expect(state).toMatchObject({ width: 4000, height: 3000 });
      expect(Record.keys(state)).not.toContain("mediaKind");
      expect(Record.keys(state)).not.toContain("durationSeconds");
      expect(Record.keys(state)).not.toContain("capturedOffset");
    }),
  );

  it.effect("an extractor failure writes nothing", () =>
    Effect.gen(function* () {
      const { leaf } = setup();
      const images = leaf("images");
      const media = defineMediaUploads({
        files: defineFileWrites({
          leaf: images.ops,
          blobs: makeInMemoryBlobStore(),
          transact: (effect) => effect,
        }),
        extractor: { extract: () => Effect.fail({ _tag: "Unparseable" as const }) },
      });
      expect(
        yield* tagOf(media.create({ id: Option.none(), state: {}, upload: upload("x") })),
      ).toEqual(Option.some("Unparseable"));
      expect(images.chain.rows()).toEqual([]);
    }),
  );
});

// ── Renditions ────────────────────────────────────────────────────────

describe("renditionWidth", () => {
  const widths = [320, 640, 1280] as const;
  it.each([
    { requested: 1, bucket: 320 },
    { requested: 320, bucket: 320 },
    { requested: 321, bucket: 640 },
    { requested: 1280, bucket: 1280 },
    { requested: 5000, bucket: 1280 },
    { requested: 0, bucket: 320 },
    { requested: -40, bucket: 320 },
    { requested: Number.NaN, bucket: 320 },
    { requested: Number.POSITIVE_INFINITY, bucket: 1280 },
  ])("$requested → $bucket", ({ requested, bucket }) => {
    expect(renditionWidth(widths, requested)).toBe(bucket);
  });
});

describe("renditionFormat", () => {
  const formats = ["image/avif", "image/webp", "image/jpeg"] as const;
  it.each([
    { accept: undefined, format: "image/avif" },
    { accept: "  ", format: "image/avif" },
    { accept: "image/avif,image/webp,*/*", format: "image/avif" },
    { accept: "image/webp,image/*;q=0.8", format: "image/webp" },
    { accept: "image/avif;q=0.5,image/webp;q=0.9", format: "image/webp" },
    { accept: "image/*", format: "image/avif" },
    { accept: "*/*", format: "image/avif" },
    { accept: "image/avif;q=0,image/*", format: "image/webp" },
    { accept: "text/html", format: "image/jpeg" },
    { accept: "IMAGE/WEBP", format: "image/webp" },
    { accept: "image/webp;q=2,image/jpeg", format: "image/jpeg" },
    { accept: "garbage,;q=1", format: "image/jpeg" },
  ])("$accept → $format", ({ accept, format }) => {
    expect(renditionFormat(formats, accept)).toBe(format);
  });
});

const renditions = () => {
  const { leaf, as } = setup();
  const images = leaf("images");
  const blobs = makeInMemoryBlobStore();
  const files = defineFileWrites({ leaf: images.ops, blobs, transact: (effect) => effect });
  const references = makeInMemoryMediaReferences();
  const rendered: Array<string> = [];
  const ops = defineRenditions({
    policy: { widths: [320, 640, 1280], formats: ["image/webp", "image/jpeg"] },
    references,
    leaves: [
      {
        ops: images.ops,
        fileOf: (row: LeafRow) => {
          const { contentHash, bytesPending } = row;
          return Predicate.isString(contentHash)
            ? Option.some({ contentHash, bytesPending: bytesPending !== false })
            : Option.none();
        },
      },
    ],
    transform: {
      render: ({ contentHash, width, format }) =>
        Effect.sync(() => {
          const key = `${contentHash.slice(0, 8)}@${width}.${format}`;
          rendered.push(key);
          return { rendition: key, size: Option.none() };
        }),
    },
  });
  /** An image node at `visibility`, its bytes referenced; its id and hash. */
  const image = (text: string, visibility: string) =>
    Effect.gen(function* () {
      const written = yield* as(
        owner,
        files.create({ id: Option.none(), state: { visibility }, upload: upload(text) }),
      );

      references.add(written.contentHash, { type: "images", id: written.id });
      return written;
    });
  const serve = (who: Viewer, contentHash: string) =>
    as(who, ops.serve({ contentHash, width: 500, accept: "image/webp,*/*" }));
  return { images, blobs, files, references, rendered, ops, image, serve, as };
};
/**
 * A width list emptied at runtime, as a declaration built from data can be:
 * typed non-empty, empty by the time the check reads it.
 */
const emptiedWidths = (): RenditionPolicy => {
  const widths: [number, ...Array<number>] = [320];
  widths.pop();
  return { widths, formats: ["image/jpeg"] };
};

/** One image, used by an open page and a hidden one, each with a crop of its own. */
const usedImages = (original: number) => {
  const contentHash = "b".repeat(64);
  const image = { type: "images", id: "i-1" };
  const rendered: Array<unknown> = [];
  const ops = defineRenditions({
    policy: {
      widths: [320, 640],
      formats: ["image/jpeg"],
      ratios: { wide: { width: 16, height: 9 } },
    },
    references: makeInMemoryMediaReferences(),
    leaves: [
      {
        ops: {
          type: "images",
          getMany: (ids) =>
            Effect.succeed(
              ids.includes(image.id) ? HashMap.make([image.id, contentHash]) : HashMap.empty(),
            ),
        },
        fileOf: (hash) => Option.some({ contentHash: hash, bytesPending: false, width: original }),
      },
    ],
    uses: [
      {
        type: "pages",
        editsOf: ({ id, slot }) =>
          id === "open"
            ? Effect.succeed(slot === "hero" ? Option.some({ rotate: 90 }) : Option.none())
            : Effect.fail(new NodeNotFound({ type: "pages", id })),
      },
    ],
    transform: {
      render: ({ contentHash: _hash, format: _format, ...rest }) =>
        Effect.sync(() => {
          rendered.push(rest);
          return { rendition: "", size: Option.none() };
        }),
    },
  });
  return { ops, contentHash, image, rendered };
};

describe("an image's uses", () => {
  it.effect("renders a use's own edits and ratio, uncapped by the original's width", () =>
    Effect.gen(function* () {
      const { ops, contentHash, image, rendered } = usedImages(300);
      const page = { type: "pages", id: "open", image };
      const at = { contentHash, width: 640 };
      yield* ops.serve({ ...at, use: { ...page, slot: "hero" } });
      yield* ops.serve({ ...at, use: page, ratio: "wide" });
      yield* ops.serve({ ...at, node: image });
      expect(rendered).toEqual([
        { width: 640, edits: { rotate: 90 } },
        { width: 320, ratio: { width: 16, height: 9 } },
        { width: 320 },
      ]);
    }),
  );

  it.effect("a use or ratio it can't find is not found, though the image is readable", () =>
    Effect.gen(function* () {
      const { ops, contentHash, image, rendered } = usedImages(300);
      const at = { contentHash, width: 640, node: image };
      const page = { type: "pages", id: "open", image };
      yield* Effect.forEach(
        [
          { ...at, use: { ...page, id: "hidden" } },
          { ...at, use: { ...page, type: "albums" } },
          { ...at, use: { ...page, image: { ...image, id: "i-2" } } },
          { ...at, ratio: "square" },
          { ...at, ratio: "toString" },
        ],
        (request) =>
          Effect.map(tagOf(ops.serve(request)), (tag) =>
            expect(tag).toEqual(Option.some("RenditionNotFound")),
          ),
        { concurrency: 1 },
      );
      expect(rendered).toEqual([]);
    }),
  );

  it("throws MediaDeclarationError for a type of use declared twice", () => {
    const uses = { type: "pages", editsOf: () => Effect.succeedNone };
    expect(() =>
      defineRenditions({
        policy: { widths: [320], formats: ["image/jpeg"] },
        references: makeInMemoryMediaReferences(),
        leaves: [],
        uses: [uses, uses],
        transform: { render: () => Effect.succeed({ rendition: "", size: Option.none() }) },
      }),
    ).toThrow(MediaDeclarationError);
  });
});

describe("defineRenditions", () => {
  it.effect(
    "serves a public image's rendition at the bucket and negotiated format, to anyone",
    () =>
      Effect.gen(function* () {
        const { image, serve, rendered } = renditions();
        const { contentHash } = yield* image("public", "public");
        expect(yield* serve(anonymous, contentHash)).toEqual({
          size: Option.none(),
          format: "image/webp",
          rendition: `${contentHash.slice(0, 8)}@640.image/webp`,
        });
        expect(rendered).toHaveLength(1);
      }),
  );

  it.effect.each([
    { label: "the owner", who: owner, served: true },
    { label: "the view-private rung", who: rung, served: true },
    { label: "a stranger", who: stranger, served: false },
    { label: "anonymous", who: anonymous, served: false },
  ])("a private image: $label → served $served", ({ who, served }) =>
    Effect.gen(function* () {
      const { image, serve } = renditions();
      const { contentHash } = yield* image("private", "private");
      expect(yield* tagOf(serve(who, contentHash))).toEqual(
        served ? Option.none() : Option.some("RenditionNotFound"),
      );
    }),
  );

  it.effect("a tombstoned image's bytes answer not-found below the view-deleted rung", () =>
    Effect.gen(function* () {
      const { image, serve, images, as } = renditions();
      const { id, contentHash } = yield* image("gone", "public");
      yield* as(owner, images.ops.delete(id));
      expect(yield* tagOf(serve(anonymous, contentHash))).toEqual(Option.some("RenditionNotFound"));
      expect(yield* tagOf(serve(owner, contentHash))).toEqual(Option.some("RenditionNotFound"));
    }),
  );

  it.effect("unreferenced bytes answer not-found even when the store holds them", () =>
    Effect.gen(function* () {
      const { image, serve, references } = renditions();
      const { id, contentHash } = yield* image("orphan", "public");
      references.removeNode({ type: "images", id });
      expect(yield* tagOf(serve(owner, contentHash))).toEqual(Option.some("RenditionNotFound"));
    }),
  );

  it.effect(
    "bytes only a hidden node references answer not-found; a readable reference opens them",
    () =>
      Effect.gen(function* () {
        const { image, serve, files, references, as } = renditions();
        const hidden = yield* image("shared", "private");
        expect(yield* tagOf(serve(stranger, hidden.contentHash))).toEqual(
          Option.some("RenditionNotFound"),
        );
        const open = yield* as(
          owner,
          files.create({
            id: Option.none(),
            state: { visibility: "public" },
            upload: upload("shared"),
          }),
        );
        references.add(open.contentHash, { type: "images", id: open.id });
        expect(open.contentHash).toBe(hidden.contentHash);
        expect(yield* tagOf(serve(stranger, hidden.contentHash))).toEqual(Option.none());
      }),
  );

  it.effect("a node whose readable version points at other bytes doesn't open these", () =>
    Effect.gen(function* () {
      const { image, serve, files, as } = renditions();
      const first = yield* image("v1", "public");
      // The reference index still lists the node against its old bytes.
      yield* as(owner, files.replace({ id: first.id, upload: upload("v2") }));
      expect(yield* tagOf(serve(anonymous, first.contentHash))).toEqual(
        Option.some("RenditionNotFound"),
      );
    }),
  );

  it.effect("pending bytes answer not-found", () =>
    Effect.gen(function* () {
      const { blobs, files, references, serve, as } = renditions();
      blobs.failNextPut();
      const written = yield* as(
        owner,
        files.create({ id: Option.none(), state: { visibility: "public" }, upload: upload("p") }),
      );
      expect(written.bytesPending).toBe(true);
      references.add(written.contentHash, { type: "images", id: written.id });
      expect(yield* tagOf(serve(owner, written.contentHash))).toEqual(
        Option.some("RenditionNotFound"),
      );
    }),
  );

  it.effect("a ref to an undeclared leaf never opens the gate", () =>
    Effect.gen(function* () {
      const { serve, references, image } = renditions();
      const { contentHash } = yield* image("x", "private");
      references.add(contentHash, { type: "posts", id: "p-1" });
      expect(yield* tagOf(serve(stranger, contentHash))).toEqual(Option.some("RenditionNotFound"));
    }),
  );

  it.effect("a public image renders however many private nodes reference its bytes", () =>
    Effect.gen(function* () {
      const { image, ops, references, as } = renditions();
      const { id, contentHash } = yield* image("busy", "public");
      const node = { type: "images", id };
      references.removeNode(node);
      const hide = (from: number, to: number) =>
        Array.forEach(Array.range(from, to), (index) =>
          references.add(contentHash, { type: "images", id: `hidden-${index}` }),
        );
      const serve = (found: FoundOn) =>
        tagOf(as(anonymous, ops.serve({ contentHash, width: 100, ...found })));

      // Beyond the first page of the index: found by paging on.
      hide(1, 1500);
      references.add(contentHash, node);
      expect(yield* serve({})).toEqual(Option.none());

      // Beyond the bound on one request's work: found by the node the image was on.
      references.removeNode(node);
      hide(1501, 10_000);
      references.add(contentHash, node);
      expect(yield* serve({})).toEqual(Option.some("RenditionNotFound"));
      expect(yield* serve({ node })).toEqual(Option.none());
    }),
  );

  it.effect("naming a node opens nothing it doesn't show the viewer", () =>
    Effect.gen(function* () {
      const { image, ops, as } = renditions();
      const hidden = yield* image("secret", "private");
      const open = yield* image("other", "public");
      const readable = (id: string) =>
        as(anonymous, ops.readable(hidden.contentHash, { node: { type: "images", id } }));
      expect(yield* readable(hidden.id)).toBe(false);
      expect(yield* readable(open.id)).toBe(false);
    }),
  );

  it.effect("a malformed hash answers not-found and reads nothing", () =>
    Effect.gen(function* () {
      const { ops, rendered } = renditions();
      expect(yield* ops.readable("not-a-hash")).toBe(false);
      expect(yield* tagOf(ops.serve({ contentHash: "../etc/passwd", width: 100 }))).toEqual(
        Option.some("RenditionNotFound"),
      );
      expect(rendered).toEqual([]);
    }),
  );
  const invalid: ReadonlyArray<{ readonly label: string; readonly policy: RenditionPolicy }> = [
    { label: "an empty width list", policy: emptiedWidths() },
    { label: "descending widths", policy: { widths: [640, 320], formats: ["image/jpeg"] } },
    { label: "a repeated width", policy: { widths: [320, 320], formats: ["image/jpeg"] } },
    { label: "a fractional width", policy: { widths: [320.5], formats: ["image/jpeg"] } },
    { label: "a zero width", policy: { widths: [0, 320], formats: ["image/jpeg"] } },
    {
      label: "a repeated format",
      policy: { widths: [320], formats: ["image/jpeg", "image/jpeg"] },
    },
    { label: "an empty format", policy: { widths: [320], formats: [""] } },
    {
      label: "a ratio with no height",
      policy: { widths: [320], formats: ["image/jpeg"], ratios: { flat: { width: 1, height: 0 } } },
    },
  ];
  it.each(invalid)("throws MediaDeclarationError for $label", ({ policy }) => {
    expect(() =>
      defineRenditions({
        policy,
        references: makeInMemoryMediaReferences(),
        leaves: [],
        transform: { render: () => Effect.succeed({ rendition: "", size: Option.none() }) },
      }),
    ).toThrow(MediaDeclarationError);
  });
});

const sizeOf = () => Option.some({ width: 300, height: 200 });

/** A cache over a transform that counts its renders, for one stored original. */
const cache = () =>
  Effect.gen(function* () {
    const blobs = makeInMemoryBlobStore();
    const original = bytesOf("original");
    const contentHash = yield* sha256Hex(original);
    const head = { byteSize: original.length, mediaType: "image/jpeg" };
    yield* blobs.put(blobKey(contentHash), original, head);

    const rendered: Array<string> = [];
    const cached = (options: {
      readonly version?: string;
      readonly during?: Effect.Effect<void>;
    }) =>
      cachedRenditions({
        blobs,
        version: options.version ?? "v1",
        sizeOf,
        transform: {
          render: ({ width, format }) =>
            Effect.gen(function* () {
              yield* options.during ?? Effect.void;

              rendered.push(`${width} ${format}`);
              const rendition = { bytes: bytesOf(`${width} ${format}`), mediaType: format };
              return { rendition, size: sizeOf() };
            }),
        },
      });
    return { blobs, contentHash, rendered, cached };
  });

describe("cachedRenditions", () => {
  it.effect("renders each width, format and version once, answering the same from the cache", () =>
    Effect.gen(function* () {
      const { contentHash, rendered, cached } = yield* cache();
      const request = { contentHash, width: 640, format: "image/webp" };
      const first = yield* cached({}).render(request);
      expect(yield* cached({}).render(request)).toEqual(first);
      expect(rendered).toEqual(["640 image/webp"]);
      yield* cached({}).render({ ...request, width: 320 });
      yield* cached({}).render({ ...request, format: "image/jpeg" });
      yield* cached({ version: "v2" }).render(request);
      expect(rendered).toHaveLength(4);
    }),
  );

  it.effect("keeps each ratio and each set of edits apart, and finds one again after an undo", () =>
    Effect.gen(function* () {
      const { blobs, contentHash, rendered, cached } = yield* cache();
      const request = { contentHash, width: 640, format: "image/webp" };
      const { render } = cached({});
      yield* render(request);
      yield* render({ ...request, ratio: { width: 1, height: 1 } });
      yield* render({ ...request, edits: { rotate: 90 } });
      yield* render({ ...request, edits: { rotate: 180 } });
      yield* render({ ...request, edits: { rotate: 90 } });
      expect(rendered).toHaveLength(4);
      yield* eraseBytes(blobs, contentHash);
      expect(HashMap.size(blobs.objects())).toBe(0);
    }),
  );

  it.effect("a rendition finished after its original was erased is not kept", () =>
    Effect.gen(function* () {
      const { blobs, contentHash, cached } = yield* cache();
      const during = Effect.orDie(eraseBytes(blobs, contentHash));
      yield* cached({ during }).render({ contentHash, width: 640, format: "image/webp" });
      expect(HashMap.size(blobs.objects())).toBe(0);
    }),
  );

  it.effect("a store that can't keep a rendition still serves it", () =>
    Effect.gen(function* () {
      const { blobs, contentHash, rendered, cached } = yield* cache();
      const request = { contentHash, width: 640, format: "image/webp" };
      blobs.failNextPut();
      expect((yield* cached({}).render(request)).rendition.mediaType).toBe("image/webp");
      yield* cached({}).render(request);
      expect(rendered).toHaveLength(2);
    }),
  );

  it.effect("throws for a version that would change the key's shape", () =>
    Effect.gen(function* () {
      const { cached } = yield* cache();
      expect(() => cached({ version: "../v1" })).toThrow(MediaDeclarationError);
    }),
  );
});

describe("the bucket of a small original", () => {
  it.effect.each([
    { original: 300, requested: 1280, bucket: 320 },
    { original: 320, requested: 1280, bucket: 320 },
    { original: 321, requested: 1280, bucket: 640 },
    { original: 4000, requested: 1280, bucket: 1280 },
    { original: 4000, requested: 100, bucket: 320 },
    { original: null, requested: 1280, bucket: 1280 },
  ])("$original wide, asked for $requested → $bucket", ({ original, requested, bucket }) =>
    Effect.gen(function* () {
      const contentHash = "a".repeat(64);
      const node = { type: "images", id: "i-1" };
      const ops = defineRenditions({
        policy: { widths: [320, 640, 1280], formats: ["image/jpeg"] },
        references: makeInMemoryMediaReferences(),
        leaves: [
          {
            ops: {
              type: "images",
              getMany: () => Effect.succeed(HashMap.make([node.id, contentHash])),
            },
            fileOf: (hash) =>
              Option.some({ contentHash: hash, bytesPending: false, width: original }),
          },
        ],
        transform: {
          render: ({ width }) => Effect.succeed({ rendition: width, size: Option.none() }),
        },
      });
      const served = yield* ops.serve({ contentHash, width: requested, node });
      expect(served.rendition).toBe(bucket);
    }),
  );
});

// ── Albums ────────────────────────────────────────────────────────────

const albums = () => {
  const { leaf, as } = setup();
  const lists = leaf("albums", ["visibility"]);
  const images = leaf("images", ["visibility"]);
  const videos = leaf("videos", ["visibility"]);
  const posts = leaf("posts", ["visibility"]);
  const album = defineAlbum({
    type: "album-items",
    parent: lists.ops,
    media: [images.ops, videos.ops],
    store: makeInMemoryCollectionStore(),
  });
  // Node ids are unique across leaves (one node table); each in-memory chain
  // mints its own sequence, so the fixture names them.
  let next = 0;
  const create = (ops: typeof images.ops, visibility: string) =>
    Effect.map(
      as(
        owner,
        ops.create({ id: Option.some(`${ops.type}-${(next += 1)}`), state: { visibility } }),
      ),
      ({ id }) => id,
    );
  const listed = (albumId: string, who: Viewer) =>
    Effect.gen(function* () {
      return Array.map(
        (yield* as(who, album.list(albumId, { limit: 50, offset: 0 }))).rows,
        (row) => [row.memberId, row.resource.type] as const,
      );
    });
  return { lists, images, videos, posts, album, create, listed, as };
};

describe("defineAlbum", () => {
  it.effect("holds media items from every declared leaf, in order, tagged with their leaf", () =>
    Effect.gen(function* () {
      const { lists, images, videos, album, create, listed, as } = albums();
      const albumId = yield* create(lists.ops, "public");
      const photoId = yield* create(images.ops, "public");
      const clipId = yield* create(videos.ops, "public");
      yield* as(owner, album.append(albumId, clipId));
      yield* as(owner, album.append(albumId, photoId));
      expect(yield* listed(albumId, anonymous)).toEqual([
        [clipId, "videos"],
        [photoId, "images"],
      ]);
    }),
  );

  it.effect("refuses a non-media node as one it can't find", () =>
    Effect.gen(function* () {
      const { lists, posts, album, create, as } = albums();
      const albumId = yield* create(lists.ops, "public");
      const postId = yield* create(posts.ops, "public");
      expect(yield* tagOf(as(owner, album.append(albumId, postId)))).toEqual(
        Option.some("NodeNotFound"),
      );
    }),
  );

  it.effect("omits an item the viewer can't read", () =>
    Effect.gen(function* () {
      const { lists, images, album, create, listed, as } = albums();
      const albumId = yield* create(lists.ops, "public");
      const shown = yield* create(images.ops, "public");
      const hidden = yield* create(images.ops, "private");
      yield* as(owner, album.append(albumId, shown));
      yield* as(owner, album.append(albumId, hidden));
      expect(yield* listed(albumId, owner)).toEqual([
        [shown, "images"],
        [hidden, "images"],
      ]);
      expect(yield* listed(albumId, stranger)).toEqual([[shown, "images"]]);
    }),
  );

  it.effect("serves an item with the edits the album made to it, to whoever can read both", () =>
    Effect.gen(function* () {
      const { lists, images, album, create, as } = albums();
      const albumId = yield* create(lists.ops, "public");
      const photoId = yield* create(images.ops, "public");
      yield* as(owner, album.append(albumId, photoId));
      const contentHash = "c".repeat(64);
      const renders = defineRenditions({
        policy: { widths: [320], formats: ["image/jpeg"] },
        references: makeInMemoryMediaReferences(),
        leaves: [
          { ops: images.ops, fileOf: () => Option.some({ contentHash, bytesPending: false }) },
        ],
        uses: [{ type: "albums", editsOf: ({ id, image }) => album.dataOf(id, image.id) }],
        transform: {
          render: ({ edits }) => Effect.succeed({ rendition: edits, size: Option.none() }),
        },
      });
      const image = { type: "images", id: photoId };
      const served = () =>
        Effect.map(
          as(
            anonymous,
            renders.serve({ contentHash, width: 320, use: { type: "albums", id: albumId, image } }),
          ),
          ({ rendition }) => rendition,
        );
      expect(yield* served()).toBeUndefined();
      yield* as(owner, album.setData(albumId, photoId, Option.some({ rotate: 90 })));
      expect(yield* served()).toEqual({ rotate: 90 });
      yield* as(owner, album.setData(albumId, photoId, Option.none()));
      expect(yield* served()).toBeUndefined();
    }),
  );

  it("throws MediaDeclarationError for a leaf declared twice", () => {
    const { lists, images } = albums();
    expect(() =>
      defineAlbum({
        type: "dup",
        parent: lists.ops,
        media: [images.ops, images.ops],
        store: makeInMemoryCollectionStore(),
      }),
    ).toThrow(MediaDeclarationError);
  });
});
