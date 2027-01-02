---
"@thomasfosterau/pulpit-pg": minor
---

`./Stores`: `makeStores` builds a whole PostgreSQL backend from the tree and tables an application declares, and gives one layer that provides every store to the ready-made stores of `@thomasfosterau/pulpit/Stores`. The layer provides only the stores it has tables for, so a missing one is a type error.
