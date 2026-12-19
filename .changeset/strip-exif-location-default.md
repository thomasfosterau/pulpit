---
"@thomasfosterau/pulpit": minor
---

Strip EXIF location from recorded media metadata by default. `defineMediaUploads` now records GPS coordinates only when the family declares `keepLocation: true`; the original upload bytes are unchanged.
