---
"@thomasfosterau/pulpit": minor
---

Record which model made each embedding. `Embedder` now carries an `EmbeddingModel` (`model`, `provider`, `dimensions`, optional `inputType`); `EmbeddingStore.pending` and `write` take it, so a store keeps each vector's model and hands back every document whose vector came from another model, and a model change re-embeds the corpus through the usual sweep. `embedPending` fails `EmbeddingDimensionMismatch` on a vector of the wrong length. Stores and embedders must add the model: `makeInMemoryEmbeddingStore` tracks it (`models()`, `seed`).
