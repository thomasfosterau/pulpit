---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-pg": minor
---

**Image search.** The new `./ImageSearch` finds images by what they show, with or without alt text. You supply a model that embeds images and text in one space (an `ImageEmbedder`); `sweepImageEmbeddings` embeds the library a batch at a time from small renditions, and `imageSearchBranch` joins `hybridSearch` as one more branch. Images have their own model and vectors, so text search and its embeddings don't change.

- `renditionImages` shows the model what your `RenditionTransform` already renders.
- `withImageEmbeddings` wraps a `PurgeStore` so a purge deletes an image's vector with its bytes. Use it wherever you embed images.

**On PostgreSQL**, `@thomasfosterau/pulpit-pg/ImageEmbeddings` has `makeImageEmbeddingTable`, `makeImageEmbeddingStore` and `makeImageRanking`, with pgvector or `double precision[]` vectors. The ranking is exact, over every image the viewer may see.

`./Search` also exports `matchEmbeddings`, the check `embedPending` runs on a model's answer.
