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

The kernel's read predicates as data: a store renders a `ListFilter` to SQL, and `evaluate` runs it against an in-memory row, so a list filter and its row predicate can be proven to agree.

| Export | What it is |
| --- | --- |
| `ListFilter<Following>` | The predicate tree. `Following` is whatever the follower seam hands the `in` node: a subquery for SQL, a set in memory. |
| `always`, `never` | No predicate; a predicate no row satisfies (fail closed). |
| `eq`, `ne`, `isIn` | `col = v`, `col <> v`, `col IN (<seam subquery>)`: the follower seam's followed accounts, or an edge family's members (`EdgeOps.memberFilter`). |
| `isNotIn` | `(col IS NULL OR col NOT IN (<seam subquery>))`: the exact complement of `isIn` over the same seam set, a `NULL` column included; an edge family's non-members (`EdgeOps.nonMemberFilter`). |
| `gt`, `gte`, `lt`, `lte`, `Comparable` | `col > v`, `col >= v`, `col < v`, `col <= v`, over a `Comparable` (`string`, `number` or `Date`). |
| `anyOf`, `noneOf`, `MAX_SET_VALUES` | `col = ANY(values)`, `col <> ALL(values)` over a literal set of `Scalar`s; an empty `anyOf` is `never`, an empty `noneOf` is `always`, and a set of more than `MAX_SET_VALUES` (1000) values, duplicates counted, is `never` (`SEC-INPUT-003`). |
| `isNull` | `col IS NULL`: the one node a `NULL` column satisfies on its own, so `or(isNull(col), noneOf(col, values))` is an exclusion that keeps an unset column. |
| `published`, `notPublished` | Stamped and arrived; its exact complement (unstamped, or stamped in the future). |
| `locale(locales)`, `LOCALE_COLUMN` | The locale arm: a localised view's rows in one of `locales`. Empty, or more than `MAX_SET_VALUES`, is `never`. |
| `and`, `or` | Combinators that drop identity parts, short-circuit on the absorbing part, and return a single part bare. |
| `evaluate(filter, row, context)` | The in-memory reading, against `context.now` and `context.contains`. |

A SQL renderer must honour this contract:

| Node | SQL |
| --- | --- |
| `always` | no predicate (no `WHERE` term) |
| `never` | a predicate no row satisfies |
| `eq` / `ne` | `col = $v` / `col <> $v`: a `NULL` column satisfies neither, so `evaluate` drops a row whose column is `null` or absent from both |
| `in` | `col IN (<seam subquery>)`: the subquery a seam hands over (the follower seam's `following`, or `EdgeStore.members`), never a materialised array. A `NULL` column satisfies none, so `evaluate` drops a row whose column is `null` or absent without asking `context.contains` |
| `notIn` | `(col IS NULL OR col NOT IN (<seam subquery>))`, over the same subquery `in` takes, so `in` and `notIn` partition every row. A `NULL` column satisfies it, and `evaluate` keeps a row whose column is `null` or absent without asking `context.contains`. The subquery must never yield a `NULL`: `NOT IN` over a set holding one is `NULL` for every row |
| `gt` / `gte` / `lt` / `lte` | `col > $v` / `col >= $v` / `col < $v` / `col <= $v`. A string compares with `COLLATE "C"` (code-point order; `evaluate` does not use JavaScript's UTF-16 `<`), a `Date` as a timestamp, a number numerically, `Infinity` and `-Infinity` each equal to itself. A `NULL` column satisfies none |
| `anyOf` | `col = ANY($values)`: a bound array, each value tested as `eq` tests it. A `NULL` column satisfies none. The array never holds a `NULL` element |
| `noneOf` | `col <> ALL($values)`, each value tested as `ne` tests it. A `NULL` column satisfies none (`NULL <> ALL(…)` is `NULL`), so `noneOf` is not the complement of `anyOf` over a nullable column. Over no values it is true for every row, `NULL` included, which the constructor folds to `always`. The array never holds a `NULL` element: `2 <> ALL('{1,NULL}')` is `NULL`, so one would drop every row |
| `isNull` | `col IS NULL`; `evaluate` reads a column that is `null` or absent as satisfying it |
| `published` | `(col IS NOT NULL AND col <= now())`: the database's clock, one per query |
| `notPublished` | `(col IS NULL OR col > now())`, parenthesised so it cannot bind to a surrounding `AND` |
| `locale` | `col = ANY($locales)` over the view's `locale` column, as `anyOf`; a row with a `NULL` locale satisfies none, and on a view with no locale level it renders as `never` |
| `and` / `or` | `AND` / `OR` over the parts |

An `anyOf` / `noneOf` node with more than `MAX_SET_VALUES` values (duplicates counted) renders as `never`, and `evaluate` reads it so. The constructors already return `never` for one, so only a hand-built node reaches a renderer that way. A cap that dropped some of a `noneOf`'s values would widen the result, so the arm fails closed instead.

Some inputs are outside the contract: SQL and `evaluate` can't be made to agree on them, so `evaluate` fails closed.

- **A column of another type than the comparand**, or than any of a literal set's values, is a caller or schema error. PostgreSQL may coerce the parameter (an `integer` column against `'1'`) or raise (against `'abc'`). `evaluate` reads such a row as satisfying no `eq`, `ne`, comparison, `anyOf` or `noneOf`.
- **`NaN`, and an invalid `Date`.** PostgreSQL's `float8` and `numeric` hold `NaN` equal to itself and greater than every number; JavaScript's `NaN` has no such order. Every constructor returns `never` for a `NaN` or invalid-`Date` comparand, and `anyOf` / `noneOf` return `never` for a set holding a `NaN`. `evaluate` reads a `NaN` comparand, set element or column as satisfying no `eq`, `ne`, comparison, `anyOf` or `noneOf`. A renderer must never bind `NaN`: it renders a hand-built node carrying one as `never`.
- **Sub-millisecond instants.** A PostgreSQL timestamp keeps microseconds and a JavaScript `Date` milliseconds, so two instants within one millisecond of each other can compare unequal in SQL and equal in `evaluate`.
