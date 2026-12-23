/** Images built in code, except one no backend here can write, and an image leaf over the kernel's fakes. */

import * as Color from "@thomasfosterau/effect-media/Color";
import * as Exif from "@thomasfosterau/effect-media/Exif";
import * as Image from "@thomasfosterau/effect-media/Image";
import type { ImageFormat } from "@thomasfosterau/effect-media/MediaType";
import * as Raster from "@thomasfosterau/effect-media/Raster";
import { defineFileWrites } from "@thomasfosterau/pulpit/Blobs";
import { ownedAccess } from "@thomasfosterau/pulpit/Access";
import { defineSubtype, type LeafRow } from "@thomasfosterau/pulpit/Subtype";
import type { Viewer, ViewerAccount } from "@thomasfosterau/pulpit/Viewer";
import {
  makeInMemoryBlobStore,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryVersionChain,
} from "@thomasfosterau/pulpit/testing";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";

/** A blank image of `width` by `height` stored pixels. */
export const blank = (width: number, height: number, format: ImageFormat) =>
  Effect.fromResult(Raster.fill(width, height, Color.srgb(0.2, 0.6, 0.3))).pipe(
    Effect.flatMap(Image.encode({ format })),
    Effect.map(({ bytes }) => bytes),
  );

const degrees = (whole: number, minutes: number) =>
  Exif.Value.Rationals({
    signed: false,
    values: [
      { numerator: whole, denominator: 1 },
      { numerator: minutes, denominator: 1 },
      { numerator: 0, denominator: 1 },
    ],
  });
const text = (value: string) => Exif.Value.Text({ value });

/** What a camera held on its side in Sydney writes: 33.5° S, 151.25° E. */
export const cameraExif = new Exif.Exif({
  littleEndian: true,
  thumbnail: Option.none(),
  directories: HashMap.empty(),
}).pipe(
  Exif.withOrientation(6),
  Exif.set("ifd0", Exif.Tag.Make, text("Fujifilm")),
  Exif.set("ifd0", Exif.Tag.Model, text("X100V")),
  Exif.set("exif", Exif.Tag.LensModel, text("23mm F2")),
  Exif.set("exif", Exif.Tag.DateTimeOriginal, text("2026:05:01 14:30:00")),
  Exif.set("exif", Exif.Tag.OffsetTimeOriginal, text("+10:00")),
  Exif.set("gps", Exif.Tag.GPSLatitudeRef, text("S")),
  Exif.set("gps", Exif.Tag.GPSLatitude, degrees(33, 30)),
  Exif.set("gps", Exif.Tag.GPSLongitudeRef, text("E")),
  Exif.set("gps", Exif.Tag.GPSLongitude, degrees(151, 15)),
);

/** {@link blank}, carrying {@link cameraExif}. */
export const photo = (width: number, height: number, format: ImageFormat) =>
  Effect.flatMap(blank(width, height, format), (bytes) =>
    Effect.fromResult(Exif.write(bytes, cameraExif)),
  );

/**
 * An AVIF as libheif writes a photo held on its side: 32 by 64 stored pixels
 * that the container's `irot` turns to 64 by 32. Its EXIF repeats the turn
 * (orientation 6), which must not be applied twice.
 */
export const turnedAvif = Effect.fromResult(
  Base64.decode(
    [
      "AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAAw5tZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAA",
      "AAAAAAAAAAAAADRpbG9jAAAAAERAAAIAAQAAAAADMgABAAAAAAAAADwAAgAAAAADbgABAAAAAAAAAL4AAAA4aWlu",
      "ZgAAAAAAAgAAABVpbmZlAgAAAAABAABhdjAxAAAAABVpbmZlAgAAAQACAABFeGlmAAAAAA5waXRtAAAAAAABAAAC",
      "TWlwcnAAAAItaXBjbwAAAAxhdjFDgSACAAAAAexjb2xycklDQwAAAeBsY21zBCAAAG1udHJSR0IgWFlaIAfiAAMA",
      "FAAJAA4AHWFjc3BNU0ZUAAAAAHNhd3NjdHJsAAAAAAAAAAAAAAAAAAD21gABAAAAANMtaGFuZHnpv1ZaPgG2gyOF",
      "VUb3T6oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACmRlc2MAAAD8AAAAJGNwcnQAAAEgAAAAInd0cHQA",
      "AAFEAAAAFGNoYWQAAAFYAAAALHJYWVoAAAGEAAAAFGdYWVoAAAGYAAAAFGJYWVoAAAGsAAAAFHJUUkMAAAHAAAAA",
      "IGdUUkMAAAHAAAAAIGJUUkMAAAHAAAAAIG1sdWMAAAAAAAAAAQAAAAxlblVTAAAACAAAABwAcwBSAEcAQm1sdWMA",
      "AAAAAAAAAQAAAAxlblVTAAAABgAAABwAQwBDADAAAFhZWiAAAAAAAAD21gABAAAAANMtc2YzMgAAAAAAAQw/AAAF",
      "3f//8yYAAAeQAAD9kv//+6H///2iAAAD3AAAwHFYWVogAAAAAAAAb6AAADjyAAADj1hZWiAAAAAAAABilgAAt4kA",
      "ABjaWFlaIAAAAAAAACSgAAAPhQAAtsRwYXJhAAAAAAADAAAAAmZpAADypwAADVkAABPQAAAKWwAAABRpc3BlAAAA",
      "AAAAACAAAABAAAAAEHBpeGkAAAAAAwgICAAAAAlpcm90AwAAABhpcG1hAAAAAAAAAAEAAQWBAgMEhQAAABppcmVm",
      "AAAAAAAAAA5jZHNjAAIAAQABAAABAm1kYXQSAAoIOBF/+wgIaAEyLhAAAKio7mSGOSrLBpyKe5LdPN3qFgQogxt3",
      "/tMR54lbzoIgFLlKpIpMjTwLykQAAAAGRXhpZgAASUkqAAgAAAAGABIBAwABAAAABgAAABoBBQABAAAAVgAAABsB",
      "BQABAAAAXgAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAGmHBAABAAAAZgAAAAAAAAA4YwAA6AMAADhjAADoAwAA",
      "BgAAkAcABAAAADAyMTABkQcABAAAAAECAwAAoAcABAAAADAxMDABoAMAAQAAAP//AAACoAQAAQAAACAAAAADoAQA",
      "AQAAAEAAAAAAAAAA",
    ].join(""),
  ),
);

const owner: ViewerAccount = { id: "u-owner", role: "user" };

/** An owned `images` leaf over the kernel's fakes, written and read by its owner. */
export const imageLeaf = () => {
  const chain = makeInMemoryVersionChain("images");
  const viewer: Viewer = Option.some(owner);
  const ops = defineSubtype({
    type: "images",
    access: ownedAccess(),
    chain,
    leaves: makeInMemoryLeafStore(chain, {
      columns: [
        "visibility",
        "contentHash",
        "byteSize",
        "mediaType",
        "filename",
        "bytesPending",
        "mediaKind",
        "width",
        "height",
        "durationSeconds",
        "exif",
        "capturedAt",
        "capturedOffset",
      ],
      now: DateTime.toDate(DateTime.makeUnsafe("2026-12-21T00:00:00.000Z")),
    }),
    viewer: Effect.succeed(viewer),
    policy: {
      canViewPrivate: () => false,
      canViewDeleted: () => false,
      canModerate: () => false,
      canWriteCorpus: () => false,
    },
    followers: makeInMemoryFollowers([]),
    toResource: (row: LeafRow) => row,
  });
  const blobs = makeInMemoryBlobStore();
  const files = defineFileWrites({ leaf: ops, blobs, transact: (effect) => effect });
  return { ops, blobs, files };
};
