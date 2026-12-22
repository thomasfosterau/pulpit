---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-pg": minor
---

`./Leaf` declares a content leaf as an effect-domain type: `make` adds the create, edit, archive and restore commands to the application's aggregate, and `chain` is its version chain over any effect-domain backend. `./testing` gains `makeInMemoryLeafChain`, and `makeInMemoryVersionChain` now runs on effect-domain's in-memory backend. `@thomasfosterau/effect-domain` `^0.2.0` is a new required peer of the kernel, and pulpit-pg's peer moves to it.
