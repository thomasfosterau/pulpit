---
"@thomasfosterau/pulpit": minor
---

**Backends that can't do everything.** A store whose backend lacks an operation fails it with the new `./Stores` `Unsupported` error, and `unsupportedOf` finds that error in an operation's failure, whether the store was passed by hand or through its service. An application whose stores do everything has nothing new to handle. `versionChainConformance` takes the operations a backend leaves out (`unsupported`), and whether two saves at once are safe (`raceSafe`).
