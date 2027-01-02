---
"@thomasfosterau/pulpit": minor
---

**The stores as services.** The new `./Stores` module has an Effect service for each store seam, with a ready-made store that any `define*` accepts and a layer that fills it, so an application can take a whole backend as one layer. A store nobody provides is a type error. Passing stores by hand works as before, and the two can be mixed. `./testing` has `makeInMemoryStores`, one layer that provides every in-memory store.
