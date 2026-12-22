---
"@thomasfosterau/pulpit": minor
---

**The version-chain conformance suite is Effect-native.** Each `versionChainConformance` case is now an Effect that fails with the exported `ConformanceFailure`, so it runs through `@effect/vitest` with no Promise bridge.

**Breaking**, for a caller of `versionChainConformance`:

- `runner` is `{ describe, it }`, without `expect`. Pass `it: it.effect` from `@effect/vitest`, or `it: it.live` for a real database.
- `harness.make` is an Effect, not a function returning a Promise.
- `harness.run` returns an Effect, not a Promise of its `Exit`. Use `identity` for a chain that needs nothing, or provide its transaction.
- `dropState` and `raceNextAppend` on a `ConformanceChain` return an Effect.

**Node ids come from a cryptographic source.** An id the kernel mints (a hooked create that names none, a reference import) is still a version-4 UUID, now from Effect's `SecureRandom` over Web Crypto instead of `Random`. `Random.withSeed` no longer fixes it: pass `id`, or `mint` where an operation takes it.
