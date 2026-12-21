---
"@thomasfosterau/pulpit": minor
---

`create` takes `stable`: a leaf's permanent columns, written once and never versioned, such as the list an item belongs to. The version chain, `defineSubtype` and the in-memory fakes all accept it, and a `beforeAppend` hook is shown it. On PostgreSQL, `@thomasfosterau/pulpit-pg` stores it in the tree's `stableColumns`.
