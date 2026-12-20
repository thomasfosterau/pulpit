---
"@thomasfosterau/pulpit": patch
---

Prevent `makeResourceCache` locale keys from colliding when an id contains U+001F: such ids now read as misses and their sets and deletes write nothing. Also refresh stale module documentation and share the clock-to-`Date` conversion helpers.
