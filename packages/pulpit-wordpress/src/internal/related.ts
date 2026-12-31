/**
 * What a response's items point at (media, parents, terms, authors), each
 * kind read and encoded in one batch (`PERF-DB-001`).
 *
 * @internal
 */

import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import type { Viewer } from "@thomasfosterau/pulpit/Viewer";
import type { WireId } from "../Ids.ts";
import type { PostType, ShownItem, Taxonomy, ShownTerm, RenderRequest, Author } from "../Api.ts";
import { parentTypeOf } from "./wire.ts";
import { internal, boundNodeTags, type Context } from "./context.ts";

/** Everything a response's items point at, each kind read once. */
export interface Related {
  /** The kernel purge tags of the response's items and readable relations. */
  readonly tags: ReadonlyArray<string>;
  /** Readable featured media and parents, by node id. */
  readonly media: HashMap.HashMap<string, ShownItem>;
  readonly parents: HashMap.HashMap<string, ShownItem>;
  /** The wire ids of the nodes the response names, every one read-gated. */
  readonly wire: HashMap.HashMap<string, WireId>;
  readonly authorWire: HashMap.HashMap<string, WireId>;
  readonly profiles: HashMap.HashMap<string, Author>;
  readonly rendered: HashMap.HashMap<string, string>;
  readonly now: Date;
  /** Each taxonomy applying to the response's type: its readable terms by item (`EDGE-001`). */
  readonly terms: ReadonlyArray<
    readonly [Taxonomy, HashMap.HashMap<string, ReadonlyArray<string>>]
  >;
  /** The terms `_embed=wp:term` shows, read through their own binding's `getMany`. */
  readonly termItems: HashMap.HashMap<string, ShownTerm>;
}

export const renderKey = (id: string, field: string) => `${id}\u0000${field}`;

const renderRequests = (type: PostType, item: ShownItem): ReadonlyArray<RenderRequest> => {
  const { fields } = item;
  const text: ReadonlyArray<RenderRequest> =
    type === "attachment"
      ? []
      : [
          { type, field: "content", value: fields.content },
          { type, field: "excerpt", value: fields.excerpt },
        ];
  const media: ReadonlyArray<RenderRequest> =
    fields.media === undefined
      ? []
      : [
          { type, field: "caption", value: fields.media.caption },
          { type, field: "description", value: fields.media.description },
        ];
  return [{ type, field: "title", value: fields.title }, ...text, ...media];
};

/** The bound type's `getMany`, skipped for no ids. */
const readable = <R>(api: Context<R>, type: PostType, nodeIds: ReadonlyArray<string>) =>
  Option.match(api.bound(type), {
    onNone: () => Effect.succeed(HashMap.empty<string, ShownItem>()),
    onSome: (binding) =>
      Array.isReadonlyArrayNonEmpty(nodeIds)
        ? internal(binding.getMany(nodeIds))
        : Effect.succeed(HashMap.empty<string, ShownItem>()),
  });

/** The terms of each taxonomy's items, through that taxonomy's `getMany` (one read each). */
const readTerms = <R>(
  api: Context<R>,
  terms: ReadonlyArray<readonly [Taxonomy, HashMap.HashMap<string, ReadonlyArray<string>>]>,
) =>
  Effect.map(
    Effect.forEach(
      terms,
      ([taxonomy, byItem]) => {
        const termIds = Array.dedupe(Array.flatten(HashMap.toValues(byItem)));
        return Option.match(Option.fromNullishOr(api.config.taxonomies?.[taxonomy]), {
          onNone: () => Effect.succeed(HashMap.empty<string, ShownTerm>()),
          onSome: (binding) =>
            Array.isReadonlyArrayNonEmpty(termIds)
              ? internal(binding.getMany(termIds))
              : Effect.succeed(HashMap.empty<string, ShownTerm>()),
        });
      },
      { concurrency: 1 },
    ),
    (maps) =>
      Array.reduce(maps, HashMap.empty<string, ShownTerm>(), (all, map) => HashMap.union(all, map)),
  );

/** Read everything a set of items points at, each kind in one batch. */
export const relate = Effect.fnUntraced(function* <R>(
  api: Context<R>,
  type: PostType,
  items: ReadonlyArray<ShownItem>,
  embed: (rel: string) => boolean,
) {
  const now = DateTime.toDateUtc(yield* DateTime.now);
  const parentType = parentTypeOf(type);
  const media = yield* readable(
    api,
    "attachment",
    Array.dedupe(Array.getSomes(items.map(({ fields }) => fields.featuredMedia))),
  );
  const parents = yield* readable(
    api,
    parentType,
    Array.dedupe(Array.getSomes(items.map(({ fields }) => fields.parent))),
  );
  const terms = yield* Effect.forEach(
    api.taxonomiesOf(type),
    ([taxonomy, binding]) =>
      Effect.map(
        internal(binding.termsOf(items.map(({ fields }) => fields.id))),
        (byItem) => [taxonomy, byItem] as const,
      ),
    { concurrency: 1 },
  );
  const termIds = Array.dedupe(
    Array.flatMap(terms, ([, byItem]) => Array.flatten(HashMap.toValues(byItem))),
  );
  const termItems = embed("wp:term")
    ? yield* readTerms(
        api,
        terms.map(([taxonomy, byItem]) => [taxonomy, byItem] as const),
      )
    : HashMap.empty<string, ShownTerm>();
  const embeddedMedia = embed("wp:featuredmedia") ? HashMap.toValues(media) : [];
  const embeddedParents = embed("up") ? HashMap.toValues(parents) : [];
  const nodeIds = Array.dedupe([
    ...items.map(({ fields }) => fields.id),
    ...HashMap.keys(media),
    ...HashMap.keys(parents),
    ...termIds,
  ]);
  const encoded = Array.isReadonlyArrayNonEmpty(nodeIds)
    ? yield* internal(api.ids.encode(nodeIds))
    : [];
  const authorIds = Array.dedupe(
    Array.getSomes(
      [...items, ...embeddedMedia, ...embeddedParents].map(({ fields }) => fields.author),
    ),
  );
  const authorEncoded = Array.isReadonlyArrayNonEmpty(authorIds)
    ? yield* internal(api.authors.ids.encode(authorIds))
    : [];
  const profiles =
    embed("author") && Array.isReadonlyArrayNonEmpty(authorIds)
      ? yield* internal(api.authors.getMany(authorIds))
      : HashMap.empty<string, Author>();
  const toRender: ReadonlyArray<readonly [PostType, ShownItem]> = [
    ...items.map((item): readonly [PostType, ShownItem] => [type, item]),
    ...embeddedMedia.map((item): readonly [PostType, ShownItem] => ["attachment", item]),
    ...embeddedParents.map((item): readonly [PostType, ShownItem] => [parentType, item]),
  ];
  const requests = Array.flatMap(toRender, ([itemType, item]) =>
    renderRequests(itemType, item).map((request) => [item.fields.id, request] as const),
  );
  const html = Array.isReadonlyArrayNonEmpty(requests)
    ? yield* internal(api.config.render(requests.map(([, request]) => request)))
    : [];

  const tags = Array.dedupe([
    ...boundNodeTags(
      api.bound(type),
      Array.map(items, (item) => item.fields.id),
    ),
    ...boundNodeTags(api.bound("attachment"), [...HashMap.keys(media)]),
    ...boundNodeTags(api.bound(parentType), [...HashMap.keys(parents)]),
    ...Array.flatMap(terms, ([taxonomy, byItem]) =>
      boundNodeTags(
        Option.fromNullishOr(api.config.taxonomies?.[taxonomy]),
        Array.dedupe(Array.flatten(HashMap.toValues(byItem))),
      ),
    ),
  ]);
  return {
    tags,
    media,
    parents,
    wire: HashMap.fromIterable(Array.zip(nodeIds, encoded)),
    authorWire: HashMap.fromIterable(Array.zip(authorIds, authorEncoded)),
    profiles,
    rendered: HashMap.fromIterable(
      Array.zip(
        requests.map(([id, request]) => renderKey(id, request.field)),
        html,
      ),
    ),
    now,
    terms,
    termItems,
  } satisfies Related;
});

/** Whether everything a response carries may be served from a public cache (`CACHE-AUTH-005`). */
export const publicly = (
  viewer: Viewer,
  items: ReadonlyArray<ShownItem>,
  related: Related,
  embed: (rel: string) => boolean,
) =>
  Option.isNone(viewer) &&
  Array.every(items, (item) => item.serveable) &&
  (!embed("wp:featuredmedia") ||
    Array.every(HashMap.toValues(related.media), (item) => item.serveable)) &&
  (!embed("up") || Array.every(HashMap.toValues(related.parents), (item) => item.serveable)) &&
  (!embed("wp:term") || Array.every(HashMap.toValues(related.termItems), (term) => term.serveable));
