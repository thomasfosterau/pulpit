/**
 * **The `wp/v2` read API** — posts, pages and media, categories and tags,
 * and their authors, as WordPress's REST API serves them, over the leaves
 * an application binds to those types and taxonomies, plus the discovery
 * index (phases 1 and 2).
 *
 * The behavioural spec is WordPress core's REST API
 * (`WordPress/wordpress-develop` trunk at `9063498`:
 * `class-wp-rest-posts-controller.php`, `class-wp-rest-attachments-controller.php`,
 * `class-wp-rest-server.php`), and the response shapes are pinned to the
 * fixture core generates from it (`tests/qunit/fixtures/wp-api-generated.js`).
 *
 * ## How the kernel's invariants hold here
 *
 * - **A hidden row is a missing one** (`SEC-AUTH-ENUM-001`). Every read goes
 *   through the bound leaf's own `get` / `getMany` / `list`, so a hidden,
 *   draft, tombstoned or unpublished item answers `404 rest_post_invalid_id`
 *   exactly as an unknown id does, and a list omits it from its page and its
 *   `X-WP-Total`. This deliberately differs from WordPress, which answers
 *   `rest_forbidden` (401 / 403) for a post that exists but can't be read. A
 *   wire id that decodes to none (unknown to the codec, or no id at all) is
 *   that same 404.
 * - **A readable item never points at a hidden one.** `featured_media` and
 *   `parent` are read through their target's own `getMany`; a target the
 *   viewer can't read is `0`, WordPress's "none", and is left out of
 *   `_links` and `_embedded`.
 * - **Batched reads** (`PERF-DB-001`). One response encodes its node ids in
 *   one `encode`, renders its fields in one `render`, reads its authors in
 *   one `getMany`, and reads each related type in one `getMany`, however many
 *   items it carries.
 * - **Bounded input** (`SEC-INPUT-003`). `per_page` is at most 100, and each
 *   id-list parameter (`include`, `exclude`, `author`, `author_exclude`,
 *   `parent`, `parent_exclude`, `slug`, `status`) at most
 *   {@link MAX_LIST_PARAMETER} values: a longer list is
 *   `400 rest_invalid_param`, answered before any id is decoded (WordPress
 *   core sets no such cap).
 * - **Conditional reads**. A single-item
 *   response (an item, a term, a user) carries a weak `ETag`, the SHA-256 of
 *   its body, so the tag changes whenever anything the body embeds does,
 *   and holds with `_embed`, `_fields` and `context`. A request whose
 *   `If-None-Match` matches (weak comparison, `*` included) is `304`, with the
 *   `ETag` and `Cache-Control` and no body. Collections carry one when
 *   `caching.collectionEtags` is enabled, hashed with their paging headers.
 * - **`search`**. One capped ranked read per request (the
 *   binding's `search`, under the viewer's search scope), hydrated through
 *   `getMany`, so a hit the viewer's gate hides is dropped and never counted.
 *   `X-WP-Total` counts the hydrated hits, capped at `MAX_PAGE_LIMIT`.
 * - **A scheduled publication is `future`**. For the items of a
 *   page that a writer reads with no live version of a publish-gated leaf, one
 *   batched `PublicationOps.scheduled` read supplies the pending instant,
 *   which becomes the item's `date` and its status `future`.
 * - **`lang`**. A localised leaf bound with a `defaultLocale`
 *   is read in the fallback order of the requested BCP 47 tag
 *   (`localePreferences`): a single item through `getLocalised`, a
 *   collection through `listLocalised`, a row per node.
 *   It names no plugin's convention and adds no `translations` field.
 * - **Caching** (`CACHE-AUTH-005`). A response is `Cache-Control: public`
 *   only when its viewer is anonymous and every item in it, embeds included,
 *   is serveable by its binding's `serveable`; anything else is
 *   `private, no-store`. A `/users` response is always `private, no-store`:
 *   which accounts it lists depends on what the viewer can read. The opt-in
 *   `caching` config adds freshness lifetimes and kernel purge tags to public
 *   responses only.
 * - **Assignments are read through the edge family** (`EDGE-001`). An
 *   item's `categories` / `tags`, a term's `count`, `?categories=` /
 *   `?tags=` and `post=` all count only edges whose both ends the viewer
 *   can read, so a hidden item or term is never confirmed through one.
 * - **Authors are the accounts owning a readable item** (through the
 *   kernel's `readableOwners`). Any other account, unknown or not, answers `404 rest_user_invalid_id`.
 *
 * ## What it leaves out
 *
 * No writes (`POST` / `PUT` / `PATCH` / `DELETE` are `rest_no_route`), no
 * `context=edit` (`rest_forbidden_context`, after the 404 check), no
 * revisions. A parameter the adapter
 * can't honour (`search_columns`, `sticky`, `orderby=term_group`, `roles`, …) is
 * `400 rest_invalid_param`, never silently ignored, so a client never
 * mistakes an unfiltered list for a filtered one.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/wordpress.md#api.
 *
 * @copyright Thomas Foster
 * @module pulpit-wordpress/api
 * @since 0.1.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { fileUrl, type BlobStore, type FileColumns } from "@thomasfosterau/pulpit/Blobs";
import type { Visibility } from "@thomasfosterau/pulpit/Content";
import {
  always,
  and,
  anyOf,
  eq,
  MAX_PAGE_LIMIT,
  type ListFilter,
  type Page,
} from "@thomasfosterau/pulpit/Filter";
import type { EdgeOps } from "@thomasfosterau/pulpit/Edges";
import type { ListRequest, OwnersRequest, SubtypeOps } from "@thomasfosterau/pulpit/Subtype";
import type { AccessPolicy, Viewer } from "@thomasfosterau/pulpit/Viewer";
import { NodeNotFound, type ColumnValue } from "@thomasfosterau/pulpit/VersionChain";
import type { WireId, WireIds } from "./Ids.ts";
import { errorBody } from "./internal/wire.ts";
import { MEDIA_TYPES, maxListParameter } from "./internal/params.ts";
import { contextOf, respond } from "./internal/context.ts";
import { route } from "./internal/routes.ts";

// ── The vocabulary ────────────────────────────────────────────────────

/**
 * The WordPress post types phase 1 serves, each at its own route:
 * `post` at `/posts`, `page` at `/pages`, `attachment` at `/media`.
 *
 * @since 0.1.0
 */
export type PostType = "post" | "page" | "attachment";

/**
 * A WordPress post status, as `status` derives it and the `status`
 * parameter names it.
 *
 * @since 0.1.0
 */
export type PostStatus = "publish" | "future" | "draft" | "private" | "trash" | "inherit";

/**
 * The most values one list parameter may carry (`SEC-INPUT-003`). WordPress
 * core sets no `maxItems` on `include` and its siblings; this bound is the
 * adapter's, at or below the kernel's `MAX_SET_VALUES`, so a list past it is
 * refused (`400 rest_invalid_param`) before the id codec is read, and never
 * decodes to an all-none batch that would exclude nothing.
 *
 * @since 0.1.0
 */
export const MAX_LIST_PARAMETER = maxListParameter;

/**
 * The fields of one item, read off the application's own resource by its
 * binding's `fields`. Whatever WordPress has that pulpit doesn't model
 * (`comment_status`, `sticky`, `template`, `meta`, …) is a constant on the
 * wire, and `id`, `type`, `status`, `guid`, `link` and `_links` are derived.
 *
 * @since 0.1.0
 */
export interface PostFields {
  /** The node id (never on the wire: the id codec encodes it). */
  readonly id: string;
  readonly slug: string;
  /** The publication stamp; none for an item never stamped (its `date_gmt` is then `null`). */
  readonly date: Option.Option<Date>;
  readonly modified: Date;
  /** Rendered through the `render` seam. */
  readonly title: ColumnValue;
  readonly content: ColumnValue;
  readonly excerpt: ColumnValue;
  /** The author's account id, read through the author seam. */
  readonly author: Option.Option<string>;
  /** The featured attachment's node id, read through the `attachment` binding. */
  readonly featuredMedia: Option.Option<string>;
  /** The parent's node id (a page's parent page, an attachment's post), read through that type's binding. */
  readonly parent: Option.Option<string>;
  readonly menuOrder: number;
  /** The status facts: the content axes and the tombstone. */
  readonly draft: boolean;
  readonly visibility: Visibility;
  readonly deleted: boolean;
  /** An attachment's media fields (`fileMediaFields` maps a file leaf's); absent for a post or page. */
  readonly media?: MediaFields;
}

/**
 * An attachment's own fields on the wire.
 *
 * @since 0.1.0
 */
export interface MediaFields {
  readonly caption: ColumnValue;
  readonly description: ColumnValue;
  readonly altText: string;
  /** `image`, `video`, `audio`, `text` or `application`: the MIME type's top level, as WordPress derives it. */
  readonly mediaType: string;
  readonly mimeType: string;
  readonly sourceUrl: string;
  readonly mediaDetails: Schema.JsonObject;
  readonly fileSize: Option.Option<number>;
  /**
   * The file version's bytes are not confirmed yet (`./Blobs`' `bytesPending`):
   * the item reads as missing (`404 rest_post_invalid_id`), is
   * left out of every list, and is never a `featured_media` or `_embed`
   * target, until the bytes are there. Absent, the item is shown.
   */
  readonly bytesPending?: boolean;
}

/**
 * The view columns the list parameters filter and sort by. `slug`, `date`
 * and `modified` are required; a parameter whose column is absent
 * (`author` without `author`, `menu_order` without `menuOrder`, …) is
 * `400 rest_invalid_param`. `orderby=id` sorts by the node id unless `id`
 * names a column holding the wire integer.
 *
 * @since 0.1.0
 */
export interface PostColumns {
  readonly slug: string;
  readonly date: string;
  readonly modified: string;
  readonly id?: string;
  readonly title?: string;
  readonly author?: string;
  readonly parent?: string;
  readonly menuOrder?: string;
  readonly draft?: string;
  readonly visibility?: string;
  readonly mimeType?: string;
  readonly mediaType?: string;
  /**
   * A file leaf's `bytesPending` column: when declared, a list
   * reads only the rows whose bytes are confirmed (`bytesPending = false`),
   * so its total never counts a pending item.
   */
  readonly bytesPending?: string;
}

/**
 * One application leaf bound to a WordPress post type: its read operations
 * (the kernel's gated `get` / `getMany` / `list`), the view columns its
 * parameters read, the mapper from its resource to {@link PostFields}, and
 * its `CACHE-AUTH-005` serveability (typically `./Publication`'s
 * `serveablePolicy` over the resource).
 *
 * @since 0.1.0
 */
export interface PostTypeBinding<Resource, E, R> {
  readonly ops: Pick<
    SubtypeOps<Resource, E, R>,
    | "type"
    | "get"
    | "getMany"
    | "list"
    | "owners"
    | "publication"
    | "getLocalised"
    | "listLocalised"
  >;
  readonly columns: PostColumns;
  readonly fields: (resource: Resource) => PostFields;
  readonly serveable: (resource: Resource) => boolean;
  /**
   * The default locale of a localised leaf (the one its `defineSubtype`
   * declares a `locales` level for): the last resort of the
   * fallback order `?lang=` reads in. Absent, the leaf is not localised and
   * `?lang=` is `400 rest_invalid_param` for its type.
   */
  readonly defaultLocale?: string;
  /**
   * The leaf's ranked search, typically the kernel's
   * `hybridSearch` over its branches, run under
   * `searchScopeFilter(leaf, viewer, { includeDeleted, where })` for the
   * viewer: it returns at most `limit` hits, best first. Absent, `search` is
   * `400 rest_invalid_param` for the type.
   */
  readonly search?: (
    request: SearchRequest,
  ) => Effect.Effect<ReadonlyArray<{ readonly id: string }>, E, R>;
}

/**
 * What a binding's `search` is asked: the text, and the request's other
 * filters (status, author, terms, …) as `where`, which the search scope
 * carries (`searchScopeFilter`'s `where`) so the ranked query applies them
 * in SQL; `includeDeleted` is the soft-delete arm (`status=trash`), and the
 * hits asked for are at most `limit` (`MAX_PAGE_LIMIT`).
 *
 * @since 0.1.0
 */
export interface SearchRequest {
  readonly query: string;
  readonly where: ListFilter;
  readonly includeDeleted: boolean;
  readonly limit: number;
}

/**
 * One item the read gate let through, as the adapter holds it.
 *
 * @since 0.1.0
 */
export interface ShownItem {
  readonly fields: PostFields;
  readonly serveable: boolean;
  /**
   * The instant a pending scheduled publication takes effect, for an item
   * with no live version that a writer reads: it reads
   * `status: "future"` and its `date` is this instant. None otherwise.
   */
  readonly scheduled: Option.Option<Date>;
}

/**
 * An item read in a locale: the locale served, which is the first of the
 * fallback order the node carries, and the item in it.
 *
 * @since 0.1.0
 */
export interface LocalisedItem {
  readonly locale: string;
  readonly item: ShownItem;
}

/**
 * A localised leaf's reads for `?lang=`: its default locale and the
 * fallback read of one node.
 *
 * @since 0.1.0
 */
export interface LocalisedReads<R> {
  readonly defaultLocale: string;
  /**
   * The item in the first of `locales` it carries, or none when the read
   * gate hides it, it is missing or carries none (`SEC-AUTH-ENUM-001`).
   */
  readonly get: (
    id: string,
    locales: ReadonlyArray<string>,
  ) => Effect.Effect<Option.Option<LocalisedItem>, unknown, R>;
  /**
   * One page of the list, a row per node in the first of `locales` it
   * carries (`SubtypeOps.listLocalised`), and the count of nodes.
   */
  readonly list: (
    request: ListRequest & { readonly locales: ReadonlyArray<string> },
  ) => Effect.Effect<
    { readonly rows: ReadonlyArray<LocalisedItem>; readonly total: number },
    unknown,
    R
  >;
}

/**
 * A {@link PostTypeBinding} with its resource type closed over, as
 * {@link bind} returns it, so one config holds leaves of different resource
 * types. Its failures are the store's, which the API answers as a 500.
 *
 * @since 0.1.0
 */
export interface BoundPostType<R> {
  /** The kernel leaf's type, used in its purge tags. */
  readonly type: string;
  readonly columns: PostColumns;
  /** The ranked search, none for a leaf that binds none; its ids are best first. */
  readonly search: Option.Option<
    (request: SearchRequest) => Effect.Effect<ReadonlyArray<string>, unknown, R>
  >;
  /** The `?lang=` reads, none for a leaf with no `defaultLocale`. */
  readonly localised: Option.Option<LocalisedReads<R>>;
  /** The item, or none when the read gate hides it or it is missing (`SEC-AUTH-ENUM-001`). */
  readonly get: (id: string) => Effect.Effect<Option.Option<ShownItem>, unknown, R>;
  readonly getMany: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<HashMap.HashMap<string, ShownItem>, unknown, R>;
  /** One page and its total; fails `InvalidListOrder` for an order the leaf doesn't sort by. */
  readonly list: (
    request: ListRequest,
  ) => Effect.Effect<
    { readonly rows: ReadonlyArray<ShownItem>; readonly total: number },
    unknown,
    R
  >;
  /** The accounts owning a row the viewer may list, as `/users` reads them (`SubtypeOps.owners`). */
  readonly owners: (request: OwnersRequest) => Effect.Effect<Page<string>, unknown, R>;
  /**
   * The instants the pending scheduled publications of `ids` take effect,
   * by node id, in one read (`PublicationOps.scheduled`); empty
   * for a leaf with no live pointer.
   */
  readonly scheduled: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<HashMap.HashMap<string, Date>, unknown, R>;
}

/**
 * An attachment's {@link MediaFields} from a `./Blobs` file version
 *: `mime_type` from its `mediaType`, `media_type` from that
 * type's top level (`application` for one WordPress doesn't name),
 * `filesize` from `byteSize`, `source_url` from `fileUrl`
 * (empty while the bytes are pending, for an active type such as SVG, or
 * when the store serves no URL), and
 * `bytesPending` carried over, so a pending file reads as missing. The
 * caption, description, alt text and any further `media_details` (an image's
 * width and height) are the application's.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { fileMediaFields } from "@thomasfosterau/pulpit-wordpress/Api";
 *
 * const media = fileMediaFields(
 *   {
 *     contentHash: "0".repeat(64),
 *     byteSize: 2048,
 *     mediaType: "image/png",
 *     filename: "fern.png",
 *     bytesPending: false,
 *   },
 *   { publicUrl: (key) => Option.some(`https://cdn.example.org/${key}`) },
 *   { caption: "", description: "", altText: "A fern" },
 * );
 * strictEqual(media.mediaType, "image");
 * strictEqual(media.sourceUrl.startsWith("https://cdn.example.org/"), true);
 * ```
 *
 * @since 0.1.0
 */
export const fileMediaFields = <E, R>(
  file: FileColumns,
  blobs: Pick<BlobStore<E, R>, "publicUrl">,
  described: {
    readonly caption: ColumnValue;
    readonly description: ColumnValue;
    readonly altText: string;
    readonly mediaDetails?: Schema.JsonObject;
  },
): MediaFields => {
  const topLevel = file.mediaType.split("/")[0] ?? "";
  return {
    caption: described.caption,
    description: described.description,
    altText: described.altText,
    mediaType: Array.contains<string>(MEDIA_TYPES, topLevel) ? topLevel : "application",
    mimeType: file.mediaType,
    sourceUrl: Option.getOrElse(fileUrl(file, blobs), () => ""),
    mediaDetails: described.mediaDetails ?? {},
    fileSize: Option.some(file.byteSize),
    bytesPending: file.bytesPending,
  };
};

/** Whether an item's bytes, if it has any, are confirmed. */
const isConfirmed = (item: ShownItem): boolean => item.fields.media?.bytesPending !== true;

/**
 * Bind an application leaf to a WordPress post type. Its `get`'s
 * `NodeNotFound` (a missing or hidden row, `SEC-AUTH-ENUM-001`) becomes
 * none; every other failure stays the store's.
 *
 * @since 0.1.0
 */
export const bind = <Resource, E, R>(
  binding: PostTypeBinding<Resource, E, R>,
): BoundPostType<R> => {
  const shown = (resource: Resource): ShownItem => ({
    fields: binding.fields(resource),
    serveable: binding.serveable(resource),
    scheduled: Option.none(),
  });
  // A pending file is missing to every reader until its bytes are confirmed.
  const confirmed = Option.match(Option.fromUndefinedOr(binding.columns.bytesPending), {
    onNone: (): ListFilter => always,
    onSome: (column): ListFilter => eq(column, false),
  });
  return {
    type: binding.ops.type,
    columns: binding.columns,
    get: (id) =>
      binding.ops.get(id).pipe(
        Effect.map((resource) => Option.filter(Option.some(shown(resource)), isConfirmed)),
        Effect.catchIf(Schema.is(NodeNotFound), () => Effect.succeedNone),
      ),
    getMany: (ids) =>
      Effect.map(binding.ops.getMany(ids), (found) =>
        HashMap.filter(HashMap.map(found, shown), isConfirmed),
      ),
    list: (request) =>
      Effect.map(
        binding.ops.list({ ...request, total: true, where: and(request.where, confirmed) }),
        (page) => ({
          rows: Array.filter(page.rows.map(shown), isConfirmed),
          total: page.total ?? 0,
        }),
      ),
    owners: binding.ops.owners,
    search: Option.map(
      Option.fromNullishOr(binding.search),
      (search) => (request: SearchRequest) =>
        Effect.map(search(request), (hits) => hits.map(({ id }) => id)),
    ),
    scheduled: (ids) =>
      Option.match(binding.ops.publication, {
        onNone: () => Effect.succeed(HashMap.empty<string, Date>()),
        onSome: (publication) =>
          Effect.map(publication.scheduled(ids), (pending) =>
            HashMap.map(pending, (fact) => fact.at),
          ),
      }),
    localised: Option.map(
      Option.fromNullishOr(binding.defaultLocale),
      (defaultLocale): LocalisedReads<R> => ({
        defaultLocale,
        get: (id, locales) =>
          binding.ops.getLocalised(id, locales).pipe(
            Effect.map(({ locale, resource }) =>
              Option.filter(Option.some({ locale, item: shown(resource) }), ({ item }) =>
                isConfirmed(item),
              ),
            ),
            Effect.catchIf(Schema.is(NodeNotFound), () => Effect.succeedNone),
          ),
        list: (request) =>
          Effect.map(
            binding.ops.listLocalised({
              ...request,
              total: true,
              where: and(request.where, confirmed),
            }),
            (page) => ({
              rows: Array.filter(
                page.rows.map(({ locale, resource }) => ({ locale, item: shown(resource) })),
                ({ item }) => isConfirmed(item),
              ),
              total: page.total ?? 0,
            }),
          ),
      }),
    ),
  };
};

// ── Taxonomies ────────────────────────────────────────────────────────

/**
 * The WordPress taxonomies phase 2 serves: `category` at `/categories`
 * (hierarchical: its terms take `parent`) and `post_tag` at `/tags`.
 *
 * @since 0.1.0
 */
export type Taxonomy = "category" | "post_tag";

/**
 * The fields of one term, read off the application's own resource by its
 * binding's `fields`. `count`, `taxonomy`, `link` and `_links` are derived.
 *
 * @since 0.1.0
 */
export interface TermFields {
  /** The node id (never on the wire: the id codec encodes it). */
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  /** A `category` term's parent term, read through the same binding; ignored for `post_tag`. */
  readonly parent: Option.Option<string>;
}

/**
 * The term leaf's view columns the term parameters filter and sort by.
 * `orderby=id` sorts by the node id unless `id` names a column holding the
 * wire integer; `parent` without a `parent` column is `400 rest_invalid_param`.
 *
 * @since 0.1.0
 */
export interface TermColumns {
  readonly name: string;
  readonly slug: string;
  readonly id?: string;
  readonly parent?: string;
}

/**
 * One end of the assignment family: its alias (as `memberFilter` and
 * `countBy` name it) and its edge column (as an edge list's `where` reads it).
 *
 * @since 0.1.0
 */
export interface AssignmentEnd {
  readonly alias: string;
  readonly column: string;
}

/**
 * One application leaf bound to a WordPress taxonomy: the term leaf's read
 * operations, the edge family assigning its terms to items, and the mappers
 * from both resources. The terms are the edge family's `term` end and the
 * items its `post` end; `postTypes` names the post types the taxonomy
 * applies to (`["post"]` by default), whose items gain `categories` / `tags`,
 * the matching filter parameters and a `wp:term` link.
 *
 * Every assignment read goes through the edge family's own gated operations
 * (`EDGE-001`): `list` for an item's terms, `memberFilter` for
 * `?categories=`, `nonMemberFilter` for `?categories_exclude=`, `countBy`
 * for a term's `count`, so a hidden item or term
 * never shows through an assignment.
 *
 * @since 0.1.0
 */
export interface TaxonomyBinding<Term, Edge, E, R> {
  readonly terms: Pick<SubtypeOps<Term, E, R>, "type" | "get" | "getMany" | "list">;
  readonly columns: TermColumns;
  readonly fields: (term: Term) => TermFields;
  /** A term's `CACHE-AUTH-005` serveability. */
  readonly serveable: (term: Term) => boolean;
  /** A term's public URL. */
  readonly link: (fields: TermFields) => string;
  readonly assignments: Pick<
    EdgeOps<unknown, Edge, E, R>,
    "list" | "memberFilter" | "nonMemberFilter" | "countBy"
  >;
  readonly ends: { readonly post: AssignmentEnd; readonly term: AssignmentEnd };
  /** One assignment's item and term node ids. */
  readonly assignment: (edge: Edge) => { readonly post: string; readonly term: string };
  readonly postTypes?: ReadonlyArray<PostType>;
}

/**
 * One term the read gate let through, as the adapter holds it.
 *
 * @since 0.1.0
 */
export interface ShownTerm {
  readonly fields: TermFields;
  readonly serveable: boolean;
}

/**
 * A {@link TaxonomyBinding} with its resource types closed over, as
 * {@link bindTaxonomy} returns it. Its failures are the stores', which the
 * API answers as a 500.
 *
 * @since 0.1.0
 */
export interface BoundTaxonomy<R> {
  /** The kernel leaf's type, used in its purge tags. */
  readonly type: string;
  readonly columns: TermColumns;
  readonly postTypes: ReadonlyArray<PostType>;
  readonly link: (fields: TermFields) => string;
  /** The term, or none when the read gate hides it or it is missing (`SEC-AUTH-ENUM-001`). */
  readonly get: (id: string) => Effect.Effect<Option.Option<ShownTerm>, unknown, R>;
  readonly getMany: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<HashMap.HashMap<string, ShownTerm>, unknown, R>;
  /** One page of terms, with its total by default or `more` with `total: false`; fails `InvalidListOrder` for an order the leaf doesn't sort by. */
  readonly list: (request: ListRequest) => Effect.Effect<Page<ShownTerm>, unknown, R>;
  /** The items holding a readable assignment to one of `termIds`, as a filter over the item leaf. */
  readonly members: (termIds: ReadonlyArray<string>) => Effect.Effect<ListFilter, unknown, R>;
  /** The items holding no readable assignment to any of `termIds`: the complement of `members`. */
  readonly nonMembers: (termIds: ReadonlyArray<string>) => Effect.Effect<ListFilter, unknown, R>;
  /** The readable assignments of each of `termIds`: its `count`. */
  readonly counts: (
    termIds: ReadonlyArray<string>,
  ) => Effect.Effect<HashMap.HashMap<string, number>, unknown, R>;
  /** The terms of each of `postIds` the viewer can read, in the edge family's list order. */
  readonly termsOf: (
    postIds: ReadonlyArray<string>,
  ) => Effect.Effect<HashMap.HashMap<string, ReadonlyArray<string>>, unknown, R>;
}

/**
 * Bind an application leaf and its assignment family to a WordPress
 * taxonomy. Its `get`'s `NodeNotFound` (a missing or hidden term,
 * `SEC-AUTH-ENUM-001`) becomes none; every other failure stays the store's.
 * `termsOf` pages through the family's `list` ({@link MAX_PAGE_LIMIT} edges
 * per read) until it has every readable assignment of the items asked for.
 *
 * @since 0.1.0
 */
export const bindTaxonomy = <Term, Edge, E, R>(
  binding: TaxonomyBinding<Term, Edge, E, R>,
): BoundTaxonomy<R> => {
  const shown = (term: Term): ShownTerm => ({
    fields: binding.fields(term),
    serveable: binding.serveable(term),
  });
  const where = (postIds: ReadonlyArray<string>) => anyOf(binding.ends.post.column, postIds);
  const edgesFrom = (
    postIds: ReadonlyArray<string>,
    offset: number,
  ): Effect.Effect<ReadonlyArray<Edge>, E, R> =>
    Effect.flatMap(
      binding.assignments.list({
        where: where(postIds),
        limit: MAX_PAGE_LIMIT,
        offset,
        total: false,
      }),
      (page) =>
        Array.match(page.rows, {
          onEmpty: () => Effect.succeed(page.rows),
          onNonEmpty: (rows) =>
            page.more === true
              ? Effect.map(edgesFrom(postIds, offset + rows.length), (rest) => [...rows, ...rest])
              : Effect.succeed(rows),
        }),
    );
  return {
    type: binding.terms.type,
    columns: binding.columns,
    postTypes: binding.postTypes ?? ["post"],
    link: binding.link,
    get: (id) =>
      binding.terms.get(id).pipe(
        Effect.map((term) => Option.some(shown(term))),
        Effect.catchIf(Schema.is(NodeNotFound), () => Effect.succeedNone),
      ),
    getMany: (ids) => Effect.map(binding.terms.getMany(ids), HashMap.map(shown)),
    list: (request) =>
      Effect.map(binding.terms.list(request), (page) => ({
        ...page,
        rows: page.rows.map(shown),
      })),
    members: (termIds) => binding.assignments.memberFilter(binding.ends.post.alias, termIds),
    nonMembers: (termIds) => binding.assignments.nonMemberFilter(binding.ends.post.alias, termIds),
    counts: (termIds) => binding.assignments.countBy(binding.ends.term.alias, termIds),
    termsOf: (postIds) =>
      Array.isReadonlyArrayNonEmpty(postIds)
        ? Effect.map(edgesFrom(postIds, 0), (edges) =>
            Array.reduce(edges, HashMap.empty<string, ReadonlyArray<string>>(), (byPost, edge) => {
              const { post, term } = binding.assignment(edge);
              const held = Option.getOrElse(HashMap.get(byPost, post), () => []);
              return Array.contains(held, term)
                ? byPost
                : HashMap.set(byPost, post, [...held, term]);
            }),
          )
        : Effect.succeed(HashMap.empty()),
  };
};

/**
 * What the `render` seam is asked to render: one field of one item.
 *
 * @since 0.1.0
 */
export interface RenderRequest {
  readonly type: PostType;
  readonly field: "title" | "content" | "excerpt" | "caption" | "description";
  readonly value: ColumnValue;
}

/**
 * An author as `_embedded.author` shows them (`wp/v2/users` in embed
 * context).
 *
 * @since 0.1.0
 */
export interface Author {
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly url: string;
  readonly avatarUrls: { readonly [size: string]: string };
}

/**
 * The author seam: an account's wire id (its own id mode, typically
 * `integerIds` over an account codec) and its public profile, both batched.
 *
 * @since 0.1.0
 */
export interface AuthorSeam<R> {
  readonly ids: WireIds<WireId, unknown, unknown, R>;
  readonly getMany: (
    accountIds: ReadonlyArray<string>,
  ) => Effect.Effect<HashMap.HashMap<string, Author>, unknown, R>;
}

/**
 * The site, as the discovery index and the dates read it.
 *
 * @since 0.1.0
 */
export interface Site {
  /** The site's origin and any path, without a trailing slash (`https://example.org`). */
  readonly url: string;
  readonly name: string;
  readonly description: string;
  /** An IANA time zone: `date` is the wall-clock time here, `date_gmt` UTC. */
  readonly timezone: string;
}

/**
 * Opt-in caching for responses already marked public. Lifetimes are
 * non-negative integer seconds; omitted options leave the response unchanged.
 *
 * @since 0.2.0
 */
export interface WordPressCaching {
  readonly sMaxAge?: number;
  readonly maxAge?: number;
  readonly staleWhileRevalidate?: number;
  /** Label public responses with the kernel's `node:` and `discovery:` purge tags. */
  readonly cacheTags?: boolean;
  /** Hash collection bodies and their paging headers into a weak `ETag`. */
  readonly collectionEtags?: boolean;
}

/**
 * A `wp/v2` read API's declaration.
 *
 * @since 0.1.0
 */
export interface WordPressConfig<R> {
  readonly site: Site;
  /** The REST prefix (`/wp-json`, the default). */
  readonly prefix?: string;
  /** Optional freshness, purge tags and collection ETags for public responses. */
  readonly caching?: WordPressCaching;
  /** The node id mode: `integerIds(codec)` or `stringIds()` from `./Ids`. */
  readonly ids: WireIds<WireId, unknown, unknown, R>;
  /** The request's viewer, as the bound leaves read it. */
  readonly viewer: Effect.Effect<Viewer, never, R>;
  /** The application's role axes, for the `status` parameter's scope check. */
  readonly policy: AccessPolicy;
  /** Render a response's fields to HTML in one batch, in order. */
  readonly render: (
    requests: ReadonlyArray<RenderRequest>,
  ) => Effect.Effect<ReadonlyArray<string>, unknown, R>;
  /** An item's public URL. */
  readonly link: (type: PostType, fields: PostFields) => string;
  /** The leaves bound to each post type; an unbound type has no route. */
  readonly types: { readonly [Type in PostType]?: BoundPostType<R> };
  /** The leaves bound to each taxonomy (phase 2); an unbound taxonomy has no route. */
  readonly taxonomies?: { readonly [Tax in Taxonomy]?: BoundTaxonomy<R> };
  readonly authors: AuthorSeam<R>;
}

/**
 * One request, as the adapter reads it: the method, the path from the site
 * root (`/wp-json/wp/v2/posts`), the query string's pairs in order and the
 * `If-None-Match` header, when the request carried one (a tagged response
 * answers `304` when it matches the response's `ETag`).
 *
 * @since 0.1.0
 */
export interface WordPressRequest {
  readonly method: string;
  readonly path: string;
  readonly query: ReadonlyArray<readonly [string, string]>;
  readonly ifNoneMatch?: string;
}

/**
 * One response: the status, the headers and the JSON body (none for `HEAD`).
 *
 * @since 0.1.0
 */
export interface WordPressResponse {
  readonly status: number;
  readonly headers: { readonly [name: string]: string };
  readonly body: Option.Option<Schema.Json>;
}

/**
 * A `wp/v2` read API: one handler for every request under its prefix.
 *
 * @since 0.1.0
 */
export interface WordPressApi<R> {
  /**
   * The REST prefix every route sits under, with no trailing slash
   * (`/wp-json` by default, from {@link WordPressConfig.prefix}). `./Http`
   * mounts the API here.
   */
  readonly prefix: string;
  /**
   * Answer one request. Never fails: a WordPress error is its envelope and
   * status, and a store, codec or render failure is
   * `500 internal_server_error`.
   */
  readonly handle: (request: WordPressRequest) => Effect.Effect<WordPressResponse, never, R>;
}

// ── The API ───────────────────────────────────────────────────────────

/**
 * Declare a `wp/v2` read API over the leaves an application binds to
 * WordPress's post types. Its `handle` answers every request under the
 * prefix: `GET` (and `HEAD`) on `/`, `/wp/v2`, and each bound type's
 * collection and item routes; any other method or path is
 * `404 rest_no_route`. Every failure is a response (see
 * {@link WordPressApi.handle}); the invariants it honours are listed in this
 * module's header (`SEC-AUTH-ENUM-001`, `PERF-DB-001`, `SEC-INPUT-003`,
 * `CACHE-AUTH-005`).
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as HashMap from "effect/HashMap";
 * import * as Option from "effect/Option";
 * import { defineWordPress } from "@thomasfosterau/pulpit-wordpress/Api";
 * import { stringIds } from "@thomasfosterau/pulpit-wordpress/Ids";
 *
 * const api = defineWordPress({
 *   site: { url: "https://example.org", name: "Example", description: "", timezone: "UTC" },
 *   ids: stringIds(),
 *   viewer: Effect.succeed(Option.none()),
 *   policy: {
 *     canViewPrivate: () => false,
 *     canViewDeleted: () => false,
 *     canModerate: () => false,
 *     canWriteCorpus: () => false,
 *   },
 *   render: (requests) => Effect.succeed(requests.map(({ value }) => String(value))),
 *   link: (_, fields) => `https://example.org/${fields.slug}`,
 *   types: {},
 *   authors: { ids: stringIds(), getMany: () => Effect.succeed(HashMap.empty()) },
 * });
 * const index = Effect.runSync(api.handle({ method: "GET", path: "/wp-json/", query: [] }));
 * strictEqual(index.status, 200);
 * const unbound = Effect.runSync(
 *   api.handle({ method: "GET", path: "/wp-json/wp/v2/posts", query: [] }),
 * );
 * strictEqual(unbound.status, 404); // no leaf is bound to `post`
 * ```
 *
 * @since 0.1.0
 */
export const defineWordPress = <R>(config: WordPressConfig<R>): WordPressApi<R> => {
  const api = contextOf(config);
  return {
    prefix: api.prefix,
    handle: (request) =>
      route(api, request).pipe(
        Effect.catchTag("WpRestError", (error) =>
          Effect.succeed(respond(api, error.status, errorBody(error))),
        ),
        // A HEAD answer is the GET answer's status and headers with no body.
        Effect.map((response): WordPressResponse =>
          request.method === "HEAD"
            ? { status: response.status, headers: response.headers, body: Option.none() }
            : response,
        ),
      ),
  };
};
