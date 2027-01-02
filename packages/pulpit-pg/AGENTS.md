# packages/pulpit-pg — `@thomasfosterau/pulpit-pg`

The kernel's tree-bound seams over the tables and views `@thomasfosterau/effect-orm-domain`'s `VersionTree` derives from an application's tree, on PostgreSQL: the `VersionChain` port, leaf, publication, document, path, search, proposal, edge, embedding, image-embedding, external-id, collection, reaction, tag, report, share link, social, membership and erasure stores, and the `ListFilter` → SQL renderer. The non-tree-bound stores sit beside them: the `WriteCountStore` (write budget), the `WorkingCopyStore` (autosave) and the `OutboxStore` / `InboxStore` / `PreferenceStore` (notifications). `src/internal/` holds the erased database client, the store-table group, the owner table, the node-id check and the shared row source.

## Boundary

- `src/` imports only `effect`, `@thomasfosterau/pulpit` and `@thomasfosterau/effect-orm(-pg, -domain)` (peers; effect-orm-domain brings its own peer, `@thomasfosterau/effect-domain`, which `src/` never imports); never a SQL driver (`@effect/sql-pg`, `pg`, PGlite) or `node:*`. The client is the application's: a store takes its `Client.Service` key. Tests may use the dev-only `@effect/sql-pg`, `@effect/sql-pglite` and `@electric-sql/pglite`.
- Import the kernel by name through its exports only, as `pulpit-wordpress` does ([its AGENTS.md](../pulpit-wordpress/AGENTS.md#boundary)).
- No pulpit vocabulary in effect-orm: the owner row, `proposedBy` and the list filter are spelled here. A capability it lacks is a change there, never a patch here.
- **Delegate the chain discipline.** Every `VersionChain` operation but `purge` is effect-orm-domain `VersionChain`'s own; map inputs and errors one to one and add nothing between the head read and the append. `versionChainConformance` proves it against the database. A leaf declared as an effect-domain type has the kernel's `Leaf.chain` over effect-orm-domain's `InstanceRepository`; only its `Log` and its `LeafStore` live here.

## Invariants

- **Errors map one to one** to the kernel's classes of the same name; `BrokenChain` stays a defect. Merging or renaming one changes the wire's 404 / 409 / 412.
- **A row that fails its own schema is a defect** (`Effect.orDie`), never a typed error in a store's `E`: the database and the code disagree (drift, a broken migration), which no caller can recover from. The same goes for a value the store fails to encode, and for `encodeBody` in `pulpit-wordpress`.
- **SQL `NULL` is converted at the kernel's edge.** effect-orm reads and writes it as `Option`; the kernel's `ColumnValue` spells it `null`. Rows and states cross through `src/internal/nulls.ts` and nowhere else.
- **`purge` is the only delete of version rows**: one identity-row delete scoped to the leaf's `type`, cascading through every level.
- **The SQL filter and the kernel's `evaluate` never disagree**; a node over a column the view lacks is `false`. The database suite checks both against `makeInMemoryLeafStore`.
- **A wire id never fails a query**: a non-canonical UUID names no node (`src/internal/node-id.ts`).
- **No view key has two sources**: `makeLeafStores` refuses such a tree at module load.
- **A new store joins `./Stores`**: its table in `SiteTables` (or a field of its own), its service in `PgServices` and its layer in `makeStores`. The compiler can't match the two lists, so `tests/database/stores.test.ts` uses every service.
- **Every leaf-shaped read goes through one row source** (`src/internal/rows.ts`); never re-spell a read per seam.
- **Locks are part of the contract**: `PathStore.claim`, `ProposalStore.lock` / `close` and `ReportStore.lock` / `close` lock `FOR UPDATE` and update only while open/pending; an edge's cardinality lock is `FOR NO KEY UPDATE` so it never blocks inserts; `addFollow` and `addBlock` share an advisory pair lock; an image vector is written holding a version that carries it `FOR KEY SHARE`, so a purge never leaves one behind.
- **A stored document is never rewritten** (`DOC-001`): `INSERT … ON CONFLICT DO NOTHING`, hashed by the database's `digest(document::text, 'sha256')`, pinned to the kernel's `canonicalText`.
- **A search branch ranks inside its scope** (`SEC-AUTH-ENUM-001`): the scope renders into the ranking statement's `WHERE`, never filters ranked ids after.
- **A pending invitation is not a membership**: membership reads filter `status = 'active'`.
- **Erasure deletes only what it is bounded to** ([docs/pulpit-pg.md](../../docs/pulpit-pg.md) lists the statements).
- **Stores never open a transaction or a connection**: every statement runs on the caller's client, inside its `db.transaction`.
- **A contributor is never dropped**: `proposedBy` without a column to record it dies (`ProposedByUnrecorded`).

## Tests

- `tests/database/` holds every store's suite, each checked against the kernel's in-memory fake. Under `test:unit` it runs on PGlite (`tests/fixtures/database.ts`: the fixture tree migrated once per worker, cloned per file); under `test:integration` the same files run on a PostgreSQL server. A case that holds two connections at once (the lock tests) runs on the server only (`describe.runIf(isServer)`).
- `test:integration`: `DATABASE_URL_TEST` names a server database, which the global setup migrates; else it builds its own on the `PG*` server and drops it after. CI runs it with a `postgres` service. Each case starts from truncated tables; the race faults are real rows and triggers.
- `tests/*.test.ts` need no database: the conformance suite over a fake chain, the filter's compiled SQL, and construction-time refusals.
- docgen `@example`s build the stores but never run them against a database.
