/**
 * Uploads over the kernel's in-memory seams and the WebAssembly backend.
 *
 * - What the extractor reads from the bytes, whatever the client claims.
 * - The display size: turned by EXIF, and withheld when an AVIF carries its own rotation.
 * - Location: gone from the stored bytes, recorded only under `keepLocation`,
 *   and a file it can't be removed from never written.
 *
 * @module tests/uploads
 */

import { layer } from "@effect/vitest";
import * as WasmNode from "@thomasfosterau/effect-media-wasm/WasmNode";
import * as Exif from "@thomasfosterau/effect-media/Exif";
import { blobKey, isActiveMediaType, type Upload } from "@thomasfosterau/pulpit/Blobs";
import { defineMediaUploads } from "@thomasfosterau/pulpit/Media";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import { expect } from "vite-plus/test";
import { identifyMediaType, imageExtractor, withoutLocation } from "../src/Uploads.ts";
import { blank, cameraExif, imageLeaf, photo } from "./fixtures/images.ts";

const upload = (bytes: Uint8Array, mediaType = "image/jpeg"): Upload => ({
  bytes,
  mediaType,
  filename: "photo",
});
const ascii = (value: string) => new TextEncoder().encode(value);

layer(WasmNode.layer)("imageExtractor", (it) => {
  it.effect("records the camera's EXIF and the size the photo is displayed at", () =>
    Effect.gen(function* () {
      const bytes = yield* photo(40, 30, "jpeg");
      expect(yield* imageExtractor.extract(upload(bytes))).toEqual({
        kind: "image",
        width: Option.some(30),
        height: Option.some(40),
        durationSeconds: Option.none(),
        exif: Option.some({
          capturedAt: "2026-05-01T14:30:00+10:00",
          cameraMake: "Fujifilm",
          cameraModel: "X100V",
          lens: "23mm F2",
          orientation: 6,
          location: { latitude: -33.5, longitude: 151.25 },
        }),
      });
    }),
  );

  it.effect("records no EXIF for an image without any", () =>
    Effect.gen(function* () {
      const metadata = yield* imageExtractor.extract(upload(yield* blank(40, 30, "png")));
      expect(metadata.exif).toEqual(Option.none());
      expect([metadata.width, metadata.height]).toEqual([Option.some(40), Option.some(30)]);
    }),
  );

  it.effect("gives an AVIF's size, but none when the file carries a rotation of its own", () =>
    Effect.gen(function* () {
      const bytes = yield* blank(40, 30, "avif");
      const plain = yield* imageExtractor.extract(upload(bytes));
      expect([plain.width, plain.height]).toEqual([Option.some(40), Option.some(30)]);

      const turned = Uint8Array.from([...bytes, 0, 0, 0, 9, ...ascii("irot"), 1]);
      const metadata = yield* imageExtractor.extract(upload(turned));
      expect([metadata.width, metadata.height]).toEqual([Option.none(), Option.none()]);
      expect(metadata.kind).toBe("image");
    }),
  );

  it.effect.each([
    { label: "bytes claiming to be an image", mediaType: "image/png", kind: "other" },
    { label: "audio effect-media can't identify", mediaType: "audio/x-unknown", kind: "audio" },
    { label: "a malformed claim", mediaType: "nonsense", kind: "other" },
  ])("unrecognised bytes: $label → $kind", ({ mediaType, kind }) =>
    Effect.gen(function* () {
      const metadata = yield* imageExtractor.extract(upload(ascii("not media"), mediaType));
      expect(metadata.kind).toBe(kind);
      expect(metadata.width).toEqual(Option.none());
    }),
  );

  it.effect("an image sent as a video is an image", () =>
    Effect.gen(function* () {
      const bytes = yield* blank(4, 4, "png");
      expect((yield* imageExtractor.extract(upload(bytes, "video/mp4"))).kind).toBe("image");
    }),
  );
});

layer(WasmNode.layer)("identifyMediaType", (it) => {
  it.effect("names a file from its first bytes, and never gives a page an inert type", () =>
    Effect.gen(function* () {
      const png = yield* blank(4, 4, "png");
      expect(identifyMediaType(png)).toEqual(Option.some("image/png"));
      const svg = ascii('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>');
      expect(identifyMediaType(svg)).toEqual(Option.some("image/svg+xml"));
      expect(identifyMediaType(ascii("<!doctype html><script></script>"))).toEqual(Option.none());
      // A page that holds an SVG may be named as one, which is active too.
      const page = identifyMediaType(ascii("<!doctype html><svg></svg><script></script>"));
      expect(Option.exists(page, (type) => !isActiveMediaType(type))).toBe(false);
    }),
  );
});

/** The media writes over an image leaf, with the location stripped. */
const setup = (options: { readonly keepLocation?: true }) => {
  const leaf = imageLeaf();
  const media = defineMediaUploads({
    files: withoutLocation(leaf.files),
    extractor: imageExtractor,
    ...options,
  });
  /** The EXIF in the stored bytes. */
  const storedExif = (contentHash: string) =>
    Effect.map(
      leaf.blobs.get(blobKey(contentHash)),
      Option.flatMap((bytes) => Exif.read(bytes)),
    );
  return { ...leaf, media, storedExif };
};
const state = { visibility: "public" };

layer(WasmNode.layer)("withoutLocation", (it) => {
  it.effect.each([
    { label: "by default", options: {}, recorded: false },
    { label: "under keepLocation", options: { keepLocation: true as const }, recorded: true },
  ])("stores no location; $label, recorded: $recorded", ({ options, recorded }) =>
    Effect.gen(function* () {
      const { media, ops, storedExif } = setup(options);
      const bytes = yield* photo(40, 30, "jpeg");
      const written = yield* media.create({ id: Option.none(), state, upload: upload(bytes) });

      const stored = yield* storedExif(written.contentHash);
      expect(Option.flatMap(stored, Exif.location)).toEqual(Option.none());
      expect(Option.flatMap(stored, Exif.orientation)).toEqual(Option.some(6));

      const row = yield* ops.get(written.id);
      expect(row["exif"]).toHaveProperty("cameraModel", "X100V");
      expect(P.hasProperty(row["exif"], "location")).toBe(recorded);
    }),
  );

  it.effect("strips a replacement's bytes too", () =>
    Effect.gen(function* () {
      const { media, storedExif } = setup({});
      const { id, version } = yield* media.create({
        id: Option.none(),
        state,
        upload: upload(yield* blank(4, 4, "png"), "image/png"),
      });
      const replaced = yield* media.replace({
        id,
        expectedVersion: version,
        upload: upload(yield* photo(40, 30, "jpeg")),
      });
      const stored = yield* storedExif(replaced.contentHash);
      expect(Option.flatMap(stored, Exif.make)).toEqual(Option.some("Fujifilm"));
      expect(Option.flatMap(stored, Exif.location)).toEqual(Option.none());
    }),
  );

  it.effect("writes nothing when the location can't be removed", () =>
    Effect.gen(function* () {
      const { media, ops } = setup({});
      const tiff = Exif.toTiff(cameraExif);
      const error = yield* Effect.flip(
        media.create({ id: Option.some("i-1"), state, upload: upload(tiff, "image/tiff") }),
      );
      expect(error._tag).toBe("UnsupportedOperation");
      expect((yield* Effect.flip(ops.get("i-1")))._tag).toBe("NodeNotFound");
    }),
  );
});
