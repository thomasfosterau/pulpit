/**
 * The `wp/v2` bodies of items, terms and authors, with their `_links` and
 * `_embedded`: pure over the context and what was already read.
 *
 * @internal
 */

import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { WireId } from "../Ids.ts";
import type {
  PostType,
  PostStatus,
  MediaFields,
  ShownItem,
  Taxonomy,
  ShownTerm,
  Author,
} from "../Api.ts";
import {
  baseOf,
  parentTypeOf,
  taxonomyBase,
  formatGmt,
  formatLocal,
  withQuery,
  type Query,
} from "./wire.ts";
import { embedsOf, fieldsFilterOf } from "./params.ts";
import type { Context } from "./context.ts";
import { renderKey, type Related } from "./related.ts";

/** A list of one rel's link objects, or none. */
type LinkEntry = readonly [rel: string, links: Schema.Json];

const mediaFields = (mediaOf: MediaFields) => ({
  alt_text: mediaOf.altText,
  media_type: mediaOf.mediaType,
  mime_type: mediaOf.mimeType,
  media_details: mediaOf.mediaDetails,
});

const embeddable = (href: string): Schema.Json => [{ embeddable: true, href }];

/** A node's wire id, or `0` (WordPress's "none") for no node or one the response may not name. */
const wireOf = (related: Related, id: Option.Option<string>): WireId =>
  Option.getOrElse(
    Option.flatMap(id, (node) => HashMap.get(related.wire, node)),
    () => 0,
  );

/** An item's terms in one taxonomy, as wire ids (none when the taxonomy doesn't apply). */
const termIdsOf = (related: Related, taxonomy: Taxonomy, itemId: string) =>
  Option.getOrElse(
    Option.flatMap(
      Array.findFirst(related.terms, ([held]) => held === taxonomy),
      ([, byItem]) => HashMap.get(byItem, itemId),
    ),
    () => [],
  );

const termWires = (related: Related, taxonomy: Taxonomy, itemId: string) =>
  Array.getSomes(termIdsOf(related, taxonomy, itemId).map((id) => HashMap.get(related.wire, id)));

const rendered = (related: Related, id: string, field: string): string =>
  Option.getOrElse(HashMap.get(related.rendered, renderKey(id, field)), () => "");

/** An item's derived status: a tombstone, a draft, a non-public row, an unarrived stamp, in that order. */
const statusOf = (type: PostType, item: ShownItem, now: Date): PostStatus => {
  const { fields } = item;
  if (fields.deleted) return "trash";
  if (fields.draft) return Option.isSome(item.scheduled) ? "future" : "draft";
  if (fields.visibility !== "public") return "private";
  if (type === "attachment") return "inherit";
  return Option.exists(fields.date, (date) => date.getTime() > now.getTime())
    ? "future"
    : "publish";
};

/** An item's `wp:term` link: one entry per taxonomy applying to its type. */
const termLinks = <R>(
  api: Context<R>,
  type: PostType,
  wireId: WireId,
): ReadonlyArray<LinkEntry> => {
  const taxonomies = api.taxonomiesOf(type);
  return Array.isReadonlyArrayNonEmpty(taxonomies)
    ? [
        [
          "wp:term",
          taxonomies.map(([taxonomy]) => ({
            taxonomy,
            embeddable: true,
            href: withQuery(
              api.restUrl(`/wp/v2/${taxonomyBase(taxonomy)}`),
              [["post", String(wireId)]],
              Option.none(),
            ),
          })),
        ],
      ]
    : [];
};

const linksOf = <R>(
  api: Context<R>,
  type: PostType,
  item: ShownItem,
  related: Related,
): Schema.JsonObject => {
  const { fields } = item;
  const wireId = wireOf(related, Option.some(fields.id));
  const author = Option.flatMap(fields.author, (account) =>
    HashMap.get(related.authorWire, account),
  );
  const featured = Option.filter(fields.featuredMedia, (id) => HashMap.has(related.media, id));
  const parent = Option.filter(fields.parent, (id) => HashMap.has(related.parents, id));
  const entries: ReadonlyArray<LinkEntry> = [
    [
      "self",
      [{ href: api.restUrl(`/wp/v2/${baseOf(type)}/${wireId}`), targetHints: { allow: ["GET"] } }],
    ],
    ["collection", [{ href: api.restUrl(`/wp/v2/${baseOf(type)}`) }]],
    ["about", [{ href: api.restUrl(`/wp/v2/types/${type}`) }]],
    ...Option.toArray(
      Option.map(author, (id): LinkEntry => [
        "author",
        embeddable(api.restUrl(`/wp/v2/users/${id}`)),
      ]),
    ),
    ...Option.toArray(
      Option.map(featured, (id): LinkEntry => [
        "wp:featuredmedia",
        embeddable(api.restUrl(`/wp/v2/media/${wireOf(related, Option.some(id))}`)),
      ]),
    ),
    ...Option.toArray(
      Option.map(parent, (id): LinkEntry => [
        "up",
        embeddable(
          api.restUrl(`/wp/v2/${baseOf(parentTypeOf(type))}/${wireOf(related, Option.some(id))}`),
        ),
      ]),
    ),
    ...(type !== "attachment" && Option.isSome(api.bound("attachment"))
      ? [
          [
            "wp:attachment",
            [
              {
                href: withQuery(
                  api.restUrl("/wp/v2/media"),
                  [["parent", String(wireId)]],
                  Option.none(),
                ),
              },
            ],
          ] as const,
        ]
      : []),
    ...termLinks(api, type, wireId),
    ["curies", [{ name: "wp", href: "https://api.w.org/{rel}", templated: true }]],
  ];
  return Record.fromEntries(entries);
};

/** One item on the wire, in `view` or `embed` context. */
export const itemBody = <R>(
  api: Context<R>,
  type: PostType,
  item: ShownItem,
  related: Related,
  context: "view" | "embed",
): Schema.JsonObject => {
  const { fields } = item;
  const id = wireOf(related, Option.some(fields.id));
  const status = statusOf(type, item, related.now);
  const link = api.config.link(type, fields);
  const date = formatLocal(
    Option.getOrElse(fields.date, () => fields.modified),
    api.site.timezone,
  );
  const author = Option.getOrElse(
    Option.flatMap(fields.author, (account) => HashMap.get(related.authorWire, account)),
    () => 0,
  );
  const featured = wireOf(
    related,
    Option.filter(fields.featuredMedia, (media) => HashMap.has(related.media, media)),
  );
  const parent = wireOf(
    related,
    Option.filter(fields.parent, (node) => HashMap.has(related.parents, node)),
  );
  const title = { rendered: rendered(related, fields.id, "title") };
  const excerpt = { rendered: rendered(related, fields.id, "excerpt"), protected: false };
  const content = { rendered: rendered(related, fields.id, "content"), protected: false };
  const caption = { rendered: rendered(related, fields.id, "caption") };
  const media = Option.fromNullishOr(fields.media);
  const _links = linksOf(api, type, item, related);
  /** The term fields of a page or attachment a taxonomy is bound to (a post always has both). */
  const termFields = Record.fromEntries(
    related.terms.map(([taxonomy]) => [
      taxonomyBase(taxonomy),
      termWires(related, taxonomy, fields.id),
    ]),
  );
  if (context === "embed") {
    return type === "attachment"
      ? {
          id,
          date,
          slug: fields.slug,
          type,
          link,
          title,
          author,
          caption,
          ...Option.match(media, {
            onNone: () => ({}),
            onSome: (mediaOf) => ({ ...mediaFields(mediaOf), source_url: mediaOf.sourceUrl }),
          }),
          _links,
        }
      : {
          id,
          date,
          slug: fields.slug,
          type,
          link,
          title,
          author,
          featured_media: featured,
          excerpt,
          _links,
        };
  }
  const common = {
    id,
    date,
    date_gmt: Option.getOrNull(Option.map(fields.date, formatGmt)),
    guid: {
      rendered: `${api.site.url}/?${Match.value(type).pipe(
        Match.when("post", () => "p"),
        Match.when("page", () => "page_id"),
        Match.when("attachment", () => "attachment_id"),
        Match.exhaustive,
      )}=${id}`,
    },
    modified: formatLocal(fields.modified, api.site.timezone),
    modified_gmt: formatGmt(fields.modified),
    slug: fields.slug,
    status,
    type,
    link,
    title,
  };
  const classList = [
    `post-${id}`,
    type,
    `type-${type}`,
    `status-${status}`,
    ...(type === "post" ? ["format-standard"] : []),
    "hentry",
  ];
  return Match.value(type).pipe(
    Match.when("post", (): Schema.JsonObject => ({
      ...common,
      content,
      excerpt,
      author,
      featured_media: featured,
      comment_status: "closed",
      ping_status: "closed",
      sticky: false,
      template: "",
      format: "standard",
      meta: [],
      categories: termWires(related, "category", fields.id),
      tags: termWires(related, "post_tag", fields.id),
      class_list: classList,
      _links,
    })),
    Match.when("page", (): Schema.JsonObject => ({
      ...common,
      content,
      excerpt,
      author,
      featured_media: featured,
      parent,
      menu_order: fields.menuOrder,
      comment_status: "closed",
      ping_status: "closed",
      template: "",
      meta: [],
      ...termFields,
      class_list: classList,
      _links,
    })),
    Match.when("attachment", (): Schema.JsonObject => ({
      ...common,
      author,
      featured_media: featured,
      comment_status: "closed",
      ping_status: "closed",
      template: "",
      meta: [],
      class_list: classList,
      description: { rendered: rendered(related, fields.id, "description") },
      caption,
      ...Option.match(media, { onNone: () => ({}), onSome: mediaFields }),
      post: parent === 0 ? null : parent,
      source_url: Option.match(media, { onNone: () => "", onSome: (match) => match.sourceUrl }),
      filename: Option.getOrElse(
        Option.flatMap(media, (match) => Array.last(match.sourceUrl.split("/"))),
        () => "",
      ),
      filesize: Option.getOrNull(Option.flatMap(media, (match) => match.fileSize)),
      ...termFields,
      _links,
    })),
    Match.exhaustive,
  );
};

export const authorBody = <R>(
  api: Context<R>,
  wireId: WireId,
  profile: Author,
  context: "embed" | "view" = "embed",
): Schema.JsonObject => {
  const body: Schema.JsonObject = {
    id: wireId,
    name: profile.name,
    url: profile.url,
    description: profile.description,
    link: `${api.site.url}/?author=${wireId}`,
    slug: profile.slug,
    avatar_urls: profile.avatarUrls,
  };
  if (context === "view") Object.assign(body, { meta: [] });
  return Object.assign(body, {
    _links: {
      self: [{ href: api.restUrl(`/wp/v2/users/${wireId}`), targetHints: { allow: ["GET"] } }],
      collection: [{ href: api.restUrl("/wp/v2/users") }],
    },
  });
};

/**
 * One term on the wire, in `view` or `embed` context. `parent` is the
 * readable parent's wire id, or `0` (none, or one the viewer can't read).
 */
export const termBody = <R>(
  api: Context<R>,
  taxonomy: Taxonomy,
  term: ShownTerm,
  wireId: WireId,
  context: "view" | "embed",
  count: number,
  parent: WireId,
): Schema.JsonObject => {
  const { fields } = term;
  const base = taxonomyBase(taxonomy);
  const binding = Option.fromNullishOr(api.config.taxonomies?.[taxonomy]);
  const link = Option.match(binding, {
    onNone: () => "",
    onSome: (boundTaxonomy) => boundTaxonomy.link(fields),
  });
  const postTypes = Option.match(binding, {
    onNone: () => [],
    onSome: (boundTaxonomy) => boundTaxonomy.postTypes,
  });
  const entries: ReadonlyArray<LinkEntry> = [
    ["self", [{ href: api.restUrl(`/wp/v2/${base}/${wireId}`), targetHints: { allow: ["GET"] } }]],
    ["collection", [{ href: api.restUrl(`/wp/v2/${base}`) }]],
    ["about", [{ href: api.restUrl(`/wp/v2/taxonomies/${taxonomy}`) }]],
    ...(taxonomy === "category" && parent !== 0
      ? [["up", [{ embeddable: true, href: api.restUrl(`/wp/v2/${base}/${parent}`) }]] as const]
      : []),
    [
      "wp:post_type",
      Array.filter(postTypes, (type) => Option.isSome(api.bound(type))).map((type) => ({
        href: withQuery(
          api.restUrl(`/wp/v2/${baseOf(type)}`),
          [[base, String(wireId)]],
          Option.none(),
        ),
      })),
    ],
    ["curies", [{ name: "wp", href: "https://api.w.org/{rel}", templated: true }]],
  ];
  const _links = Record.fromEntries(entries);
  if (context === "embed") {
    return { id: wireId, link, name: fields.name, slug: fields.slug, taxonomy, _links };
  }
  const shown = {
    id: wireId,
    count,
    description: fields.description,
    link,
    name: fields.name,
    slug: fields.slug,
    taxonomy,
  };
  // Only a hierarchical taxonomy's terms carry `parent`, as core's do.
  return taxonomy === "category"
    ? { ...shown, parent, meta: [], _links }
    : { ...shown, meta: [], _links };
};

/** A user in `view` context: the embed form plus `meta`. */
export const userBody = <R>(api: Context<R>, wireId: WireId, profile: Author): Schema.JsonObject =>
  authorBody(api, wireId, profile, "view");

/** An item's `_embedded`, only the rels asked for and only targets the viewer may read. */
const embeddedOf = <R>(
  api: Context<R>,
  type: PostType,
  item: ShownItem,
  related: Related,
  embed: (rel: string) => boolean,
): ReadonlyArray<LinkEntry> => {
  const { fields } = item;
  const members: ReadonlyArray<LinkEntry> = [
    ...(embed("author")
      ? Option.toArray(
          Option.flatMap(fields.author, (account) =>
            Option.map(
              Option.all([
                HashMap.get(related.authorWire, account),
                HashMap.get(related.profiles, account),
              ]),
              ([wireId, profile]): LinkEntry => ["author", [authorBody(api, wireId, profile)]],
            ),
          ),
        )
      : []),
    ...(embed("wp:featuredmedia")
      ? Option.toArray(
          Option.map(
            Option.flatMap(fields.featuredMedia, (id) => HashMap.get(related.media, id)),
            (media): LinkEntry => [
              "wp:featuredmedia",
              [itemBody(api, "attachment", media, related, "embed")],
            ],
          ),
        )
      : []),
    ...(embed("up")
      ? Option.toArray(
          Option.map(
            Option.flatMap(fields.parent, (id) => HashMap.get(related.parents, id)),
            (up): LinkEntry => ["up", [itemBody(api, parentTypeOf(type), up, related, "embed")]],
          ),
        )
      : []),
    ...(embed("wp:term") && Array.isReadonlyArrayNonEmpty(related.terms)
      ? [
          [
            "wp:term",
            related.terms.map(([taxonomy]) =>
              Array.getSomes(
                termIdsOf(related, taxonomy, fields.id).map((id) =>
                  Option.map(
                    Option.all([HashMap.get(related.termItems, id), HashMap.get(related.wire, id)]),
                    ([term, wireId]) => termBody(api, taxonomy, term, wireId, "embed", 0, 0),
                  ),
                ),
              ),
            ),
          ] as const,
        ]
      : []),
  ];
  return Array.isReadonlyArrayNonEmpty(members) ? [["_embedded", Record.fromEntries(members)]] : [];
};

/** The item with its `_embedded`, filtered to the `_fields` asked for. */
export const itemResponse = <R>(
  api: Context<R>,
  type: PostType,
  item: ShownItem,
  related: Related,
  context: "view" | "embed",
  query: Query,
): Schema.Json =>
  fieldsFilterOf(query)(
    Record.fromEntries([
      ...Record.toEntries(itemBody(api, type, item, related, context)),
      ...embeddedOf(api, type, item, related, embedsOf(query)),
    ]),
  );
