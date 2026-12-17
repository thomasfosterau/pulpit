---
"@thomasfosterau/pulpit": minor
---

Record AI contributions for accepted translation proposals. `defineProposals` takes an `onAccept` hook, run after an accept in the same transaction; `./Translation`'s `recordAcceptedTranslation` is one, recording each machine-translated locale of the proposal (dated when it was submitted) at the accepted version, reviewed by the acceptor. `ContributionOps.record` takes an optional `at`.
