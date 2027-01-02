# Wiring a backend

A backend is where content is kept: PostgreSQL through [`@thomasfosterau/pulpit-pg`](pulpit-pg.md), the in-memory fakes, a CMS, or several of them together. The kernel reaches one through its [stores](seams.md), and there are two ways to hand it those.

|  | By hand | As one layer |
| --- | --- | --- |
| **How** | Pass each store to the `define*` that uses it. | Declare each type over the ready-made stores in [`./Stores`](seams.md#stores), and provide the backend once, where the application starts. |
| **What a type's declaration names** | The backend's own tables and client. | Only the content type. |
| **Changing the backend, or using a fake in a test** | Build the types again over other stores. | Provide another layer. |
| **A store nobody gave** | A missing argument. | A type error where the program runs: its `Store<…>` is still required. |
| **A failure of the backend** | The backend's own error, such as a SQL error. | A `StoreFailure` that holds that error as its `cause`. |
| **Choose it for** | One backend, and little to test without it. | Tests without a database, more than one backend, or many types over one. |

Both run the same operations and the same checks, and both join the caller's transaction. One application can mix them, one content type at a time.

## The same type both ways

By hand, the declaration names PostgreSQL:

```ts
const notes = defineSubtype({
  type: "notes",
  chain: chains.notes, // makeVersionChains({ tree, tables, client: Db })
  leaves: leaves.notes, // makeLeafStores({ … })
  followers: socialFollowers(social), // makeSocialStore({ … })
  viewer,
  access,
  policy,
  toResource,
});
```

As a layer, it names none of that, and the backend is chosen once:

```ts
const Notes = Stores.chain("notes");
const NoteRows = Stores.leaves("notes", ["title", "ownerId", "visibility"]);

const notes = defineSubtype({
  type: "notes",
  chain: Notes.store,
  leaves: NoteRows.store,
  followers: socialFollowers(Stores.Social.store),
  viewer,
  access,
  policy,
  toResource,
});

const backend = makeStores({
  tree,
  tables,
  views,
  owners: owners.table,
  client: Db,
  site: { social: follows.table },
});
const program = notes.create(input).pipe(Effect.provide(backend.layer));
```

In a test, provide `makeInMemoryStores({ … }).layer` instead.

## Moving a type from one to the other

Nothing stored changes, so you can move one type, deploy it, and move the next.

1. **Declare its services** beside the type: `Stores.chain(type)`, `Stores.leaves(type, columns)`, and one for each other store it uses. List in `columns` every column of the view that the type reads or filters on.
2. **Replace each store** in its `define*` calls with the service's `.store`. Do all of one type's operations together: its comments, paths and moderation take the same chain.
3. **Widen the viewer's type.** A definition has one requirement type, so annotate `viewer` with the services too, as in [`./Stores`](seams.md#stores).
4. **Change what catches the backend's errors.** A SQL error is now the `cause` of a `StoreFailure`, so a `catchTag` on the SQL error no longer matches, and the compiler says where. The refusals the kernel names (`NodeNotFound`, `StaleVersion`, `PathTaken`, …) arrive as before. Log a `cause`, and never send it to a browser: it can hold the query and its values.
5. **Provide the layer** where the application starts. Types still wired by hand need only the client they always did.

To go back, do the same in reverse.

**A type declared with [`./Leaf`](history-and-review.md#leaf)** has refusals of its own. Name them with `Stores.chain(type, { refuses })`, or they arrive as a `StoreFailure` too.

## Content in one place, the rest in another

Each service is provided on its own, so content can live in a CMS while comments, reactions and roles stay in PostgreSQL:

```ts
const Articles = Stores.chain("articles");
const ArticleRows = Stores.leaves("articles", ["title", "visibility"]);

const everything = Layer.mergeAll(
  postgres.layer, // every store PostgreSQL holds
  Articles.layer(cmsChain),
  ArticleRows.layer(cmsRows),
);
```

Three things change when two backends are involved:

- **There is no shared transaction.** A write to the CMS stays when a later write to PostgreSQL fails. Write to the CMS last where you can.
- **A list can't filter by what the other backend holds**, such as "articles by people I follow", unless the CMS's store can answer the [relations](seams.md#stores) it is asked about. One it doesn't know must match nothing.
- **The CMS may do less.** See [weaker backends](weaker-backends.md).
