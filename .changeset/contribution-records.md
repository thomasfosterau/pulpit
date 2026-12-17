---
"@thomasfosterau/pulpit": minor
---

Add `./Contributions`: AI contribution records (which model did what to which version, locale, field or passage of a node), appended reviews, the records that apply at a version (`defineContributions(...).at`), the IETF AI-Disclosure roll-up (`disclosure`) and PROV-O JSON-LD (`toJsonLd`), over a new `ContributionStore` seam with an in-memory fake in `./testing`. The translation sweep's `direct` landing takes an optional `contributions: { record, agent }` to record each machine translation it lands.
