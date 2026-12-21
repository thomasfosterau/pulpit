# packages/pulpit-media — `@thomasfosterau/pulpit-media`

The kernel's media seams over effect-media: `./Uploads` (the metadata extractor and the location-free file writes) and `./Renditions` (the rendition transform). Private until published ([docs/PUBLISHING.md](../../docs/PUBLISHING.md)).

## Boundary

- Import only `effect`, `@thomasfosterau/pulpit` and `@thomasfosterau/effect-media` (peers). Never an effect-media backend in `src/`: the application provides the `ImageBackend`. Never `node:*`: it runs on Workers. The tests use `effect-media-wasm`.
- Import the kernel by name through its exports only, in `tests/` as in `src/`; its fakes are `@thomasfosterau/pulpit/testing`.
- Policy stays in the kernel: who may read a rendition, its widths and formats, and whether a location is recorded (`keepLocation`). The extractor reports the location; it never drops it.
- Reading or writing a format's bytes belongs in effect-media. Something missing is a change there, not a parser here.

## Invariants

- **`withoutLocation` fails closed.** A file whose location can't be removed is an error before anything is written, never a stored original.
- **The media type comes from the bytes**, never from the client's claim, except to tell audio from video when effect-media knows neither.
- **`width` and `height` are the displayed size.** When that can't be known, report none rather than a size whose sides may be swapped.

## In-repo wiring

It peers on the kernel as `workspace:^`. Its `check` is in the root `check` task, and `tests/dist-consumer/src/media.ts` type-checks its declarations.
