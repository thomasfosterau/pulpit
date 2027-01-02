# PostgreSQL seams

The module guide for [`@thomasfosterau/pulpit-pg`](../packages/pulpit-pg/README.md): its status, an end-to-end wiring, and each module's tables, statements and guarantees. The kernel-side contract each module fills is in [Seams](seams.md); each export's own contract is in its TSDoc.

## Status

Each module's state, and what comes next:

- **Landed:** the `VersionChain` port over effect-orm-domain's `VersionChain` ([`./VersionChain`](#versionchain)), passing the kernel's `versionChainConformance` against PostgreSQL; the `LeafStore` over the tree's leaf views and the owner table ([`./LeafStore`](#leafstore)), with the `ListFilter` → SQL renderer and the list order ([`./Filter`](#filter)), checked row by row against the kernel's in-memory store on PostgreSQL.
- **Landed:** leaves declared as effect-domain types ([`./Leaf`](#leaf)), their chain passing the same `versionChainConformance` against PostgreSQL.
- **Landed:** the live pointer, `PublicationStore` / `LiveView` and the gated store, over the tree's pointer level ([`./Publication`](#publication)), checked against the kernel's in-memory publication on PostgreSQL.
- **Landed:** the content-addressed `DocumentStore` ([`./Documents`](#documents)), its hashes checked against the kernel's `canonicalText` on PostgreSQL.
- **Landed:** the localised `LeafStore` over a tree's keyed views ([`./LeafStore`](#localised-leaves)), checked against the kernel's localised in-memory store on PostgreSQL.
- **Landed:** the `PathStore` over a path table per routable namespace ([`./Paths`](#paths)), checked step by step against the kernel's in-memory store on PostgreSQL.
- **Landed:** `SearchBranch` over a tree's leaf and branch views and over a gated leaf's live rows ([`./Search`](#search)), checked against the kernel's in-memory branch under every viewer's read scope on PostgreSQL.
- **Landed:** the localised live view and gated store of a publish-gated keyed leaf ([`./Publication`](#publication)), checked against the kernel's in-memory publication over a localised store on PostgreSQL.
- **Landed:** the `ProposalStore` ([`./Proposals`](#proposals)), checked against the kernel's in-memory store on PostgreSQL, its lock against a second transaction.
- **Landed:** the `EdgeStore` ([`./Edges`](#edges)), checked against the kernel's in-memory store on PostgreSQL, `members` through a leaf store's list and `countAt`'s lock against a second transaction.
- **Landed:** the `EmbeddingStore` ([`./Embeddings`](#embeddings)), checked against the kernel's in-memory store on PostgreSQL with `double precision[]` vectors; pgvector's form is pinned by unit tests.
- **Landed:** the `ImageEmbeddingStore` and `ImageRanking` ([`./ImageEmbeddings`](#imageembeddings)), checked against the kernel's in-memory fakes on PostgreSQL with `double precision[]` vectors; pgvector's form is pinned by unit tests.
- **Landed:** the `ExternalIdStore` ([`./ExternalIds`](#externalids)), checked against the kernel's in-memory store on PostgreSQL.
- **Landed:** the `CollectionStore` ([`./Collections`](#collections)), checked against the kernel's in-memory store on PostgreSQL.
- **Landed:** the `ReactionStore` ([`./Reactions`](#reactions)), checked against the kernel's in-memory store on PostgreSQL.
- **Landed:** the `TagStore` and `TagBranch` ([`./Tags`](#tags)), checked against the kernel's in-memory store on PostgreSQL.
- **Landed:** the `ShareLinkStore` ([`./ShareLinks`](#sharelinks)), checked against the kernel's in-memory store on PostgreSQL.
- **Landed:** the `SocialStore` ([`./Social`](#social)), checked against the kernel's in-memory store on PostgreSQL, a block racing a follow in two transactions.
- **Landed:** the `MembershipStore` and `GroupOwnerStore` ([`./Memberships`](#memberships)), checked against the kernel's in-memory stores on PostgreSQL.
- **Landed:** the `AreaRoleStore` ([`./AreaRoles`](#arearoles)), checked against the kernel's in-memory store on PostgreSQL.
- **Landed:** the erasure seams, `PurgeStore` and `AccountErasureStore` ([`./Erasure`](#erasure)), checked against the kernel's in-memory stores on PostgreSQL, the purge as the whole chain or nothing and the redaction marker.
- **Landed:** the `ReportStore` ([`./Reports`](#reports)), checked against the kernel's in-memory store on PostgreSQL, its lock against a second transaction and the purge cascade.
- **Landed:** the `WriteCountStore` ([`./Budgets`](#budgets)), with its advisory lock checked by `limit + 1` concurrent spends on a PostgreSQL server.
- **Landed:** the `WorkingCopyStore` ([`./WorkingCopy`](#workingcopy)), checked against the kernel's in-memory store on PostgreSQL.
- **Landed:** the `OutboxStore`, `InboxStore` and `PreferenceStore` ([`./Notifications`](#notifications)), checked against the kernel's in-memory fakes on PostgreSQL.
- **Landed:** every store in one layer ([`./Stores`](#stores)), its suite run over the stores by hand and through the layer on PostgreSQL.
- **Tests:** each store's database suite (`tests/database/`) runs on PGlite, PostgreSQL compiled to WebAssembly, under `test:unit`, and on a PostgreSQL server under `test:integration`; the cases that hold two connections at once run on the server only.
- **Next:** dropping the local guards once effect-orm ships them.

## End to end

One tree, its ports, and the kernel's leaf operations over them. `makePublications`' `@example` is the complete, runnable program (docgen type-checks and runs it):

```ts
const core = PgSchema.make("core");
const tables = VersionTree.tables(tree, { schema: core, root: { pointers: ["live"] } });
const views = VersionTree.views(tree, tables, { schema: core, pointers: { live: ["post"] } });
const owners = makeNodeOwnerTable({ schema: core, identity: tables.root.identity });
const app = Database.make("app", core, VersionTree.group(tables, views), owners);
class Db extends Client.Service<Db>()("app/Db", [app]) {}

const chains = makeVersionChains({ tree, tables, client: Db });
const gated = makePublications({
  views,
  pointer: "live",
  log: tables.pointers.live,
  live: views.pointers.live.leaves,
  owners: owners.table,
  client: Db,
});

const posts = defineSubtype({
  type: "post",
  access: ownedAccess({ draft: true }),
  chain: chains.post,
  leaves: gated.post.leaves,
  publication: { live: gated.post.live, facts: gated.post.facts },
  viewer,
  policy,
  followers,
  toResource,
});
// Every operation needs `Db`: run it inside the application's `db.transaction`.
```

An ungated leaf takes `makeLeafStores({ tree, tables, views, owners, client })[leaf]` as its `leaves` instead, and a localised one also passes `keyed` (see [`./Publication`](#publication)).

The stores can also come as one Effect layer, with the tree and tables named in one place: see [`./Stores`](#stores), and [wiring a backend](wiring-a-backend.md) for when to choose which.

## `./VersionChain`

`makeVersionChains({ tree, tables, client })` takes the tree, its `VersionTree.tables` and the application's database client (a `Client.Service` key), and returns one kernel `VersionChain<ChainError, Db>` per leaf, keyed by leaf name, ready for the kernel's `defineVersionChain` and `defineSubtype`'s `chain`.

```ts
import { Client, Database } from "@thomasfosterau/effect-orm";
import { Column, Migrator, PgSchema } from "@thomasfosterau/effect-orm-pg";
import { VersionTree } from "@thomasfosterau/effect-orm-domain";
import { makeVersionChains } from "@thomasfosterau/pulpit-pg/VersionChain";
import { defineVersionChain } from "@thomasfosterau/pulpit/VersionChain";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

// The models package: the ontology, with no database import beyond its columns.
const tree = VersionTree.define({
  work: { columns: { title: Column.text().nullable() } },
  post: {
    parent: "work",
    leaf: { body: Column.text().nullable() },
    keyed: { name: "locale", columns: { heading: Column.text().nullable() } },
  },
});

// The database package: the tables, and the database the migrator creates from them.
const core = PgSchema.make("core");
const tables = VersionTree.tables(tree, {
  schema: core,
  root: {
    versionColumns: {
      proposedBy: Column.text().nullable().named("proposed_by"),
      changeNote: Column.text().nullable().named("change_note"),
      minor: Column.boolean().notNull().default(false),
    },
  },
});
const app = Database.make("app", core, VersionTree.group(tables));
class Db extends Client.Service<Db>()("app/Db", [app]) {}

// The kernel's ports, one per leaf.
const chains = makeVersionChains({ tree, tables, client: Db });
const posts = defineVersionChain("post", chains.post);

const program = Effect.gen(function* () {
  const db = yield* Db;
  return yield* db.transaction(
    Effect.gen(function* () {
      const actorId = Option.some("u-author");
      const { id } = yield* posts.create({
        id: Option.none(),
        state: { title: "Hello", body: "…" },
        locales: { en: { heading: "Hello" } },
        actorId,
      });
      yield* posts.update({ id, patch: { title: "Hi" }, actorId, expectedVersion: 0n });
      return yield* posts.compare(id, 0n, 1n); // changes: { title: "Hello" → "Hi" }
    }),
  );
});

const sql = PgClient.layerConfig({ url: Config.redacted("DATABASE_URL") });
Effect.runPromise(program.pipe(Effect.provide(Db.layer({ app: sql }))));
// `Migrator.apply(app)` creates every table and view, through the same client.
```

What each port does, over the leaf's tables:

- **`create` / `update` / `restore` / `delete` / `restoreVersion` / `getVersion` / `history` / `head`** are effect-orm-domain `VersionChain`'s own, so the kernel's invariants (append-only at `N_max + 1`, never an upsert, no resurrection by a plain `update`, no partial restore, bounded history, the expected-version precondition checked against the head the append extends) are the chain's. Its errors map one to one onto the kernel's: `NodeAlreadyExists`, `NodeNotFound`, `VersionNotFound`, `StaleVersion`, `VersionConflict`; `BrokenChain` stays a defect.
- **State** is keyed by column field key across the leaf's whole path (a work's `title` and a post's `body` alike). A key that names no column of the path is not stored, and a column the state omits is `NULL` at create. Timestamps are the transaction's `now()` (the root version table's column default).
- **`actorId`** is the root version row's actor. **`locales`** is the leaf's keyed level (`keyed: { name: "locale", columns }` in the tree); `getVersion` returns it as `locales`, and omits the key for a version that carries none. A translated column is never a shared one: the tree rejects a key both levels of one path declare.
- **`stable`** (on `create` alone) is the leaf's permanent columns, the ones `VersionTree.tables`' `levels.<level>.stableColumns` declares: a list item's `listId`, say. They are written once, on the level's stable row, and no version carries them, so `getVersion`, `compare` and `restoreVersion` never show or change them. `./LeafStore` reads them beside the versioned columns, and filters and orders by them. Like state, a key that names no stable column of the path is not stored.
- **`proposedBy`** (the contributor whose accepted proposal a version applies, `./Proposals`) is the root version row's `proposedBy` extra: declare `root.versionColumns: { proposedBy }` in `VersionTree.tables` to accept proposals. An update carrying one over a tree without that column dies (`ProposedByUnrecorded`) rather than drop the contributor.
- **`changeNote` / `minor` / `versions`** use the nullable root extras `changeNote` and `minor` (normally non-null with default `false`). Declare both in `root.versionColumns`, as above, to record change notes and minor edits. The raw `versions` enumeration's keyset order matches the in-memory chain (timestamp to JavaScript `Date` millisecond precision, then id and version), and its `modifiedAt` subquery ignores minor versions. A write carrying metadata its tree cannot record fails `ChangeMetadataUnrecorded`; reads over a tree without the columns default to no note and a substantive edit. Editorial columns themselves remain ordinary versioned leaf columns.
- **`purge(id)`** deletes the node's identity row, scoped to the leaf's `type`, which cascades through every level of its chain: [`./Purge`](erasure.md#purge)'s erasure. A no-op for an unknown id or another leaf's node.

No operation opens a transaction: each requires the application's client, the kernel's `R`, and runs on its open transaction, so the caller's `db.transaction` is the boundary (and rolls back a `VersionConflict`'s aborted transaction).

**Entry points:** `makeVersionChains`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Leaf`

A leaf declared as an effect-domain type (the kernel's [`Leaf.make`](history-and-review.md)) is stored by effect-orm-domain: `OntologyTree.make` derives its tables from the type, and `InstanceRepository.layer` is its aggregate's `Repository` and `History`. This module adds what is Pulpit's own.

```ts
const stored = OntologyTree.make(Posts, { tables: { schema: content } });
const views = VersionTree.views(stored.tree, stored.tables, { schema: content });

const posts = Leaf.make(Posts, Post);
const chain = Leaf.chain(posts, {
  log: makeLeafLog({ type: posts.type, ...stored, client: Db }),
});
const leaves = makeLeafStore({ type: posts.type, ...stored, views, owners, client: Db });

// What the chain requires, over the application's database layer.
const ContentLive = Layer.mergeAll(
  SqlTransaction.layer,
  SqlOutbox.layer(),
  InstanceRepository.layer(Posts, { ...stored, client: Db }),
);
```

- **`makeLeafLog({ type, tables, leaves?, client })`** is the chain's `Log`. `versions` lists the root version rows of the leaf's nodes, newest first. `purge` is the one identity-row delete, scoped to the leaf, that cascades through its chain.
- **`makeLeafStore({ type, ...stored, views, owners, relations?, client })`**, in [`./LeafStore`](#leafstore), is the leaf's `LeafStore`: `makeLeafStores` for the one type, found by name because an `OntologyTree`'s leaves are named at run time. A type with no view throws a `VersionTreeError` at module load.
- **Leaves can share an aggregate.** `InstanceRepository.layer` takes the application's aggregate, once, however many leaves `Leaf.make` makes of its types. Each leaf's log and store see only its own nodes.
- **A localised type needs nothing more.** `OntologyTree.make` gives a type with translatable fields a `locale` level, and `makeLeafStore` reads it as [a localised leaf](#localised-leaves). A locale's row shows its own text, and the base locale's for a field it lacks; its lineage is in the `derivedFrom`, `derivedFromRevision` and `derivation` columns. The level's own bookkeeping columns stay hidden. One limit: a locale that sets a field to `null` is stored as lacking it, so it reads the base locale's value.
- **Leave `Audit.createdAt` out of a leaf's type.** The version tables already date every version, and the views expose the first one as `createdAt`, so `VersionTree.views` refuses a type that declares its own.
- **A field with a default needs its column named.** `Column.fromSchema` can't infer one through a decoding default, so pass it in `OntologyTree.make`'s `columns`.

The database suite runs the kernel's `versionChainConformance` through `InstanceRepository`, and checks that leaves sharing an aggregate never read, list or purge each other's nodes.

## `./LeafStore`

`makeLeafStores({ tree, tables, views, owners, client, relations })` returns one kernel `LeafStore<LeafRow, StoreError, Db>` per leaf view, ready for `defineSubtype`'s `store`. `views` is `VersionTree.views(tree, tables, { schema })`, `owners` the owner table, and `relations` (optional) the sets its filters may read, by name:

```ts
import { eq, membersWhere } from "@thomasfosterau/pulpit/Filter";
import { tableRelation } from "@thomasfosterau/pulpit-pg/Filter";
import { makeLeafStores, makeNodeOwnerTable } from "@thomasfosterau/pulpit-pg/LeafStore";

const views = VersionTree.views(tree, tables, { schema: core });
// core.node_owner: node_id → node.id (cascading), owner_id. Declare it in the
// database (`Database.make(…, owners)`), so the migrator creates it.
const owners = makeNodeOwnerTable({ schema: core, identity: tables.root.identity });

// The application's own follow table: its rows, tested by their `ownerId`.
const relations = { follows: tableRelation(follows, "ownerId") };

const stores = makeLeafStores({ tree, tables, views, owners: owners.table, client: Db, relations });

// The follower seam names that relation, so a list reads it as a subquery, never an array.
const followers = {
  isFollower: (follower: string, owner: string) => /* a one-row read */ Effect.succeed(false),
  following: (follower: string) => membersWhere("follows", eq("followerId", follower)),
};

// defineSubtype({ type: "post", chain: chains.post, store: stores.post, access: ownedAccess({ draft: true }), followers, … })
```

What each store does, over the leaf's view:

- **Rows** are the view's (`id`, the head's `version` and `action`, the identity extras, every level's columns from the branch root down, `timestamp`, `createdAt`) with the node's owner LEFT JOINed in as `ownerId`, the column `ownedAccess` reads. `columns` is that key set. A node with no owner row has a `NULL` owner, which the kernel reads as none.
- **`get` / `getMany`** are `id = $id` / `id IN (…)` reads with a `LIMIT`. An id that is no canonical UUID (the identity table's type) names no node: none, or omitted, never a query error. The `VersionChain` ports answer one the same way (`NodeNotFound` / `VersionNotFound`).
- **`list`** renders its `ListFilter` with [`renderListFilter`](#filter), orders by [`renderListOrder`](#filter) and pages by `LIMIT` / `OFFSET`. By default it reads the unpaged total off `count(*) OVER ()`, so a page past the end reports `total: 0`. With `total: false`, it omits the window, reads `limit + 1` rows and returns the first `limit` with `more` instead.
- **`distinct`** reads one column's distinct non-`NULL` values, by code point, over the same rows, with the distinct count by default and the same `total: false` / `more` opt-out. A column that decodes to no string has none.
- **`listLocalised`** reads none over a leaf with no keyed view; a keyed leaf's is [below](#localised-leaves).
- **`ownerOf` / `stampOwner`** read and insert the owner row.
- **Every read and write runs in the caller's transaction**: no store opens a connection or a transaction, so a handler's `db.transaction` covers the chain write, the owner stamp and the read back.

### Localised leaves

A leaf with a keyed level (`VersionTree.define`'s `keyed: { … }`, the kernel's locale level) gets a keyed view from `VersionTree.views` (`views.keyed[leaf]`), and `makeLeafStores` reads it with nothing more to pass: `views` carries it. Its store is the kernel's localised `LeafStore` ([Seams → `LeafStore`](seams.md#leafstorerow-e-r-the-current-version-view), "A localised leaf's view"):

- **`columns`, `list` and `distinct`** read the keyed rows, one per `(id, locale)` and one `NULL`-locale row for a node with no locale, so the filter's `locale([…])` arm renders over the `locale` column and a translated column (an aliased expression in the view) filters, orders and reads distinct values like any other. A node with two locales is two rows, and counts twice in `total`.
- **`get` / `getMany`** read the shared row, one per node, as for an unkeyed leaf. On a leaf declared as an effect-domain type it holds the base locale's text.
- **`listLocalised({ locales, … })`** reads, per node, the row of its most preferred carried locale (`DISTINCT ON (id) … WHERE locale = ANY($locales) ORDER BY id, array_position($locales, locale)`), then the filter, order and page over those rows. Tags match exactly (`en` is not `en-AU`; the kernel's `localeChain` widens a request before it reaches here); a node carrying none of them is absent, and an empty `locales` reads none.

The database suite runs every read here against the kernel's `makeInMemoryLeafStore(chain, { localised: true })` over the same writes, a dropped locale included.

**The view-merge trap is refused at module load.** A tree view merges its sources by key (`{ ...identityExtras, ...levels, timestamp, createdAt }`), so a key two sources share keeps the later silently: an identity `slug` shadowed by a level's `slug`, or a level column named `createdAt` shadowed by the birth timestamp. `makeLeafStores` throws a `VersionTreeError` naming both sources instead, for any key an identity extra, a level on the leaf's path and the view's own projection (`id`, `version`, `action`, `timestamp`, `createdAt`, `ownerId`) share.

**Entry points:** `makeLeafStores`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Publication`

A publish-gated leaf (the kernel's `publication: { live, facts }`) over effect-orm-domain's pointer level: declare the pointer in `VersionTree.tables` (`root: { pointers: ["live"] }`) and its leaves in `VersionTree.views` (`pointers: { live: ["post"] }`), then

```ts
import { makePublications } from "@thomasfosterau/pulpit-pg/Publication";

const gated = makePublications({
  views,
  pointer: "live",
  log: tables.pointers.live,
  live: views.pointers.live.leaves,
  // A publish-gated leaf with a locale level (optional): its keyed head and pointer views.
  keyed: { views: views.keyed, live: views.pointers.live.keyed },
  owners: owners.table,
  client: Db,
});

// defineSubtype({ type: "post", chain: chains.post, store: gated.post.leaves,
//   publication: { live: gated.post.live, facts: gated.post.facts }, … })
```

- **`facts`**, the `PublicationStore` over the append-only `live_pointer` log: `record` appends a fact (`version` `NULL` for an unpublish; `at` in the future schedules it); `effective(id)` is the latest by `seq` whose `at <= now()`; `facts(id, limit)` is the node's facts in record order; `scheduled(ids)` is, per node and in one read, the latest-recorded fact naming a version whose `at` is still ahead and that no later record overtakes (`DISTINCT ON (id) … NOT EXISTS (a later fact with at <= this at)`), the kernel's own SQL sketch.
- **`live`**, the `LiveView`: `get` / `getMany` read the row at the effective fact's version, with that version as its `version`, the head's `action` (a tombstone hides it too), `draft = false` and the fact's `at` as `publishedAt`; `list` / `distinct` read the `UNION ALL` of the head rows matching `headFor` (the viewer's own) and the live rows of every other node, under the same filter, order and page as `./LeafStore`. `publishedAt <= now()` is the gate the kernel's `isPubliclyServeable` reads (`CACHE-AUTH-005`).
- **`leaves`**, the gated current-version store: the head rows with `draft` computed as `NOT EXISTS (a live row)`, a stored draft column ignored, as [Seams → the live pointer](seams.md#publicationstoree-r-and-liveviewrow-e-r-the-live-pointer) asks.
- **`searchBranch(options)`**, the leaf's [`SearchBranch`](#search), one value for every viewer: each request ranks the rows `live.list` reads for its `headFor` (per node, its head when it matches `headFor`, else its live row). Pass the kernel's `searchHeadFor(leaf, viewer)` as `headFor`, the choice the leaf's `list` makes: every head on a head-reading rung, the viewer's own on an owned leaf, none for a reader. So a reader's search never scores a head's unpublished text, and an owner's finds their own.

**A localised gated leaf**: a leaf with a keyed level, listed under the pointer in `VersionTree.views` (`pointers: { live: ["post"] }` derives `views.pointers.live.keyed.post` beside its leaf view), reads one row per locale once `keyed` names both its keyed head view (`views.keyed`) and the pointer's keyed view; a leaf named on one side only is a `VersionTreeError` at module load.

- `live.list` / `distinct` read, per node, the locale rows of its head when its **shared** head matches `headFor` (as the kernel's `LiveView` reads it), else those of its live version: the `UNION ALL` of the keyed head rows of the matching nodes and the keyed live rows of every other.
- `live.listLocalised` picks each node's most preferred carried locale over those same rows, then the filter, order and page, as [`./LeafStore`'s](#localised-leaves) does. A reader sees the live version's locales, an owner their head's.
- `live.get` / `getMany` read the shared live row, one per node.
- `leaves` is the localised store over the keyed head rows, `draft` computed as "no live row".
- `searchBranch` still ranks the shared rows, one hit per node, since a search hit is a node.

An unkeyed gated leaf's `listLocalised` reads none on both. An id that is no canonical UUID names no node and has no facts.

**Entry points:** `makePublications`, `Publications`, `PublishGated`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Documents`

The kernel's content-addressed `DocumentStore` ([Seams → `DocumentStore`](seams.md#documentstoredocument-e-r-the-content-addressed-document-store), `DOC-001`): one table per document family, built by `makeDocumentTable({ schema, name })`, with the hash the database generates to the kernel's contract:

```sql
hash bytea PRIMARY KEY GENERATED ALWAYS AS (digest(document::text, 'sha256')) STORED,
document jsonb NOT NULL
```

`digest` is pgcrypto's (its immutable `text` overload): a migration must `CREATE EXTENSION pgcrypto` before the table. `makeDocumentStore({ table, document, client })` binds the store, `document` the family's schema (a document read back that fails it is a defect):

- **`put`** is `INSERT … ON CONFLICT DO NOTHING RETURNING encode(hash, 'hex')`: `{ hash, inserted: true }` for a first insert; for a document already stored, or equal to one under the canonical text (a reordering), nothing is written and the hash is Postgres's own, `encode(digest($document::jsonb::text, 'sha256'), 'hex')`, `inserted: false`. A stored row is never rewritten. The document is bound as its JSON text cast to `jsonb`, so a JSON `null` document is stored as `'null'`, never SQL `NULL`.
- **`get` / `getMany`** read by `hash` (`getMany` one `IN (…)` read); a string that is no `DocumentHash` names no document.
- **The first-insert hook** (website's embedding enqueue) is the kernel's `onDocumentInsert(store, hook)` over this store, with `EmbeddingStore.enqueue` in the same transaction; this package adds no hook of its own.

The database suite puts the same documents through this store and the kernel's `makeInMemoryDocumentStore` (whose hash is `canonicalText`'s) and checks every hash agrees, escapes, key order and exponent-free numbers included.

**Entry points:** `makeDocumentTable` and `makeDocumentStore`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Paths`

The kernel's `PathStore` ([Seams → `PathStore`](seams.md#pathstoree-r-the-path-table)) for `routable`: one path table per routable namespace, `makePathTable({ schema, name, identity })`, `(path PRIMARY KEY, node_id → node.id ON DELETE CASCADE, canonical)` with a partial unique index (`node_id WHERE canonical`) holding at most one canonical row per node. `makePathStore({ table, client })` binds it:

- `lookup(path)` is the row by key, `canonicalOf(id)` the node's canonical row, `canonicalOfMany(ids)` their canonical rows in one `node_id IN (…)` read, and `release(id)` deletes the node's canonical row and keeps the aliases.
- `claim(id, path)` is the uniqueness pre-check, then the claim. It reads the row at `path` `FOR UPDATE` and fails `PathTaken` when another node holds it canonically, **before writing anything**; it then turns the node's previous canonical row into an alias and upserts `path` as its canonical row, over an alias at `path` (the node's own, which a revert promotes, or another node's, which the claim takes over). The upsert is guarded by the key: `ON CONFLICT (path) DO UPDATE … WHERE NOT canonical OR node_id = $id`, so a concurrent claim that took the path after the check makes this one `PathTaken` instead of overwriting it (the database suite races two). The caller's transaction then rolls back the alias it made, as `routable` rolls back the append.
- `PathTaken` names the path, never the holder. An id that is no canonical UUID holds no path. Every call runs in the caller's transaction.

A node-level slug on the identity table (`identityColumns: { slug }`) is a different thing: `makeLeafStores` refuses one that shares a key with a level column (the view-merge trap).

**Entry points:** `makePathTable` and `makePathStore`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Proposals`

The kernel's `ProposalStore` ([seams.md → `ProposalStore`](seams.md)), over one proposal table.

- **`makeProposalTable({ schema, root: tables.root, name? })`** is the seam's schema (`proposal` by default).
  - `target_node_id` references the identity row, and `(target_node_id, applied_version)` the root version an accepted proposal produced. Both cascade, so `purge` takes a node's proposals with it.
  - `state` is CHECKed to the four statuses, and `submitted_at` defaults to `now()`.
  - `author_id`, `target_node_id` and the pending rows are indexed.
- **`makeProposalStore({ table, root, owners, client })`** binds the store, every call in the caller's transaction.
  - **`get` and `list`** join the identity table for `targetType` and LEFT JOIN the owner table for `targetOwnerId`. The target's head version is a correlated `(SELECT MAX(version) … WHERE id = target_node_id)`.
  - **`list`** renders its filter through [`./Filter`](#filter), orders `submitted_at DESC, id DESC`, and reads the unpaged total off `count(*) OVER ()` by default, or one extra row and `more` with `total: false`.
  - **`lock`** is the row `FOR UPDATE OF` the proposal alone, so two decisions on one proposal serialise.
  - **`close`** updates only a `pending` row.
  - **`mintId`** is `gen_random_uuid()`.
  - **`eraseAuthor`** is one CTE over at most `limit` of the account's rows (`ORDER BY id`). It deletes those it wrote that aren't `accepted`, rewrites `author_id` / `decided_by` to the replacement on the rest, and answers how many rows changed.
  - An id that is no canonical UUID names no proposal.

The database suite checks every method against the kernel's `makeInMemoryProposalStore` over the same writes, the composite foreign key, and the lock against a second transaction's `FOR UPDATE NOWAIT`.

## `./Reports`

The kernel's `ReportStore` ([seams.md → `ReportStore`](seams.md#reportstoree-r-the-member-report-table)): member reports against a tree's nodes, the moderation queue `./Moderation`'s `defineReports` files into and resolves from.

- **`makeReportTable({ schema, identity: tables.root.identity, name? })`** is the seam's schema (`report` by default).
  - `target_node_id` references the identity row and cascades, so `purge` takes a node's reports with it.
  - `status` is CHECKed to `open`, `resolved` and `dismissed`, and a second CHECK holds `resolved_at` and `resolved_by` `NULL` exactly on an open row. `filed_at` defaults to `now()`.
  - `reporter_id`, `target_node_id` and the open rows (`filed_at DESC, id DESC WHERE status = 'open'`, the queue's order) are indexed.
- **`makeReportStore({ table, identity, client, relations? })`** binds the store, every call in the caller's transaction. `relations` are the sets `list`'s filter may read, for [an area's moderators](participation.md#moderating-an-area).
  - **`get`, `lock` and `list`** join the identity table for `targetType`.
  - **`list`** renders its filter over `id`, `reporterId`, `targetId`, `targetType` and `status` through [`./Filter`](#filter), orders `filed_at DESC, id DESC`, and reads the unpaged total off `count(*) OVER ()` by default, or one extra row and `more` with `total: false`. A default page past the end has no row to carry the total, so it counts the matching rows again.
  - **`lock`** is the row `FOR UPDATE OF` the report alone, so two resolutions of one report serialise.
  - **`close`** updates only an `open` row, and **`closeOpen`** every `open` row against one target, in one `UPDATE … RETURNING`, answering how many it closed.
  - **`mintId`** is `gen_random_uuid()`.
  - **`eraseReporter`** is one CTE over at most `limit` of the account's rows (`ORDER BY id`). It deletes the reports the account filed, rewrites `resolved_by` to the replacement on the others it resolved, and answers how many rows changed.
  - An id that is no canonical UUID names no report.

The database suite checks every method against the kernel's `makeInMemoryReportStore` over the same writes, the CHECKs, the lock against a second transaction's `FOR UPDATE NOWAIT`, and the purge cascade.

## `./Budgets`

The kernel's `WriteCountStore` ([seams.md → `WriteCountStore`](seams.md#budgetcountere-r-and-writecountstoree-r-the-write-budget-counter)), over a family's own rows.

- **`makeWriteCountStore({ table, accountId, createdAt, type?, action?, client })`** binds the application's table and its author/timestamp columns, plus the type/action columns when one table holds several families or actions. Index the filtered columns, with the timestamp last.
- **`lock`** takes `pg_advisory_xact_lock` on a hash of the table's schema-qualified name and the full `(type, action, accountId)` key, held until the caller's transaction ends. **`countSince`** then counts the matching rows at or after `since`; the write's own row is the spend.
- Under READ COMMITTED, a waiter's count sees the row committed before its lock wait ended. REPEATABLE READ and SERIALIZABLE keep the transaction's earlier snapshot, so they need a counter row rather than this counting shape.

The database suite checks counts and windows against the kernel's in-memory store. Its server-only case fires `limit + 1` concurrent spends and asserts exactly `limit` succeed and commit rows.

**Entry points:** `makeWriteCountStore`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./WorkingCopy`

The kernel's `WorkingCopyStore` ([seams.md → `WorkingCopyStore`](seams.md#workingcopystoree-r-the-autosave-buffer)): one editor's autosave buffer per `(node_id, user_id)`, outside the version chain, so nothing in it is ever a version.

- **`makeWorkingCopyTable({ schema, identity, accounts?, name? })`** (`working_copy` by default) builds the table: `node_id` references the identity row and cascades (purging a node takes its copies with it), `user_id` references `accounts`, cascading, when given; `patch` (`jsonb`), `base_version` (`bigint`) and `saved_at` (`timestamptz`). Primary key `(node_id, user_id)`, indexed on `user_id`.
- **`makeWorkingCopyStore({ table, client })`** binds the store, every call in the caller's transaction:
  - **`put`** is `INSERT … ON CONFLICT (node_id, user_id) DO UPDATE`, replacing any earlier copy under the key.
  - **`get`** reads the copy, or none; **`discard`** deletes it, idempotently.
  - **`eraseAccount(userId, limit)`** deletes at most `limit` of the account's copies (by key) and counts them (`PERF-DB-001`).
- A node id that is no canonical UUID names no node: `put` writes nothing, `get` answers none, `discard` deletes nothing.

The database suite runs the same calls through this store and the kernel's `makeInMemoryWorkingCopyStore` and checks every answer agrees. It also checks the malformed-id behaviour and that purging a node or deleting an account cascades.

**Entry points:** `makeWorkingCopyTable`, `makeWorkingCopyStore`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Notifications`

The kernel's `OutboxStore`, `InboxStore` and `PreferenceStore` ([seams.md → the notification tables](seams.md#outboxstorekind-e-r-inboxstorekind-e-r-and-preferencestoree-r-the-notification-tables)): an outbox of content events written in the triggering write's own transaction, an inbox keyed by the event's id, and per-account preferences. None applies policy or opens a transaction; each fails only with its `E`.

- **`makeOutboxTable({ schema, accounts?, name? })`** (`outbox` by default) builds the event table: `id` (a random UUID), `kind`, `recipient_id` and `actor_id` (referencing `accounts`, cascading, when given), the subject as `subject_tag` (`Node | Account`), `subject_type` (the leaf type, `NULL` exactly on an `Account` row, CHECKed) and `subject_id`, `at` (`DEFAULT now()`) and `processed_at` (nullable). Indexed on `(processed_at, at, id)` for `pending` and on `(recipient_id, at DESC, id DESC)` for the inbox's reads.
- **`makeInboxTable({ schema, outbox, name? })`** (`inbox` by default) is keyed by `event_id` (the primary key, referencing the outbox row and cascading) with `read_at` nullable.
- **`makePreferenceTable({ schema, accounts?, name? })`** (`preference` by default) is keyed by `account_id` (referencing `accounts`, cascading, when given) with `channels` and `muted_kinds` (`text[]`).
- **`makeOutboxStore({ table, client })`**: **`enqueue(drafts, at)`** inserts one row per draft in one statement, minting each id with `gen_random_uuid()` and stamping `at` — inside the caller's transaction, so a write that rolls back notifies nobody. **`pending(limit)`** reads the unprocessed rows oldest first (`at ASC, id ASC`). **`markProcessed(ids)`** stamps `processed_at`, idempotently.
- **`makeInboxStore({ outbox, table, client })`**: **`add(event)`** is `INSERT … ON CONFLICT (event_id) DO NOTHING`, answering whether a row went in. **`list`** pages a recipient's entries newest first (`at DESC, id DESC`), optionally unread only, with the unpaged total (a page past the end counts the matching rows again). **`markRead(recipientId, ids, at)`** is one `UPDATE … FROM` the outbox that stamps only that recipient's unread entries among `ids`, answering how many changed. **`unreadCount`** counts the recipient's unread entries.
- **`makePreferenceStore({ table, client })`**: **`get`** reads the account's stored preferences, or none when it never set any; **`set`** upserts them.
- An event id that is no canonical UUID names no event: `add` answers `false` and `markRead` counts nothing for it.

The database suite runs the same calls through these stores and the kernel's `makeInMemoryOutbox`, `makeInMemoryInbox` and `makeInMemoryPreferenceStore` and checks every answer, every page and every count agrees. Beyond the fakes, it checks that a write that rolls back enqueues nothing, the malformed-id behaviour, and that deleting an account cascades its outbox rows and inbox entries.

**Entry points:** `makeOutboxTable`, `makeOutboxStore`, `makeInboxTable`, `makeInboxStore`, `makePreferenceTable`, `makePreferenceStore`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Edges`

The kernel's `EdgeStore` ([seams.md → `EdgeStore`](seams.md)), one table per edge family.

- **`makeEdgeTable({ schema, name, identity, ends, columns?, uniqueKey? })`** is the seam's schema:
  - `id` (a random UUID) and `createdAt` (`created_at DEFAULT now()`);
  - one indexed `uuid` column per end (`ends`: field key → column name), each referencing the identity row and cascading;
  - the family's own `columns`;
  - a unique key over `uniqueKey`, `NULLS NOT DISTINCT`.
- **`makeEdgeStore({ table, ends, uniqueKey?, identity, owners, client })`** binds the store. `ends` is the family's ends by alias, each the edge column and the endpoint leaf's view.
  - **The join.** `list`, `countAt`, `members` and `countBy` read the edge table INNER JOINed with each end's rows (its view, the owner joined in) under the end's alias. An edge whose end has no view row is never read. The family's filter renders through [`./Filter`](#filter) over the edge's columns (bare) and each end's (`alias.column`: `subject.ownerId`, `object.action`).
  - **`list`** orders `created_at, id`, with the window total by default (`0` for an empty page), or one extra row and `more` with `total: false`.
  - **`countAt`** first locks the node: `SELECT 1 FROM <identity> WHERE id = $node FOR NO KEY UPDATE`. That is not `FOR UPDATE`, which would block every insert keyed to the node; under the caller's READ COMMITTED transaction, two creates at one node serialise.
  - **`members`** is that join as a subquery (`SELECT e.<column> … WHERE e.<other>::text IN ($ids) AND <where>`), reading nothing: a `MemberSet` naming a relation of the store's `relations`, which the leaf store behind `memberFilter` / `nonMemberFilter` must be given.
  - **`countBy`** is one `GROUP BY` read.
  - **`existing`** matches the unique key `IS NOT DISTINCT FROM`. **`insert`** is `ON CONFLICT DO NOTHING RETURNING id`.
  - **`closeValidity(id, column, to)`** sets that one column (`EDGE-002`).
  - An id that is no canonical UUID names no edge and no node.

The database suite checks every method against the kernel's `makeInMemoryEdgeStore` over the same writes, under filters over the edge and each end. It also renders `members` through a leaf store's list, checks the unique key with a `NULL` in it, and runs `countAt`'s lock against a second transaction (a second lock fails `NOWAIT`; an insert keyed to the node goes through).

## `./Embeddings`

The kernel's `EmbeddingStore` ([seams.md → `SearchBranch` and `EmbeddingStore`](seams.md#searchbranche-r-and-embeddingstoree-r-search-and-embeddings)): the embedding queue and the vectors of one document family ([`./Documents`](#documents)).

- **`makeEmbeddingTables({ schema, name, documents, vector })`** builds two tables, each keyed by the document's `hash` and referencing the document table `ON DELETE CASCADE`, so purging a document takes its queue row and vector with it:
  - `${name}_queue`: `hash`, `queued_at` (`DEFAULT now()`, indexed) and a nullable `discarded_at`;
  - `${name}_vector`: `hash`, `embedding`, and the model that made it: `model`, `provider`, `dimensions`, a nullable `input_type` and `embedded_at` (`DEFAULT now()`), indexed on `(model, provider, dimensions)`. One vector per document: a re-embed replaces the row.
  - `vector` picks the column: `{ kind: "pgvector" }` is pgvector's `vector` with no fixed dimensions (declare `Pgvector.extension` in the database), so a model of other dimensions needs no migration; `{ kind: "float8" }` is `double precision[]`, for a database without the extension.
- **`modelMatches(tables, model)`** is the condition that a vector came from `model`. A vector `SearchBranch` puts it in its `WHERE`, so a ranking never mixes models; a document still holding an older model's vector is left to the other branches until the sweep re-embeds it.
- **`makeModelIndex(name, tables, model, distance)`** is a partial HNSW index over one model's vectors, cast to its dimensions (`(embedding::vector(n))`, which pgvector needs to index). Declare one per model the application searches, and order the branch by the same cast under `modelMatches`.
- **`makeEmbeddingStore({ tables, documents, client })`** binds the store, every call in the caller's transaction.
  - **`enqueue(hash)`** inserts the queue row unless the document already has a vector. On a conflict it requeues only a discarded row (`DO UPDATE … WHERE discarded_at IS NOT NULL`), so it is idempotent.
  - **`pending(limit, model)`** is one read: the undiscarded queue rows, oldest `queued_at` first, then (the sweep) stored documents with no queue row and no vector from `model` (none, or another model's: id, provider, dimensions or input type differ), by hash; at most `limit`, and nothing for a limit below one.
  - **`write(vectors, model)`** is one CTE: it upserts each vector with its model and `embedded_at = now()` (`ON CONFLICT (hash) DO UPDATE`) and deletes the queue rows it wrote. A vector is bound as its text literal, cast to `vector` or `float8[]`; a non-finite component is a defect, never coerced to `0`.
  - **`discard(hashes)`** marks each row discarded, inserting one for a swept document, so `pending` never hands it out again until it is enqueued anew.
  - A string that is no `DocumentHash` names no document.

The database suite runs the same calls through this store and the kernel's `makeInMemoryEmbeddingStore` and checks the queue and vectors agree. It also pins a model change re-embedding every document, the sweep, the discard and the cascade, which the fake does not model. Its fixture uses `double precision[]`, so CI's `postgres:17` service needs no pgvector; the pgvector column type and literal are checked by unit tests and by the dist-consumer types.

**Entry points:** `makeEmbeddingTables`, `makeEmbeddingStore`, `modelMatches`, `makeModelIndex`, `EmbeddingTables`, `VectorKind`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./ImageEmbeddings`

The kernel's `ImageEmbeddingStore` and `ImageRanking` ([seams.md](seams.md#imageembeddingstoree-r-and-imagerankinge-r-image-search)), for [image search](discovery-and-search.md#imagesearch).

```ts
const table = makeImageEmbeddingTable({
  schema,
  name: "image_embedding",
  vector: { kind: "pgvector" },
});
// Declare `table.group` in `Database.make`, with `Pgvector.extension`.
const version = tables.levels.photo.version;
const embeddings = makeImageEmbeddingStore({
  table,
  images: [
    {
      table: version,
      contentHash: version.contentHash,
      bytesPending: version.bytesPending,
      mediaKind: version.mediaKind, // optional: only versions it calls `image`
    },
  ],
  client: Db,
});
const ranking = makeImageRanking({
  table,
  branch: (rank) => publications.photo.searchBranch({ name: "image", rank }),
  // or, for a leaf with no live pointer: makeSearchBranch({ view, owners, name: "image", rank, client: Db })
});
```

- **`makeImageEmbeddingTable({ schema, name, vector })`** builds one table keyed by `hash`: `embedding` (`NULL` for a discarded image), `model`, `provider`, `dimensions`, `input_type` and `embedded_at`. `vector` picks the column as it does for [`./Embeddings`](#embeddings). There is no foreign key, because a content hash is no table's key: wrap the purge store in the kernel's `withImageEmbeddings`, and give `makePurgeStore` its `blobs`, or a purge leaves the vectors.
- **`makeImageEmbeddingStore({ table, images, client })`** names every version table whose images are searched. A file leaf whose columns are split over two levels of the tree gives the level with `contentHash` and `bytesPending`, and leaves `mediaKind` out if it is on the other: files that are no image are then offered once and discarded.
  - **`pending(limit, model)`** is one read over those tables with no row from `model`. A text that is no content hash is passed over.
  - **`write` and `discard`** are one upsert, for the hashes a version still carries. They lock those versions `FOR KEY SHARE`, so a purge at the same time waits and then erases the row, or has already left nothing to write for. Index `content_hash`: this and `MediaReferences` both look it up.
- **`makeImageRanking({ table, branch, column? })`** scores each row in scope by its image's cosine similarity, through whichever branch the leaf already searches with, so the scope, the owner and the live rows are read one way. `column` is the view's content hash, `contentHash` by default; a view without it ranks nothing.
- **The ranking is exact.** It compares the query with every image in scope and uses no approximate index, because an index that picks its candidates before the scope is applied can miss images the viewer may see. The time grows with the number of images in scope.

The database suite checks both against the kernel's fakes, with the purge and the gated leaf. On a server it also checks that a purge waits for a write in flight. Its vectors are `double precision[]`; pgvector's SQL is pinned by a unit test.

**Entry points:** `makeImageEmbeddingTable`, `makeImageEmbeddingStore`, `makeImageRanking`, `ImageColumns`.

## `./Collections`

The kernel's `CollectionStore` ([seams.md → `CollectionStore`](seams.md#collectionstoree-r-the-membership-table)): the positioned members of an ordered family (a list's items, a bibliography's entries, a timeline's events, a website's pages), one membership table per family.

- **`makeCollectionTable({ schema, name, identity })`** has the columns `parent_id` and `member_id` (both referencing the identity row, cascading), `position` (`integer`) and `data` (`jsonb`, nullable). Its primary key is `(parent_id, member_id)`, and it is indexed on `(parent_id, position)`.
- **`makeCollectionStore({ table, client })`** binds the store, every call in the caller's transaction:
  - **`entries(parentId, limit)`** is `ORDER BY position, member_id LIMIT $limit`, and nothing for a limit below one.
  - **`replace(parentId, entries)`** rewrites the parent's order in one statement. A CTE deletes the parent's rows whose member is not in `entries`, and the `INSERT` upserts the rest (`ON CONFLICT (parent_id, member_id) DO UPDATE SET position = EXCLUDED.position, data = EXCLUDED.data`). A `DELETE` of every row and an `INSERT` of the same keys can't share one statement, because its sub-statements see one snapshot and the insert would meet the rows the delete removes. With no entries it is the `DELETE` alone. A member named twice keeps its first entry.
  - An id that is no canonical UUID names no node: such a parent reads nothing and takes no write, and such a member is left out.
- A `versioned` family also records the order on the parent's version table, in the `jsonb` column it declares (the kernel's `CollectionMode`). That column belongs to the tree's tables; this store holds the current positions and data alone.

The database suite runs the same replaces through this store and the kernel's `makeInMemoryCollectionStore` (reorders, appends, removals, an emptying, a tie on position, one member in two parents) and checks the entries agree. It also checks the duplicate and malformed-id handling, and that purging a member or a parent cascades.

## `./ExternalIds`

The kernel's `ExternalIdStore` ([seams.md → `ExternalIdStore`](seams.md)): `./ReferenceImport`'s links between an authority's identifiers (a Wikidata QID, a DOI, an ISBN) and a tree's nodes.

- **`makeExternalIdTable({ schema, identity, name? })`** (`external_id` by default) has the columns `authority`, `external_id`, `node_id` (referencing the identity row, cascading) and `baseline` (`jsonb`, nullable). Its primary key is `(authority, external_id)`, and `(authority, node_id)` is unique.
- **`makeExternalIdStore({ table, client })`** binds the store:
  - **`lookup`** is one `WHERE authority = $1 AND external_id IN (…)` read: none for no id, at most `MAX_SET_VALUES` ids.
  - **`link`** is `INSERT … ON CONFLICT DO NOTHING` (either key). It answers `"linked"` when written, otherwise `"present"` when the stored link names this node and `"taken"` when not.
  - **`recordBaseline`** replaces the baseline, bound as its JSON text. A baseline holding a `Date` or a `bigint` (no JSON) is a defect.

The database suite checks every answer against the kernel's `makeInMemoryExternalIdStore` and checks that a node's purge cascades to its links.

## `./Reactions`

The kernel's `ReactionStore` ([seams.md → `ReactionStore`](seams.md#reactionstoree-r-the-reaction-table)): one account's reaction to one node per row.

- **`makeReactionTable({ schema, identity, accounts?, name? })`** (`reaction` by default) has the columns `node_id` (referencing the identity row, cascading), `account_id` (`text`), `kind` and `reacted_at` (`DEFAULT now()`). Its primary key is `(node_id, account_id)`, and it is indexed on `(account_id, reacted_at DESC)`.
  - `accounts` is the application's account key, a `text` column. Given, `account_id` references it `ON DELETE CASCADE`, as the seam has it. Without it the column has no foreign key, as `author_id` and `owner_id` have none, and `eraseAccount` is how an erasure clears it.
- **`makeReactionStore({ table, client })`** binds the store, every call in the caller's transaction:
  - **`upsert`** is one statement. A CTE reads the replaced kind `FOR UPDATE`, beside `INSERT … ON CONFLICT (node_id, account_id) DO UPDATE SET kind = EXCLUDED.kind, reacted_at = EXCLUDED.reacted_at`, and the statement answers that kind (none for a first reaction).
  - **`delete`** is `DELETE … RETURNING`. **`tally(nodeIds)`** is one `SELECT node_id, kind, count(*) … GROUP BY node_id, kind`. **`byAccount`** is one page `ORDER BY reacted_at DESC, node_id`.
  - **`eraseAccount(accountId, limit)`** deletes at most `limit` of the account's rows, by key, and counts them (`PERF-DB-001`).
  - A node id that is no canonical UUID names no node: `upsert` writes nothing and answers none, `delete` answers `false`, and `tally` leaves it out. A limit below one reads and deletes nothing.

The database suite runs the same calls through this store and the kernel's `makeInMemoryReactionStore` and checks every answer and the stored rows agree. It also checks the malformed-id handling, and that purging a node or deleting an account cascades.

## `./Tags`

The kernel's `TagStore` and `TagBranch` ([seams.md → `TagStore`](seams.md#tagstoree-r-and-tagbranche-r-the-tag-tables)).

- **`makeTagTables({ schema, identity, name? })`** (`tag` by default) builds `tag` (`id`, a unique `key`, `name`), `tag_alias` (`key`, `tag_id`) and `tag_node` (`node_id`, `tag_id`). `node_id` references the identity row, and every reference cascades. Keys collate as `"C"`.
- **`makeTagStore({ tables, client })`** binds the store, plus `relations`: give them to the leaf stores and publications whose lists you narrow with `tagged`. `rename` and `merge` lock the tags they change `FOR UPDATE` and are several statements, so run them in a transaction.
- **`makeTagBranch({ name, view, owners, relations?, tables, client })`** counts over a leaf view. A publish-gated leaf's branch is `./Publication`'s `tagBranch(tables)`, over the rows its lists read.
- A node or tag id that is no canonical UUID names none.

The database suite runs the same scripts through this store and the kernel's `makeInMemoryTagStore`, and each branch against `makeInMemoryTagBranch` under several scopes.

## `./ShareLinks`

The kernel's `ShareLinkStore` ([seams.md → `ShareLinkStore`](seams.md#sharelinkstoree-r-the-share-link-table)).

- **`makeShareLinkTable({ schema, identity, accounts?, name? })`** (`share_link` by default) builds the table. `target_id` references the identity row and cascades, so purging a node deletes its links; `accounts`, when given, is the account key `sharer_id` references, cascading. `token_hash` is unique and `shows` is CHECKed.
- **`makeShareLinkStore({ table, client })`** binds the store. Expired rows stay until they are turned off, so an application may delete old ones on a schedule.
- A link or node id that is no canonical UUID names none.

The database suite runs the same calls through this store and the kernel's `makeInMemoryShareLinkStore`, and checks the unique token and both cascades.

## `./Social`

The kernel's `SocialStore` ([seams.md → `SocialStore`](seams.md#socialstoree-r-the-relationship-table)): approved follows, pending follow requests, mutes and blocks between accounts. Its `followingOf` set reads approved `follow` rows alone (the `followers` visibility predicate tests it); a pending request grants no access.

- **`makeRelationshipTable({ schema, accounts?, name? })`** (`relationship` by default) has the columns `kind` (`follow | follow_request | mute | block`, CHECKed), `from_id`, `to_id` and `at` (`DEFAULT now()`). Its primary key is `(kind, from_id, to_id)`, and it is indexed on `(kind, to_id, at DESC)` and `(kind, from_id, at DESC)`. `accounts` is the application's `text` account key: given, both account columns reference it `ON DELETE CASCADE`; without it they have no foreign key and `eraseAccount` clears them (as [`./Reactions`](#reactions) does).
- **`makeSocialStore({ table, client })`** binds the store, every call in the caller's transaction:
  - **`addFollow`, `approveFollow`, `addBlock` and removal of either follow kind** first take `pg_advisory_xact_lock` on the unordered account pair: its two keys hash the table's schema-qualified name with the lesser and the greater account id, so same-named tables in two schemas never share a lock. Their checks and writes are therefore atomic against one another, and a block racing a follow never leaves access standing.
    - `addFollow` inserts a `follow` or `follow_request` unless a block stands either way, answering `blocked`, `added` or `present`. An approved follow supersedes a pending request in the same statement; a request over an approved follow is a no-op.
    - `approveFollow` inserts the approved follow and deletes the pending request only when that request exists, answering `approved`, `present`, `missing` or `blocked`.
    - `addBlock` deletes both approved follows and pending requests in both directions and inserts the block in one statement, answering whether the block went in.
  - **`add`** (a mute) is `INSERT … ON CONFLICT DO NOTHING RETURNING`. Other **`remove`** calls are `DELETE … RETURNING`. **`has`** and **`isFollowing`** are an `EXISTS`, the latter over `kind = 'follow'` alone; **`anyOf(keys)`** is one `EXISTS` over the `(kind, from_id, to_id)` tuples, answering `false` for an empty list; a failure propagates as `StoreError`.
  - **`list`** is one page by `from_id` or `to_id`, `ORDER BY at DESC` then the other account's id, with the window total by default, or one extra row and `more` with `total: false`. A default page past the end counts the rows instead.
  - **`followingOf(follower)`** is `SELECT to_id … WHERE kind = 'follow' AND from_id = $follower`, and **`silencedBy(viewer)`** the same over `kind IN ('mute', 'block')`. Both name the relation in the store's `relations`, so give those to each store that filters by them. Neither is ever materialised.
  - **`eraseAccount(accountId, limit)`** deletes at most `limit` of the rows from or to the account, pending requests included, and counts them (`PERF-DB-001`).

The database suite runs the same calls through this store and the kernel's `makeInMemorySocialStore` and checks every answer, every page and both subqueries' sets agree, including pending request approval and removal. It also races a block against a follow in two real transactions, and checks that deleting an account cascades.

## `./Memberships`

The kernel's `MembershipStore` and `GroupOwnerStore` ([seams.md → `MembershipStore`](seams.md#membershipstoree-r-the-membership-table) and [`GroupOwnerStore`](seams.md#groupownerstoree-r-the-groups-owners)): a group's members and pending invitations in one table, and the bounded owner reassignment over the application's own group table. A pending row is an invitation, not a membership. Every membership read (`roleOf`, `list`, `isMember`, `groupsOf`) and write (`remove`, `setRole`) takes the `active` rows alone, and only the invitation methods read or write a pending row.

- **`makeMembershipTable({ schema, groups?, accounts?, name? })`** (`membership` by default) has the columns `group_id`, `account_id`, `role` (`member | admin`), `status` (`active | pending`), `invited_by` and `at` (`DEFAULT now()`).
  - Its primary key is `(group_id, account_id)`, and it is indexed on `account_id`.
  - A CHECK holds `invited_by` `NULL` exactly on an active row, so `add` over an invitation and `accept` both clear it.
  - The keys are `text`. `groups` (the application's group id) and `accounts` (its account key), when given, make `group_id`, and `account_id` and `invited_by`, reference them `ON DELETE CASCADE`. Without them there is no foreign key, as in [`./Reactions`](#reactions).
- **`makeMembershipStore({ table, client })`** binds the store, every call in the caller's transaction. It exposes the `relations` its sets name.
  - **`add`** is `INSERT … ON CONFLICT (group_id, account_id) DO UPDATE SET status = 'active', role, at, invited_by = NULL WHERE status = 'pending' RETURNING`: a direct add activates a pending invitation, and an active row is untouched.
  - **`setRole`** is `UPDATE … WHERE … AND role <> $role RETURNING`, **`remove`** `DELETE … RETURNING`, **`roleOf`** one row's role, and **`isMember`** an `EXISTS`; a failing `isMember` propagates as `StoreError`.
  - **`list`** and **`invitations`** are one page `ORDER BY at`, then the other key, with the window total by default, or one extra row and `more` with `total: false`; a default page past the end counts the rows instead.
  - **`groupsOf(account)`** is `SELECT group_id … WHERE account_id = $account AND status = 'active'`, read through the store's `relations` and never materialised.
  - **`removeGroup`** deletes both statuses. **`eraseAccount(accountId, limit)`** deletes at most `limit` rows: the account's own rows of both statuses and the pending rows it invited, counted together (`PERF-DB-001`).
  - **`invite`** is `INSERT … 'pending' … ON CONFLICT DO NOTHING`. **`accept`** is `UPDATE … SET status = 'active', at, invited_by = NULL WHERE … AND status = 'pending'`. **`removeInvitation`** deletes the pending row alone.
- **`makeGroupOwners({ table, id, owner, client })`** binds `GroupOwnership` and `GroupOwnerStore` to the application's group table, by its `id` and `owner` columns. Both compare as text, so a `uuid` id column takes any string.
  - **`ownerOf`** reads the owner, or none.
  - **`reassignOwner(accountId, to, limit)`** is `UPDATE … SET owner = $to WHERE id IN (SELECT id … WHERE owner = $accountId ORDER BY id LIMIT $limit)`, counted (`PERF-DB-001`). It leaves memberships and invitations alone.

The database suite runs the same calls through these stores and the kernel's `makeInMemoryMembershipStore` and `makeInMemoryGroupOwners`. It checks every answer, every page and the `groupsOf` set agree, and that the stored active and pending rows match the fakes'. It also checks that deleting a group or an account cascades.

## `./AreaRoles`

The kernel's `AreaRoleStore` ([seams.md → `AreaRoleStore`](seams.md#arearolestoree-r-the-area-role-table)).

- **`makeAreaRoleTable({ schema, accounts?, name? })`** (`area_role` by default) has the columns `area_type`, `area_id`, `account_id`, `role` and `at` (`DEFAULT now()`), with the primary key `(area_type, area_id, account_id)` and an index on `account_id`. `accounts`, when given, makes `account_id` reference it `ON DELETE CASCADE`. Nothing references the area, which can be any kind of thing.
- **`makeAreaRoleStore({ table, client })`** binds the store, every call in the caller's transaction. It exposes the `relations` its `areasOf` sets name: give them to each store that filters by one.

The database suite runs the same calls through this store and the kernel's `makeInMemoryAreaRoleStore`, and checks that one of several simultaneous writes over the same role wins.

## `./Stores`

Every store of this package as one layer, for the kernel's store services ([seams.md → `./Stores`](seams.md#stores)). Declare each family over the ready-made stores, and name the tables once:

```ts
const backend = makeStores({
  tree,
  tables,
  views,
  owners: owners.table,
  client: Db,
  published: "live",
  site: { social: relationships.table, tags: tags.tables },
  paths: { site: paths.table },
});
const program = posts.create(input).pipe(Effect.provide(backend.layer)); // needs only `Db`
```

- **The leaves come from the tree.** Each leaf gets its chain and its current-version view under its own name. With `published`, each leaf that pointer's views resolve is read publish-gated, and also gets its live view and publication log.
- **`site` holds the tables with one store each** (`SiteTables`). `paths`, `edges`, `collections`, `documents` and `notifications` hold the rest. The layer provides exactly what it is given a table for, so an operation that needs another store doesn't compile where the layer is provided. A `purge` lists the columns that reference a document or a blob, as `makePurgeStore` takes them.
- **The sets a list's filter reads are registered for you.** The follows, memberships, area roles and tags are there under the kernel's names for them (`Stores.relations`) and under their stores' own names, and so are each edge family's. Add the application's own, and the `relation` of each `targetModerators`, in `relations`.
- **By hand beside the layer.** `chains`, `leaves` and `publications` are the same stores by leaf, and `relations` is what a search branch or another store's filter takes.
- **A leaf declared as an effect-domain type** has its own chain and refusals. Provide its services over this layer: `Stores.chain(type, { refuses }).layer(chain)` and `Stores.leaves(type, columns).layer(backend.leaves[level])`.
- **Transactions are the caller's**, as for each store by hand: the layer holds the client, and a call made inside `db.transaction` runs on that transaction.

The database suite runs the same cases over the stores by hand and through the layer.

## `./Erasure`

The kernel's erasure seams ([seams.md → `PurgeStore`](seams.md#purgestoree-r-erasure) and [`AccountErasureStore`](seams.md#accounterasurestoree-r-owner-records-and-the-redaction-marker)). Erasure is the only path that deletes a version row, a document or bytes (`VERSION-CHAIN-001/002`, `DOC-001`). The version rows go through the leaf's `VersionChain.purge`, one identity-row delete that cascades through the chain, and nothing else may call this module's deletes. Every call runs in the caller's transaction, so `definePurge`'s single `transact` makes the purge the whole chain or nothing.

- **`makePurgeStore({ documents?, blobs?, dependents?, client })`** binds the `PurgeStore`.
  - `documents` is `{ tables, references }`: the document tables ([`./Documents`](#documents)) an unreferenced hash is deleted from, and every version column that may reference one, each `{ table, id, column }` (a `text` column holding the hex `DocumentHash`). Both lists are non-empty tuples.
  - `blobs` is every version column that may carry a `ContentHash`, in the same shape, also non-empty.
  - `dependents` is every table of rows kept for a node that the identity row's `ON DELETE CASCADE` does not take, by its node-id column. Every store in this package cascades, so it is the application's own tables.
  - **It fails closed.** A document table without a reference column would leave the delete's `NOT EXISTS` guard empty, and a still-referenced document would go. So the types require both lists non-empty, and the constructor throws effect-orm-domain's `VersionTreeError` at module load when a cast or an untyped caller empties one (as `makeLeafStores` refuses a tree). The guard is built only from the declared columns, never from `TRUE`. Omitting `documents` deletes no document, and omitting `blobs` reports no blob unreferenced, since neither can be proven.
  - **`eraseNode(id)`** reads the distinct hashes the node's rows carry in those columns, then deletes its `dependents` rows. The version and identity rows are `VersionChain.purge`'s, which `definePurge` calls next.
  - **`deleteUnreferencedDocuments(hashes)`** is one `DELETE … WHERE hash IN (…) AND NOT EXISTS (…) RETURNING` per document table, the `NOT EXISTS` over every document column of every reference.
  - **`unreferencedBlobs(hashes)`** is one read of the candidates no blob column still carries. It deletes nothing: `definePurge` deletes the bytes after the commit.
  - An id that is no canonical UUID, or a string that is no hash, names nothing.
- **`makeAccountErasureStore({ root, owners, client })`** binds the `AccountErasureStore` to the tree's root tables and the owner table. It writes no version row: every redaction goes through the family's `VersionChain`.
  - **`ownedNodes`** is `SELECT node_id … JOIN identity … WHERE owner_id = $1 AND type = $2 ORDER BY node_id LIMIT $3`.
  - **`setOwner`** upserts the owner row, or deletes it for none.
  - **`unredactedNodes`** is one grouped read over the root version table, restricted to the leaf's nodes whose head is no tombstone: `GROUP BY id HAVING MAX(version) FILTER (WHERE actor = $1 OR proposed_by = $1) > COALESCE(MAX(version) FILTER (WHERE actor IS NOT DISTINCT FROM $redactedAs AND proposed_by IS NULL), -1) ORDER BY id LIMIT $limit`. Over a tree with no `proposedBy` column it is the actor arms alone.

Every `DELETE` the module issues, with its bound:

| Method | Statement | Bound |
| --- | --- | --- |
| `PurgeStore.eraseNode(id)` | `DELETE FROM <dependent> WHERE <dependent.id> = $id::uuid`, once per declared dependent | one node's key (a canonical UUID; otherwise none runs) |
| `PurgeStore.deleteUnreferencedDocuments(hashes)` | `DELETE FROM <documents> WHERE hash IN (decode($h, 'hex'), …) AND NOT EXISTS (SELECT 1 FROM <reference> WHERE <column> = encode(hash, 'hex')) [AND …] RETURNING encode(hash, 'hex')`, once per document table | the given hashes (`definePurge` passes the purged node's own), each only while none of the declared reference columns (at least one, by construction) still carries it |
| `ImageEmbeddingStore.erase(hashes)` ([`./ImageEmbeddings`](#imageembeddings)) | `DELETE FROM <image vectors> WHERE hash IN (decode($h, 'hex'), …)` | the given hashes (`withImageEmbeddings` passes only those no version still carries) |
| `AccountErasureStore.setOwner({ id, ownerId: none })` | `DELETE FROM node_owner WHERE node_id = $id` | one node's key |

The database suite runs the same purges through this store and the kernel's `makeInMemoryPurgeStore` over the same chains, and the same queries through `makeInMemoryAccountErasureStore`, and checks every answer agrees. Beyond the fakes, it checks that a failure after `VersionChain.purge` rolls back the owner row, every version and the documents. It also pins the redaction marker: a version by `redactedAs` with no `proposedBy` clears a node, one carrying a `proposedBy` does not, and a tombstoned head never needs redacting.

## `./Search`

The kernel's `SearchBranch` ([Seams → `SearchBranch`](seams.md#searchbranche-r-and-embeddingstoree-r-search-and-embeddings)): one ranked query over a view, with the leaf's read scope rendered into the same statement, so a row outside the scope is never ranked and never shifts another hit's rank (`SEC-AUTH-ENUM-001`).

```ts
import { Expr } from "@thomasfosterau/effect-orm";
import { fullTextRank, makeSearchBranch } from "@thomasfosterau/pulpit-pg/Search";
import { hybridSearch, searchHeadFor, searchScopeFilter } from "@thomasfosterau/pulpit/Search";
import * as Schema from "effect/Schema";

// VersionTree.views(tree, tables, { schema, branches: { work: { project: (leaf, c) => ({
//   search: Expr.sql`setweight(to_tsvector('english', coalesce(${c["title"]}, '')), 'A')`.as(Schema.String),
// }) } } })
const text = makeSearchBranch({
  view: views.leaves.book, // or views.branches.work, the search union over the marker's leaves
  owners: owners.table,
  name: "text",
  rank: fullTextRank({
    vector: (columns) =>
      Expr.sql`to_tsvector('english', coalesce(${columns["title"]}, ''))`.as(Schema.String),
    config: "english",
  }),
  client: Db,
});

const search = hybridSearch({ branches: [text /* , trigram, vector … */] });
// search({ query, scope: searchScopeFilter(leaf, viewer, { includeDeleted, where }),
//   headFor: searchHeadFor(leaf, viewer), limit })
```

- **`search({ query, scope, headFor, limit })`** is `SELECT id … WHERE rank.matches AND scope ORDER BY (rank.score)::float8 DESC NULLS LAST, id LIMIT limit`, over the view's rows with the owner joined in as `ownerId`. `scope` renders through [`renderListFilter`](#filter) over the same columns `./LeafStore`'s `list` renders it over. It is never rank, then filter. `limit` is clamped to `[0, MAX_PAGE_LIMIT]`, and a zero limit reads nothing.
- **The rank is the application's** (`SearchRank`: the source's columns and the query to `{ matches, score }`, or none to read nothing): full text, trigram `similarity`, a vector's `embedding <=> $query`, or a literal-id match. `fullTextRank({ vector, config? })` is the full-text one: `vector @@ websearch_to_tsquery(config, query)`, scored by `ts_rank_cd`, `'simple'` by default; a blank query matches nothing.
- **A branch view** (`views.branches[marker]`, a `UNION ALL` over the marker's leaves with the `type` column and its `project` columns) ranks every leaf of the union. `eq("type", leaf)` narrows it to one leaf. A scope node over a column the union lacks is `false`, so a leaf's owned scope over a branch view without that leaf's access columns ranks none of it: it fails closed. Give the projection the columns the scope reads, or search the leaf view.
- **A publish-gated leaf** searches through [`./Publication`](#publication)'s `searchBranch(options)`, which ranks the rows `LiveView.list` reads for the request's `headFor` (`BranchRequest.headFor`). `makeSearchBranch` ignores `headFor`: a leaf or branch view has no live pointer.
- **The hits are ids** for `hydrateSearchHits`, which re-reads each one through the leaf's gated `getMany`. The branch applies no other policy, never opens a transaction, and fails only with the driver's query error.

The database suite checks both branch kinds against the kernel's `makeInMemorySearchBranch` on PostgreSQL. A leaf view's branch runs under every viewer × `includeDeleted` through `searchScopeFilter`; a gated leaf's runs for each `headFor`. `fullTextRank` runs over a branch view, including the type narrowing and the fail-closed scope.

**Entry points:** `makeSearchBranch`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Filter`

The kernel's read predicates as effect-orm expressions, to the contract table under the kernel's [`./Filter`](content-model.md#filter), so the SQL store and the kernel's `evaluate` agree row for row (the database suite checks every node, and every row × viewer through the kernel's own read scope, against the in-memory store):

- `renderListFilter(filter, columns, relations)` is the `WHERE` predicate, or none for `always`. A node over a column `columns` lacks, or a relation `relations` does, is `false`, negated or not (fail closed). An `Exists` is `IN (SELECT …)` over its relation.
- `tableRelation(table, key)` is a relation over one table: its rows, filtered by its own columns and tested by `key`, which must be `NOT NULL`. The social, membership and edge stores expose theirs as `relations`; spread them together: `{ ...social.relations, ...memberships.relations, ...edges.relations }`.
- A string comparison and sort is by code point (`col::text COLLATE "C"`); a `uuid` column compares as text, so a value that is no UUID compares unequal instead of failing the query. A `NaN` or invalid-`Date` comparand, an empty `anyOf` and a set past `MAX_SET_VALUES` are `false`; an empty `noneOf` is `true`; `±Infinity` is bound as a `float8` literal. `anyOf` / `noneOf` render as `IN (…)` / `NOT IN (…)` lists of bound values, with the same `NULL` semantics as `= ANY` / `<> ALL`.
- `renderListOrder(orderBy, columns, id)` is `<key> ASC|DESC NULLS LAST, …, id ASC`.
- `distinctKey(column)` is a string column's code-point form, the key `distinct` reads.
