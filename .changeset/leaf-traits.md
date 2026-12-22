---
"@thomasfosterau/pulpit": minor
---

`./Traits` declares a leaf's axes as effect-domain traits: `Owned`, `Visible`, `Grouped`, `Drafted`, `moderated` and `editorial`, with the `Publish`, `Unpublish` and `Moderate` commands. `declarationOf(type)` gives the `type`, `access` and `editorial` of a `defineSubtype` definition, and `moderationOf(type)` the declaration `moderationHook` takes. A leaf made with `Leaf.make` from a moderated type is created `pending` and goes back there when an edit changes a reviewed field.

`moderationHook` now also re-reviews approved content when `restoreVersion` drops a `reReviewOn` column the restored version didn't have.
