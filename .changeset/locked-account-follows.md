---
"@thomasfosterau/pulpit": minor
---

Gate follows through `AccountVisibility.visible` and add opt-in locked-account approval. `follow` now answers `status: "following" | "pending"`; pending `follow_request` rows never satisfy the follower seam, and the target can list, approve or reject them. Hidden targets and hidden followers at approval fail `AccountNotVisible`. Without an `AccountVisibility` seam, the documented behaviour remains an open graph where `followers` protects only against anonymous and blocked readers.
