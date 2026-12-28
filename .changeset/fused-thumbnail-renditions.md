---
"@thomasfosterau/pulpit-media": patch
---

**Renditions render through a fused thumbnail.** `imageRenditions` now renders a rendition with no edits and no ratio through effect-media's `Image.thumbnail` (effect-media 0.4.0): upright, no wider than the policy's width, never enlarged, encoded once. On a backend that shrinks as it reads — sharp, Cloudflare Images — the full-size pixels never reach the process, so a 12-megapixel phone photo renders on a Worker at the documented ~8-megapixel limit. A rendition with edits or a ratio crop still needs the pixels and decodes the whole original, as does a plain rendition on a backend without the fused operation (such as effect-media-wasm), where `Limits` still applies. The catalog moves to `@thomasfosterau/effect-media` ^0.4.0.
