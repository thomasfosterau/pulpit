# Content model

The kernel's content model: the Content-axis field spreads (`./Content`), the registry's flag vocabulary and checks (`./Registry`), the content-addressed document store (`./Documents`), and the read predicates as data (`./Filter`), including the contract a SQL renderer of `ListFilter` must honour. Each export's own contract is in its TSDoc; this page holds the prose that spans exports.

## `./Content`

The Content-axis field spreads a Content subtype opens its `Resource.make` attributes with. One declaration drives the resource object, its documents and the create / update projections.

```ts
import { Resource } from "@thomasfosterau/effect-jsonapi";
import * as Schema from "effect/Schema";
import {
  contentVisibilityResourceFields,
  ownedContentLeafResourceFields,
  ownerRef,
} from "@thomasfosterau/pulpit/Content";

// The account family the owner linkage points at (the application's own).
const UserResource = Resource.make("users", { attributes: { name: Schema.String } });

export const PostResource = Resource.make("posts", {
  attributes: {
    ...ownedContentLeafResourceFields, // createdAt, updatedAt, deletedAt?, visibility
    ...contentVisibilityResourceFields, // visibility, draft
    title: Schema.NonEmptyString,
  },
  relationships: { ...ownerRef(() => UserResource) },
});
```

**Entry points:** `contentVisibilityResourceFields` and `ownedContentLeafResourceFields`, over the `Visibility` axis. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Editorial`

Editorial metadata is declared per leaf with `editorialResourceFields({ status: [...], confidence: [...], importance: [...] })`. Spread the returned fields into the leaf's resource attributes and pass the same declaration as `defineSubtype`'s `editorial` option. Each vocabulary is a nonempty list of strings; all three are required. The resource fields are nullable, so an omitted or `null` value clears the corresponding metadata.

Values are checked against the leaf's vocabularies after its lifecycle hooks have run, so a hook may set or replace them. `create`, `update`, `get` and `list` expose the metadata on the versioned resource; the ordinary `ListFilter` column arms filter it. `Discovery` includes the current values as `metadata.editorial` when a family declares them.

The version chain derives `createdAt` from the first version and `modifiedAt` from the latest version whose state, locales or editorial metadata changed. A write marked `minor: true` still gets its own timestamp and optional `changeNote`, but does not advance `modifiedAt`. These dates and the change metadata are available through `VersionChain.versions`, the raw newest-first enumeration used by recent-changes feeds.

**Entry points:** `editorialResourceFields`, `EditorialDeclaration`, `EditorialMetadata` and `VersionWriteMetadata`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Registry`

An application's ontology, with the capability flags and construction-time checks a kernel needs beside it. Each entry is an [effect-domain](https://github.com/thomasfosterau/effect-domain) type, whose supertypes place it in the tree; the types are the application's, the flags and the checks are the kernel's.

```ts
import { Type } from "@thomasfosterau/effect-domain";
import { Resource } from "@thomasfosterau/effect-jsonapi";
import * as Schema from "effect/Schema";
import { Registry } from "@thomasfosterau/pulpit";

// In an application, the `PostResource` from the `./Content` example above.
const PostResource = Resource.make("posts", { attributes: { title: Schema.String } });

const Node = Type.make("node");
const Content = Type.make("content", { supertypes: [Node] });
const Post = Type.make("posts", { supertypes: [Content], fields: { title: Schema.String } });

const registry = Registry.make([
  { type: Node },
  { type: Content },
  { type: Post, resource: PostResource, id: PostResource.Id, owned: true, pageable: true },
]); // throws at import on a malformed tree

registry.ontology; // the effect-domain `Ontology` of all three types
Registry.branchMembers(registry, Content); // [PostResource], typed as that tuple
Registry.registryWireTypes(registry, [Content]).owned; // ["posts"]
```

A marker level (`node`, `content`) is a type of the ontology like any other, but carries no resource, so no leaf is made for it and no node has it.

**Entry points:** `make`, `RegistryEntry` and its `RESOURCE_FLAGS`, and the derivations `flaggedMembers`, `branchMembers` and `registryWireTypes`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Documents`

The content-addressed document store. A version row carries a document's hash rather than another copy of the document, so a long document edited many times is stored once per distinct content, and history (which is never pruned) stays small. A stored document is never rewritten and a changed document is a new hash (`DOC-001`), so `restoreVersion` restores the reference, and the old hash still reads back the old document.

```ts
import { Resource } from "@thomasfosterau/effect-jsonapi";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { documentRef, type DocumentStore } from "@thomasfosterau/pulpit/Documents";
import { defineVersionChain, type VersionChain } from "@thomasfosterau/pulpit/VersionChain";

export const NoteResource = Resource.make("notes", {
  attributes: { ...documentRef("title"), ...documentRef("body") }, // each a DocumentHash
});

const program = <Document, E, R>(
  documents: DocumentStore<Document, E, R>,
  port: VersionChain<E, R>,
  title: Document,
  body: Document,
) =>
  Effect.gen(function* () {
    const chain = defineVersionChain("notes", port);
    const state = {
      title: (yield* documents.put(title)).hash,
      body: (yield* documents.put(body)).hash,
    };
    const { id } = yield* chain.create({ id: Option.none(), state, actorId: Option.none() });
    return { id, body: yield* documents.get(state.body) }; // put is idempotent: the same document, the same hash
  });
```

The document type is a parameter: its schema and validation are the application's, and pulpit never imports them. The hash is the store's to derive; the algorithm and the bytes it is taken over are in [Seams](seams.md#seams), and `canonicalText` produces those bytes for a store that doesn't run on Postgres.

**Entry points:** the `DocumentStore` seam, `canonicalText` for the hash contract, and the grammar check's `checkedDocumentStore` and `documentCheckHook`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Filter`

The kernel's read predicates as data. A `ListFilter` is an expression of [effect-ext](https://github.com/thomasfosterau/effect-ext)'s `Query`: a store renders it to SQL, and `evaluate` runs it against an in-memory row, so a list filter and its row predicate can be proven to agree.

| Export | What it is |
| --- | --- |
| `ListFilter` | The predicate tree: `Query.Expr`. |
| `always`, `never`, `isAlways`, `isNever` | No predicate; a predicate no row satisfies (fail closed); and their tests. |
| `eq`, `ne` | `col = v`, `col <> v`. A `NULL` column satisfies neither. |
| `gt`, `gte`, `lt`, `lte`, `Comparable` | `col > v`, `col >= v`, `col < v`, `col <= v`, over a `Comparable` (`string`, `number` or `Date`). |
| `anyOf`, `noneOf`, `MAX_SET_VALUES` | `col IN (values)`, `col NOT IN (values)` over a literal set of `Scalar`s, neither satisfied by a `NULL` column. An empty `anyOf` is `never`, an empty `noneOf` is `always`, and a set of more than `MAX_SET_VALUES` (1000) values, duplicates counted, is `never` (`SEC-INPUT-003`). |
| `isNull` | `col IS NULL`, so `or(isNull(col), noneOf(col, values))` is an exclusion that keeps an unset column. |
| `now`, `published`, `notPublished` | The query's clock as a comparand; stamped and arrived; its exact complement (unstamped, or stamped in the future). |
| `MemberSet`, `memberValues`, `membersWhere`, `noMembers` | A set of ids a seam hands a filter (whom a viewer follows, an edge family's members): literal values, or the rows of a named relation under a filter over its own columns. |
| `isIn`, `isNotIn` | Membership of a `MemberSet`, and its exact complement, a `NULL` column included. |
| `relationshipOf` | The column and relation an `Exists` names, for a renderer. |
| `locale(locales)`, `LOCALE_COLUMN` | A localised view's rows in one of `locales`. Empty, or more than `MAX_SET_VALUES`, is `never`. |
| `and`, `or` | Combinators that drop identity parts, short-circuit on the absorbing part, and return a single part bare. |
| `evaluate(filter, row, context)` | The in-memory reading, against `context.now` and, when given, the view's `columns` and the `relations` it may read. |

A SQL renderer must honour this contract. A predicate is two-valued: a `NULL` column satisfies no leaf node, so it satisfies every negated one.

| Node | SQL | Under a `Not` |
| --- | --- | --- |
| `All` | no predicate (no `WHERE` term) | `false` |
| `Compare` | `col <op> $v`. A string is ordered with `COLLATE "C"` (code-point order; `evaluate` does not use JavaScript's UTF-16 `<`), a `Date` as a timestamp, a number numerically with `Infinity` and `-Infinity` each equal to itself, and `now` as `now()`, one per query | `(col IS NULL OR col <opposite op> $v)` |
| `In` | `col IN ($values)`, each value tested as `eq` tests it; no values is `false` | `(col IS NULL OR col NOT IN ($values))`; no values is `true` |
| `Text` | a case-sensitive `contains`, `startsWith` or `endsWith` of a text column, no pattern characters | `(col IS NULL OR NOT …)` |
| `Present` | `col IS NOT NULL` | `col IS NULL` |
| `Exists` | `col IN (SELECT key FROM relation WHERE …)`, a subquery, never a materialised array | `(col IS NULL OR col NOT IN (SELECT …))`. The subquery must never yield a `NULL`: `NOT IN` over a set holding one is `NULL` for every row |
| `And` / `Or` | `AND` / `OR` over the parts; no parts is `true` / `false` | `OR` / `AND` over the negated parts |

**Failing closed.** A node the renderer can't answer admits no row, under a `Not` as much as outside one: a column the view lacks, a relation the store was not given, a `NaN` or invalid `Date` comparand (a renderer must never bind `NaN`), and a literal set of more than `MAX_SET_VALUES` values. The constructors already return `never` for the last two, so only a hand-built node reaches a renderer that way. A cap that dropped some of a `noneOf`'s values would widen the result, so the node fails closed instead. Inside a negated `Exists` such a node widens the set, which excludes more rows, not fewer.

Some inputs are outside the contract: SQL and `evaluate` can't be made to agree on them, so `evaluate` fails closed.

- **A column of another type than the comparand**, or than any of a literal set's values, is a caller or schema error. PostgreSQL may coerce the parameter (an `integer` column against `'1'`) or raise (against `'abc'`). `evaluate` reads such a row as satisfying no `eq`, `ne`, comparison, `anyOf` or `noneOf`.
- **`NaN`, and an invalid `Date`.** PostgreSQL's `float8` and `numeric` hold `NaN` equal to itself and greater than every number; JavaScript's `NaN` has no such order. Every constructor returns `never` for a `NaN` or invalid-`Date` comparand, and `anyOf` / `noneOf` return `never` for a set holding a `NaN`. `evaluate` reads a `NaN` comparand, set element or column as satisfying no `eq`, `ne`, comparison, `anyOf` or `noneOf`. A renderer must never bind `NaN`: it renders a hand-built node carrying one as `never`.
- **Sub-millisecond instants.** A PostgreSQL timestamp keeps microseconds and a JavaScript `Date` milliseconds, so two instants within one millisecond of each other can compare unequal in SQL and equal in `evaluate`.
