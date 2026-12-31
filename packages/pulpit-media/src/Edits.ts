/**
 * **Image edits**: a turn, a mirror, a crop and a focal point, stored as data
 * where an image is used and applied to each rendition of it there.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-media.md#edits.
 *
 * @copyright Thomas Foster
 * @module pulpit-media/edits
 * @since 0.6.0
 */

import * as Transform from "@thomasfosterau/effect-media/Transform";
import type { RenditionSize } from "@thomasfosterau/pulpit/Media";
import * as Schema from "effect/Schema";

const from0To1 = Schema.isBetween({ minimum: 0, maximum: 1 });
/** A position along a side, as a fraction of it. */
const Fraction = Schema.Finite.check(from0To1);
/** A length along a side, as a fraction of it: more than none of it. */
const Portion = Schema.Finite.check(from0To1, Schema.isGreaterThan(0));

/**
 * The edits one use makes to an image, applied in this order whatever order
 * they were made in: the image is turned upright, rotated clockwise,
 * mirrored, then cropped.
 *
 * - `crop` is fractions of the turned and mirrored image, from its top left:
 *   the left half is `{ x: 0, y: 0, width: 0.5, height: 1 }`. Fractions still
 *   fit when the image's bytes are replaced with a different size. A crop
 *   that runs past an edge stops there.
 * - `focalPoint` is the point of the cropped image to keep in view, used only
 *   when a rendition is cropped again to one of the policy's ratios. Without
 *   one the centre is kept.
 *
 * It is plain JSON, so it is stored as it is: in a column of the page that
 * uses the image, or as an album entry's `data`. Decode a client's edits with
 * this before storing them.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import * as Schema from "effect/Schema";
 * import { ImageEdits } from "@thomasfosterau/pulpit-media/Edits";
 *
 * const decode = Schema.decodeUnknownOption(ImageEdits);
 * deepStrictEqual(decode({ rotate: 90 }), Option.some({ rotate: 90 }));
 * deepStrictEqual(decode({ rotate: 45 }), Option.none());
 * ```
 *
 * @since 0.6.0
 */
export const ImageEdits = Schema.Struct({
  rotate: Schema.optionalKey(Schema.Literals([90, 180, 270])),
  mirror: Schema.optionalKey(Schema.Literals(["horizontal", "vertical"])),
  crop: Schema.optionalKey(
    Schema.Struct({ x: Fraction, y: Fraction, width: Portion, height: Portion }),
  ),
  focalPoint: Schema.optionalKey(Schema.Struct({ x: Fraction, y: Fraction })),
});
/**
 * What {@link ImageEdits} decodes to.
 *
 * @since 0.6.0
 */
export type ImageEdits = typeof ImageEdits.Type;

/** The whole pixels from `start` for `length`, both fractions of `side`: at least one, none past the edge. */
const span = (side: number, start: number, length: number) => {
  const at = Math.min(Math.round(start * side), side - 1);
  return { at, length: Math.max(1, Math.min(Math.round(length * side), side - at)) };
};

/** An upright image's steps so far, and its size after them. */
interface Edited {
  readonly size: RenditionSize;
  readonly pipeline: Transform.Pipeline;
}

/** Apply `edits` to an upright image of `size`. */
const edited = ({ width, height }: RenditionSize, edits: ImageEdits): Edited => {
  const { rotate, mirror, crop } = edits;
  const turned =
    rotate === 90 || rotate === 270 ? { width: height, height: width } : { width, height };
  const firstSpanResult = span(turned.width, crop?.x ?? 0, crop?.width ?? 1);
  const secondSpanResult = span(turned.height, crop?.y ?? 0, crop?.height ?? 1);
  return {
    size: { width: firstSpanResult.length, height: secondSpanResult.length },
    pipeline: [
      ...(rotate === undefined ? [] : [Transform.rotate(rotate)]),
      ...(mirror === undefined ? [] : [Transform.flip(mirror)]),
      ...(crop === undefined
        ? []
        : [
            Transform.crop(
              firstSpanResult.at,
              secondSpanResult.at,
              firstSpanResult.length,
              secondSpanResult.length,
            ),
          ]),
    ],
  };
};

/** Where a window of `length` starts along `side` to have `focal` as near its middle as it can. */
const around = (side: number, length: number, focal: number): number =>
  Math.max(0, Math.min(Math.round(focal * side - length / 2), side - length));

/**
 * The effect-media steps that apply `edits` to an upright image of `size`,
 * then crop what is left to `ratio`'s aspect ratio around the focal point.
 * For a transform of your own; `imageRenditions` runs them already.
 *
 * @since 0.6.0
 */
export const editPipeline = (
  size: RenditionSize,
  edits: ImageEdits,
  ratio?: RenditionSize,
): Transform.Pipeline => {
  const { size: whole, pipeline } = edited(size, edits);
  if (ratio === undefined) return pipeline;
  const width = Math.max(
    1,
    Math.min(whole.width, Math.round((whole.height * ratio.width) / ratio.height)),
  );
  const height = Math.max(
    1,
    Math.min(whole.height, Math.round((whole.width * ratio.height) / ratio.width)),
  );
  const { x: xValue, y: yValue } = edits.focalPoint ?? { x: 0.5, y: 0.5 };
  return [
    ...pipeline,
    Transform.crop(
      around(whole.width, width, xValue),
      around(whole.height, height, yValue),
      width,
      height,
    ),
  ];
};

/**
 * The size of an image once `edits` are applied, from the displayed size its
 * node records: for the `width` and `height` of an `<img>` where it is used.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { editedSize } from "@thomasfosterau/pulpit-media/Edits";
 *
 * const photo = { width: 4000, height: 3000 };
 * deepStrictEqual(editedSize(photo, { rotate: 90 }), { width: 3000, height: 4000 });
 * const leftHalf = { crop: { x: 0, y: 0, width: 0.5, height: 1 } };
 * deepStrictEqual(editedSize(photo, leftHalf), { width: 2000, height: 3000 });
 * ```
 *
 * @since 0.6.0
 */
export const editedSize = (size: RenditionSize, edits: ImageEdits): RenditionSize =>
  edited(size, edits).size;
