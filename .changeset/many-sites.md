---
"@thomasfosterau/pulpit": minor
---

**Many sites on one install, first part.** The new `./Sites` module keeps a type's stores inside the site a request names. Each item records its site once when it is created, and another site's item is missing from every read and write. `CurrentSite` is a required service, so a program that forgets it doesn't compile. Paths, the resource cache, edges, tags and search ranking aren't separated yet: the guide lists what is. An install with one site changes nothing.
