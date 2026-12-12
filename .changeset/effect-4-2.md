---
"@thomasfosterau/pulpit": minor
---

Require Effect 4.2: the `effect` peer is now `^4.2.0`, and the kernel is built and tested against effect-auth 0.13 and effect-jsonapi 0.28. `Unauthorized` and `Forbidden` are still effect-auth's `Guard` errors, re-exported. `SubtypeResourceHandlersConfig` leaves out effect-jsonapi's new `metaNames`, which the handlers don't forward.
