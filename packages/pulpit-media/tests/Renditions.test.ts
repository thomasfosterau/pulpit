/**
 * Renditions served through the kernel's `defineRenditions`, over its
 * in-memory seams and the WebAssembly backend: the size, format and metadata
 * of what a reader gets, and the errors.
 *
 * @module tests/renditions
 */

import { layer } from "@effect/vitest";
import * as WasmNode from "@thomasfosterau/effect-media-wasm/WasmNode";
import * as Encoded from "@thomasfosterau/effect-media/Encoded";
import * as Exif from "@thomasfosterau/effect-media/Exif";
import { ImageBackend } from "@thomasfosterau/effect-media/ImageBackend";
import * as Limits from "@thomasfosterau/effect-media/Limits";
import * as MediaType from "@thomasfosterau/effect-media/MediaType";
import { blobKey, sha256Hex } from "@thomasfosterau/pulpit/Blobs";
import {
  cachedRenditions,
  defineRenditions,
  type RenditionPolicy,
} from "@thomasfosterau/pulpit/Media";
import type { LeafRow } from "@thomasfosterau/pulpit/Subtype";
import { makeInMemoryMediaReferences } from "@thomasfosterau/pulpit/testing";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import { expect } from "vite-plus/test";
import type { ImageEdits } from "../src/Edits.ts";
import { imageRenditions, imageSize } from "../src/Renditions.ts";
import { blank, imageLeaf, photo, turnedAvif } from "./fixtures/images.ts";

const fileOf = ({ contentHash, bytesPending }: LeafRow) =>
  P.isString(contentHash)
    ? Option.some({ contentHash, bytesPending: bytesPending !== false })
    : Option.none();

/** Where the photo is used: a page that edits it in its hero slot alone. */
const heroEdits: ImageEdits = { rotate: 90, crop: { x: 0, y: 0, width: 0.5, height: 1 } };

/** The kernel's gated renditions over an image leaf, and an uploaded photo of 40 by 30 stored pixels. */
const setup = (policy: RenditionPolicy) =>
  Effect.gen(function* () {
    const { ops, blobs, files } = imageLeaf();
    const references = makeInMemoryMediaReferences();
    const renditions = defineRenditions({
      policy,
      references,
      leaves: [{ ops, fileOf }],
      transform: imageRenditions({ blobs, quality: 60 }),
      uses: [
        {
          type: "pages",
          editsOf: ({ slot }) =>
            Effect.succeed(slot === "hero" ? Option.some(heroEdits) : Option.none()),
        },
      ],
    });
    const { id, contentHash } = yield* files.create({
      id: Option.none(),
      state: { visibility: "public" },
      upload: {
        bytes: yield* photo(40, 30, "jpeg"),
        mediaType: "image/jpeg",
        filename: "photo.jpg",
      },
    });
    references.add(contentHash, { type: "images", id });
    return { renditions, blobs, contentHash, image: { type: "images", id } };
  });

layer(WasmNode.layer)("imageRenditions", (it) => {
  it.effect("serves the photo upright, scaled down, in the negotiated format, without EXIF", () =>
    Effect.gen(function* () {
      const { renditions, contentHash } = yield* setup({
        widths: [15, 640],
        formats: ["image/webp", "image/jpeg"],
      });
      const { rendition } = yield* renditions.serve({
        contentHash,
        width: 10,
        accept: "image/webp,*/*;q=0.8",
      });
      expect(rendition.mediaType).toBe("image/webp");
      expect(Encoded.dimensions(rendition)).toMatchObject(Option.some({ width: 15, height: 20 }));
      expect(Exif.read(rendition.bytes)).toEqual(Option.none());
    }),
  );

  it.effect("never enlarges an original narrower than the width", () =>
    Effect.gen(function* () {
      const { renditions, contentHash } = yield* setup({ widths: [640], formats: ["image/jpeg"] });
      const { rendition, size } = yield* renditions.serve({ contentHash, width: 640 });
      expect(size).toEqual(Option.some({ width: 30, height: 40 }));
      expect(Encoded.dimensions(rendition)).toMatchObject(Option.some({ width: 30, height: 40 }));
    }),
  );

  it.effect("one stored photo is served edited where a page edits it, and whole elsewhere", () =>
    Effect.gen(function* () {
      const { renditions, contentHash, image } = yield* setup({
        widths: [640],
        formats: ["image/jpeg"],
        ratios: { square: { width: 1, height: 1 } },
      });
      const sizeAs = (slot: string, ratio?: string) =>
        Effect.map(
          renditions.serve({
            contentHash,
            width: 640,
            use: { type: "pages", id: "p-1", slot, image },
            ...(ratio !== undefined && { ratio }),
          }),
          ({ size }) => size,
        );
      // Upright it is 30 by 40; turned, 40 by 30; its left half, 20 by 30.
      expect(yield* sizeAs("hero")).toEqual(Option.some({ width: 20, height: 30 }));
      expect(yield* sizeAs("inline")).toEqual(Option.some({ width: 30, height: 40 }));
      expect(yield* sizeAs("hero", "square")).toEqual(Option.some({ width: 20, height: 20 }));
    }),
  );

  it.effect("turns an AVIF upright once, whatever its EXIF repeats", () =>
    Effect.gen(function* () {
      const bytes = yield* turnedAvif;
      const { blobs } = imageLeaf();
      const contentHash = yield* sha256Hex(bytes);
      yield* blobs.put(blobKey(contentHash), bytes, {
        byteSize: bytes.length,
        mediaType: "image/avif",
      });
      const { rendition } = yield* imageRenditions({ blobs }).render({
        contentHash,
        width: 640,
        format: "image/png",
      });
      expect(Encoded.dimensions(rendition)).toMatchObject(Option.some({ width: 64, height: 32 }));
    }),
  );

  it.effect("a cached rendition is served, with its real size, without decoding the original", () =>
    Effect.gen(function* () {
      const { blobs, contentHash } = yield* setup({ widths: [640], formats: ["image/webp"] });
      const transform = cachedRenditions({
        transform: imageRenditions({ blobs }),
        blobs,
        version: "v1",
        sizeOf: imageSize,
      });
      const request = { contentHash, width: 640, format: "image/webp" };
      const first = yield* transform.render(request);
      const second = yield* (
        transform
          .render(request)
          // Decoding anything at all would fail.
          .pipe(Effect.provideService(Limits.Limits, { maxPixels: 1 }))
      );
      expect(second.size).toEqual(Option.some({ width: 30, height: 40 }));
      expect(second.rendition.bytes).toEqual(first.rendition.bytes);
    }),
  );

  it.effect("answers not-found for an original the store doesn't hold", () =>
    Effect.gen(function* () {
      const { blobs } = imageLeaf();
      const contentHash = yield* sha256Hex(new Uint8Array([1]));
      const error = yield* Effect.flip(
        imageRenditions({ blobs }).render({ contentHash, width: 10, format: "image/jpeg" }),
      );
      expect(error._tag).toBe("RenditionNotFound");
    }),
  );

  it.effect.each(["video/mp4", "nonsense"])("refuses the policy format %s", (format) =>
    Effect.gen(function* () {
      const { blobs, contentHash } = yield* setup({ widths: [15], formats: ["image/jpeg"] });
      const error = yield* Effect.flip(
        imageRenditions({ blobs }).render({ contentHash, width: 15, format }),
      );
      expect(error._tag).toBe("UnsupportedFormat");
    }),
  );

  it.effect("refuses an original over the application's limit", () =>
    Effect.gen(function* () {
      const { renditions, contentHash } = yield* setup({ widths: [15], formats: ["image/jpeg"] });
      const error = yield* renditions
        .serve({ contentHash, width: 15 })
        .pipe(Effect.provideService(Limits.Limits, { maxPixels: 100 }), Effect.flip);
      expect(error._tag).toBe("ResourceLimitExceeded");
    }),
  );

  it.effect(
    "renders a 12-megapixel photo through a backend's fused thumbnail, under a Worker's limit, without decoding it",
    () =>
      Effect.gen(function* () {
        // A 4032 by 3024 phone photo: 12.2 megapixels, over an 8-megapixel limit.
        const bytes = yield* blank(4032, 3024, "jpeg");
        const small = yield* blank(1, 1, "png");
        const { blobs } = imageLeaf();
        const contentHash = yield* sha256Hex(bytes);
        yield* blobs.put(blobKey(contentHash), bytes, {
          byteSize: bytes.length,
          mediaType: "image/jpeg",
        });
        let fused = false;
        const png = Option.getOrThrow(MediaType.parse("image/png"));
        const stub: ImageBackend["Service"] = {
          name: "fused",
          decode: () => Effect.die(new Error("decoded the whole original")),
          apply: () => Effect.die(new Error("applied a transform")),
          encode: () => Effect.die(new Error("encoded from pixels")),
          thumbnail: () => {
            fused = true;
            return Effect.succeed(new Encoded.EncodedImage({ bytes: small, mediaType: png }));
          },
        };
        const { rendition, size } = yield* imageRenditions({ blobs })
          .render({
            contentHash,
            width: 640,
            format: "image/png",
          })
          .pipe(
            Effect.provideService(ImageBackend, stub),
            Effect.provideService(Limits.Limits, { maxPixels: 8_000_000 }),
          );
        expect(fused).toBe(true);
        expect(Encoded.dimensions(rendition)).toMatchObject(Option.some({ width: 1, height: 1 }));
        expect(size).toEqual(Option.some({ width: 1, height: 1 }));
      }),
  );

  it.effect(
    "a backend without the fused thumbnail still decodes the whole original, so the limit refuses it",
    () =>
      Effect.gen(function* () {
        const bytes = yield* blank(4032, 3024, "jpeg");
        const { blobs } = imageLeaf();
        const contentHash = yield* sha256Hex(bytes);
        yield* blobs.put(blobKey(contentHash), bytes, {
          byteSize: bytes.length,
          mediaType: "image/jpeg",
        });
        // The wasm backend has no `thumbnail` member, so the plain rendition falls back to decoding.
        const error = yield* imageRenditions({ blobs })
          .render({
            contentHash,
            width: 640,
            format: "image/png",
          })
          .pipe(Effect.provideService(Limits.Limits, { maxPixels: 8_000_000 }), Effect.flip);
        expect(error._tag).toBe("ResourceLimitExceeded");
      }),
  );
});
