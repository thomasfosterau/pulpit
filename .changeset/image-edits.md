---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-media": minor
"@thomasfosterau/pulpit-pg": minor
---

**An image can be cropped, turned and mirrored where it is used, without new bytes.** Each page or album entry stores its own edits, so the image is unchanged everywhere else. `defineRenditions` takes `uses`, which say where each type of node keeps them, and `serve` takes a `use`. `pulpit-media`'s new `./Edits` module has their schema, `ImageEdits`, and `editedSize`.

A shared album shows its own crops too: `./ShareLinks` has a `dataOf` to give to `uses`.

**Renditions can be cropped to an aspect ratio.** Name the ratios in the policy's `ratios` and pass `ratio` to `serve`. An edit's focal point says what to keep in view.

**A collection keeps data about each member.** `setData` records it, `dataOf` and `list` return it, and a versioned collection records it with the order.

- **Breaking:** add a nullable `jsonb` column `data` to each collection's membership table. `CollectionEntry` has a `data` field, which your own `CollectionStore` must store and return.
- **Breaking:** a `RenditionTransform` of your own now receives `edits` and `ratio` when you use them, and must apply them or fail.
