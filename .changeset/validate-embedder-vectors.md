---
"@thomasfosterau/pulpit": minor
---

Validate embedder vectors before storage. `embedPending` fails `InvalidEmbedding` when a vector contains `NaN` or an infinite component, alongside the existing count and dimension checks, and writes nothing. PostgreSQL vector literals reject non-finite components instead of silently coercing them to `0`.
