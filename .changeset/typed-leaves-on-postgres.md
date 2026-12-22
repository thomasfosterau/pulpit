---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-pg": minor
---

A leaf declared as an effect-domain type runs on PostgreSQL. pulpit-pg's new `./Leaf` has `makeLeafLog`, the version log `Leaf.chain` takes beside effect-orm-domain's `InstanceRepository`, and `./LeafStore` gains `makeLeafStore`, the list and read store of one such leaf. pulpit-pg's effect-orm peers (`effect-orm`, `effect-orm-pg` and `effect-orm-domain`) move to `^0.7.0`, which accepts effect-domain 0.2.

In the kernel, a `Leaf` `Log`'s `versions` returns `LogRow`s, the metadata of each version, and the chain reads their content through effect-domain's `History`. A `versionChainConformance` harness can set `localised: false` for a chain with no locales.
