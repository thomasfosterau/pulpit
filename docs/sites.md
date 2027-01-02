# Many sites on one install

How one install serves several sites from shared tables. Each item belongs to one site, and a request reads and writes only the site it names. Accounts are shared. Adding a site is adding a row in your own table of sites, with no migration.

**An install with one site needs none of this.** No column, no argument and no check changes for it.

> [!IMPORTANT]
> The separation isn't complete yet. The [table below](#what-is-separated) says what it covers. Don't put two sites that must not see each other on one install until it covers what they use.

## `./Sites`

**Add a permanent column** to each type, named `siteId`. With pulpit-pg, a level's permanent columns are its `stableColumns`, and its view reads them beside the versioned ones:

```ts
const tables = VersionTree.tables(tree, {
  schema: core,
  levels: { post: { stableColumns: { siteId: Column.text() } } },
});
```

Add an index on it: every list filters by it.

**Wrap each type's stores** where you declare the type:

```ts
const chain = siteChain({ type: "post", chain: chains.post, leaves: stores.post });
const leaves = siteLeaves(stores.post);

const posts = defineSubtype({
  type: "post",
  chain,
  leaves,
  // a publish-gated type: publication: { live: siteLiveView(live), facts }
  // access, viewer, policy, followers, toResource as on one site
});
```

Pass the wrapped ones to everything else that takes that type's chain or leaves too. `siteChain` alone takes the unwrapped view, to see which site a node is in.

**Name the site of each request** once, from its host name or its path:

```ts
const site = yield * siteOfHost(request.host); // yours: answer 404 for a host you don't serve
yield * handle(request).pipe(Effect.provideService(CurrentSite, site.id));
```

`CurrentSite` is in the requirements of every wrapped store, so a program that forgets it doesn't compile. A queue or a scheduled job needs it as well: put the site's id in the message.

## The rule (`SITE-001`)

- **Another site's item is missing.** `get` fails `NodeNotFound`, and a list leaves it out of its rows and its total. A write fails as one to an id that doesn't exist. Nothing says that it belongs to another site.
- **An item never changes site.** A create records the current site, whatever its input says, and an update that carries the column has it removed.
- **An item with no site is on no site.** Before you wrap a type that already has rows, fill in the column for all of them.
- **An id is used once across all sites.** Creating with an id that another site has fails `NodeAlreadyExists`. Ids the kernel makes never collide.

## What is separated

|  | Separated by wrapping the stores |
| --- | --- |
| Reading, listing, writing, history, publishing and restoring an item | Yes |
| Recent changes | Yes. A quiet site on a busy install costs more reads, as the chain reads past the others' changes |
| A feed or a sitemap | Its items, yes |
| Comments, replies and other types of your own | Yes, once you wrap their stores too |
| What is checked through an item first: reactions, suggested edits, autosave, an album's members | Yes, when the item's type is wrapped |
| Paths | Not yet. Two sites can't both have `/about` in one path table |
| The resource cache | Not yet. Its key is the item's id, so give each site its own key prefix |
| Search | Results, yes, as each is read again through its type. Ranking isn't, so a page of results can come back short |
| Links between items (`./Edges`) and their counts, and tags | Not yet |
| Media records and files | The records, yes, as for any type. The files are stored once and shared |
| Accounts, follows, groups, notifications | Shared by all sites |

**Erasing an account** has to reach every site, so give `./Erasure` the unwrapped stores. Give `./Export` the unwrapped ones to take out everything an account has, or the wrapped ones for one site.
