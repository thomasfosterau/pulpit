# @thomasfosterau/pulpit-media

## 0.7.0

### Patch Changes

- Updated dependencies [[`153592e`](https://github.com/thomasfosterau/pulpit/commit/153592eb57278a20e032072d695cd7fe498484a3)]:
  - @thomasfosterau/pulpit@0.7.0

## 0.6.0

### Minor Changes

- [#576](https://github.com/thomasfosterau/pulpit/pull/576) [`404e2c1`](https://github.com/thomasfosterau/pulpit/commit/404e2c1fef6535e96dc7b2e712c42243da90c736) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **An image can be cropped, turned and mirrored where it is used, without new bytes.** Each page or album entry stores its own edits, so the image is unchanged everywhere else. `defineRenditions` takes `uses`, which say where each type of node keeps them, and `serve` takes a `use`. `pulpit-media`'s new `./Edits` module has their schema, `ImageEdits`, and `editedSize`.

  A shared album shows its own crops too: `./ShareLinks` has a `dataOf` to give to `uses`.

  **Renditions can be cropped to an aspect ratio.** Name the ratios in the policy's `ratios` and pass `ratio` to `serve`. An edit's focal point says what to keep in view.

  **A collection keeps data about each member.** `setData` records it, `dataOf` and `list` return it, and a versioned collection records it with the order.

  - **Breaking:** add a nullable `jsonb` column `data` to each collection's membership table. `CollectionEntry` has a `data` field, which your own `CollectionStore` must store and return.
  - **Breaking:** a `RenditionTransform` of your own now receives `edits` and `ratio` when you use them, and must apply them or fail.

- [#566](https://github.com/thomasfosterau/pulpit/pull/566) [`0b3e3e1`](https://github.com/thomasfosterau/pulpit/commit/0b3e3e10d1b9755bc87b242354543e14c77a2846) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **A rendition cache.** `./Media`'s `cachedRenditions` wraps a `RenditionTransform` and keeps what it renders in the byte store, so an original is decoded once per width and format. A purge given the same store deletes the renditions with the original. `./Blobs`' `eraseBytes` does the same when you retry a purge's `bytesLeft`.

  **Renditions report their real size.** `renditions.serve` returned the width bucket, which was wrong for a smaller original. It now returns the rendition's own size, and serves an original narrower than a bucket once rather than once per bucket.

  - **Breaking:** a `RenditionTransform` returns `{ rendition, size }`, with `size` an `Option` of `{ width, height }`. `imageRenditions` already does; `imageSize` reads one from bytes.
  - **Breaking:** `serve` returns `{ rendition, size, format }`, without `width`.
  - Return the original's `width` from `fileOf` to avoid rendering a small image more than once.

  **Byte-store maintenance.** The new `./BlobMaintenance` has three resumable checks that report and never delete: `sweepPending` finishes or reports failed uploads, `checkBytes` finds missing or altered bytes, and `findUnreferenced` finds bytes no version references. `BlobStore` gains an optional `list`, which the cache and `findUnreferenced` need.

### Patch Changes

- Updated dependencies [[`79d5316`](https://github.com/thomasfosterau/pulpit/commit/79d53165550f4ceeb677d47adfcdc7b54cd31c4d), [`d69cb94`](https://github.com/thomasfosterau/pulpit/commit/d69cb94bb45d4a812b4e0d19670c1f71aef79cae), [`7cd52ed`](https://github.com/thomasfosterau/pulpit/commit/7cd52ed6435afcabf099ce93bdd96bcc61fd20a7), [`404e2c1`](https://github.com/thomasfosterau/pulpit/commit/404e2c1fef6535e96dc7b2e712c42243da90c736), [`0b3e3e1`](https://github.com/thomasfosterau/pulpit/commit/0b3e3e10d1b9755bc87b242354543e14c77a2846), [`e9d9188`](https://github.com/thomasfosterau/pulpit/commit/e9d9188e8abd626ae48239ec90a6502298202842), [`bbdac99`](https://github.com/thomasfosterau/pulpit/commit/bbdac99c64aeaf688c985e2d2903876a766b565c), [`7cd52ed`](https://github.com/thomasfosterau/pulpit/commit/7cd52ed6435afcabf099ce93bdd96bcc61fd20a7)]:
  - @thomasfosterau/pulpit@0.6.0

## 0.5.0

### Minor Changes

- [#561](https://github.com/thomasfosterau/pulpit/pull/561) [`efe9748`](https://github.com/thomasfosterau/pulpit/commit/efe974833051b885d4abd61afcb09600eb99bdb3) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Media uploads and renditions no longer trust the client.

  **The stored media type comes from the bytes.** `defineFileWrites` takes `identify`, which names a file's type from its bytes; `@thomasfosterau/pulpit-media/Uploads` has one, `identifyMediaType`. Without it, or for bytes it can't name, a file is stored as `application/octet-stream`. `fileUrl` gives no URL for a type a browser runs, SVG included.

  - **Breaking:** pass `identify: identifyMediaType`, or `trustDeclaredType: true` to keep storing what the client claims.
  - **Breaking:** `fileUrl` needs the file's `mediaType`. Pass `{ serveActive: true }` to keep serving SVG, HTML or XML.

  **Direct uploads.** `defineDirectUploads` lets a client send bytes straight to storage, through a `BlobStaging` area, and takes the content hash from what arrived. `confirmBytes` now confirms only bytes that hash to the version's `contentHash`.

  - **Breaking:** `BlobStore.signedUploadUrl` is gone: implement `BlobStaging` instead. If you signed uploads to a `blobKey`, check that the objects stored there match their keys.
  - **Breaking:** `BlobStore.head` returns a `contentHash`: the store's own SHA-256 of the object, or none.

  **A public image can't be hidden by private copies of it.** `renditions.serve` and `readable` take the `node` the image was found on and check it first; otherwise they page through the nodes that reference the bytes.

  - **Breaking:** `MediaReferences.referencing` takes `{ after, limit }` and returns each node once, in a stable order.

- [#564](https://github.com/thomasfosterau/pulpit/pull/564) [`b82d603`](https://github.com/thomasfosterau/pulpit/commit/b82d603ec1cdc67d0ba50a04d5ddf7519852d260) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `imageExtractor` records the displayed size of an AVIF or HEIF photo that carries its own rotation, which used to get no size.

  - **Breaking:** the `@thomasfosterau/effect-media` peer is now `^0.2.0`. Update it together with your backend (`effect-media-wasm`, `effect-media-sharp` or `effect-media-cloudflare`).

### Patch Changes

- Updated dependencies [[`efe9748`](https://github.com/thomasfosterau/pulpit/commit/efe974833051b885d4abd61afcb09600eb99bdb3), [`ffa2c7b`](https://github.com/thomasfosterau/pulpit/commit/ffa2c7b8f6bdf351a98577eeee594042bb421b75)]:
  - @thomasfosterau/pulpit@0.5.0

## 0.4.0

### Minor Changes

- [#543](https://github.com/thomasfosterau/pulpit/pull/543) [`fcdc4cb`](https://github.com/thomasfosterau/pulpit/commit/fcdc4cbf6c65c97b60ad4632caf5057a62933b62) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - First release: the kernel's media seams on effect-media. `imageExtractor` records an image's size and camera details, `withoutLocation` removes the location from its stored bytes, and `imageRenditions` serves resized versions on any effect-media backend.

### Patch Changes

- Updated dependencies [[`bdaa30a`](https://github.com/thomasfosterau/pulpit/commit/bdaa30a9c0e944ef609e6990b4f7c97f6e9cc182), [`7a7533a`](https://github.com/thomasfosterau/pulpit/commit/7a7533abfdcb3d07b86137234c8e48426207c436), [`557db3e`](https://github.com/thomasfosterau/pulpit/commit/557db3ec62b2835dc21f761d623e7fbb3e39f717), [`38c7c3e`](https://github.com/thomasfosterau/pulpit/commit/38c7c3e4420cf938023e21b0fa1a82afebe4b52e), [`ec6f31e`](https://github.com/thomasfosterau/pulpit/commit/ec6f31ea9b22be03c1be9d97c36593c5c1ac611b), [`d418ac0`](https://github.com/thomasfosterau/pulpit/commit/d418ac02525641b93aff8bfdecd2cbac606f3c7d), [`0810241`](https://github.com/thomasfosterau/pulpit/commit/081024130f7274d2f3e9cc6d231a0eab35ec71c5), [`50fc73b`](https://github.com/thomasfosterau/pulpit/commit/50fc73bc09959534692b42a302746f99ca6d021b), [`a534f4a`](https://github.com/thomasfosterau/pulpit/commit/a534f4a53033c91d3d56195c4ddfe36f50081b48), [`c53ff18`](https://github.com/thomasfosterau/pulpit/commit/c53ff1821ae48a2123878ba08831d428697cdaea), [`f2ace53`](https://github.com/thomasfosterau/pulpit/commit/f2ace5329c8fdb9e8dcf23659a2dcd805c097474), [`23828d5`](https://github.com/thomasfosterau/pulpit/commit/23828d542ea7182dc1e452d3630a4d43900cbbd9), [`668b0bd`](https://github.com/thomasfosterau/pulpit/commit/668b0bdeb8ff3cd6ed5ae0eeddbebbbfc14d769c), [`127c949`](https://github.com/thomasfosterau/pulpit/commit/127c9494c3ba7c8a8616513bfb840144e1e2325e), [`f2ace53`](https://github.com/thomasfosterau/pulpit/commit/f2ace5329c8fdb9e8dcf23659a2dcd805c097474), [`f2ace53`](https://github.com/thomasfosterau/pulpit/commit/f2ace5329c8fdb9e8dcf23659a2dcd805c097474), [`3b3ef2f`](https://github.com/thomasfosterau/pulpit/commit/3b3ef2f25428a64fa43f7223a09bf859d3ecb91a), [`32719b7`](https://github.com/thomasfosterau/pulpit/commit/32719b7dd87a565c0cdc5d2f0fcff140e8a69683), [`96fa329`](https://github.com/thomasfosterau/pulpit/commit/96fa32939a4b06268ffd8b0e533506185a6aad66), [`f2ace53`](https://github.com/thomasfosterau/pulpit/commit/f2ace5329c8fdb9e8dcf23659a2dcd805c097474), [`7e395d2`](https://github.com/thomasfosterau/pulpit/commit/7e395d2bf30d2a395886fcf74437b1037e31a903), [`96fa329`](https://github.com/thomasfosterau/pulpit/commit/96fa32939a4b06268ffd8b0e533506185a6aad66), [`82fb669`](https://github.com/thomasfosterau/pulpit/commit/82fb669a1e3ed2befa454306b9448af782d25598), [`f2b7810`](https://github.com/thomasfosterau/pulpit/commit/f2b7810134387d9f66a7273a268c1eb65302fe65), [`13c0b23`](https://github.com/thomasfosterau/pulpit/commit/13c0b235ee051b34bc7edc3671d0cd6888c7cc9f), [`e88844e`](https://github.com/thomasfosterau/pulpit/commit/e88844ef024c4b91133bebfec4d03451fa5f0c8a), [`b1d246f`](https://github.com/thomasfosterau/pulpit/commit/b1d246ff13513c717e79d9dfe836bd0b29d223cd)]:
  - @thomasfosterau/pulpit@0.4.0
