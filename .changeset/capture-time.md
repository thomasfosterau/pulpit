---
"@thomasfosterau/pulpit": minor
---

**Photos sort and filter by when they were taken.** A media version now records `capturedAt`, the local date and time as sortable text, and `capturedOffset`, its offset from UTC when the camera recorded one. Both are in `mediaResourceFields`, and a writer can correct them. `exif` still holds what the file said.

**A media leaf chooses the fields it stores.** `defineMediaUploads` takes `fields`, so an image-only leaf no longer has to accept `mediaKind` and `durationSeconds`.

- **Breaking:** add nullable text columns `capturedAt` and `capturedOffset` to each media leaf, or pass `fields` without them. For existing photos, fill the columns from `exif`'s `capturedAt`.
