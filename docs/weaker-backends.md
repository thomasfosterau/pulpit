# Weaker backends

How to keep a content type in a backend that does less than the kernel asks: one with no history, say, or one where the last of two saves wins. WordPress and most hosted CMSs are like this. PostgreSQL, through [`@thomasfosterau/pulpit-pg`](pulpit-pg.md), does everything, and nothing here applies to it.

An application starts on a weaker backend with nothing to declare. An operation the backend can't do **fails when someone uses it**, with an `Unsupported` error that names the store and the operation.

Only the content has to live there. Comments, reactions, tags and the rest can stay in PostgreSQL, since each store is given on its own ([`./Stores`](seams.md#stores)).

## What every backend must keep

However little it does, a store never:

- **shows a row the viewer may not read.** `LeafStore` applies the filter it is given, or fails. It never drops a part it doesn't understand.
- **says a write landed when it didn't.**
- **makes up a version, or hides a missing one.** An empty history reads as "nothing happened". Fail with `Unsupported` instead.

## Refusing an operation

Put `Unsupported` in the store's own error type, and fail with it before changing anything:

```ts
import { Unsupported } from "@thomasfosterau/pulpit/Stores";

const refuse = (operation: string) => new Unsupported({ store: "articles", operation });

const chain: VersionChain<CmsError | Unsupported, never> = {
  ...remote, // create, update, delete, head, … over the CMS's API
  history: () => refuse("history"),
  getVersion: () => refuse("getVersion"),
  restoreVersion: () => refuse("restoreVersion"),
};
```

The kernel passes it on as it is. Through a store service it arrives inside a `StoreFailure`, like any other error of the backend's. `unsupportedOf` finds it either way, so turn it into a response in one place:

```ts
Option.match(unsupportedOf(error), {
  onNone: () => somethingBroke(error), // 500
  onSome: ({ operation }) => cannotDoThat(operation), // 501
});
```

`@thomasfosterau/pulpit-wordpress` answers it with `501 rest_not_supported`.

Hide the button too, where the site knows its backend can't do something. The error is for what slips through.

## What needs what

Each kernel operation needs these operations of the chain. Without one, only the operations beside it stop working.

| Chain operation | What needs it |
| --- | --- |
| `head` | Publishing, discarding a draft, autosave, suggested edits, a versioned collection, account erasure, and any write with a before hook |
| `getVersion` | Reading an old version, `compare`, every write to a type with [paths](structure.md#paths), publishing, translation status, suggested edits, a versioned collection, AI contribution records, account erasure of a type with account columns, and any update with a before hook |
| `history` | A page's list of versions |
| `versions` | Recent changes, exports, and the discovery feed's editorial facet |
| `restoreVersion` | Going back to an old version, and discarding a draft |
| `restore` | Bringing back something deleted |
| `purge` | Erasing for good ([`./Purge`](erasure.md#purge)) |

`create`, `update` and `delete` are the writes themselves. A backend that can only be read refuses all three, with `restore`, `restoreVersion` and `purge`.

**Two of these are about people's rights.** Without `purge`, or with a backend that keeps its own copies, erasing someone's content here doesn't erase it there. Say so in the site's privacy notice, and do that part by hand.

## How strong the history is

| The backend keeps | What an editor gets | What the store does |
| --- | --- | --- |
| Every version | Everything | Nothing to refuse |
| Versions up to a count or an age | Old versions disappear | `history` and `versions` return what is left. `getVersion` fails `VersionNotFound` for one that is gone. Number the versions so a number never comes to mean another one |
| A version for each publish | No record of the drafts in between | The same, with one version for each publish |
| None | No list of versions, no comparing, no going back | Refuse `history`, `versions` and `restoreVersion`. `getVersion` can still answer for the version `head` reports, which keeps paths, publishing and before hooks working, and refuses any other |

The chain's promises that versions are only ever added (`VERSION-CHAIN-001`, `VERSION-CHAIN-002`) hold only for the first row.

## How safe a save is

`expectedVersion` is how an editor's save says which version it started from ([optimistic concurrency](history-and-review.md#version-chain)).

| The backend | What happens to two people saving at once |
| --- | --- |
| Refuses a save over a version that has moved | The second save fails, and its editor sees the newer version. Nothing is lost |
| Has a time of last change, or a lock | The same, if the store sends it with the save. Two saves within the clock's precision can still collide |
| Takes whatever comes last | The store can read the head first and fail `StaleVersion`. That catches an editor who was minutes behind. Two saves within the same moment both succeed, **and the first is lost without a word** |

No error can report that last case, because nothing fails. A backend's own guide must say which row it is in.

## Testing it

[`versionChainConformance`](seams.md#testing) takes what the backend leaves out:

```ts
versionChainConformance(
  {
    type: "articles",
    make: freshChain,
    run: identity,
    unsupported: ["history", "getVersion", "restoreVersion"],
    raceSafe: false, // the last of two saves at once wins
  },
  { describe, it: it.effect },
);
```

It checks that each listed operation fails `Unsupported` and changes nothing, and that no other one does. A case stops where it needs a listed operation, so the more a backend leaves out, the less the suite proves. Leave both options out and the full suite runs.
