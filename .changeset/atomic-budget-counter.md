---
"@thomasfosterau/pulpit": minor
---

Make the counting write-budget counter atomic by default. `WriteCountStore` now requires `lock({ type, action, accountId })`, which `countingCounter` calls before `countSince` in the same transaction; implement the lock so it serialises spends for the key until the transaction ends. The previous check-then-act behavior is available as `unlockedCountingCounter`, with its concurrency race documented, for explicit opt-in only. Migration: add `lock` to every `WriteCountStore` implementation, and choose `unlockedCountingCounter` only where the race is acceptable.
