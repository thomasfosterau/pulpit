/**
 * The steps a use's edits come to, worked out on sizes alone: the crop's
 * rounding and edges, and the crop to a ratio around the focal point.
 *
 * @module tests/edits
 */

import * as Transform from "@thomasfosterau/effect-media/Transform";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";
import { editedSize, editPipeline, type ImageEdits } from "../src/Edits.ts";

const photo = { width: 400, height: 300 };

describe("editPipeline", () => {
  it.each<{
    readonly label: string;
    readonly edits: ImageEdits;
    readonly crop: Transform.Transform;
  }>([
    {
      label: "past an edge stops there",
      edits: { crop: { x: 0.75, y: 0.5, width: 0.5, height: 0.25 } },
      crop: Transform.crop(300, 150, 100, 75),
    },
    {
      label: "at the far corner keeps one pixel",
      edits: { crop: { x: 1, y: 1, width: 0.001, height: 0.001 } },
      crop: Transform.crop(399, 299, 1, 1),
    },
    {
      label: "after a turn is of the turned image",
      edits: { rotate: 270, crop: { x: 0.5, y: 0, width: 0.5, height: 1 } },
      crop: Transform.crop(150, 0, 150, 400),
    },
  ])("a crop $label", ({ edits, crop }) => {
    expect(editPipeline(photo, edits).at(-1)).toEqual(crop);
  });

  it.each([
    { focalPoint: undefined, x: 50 },
    { focalPoint: { x: 0.25, y: 0.9 }, x: 0 },
    { focalPoint: { x: 0.5, y: 0 }, x: 50 },
    { focalPoint: { x: 1, y: 0.5 }, x: 100 },
  ])("a square keeps $focalPoint in view", ({ focalPoint, x: xValue }) => {
    const edits = focalPoint === undefined ? {} : { focalPoint };
    expect(editPipeline(photo, edits, { width: 1, height: 1 })).toEqual([
      Transform.crop(xValue, 0, 300, 300),
    ]);
  });

  it.each([
    { size: { width: 1, height: 1000 }, ratio: { width: 1, height: 3 } },
    { size: { width: 1000, height: 1 }, ratio: { width: 1, height: 3 } },
    { size: photo, ratio: { width: 65_535, height: 1 } },
  ])("$ratio of $size is a plan effect-media accepts, of the size it says", ({ size, ratio }) => {
    const edits: ImageEdits = {
      rotate: 90,
      mirror: "vertical",
      crop: { x: 0.4, y: 0.6, width: 0.6, height: 0.4 },
      focalPoint: { x: 1, y: 1 },
    };
    const sizeOf = (pipeline: Transform.Pipeline) =>
      Result.map(Transform.plan(size, pipeline), ({ width, height }) => ({ width, height }));
    expect(Result.isSuccess(sizeOf(editPipeline(size, edits, ratio)))).toBe(true);
    expect(sizeOf(editPipeline(size, edits))).toEqual(Result.succeed(editedSize(size, edits)));
  });
});
