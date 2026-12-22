---
"@thomasfosterau/pulpit": minor
---

`./Registry` is an effect-domain ontology. An entry names its `Type` in place of `key` and `parent`, and `Registry.make(entries, { checks })` replaces `validateRegistry` and returns the entries with their `ontology`. `flaggedMembers`, `branchMembers` and `registryWireTypes` take the registry, and a branch is named by its root type, so `branchMembers` no longer needs the marker levels listed. `parent`, `root`, `indexByKey`, `branchOf` and `PickChildren` are gone (`PickBranch` replaces the last). To move, turn each `{ key: "posts", parent: parent("content") }` into `{ type: Type.make("posts", { supertypes: [Content] }) }`.
