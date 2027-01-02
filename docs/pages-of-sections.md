# Pages made of sections

How a site builds a page from sections (a hero, a row of cards, a footer) with what the kernel already has. The kernel ships no page model: which sections exist, and what each one holds, is the application's. [`./Pages`](structure.md#pages) gives the page its path, its languages and its publication. This guide is about its body.

The recipe below runs in `packages/pulpit/tests/pages-of-sections.test.ts`.

## Where to keep the sections

|  | One document | Items in a collection |
| --- | --- | --- |
| **What it is** | The page's body is one [document](content-model.md#documents): an array of sections. | Each section is an item of its own, and the page is the parent of a [collection](structure.md#collections). |
| **Saving and publishing** | One step. A version of the page is always the whole page. | Each section is saved and published on its own. Publishing a page means publishing each of its sections. |
| **History** | The page's. Restoring a version restores every section. | Each section's. A `versioned` collection also records the order on the page. |
| **Two people editing** | Edits to different sections of one page conflict (`StaleVersion`). | They don't. |
| **Who may edit** | Whoever may edit the page. | Each section has its own owner and review. |
| **Reading a page** | One read, plus one for each kind of thing it points to. | One more read, for the sections. |
| **Choose it for** | Landing pages, product pages, articles. | Long reference pages that many people write, such as a wiki's. |

Start with one document. A **shared section**, such as a footer or a call to action on many pages, is an item either way, and a page points to it by id.

## The document

```ts
const Hero = Schema.Struct({
  id: Schema.String, // fixed for the section's life
  kind: Schema.Literal("hero"),
  heading: Schema.String,
  photo: Schema.optionalKey(Schema.String), // a photo's id
});
const Shared = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal("shared"),
  section: Schema.String, // a shared section's id
});
const PageBody = Schema.Struct({ sections: Schema.Array(Schema.Union([Hero, Shared])) });
```

- **Give every section an id when it is added, and never change it.** Nothing else ties a section to its earlier self once it has been edited or moved.
- **Point to things by id**, never by URL and never as a copy. A URL goes stale, and a copy of a private photo's URL shows it to everyone.
- **Check the document before it is stored**, with [`checkedDocumentStore`](content-model.md#documents), and put `documentCheckHook` on the leaf. Decode it with the schema, then refuse two sections with one id:

```ts
const checkBody = (field: string, body: PageBody) =>
  Array.dedupe(sectionIds(body)).length === body.sections.length
    ? Effect.void
    : Effect.fail(new DocumentViolation({ field, message: "two sections share an id" }));
```

## Reading what a page points to

**Nothing in the kernel checks this for you.** A public page can point to a private photo or to a shared section that is still a draft. Read each one through its own leaf's `getMany`, as the person reading the page:

```ts
const render = Effect.fnUntraced(function* (body: PageBody) {
  const found = yield* Effect.all(
    { photos: photos.getMany(photoIds(body)), sections: sections.getMany(sharedIds(body)) },
    { concurrency: "unbounded" },
  );

  return Array.flatMap(body.sections, (section): ReadonlyArray<Shown> => {
    if (section.kind === "hero") {
      const photo = Option.flatMap(Option.fromUndefinedOr(section.photo), (id) =>
        HashMap.get(found.photos, id),
      );
      return [{ kind: section.kind, heading: section.heading, photo }];
    }
    // A shared section this viewer can't read is left out, never an error.
    return Array.map(Option.toArray(HashMap.get(found.sections, section.section)), ({ text }) => ({
      kind: section.kind,
      text,
    }));
  });
});
```

- **Use the leaf's operations, never its store.** `LeafStore.getMany` applies no read rule.
- **Leave out what isn't found.** Don't say why: an error, or an empty box, tells the reader that something is hidden there (`SEC-AUTH-ENUM-001`).
- **Don't send the document itself to a browser.** It names every id, the hidden ones included. Send what `render` returns.
- **Cache only what an anonymous reader gets** (`CACHE-AUTH-005`). Render a page for a shared cache with no viewer. What a signed-in person sees can hold their own private photos.
- **Evict the page when something it points to changes.** The page has no write of its own then. Keep an [edge family](structure.md#edges) from pages to what they point to, written when the page is saved, to find which pages to evict.
- **Go one level deep.** If a shared section may hold another, stop at a fixed depth, since two can point to each other.

## Shared sections

Declare them as a leaf with the [live pointer](read-model.md#subtype). Readers see the published version, so an edit reaches every page at once, when it is published. Before someone deletes one, show them the pages that use it: the same edge family answers that.

To change a shared section on one page only, put an ordinary section there instead.

## Which section changed

A version records the document's hash, so `compare` says that the body changed but not where. Read the two documents and match their sections by id:

```ts
const changedSections = (before: PageBody, after: PageBody) => {
  const find = (body: PageBody, id: string) =>
    Array.findFirst(body.sections, (section) => section.id === id);

  return {
    added: Array.difference(sectionIds(after), sectionIds(before)),
    removed: Array.difference(sectionIds(before), sectionIds(after)),
    edited: Array.filter(sectionIds(after), (id) =>
      Option.exists(find(before, id), (was) => !Equal.equals(Option.some(was), find(after, id))),
    ),
  };
};
```

A section that only moved is in none of the three. Compare the two lists of ids to show a move.

## Languages

A translated page has one whole document for each language: make the body a column of the page's [locale level](read-model.md#localisation). Keep a section's id the same in every language, so an editor can show a section beside its translation.

The path is shared by every language. The sitemap's `alternates` ([`./Discovery`](discovery-and-search.md#discovery)) are the languages an anonymous reader can read a page in: build the page's `hreflang` links from the same set, and never from the languages of an unpublished version.

## SEO fields

Make them ordinary columns beside the body, so they are versioned, reviewed and published with the page:

| Column | Translated | Notes |
| --- | --- | --- |
| `metaTitle`, `metaDescription` | Yes | Fall back to the title and the summary. |
| `canonicalUrl` | No | Only for a page that copies one elsewhere. Otherwise use the page's own path. Accept only `https:` URLs. |
| `noindex` | No | Also keep the page out of the feed and the sitemap, as below. |

```ts
const isServeable = serveablePolicy({ publishGated: true });

const discovery = defineDiscovery({
  leaf: pagesDefinition,
  paths: pagePaths,
  feedColumn: "publishedAt",
  project,
  serveable: (page) => isServeable(page) && !page.attributes.noindex, // replaces the default, so call it too
});
```

`noindex` only asks search engines not to list a page. Anyone can still read it. Use `visibility` or a draft to hide one.

## Previews

- **An editor** already reads the latest version of a page they may edit, and `render` reads the sections it points to as them. To see what the public sees, render with no viewer.
- **Someone without an account** needs the page's [preview grant](read-model.md#subtype), which opens that one page's latest version. It doesn't open what the page points to, so a draft section or a private photo is still left out.
- **An older version** comes from `getVersion`, behind the page's write gate. What it points to is read as it is now.
