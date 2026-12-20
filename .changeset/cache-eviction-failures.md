---
"@thomasfosterau/pulpit": minor
---

Breaking: surface failed cache evictions as `CacheEvictionFailed` after three bounded retries instead of swallowing them. `ResourceCacheSeam.set` / `delete`, `PurgeOps.purge` and `AccountErasureOps.erase` carry the widened error channel; value fills and reads remain best-effort. Cache-fronted leaves should use `afterFailure: "defect"` so a client or job retries a failed eviction.
