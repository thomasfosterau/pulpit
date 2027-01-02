/**
 * The context every `wp/v2` handler takes, and what the handlers share: the
 * reads through the application's seams, and the response with its headers.
 *
 * @internal
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { sha256Hex } from "@thomasfosterau/pulpit/Blobs";
import { unsupportedOf } from "@thomasfosterau/pulpit/Stores";
import type { AccessPolicy } from "@thomasfosterau/pulpit/Viewer";
import type { WireId, WireIds } from "../Ids.ts";
import type {
  PostType,
  BoundPostType,
  Taxonomy,
  BoundTaxonomy,
  AuthorSeam,
  Site,
  WordPressCaching,
  WordPressConfig,
  WordPressRequest,
  WordPressResponse,
} from "../Api.ts";
import {
  TAXONOMIES,
  internalError,
  linkValue,
  matchesIfNoneMatch,
  notSupported,
  weakEtag,
  withQuery,
  WpRestError,
  type Query,
} from "./wire.ts";

/**
 * What `defineWordPress` builds once and every handler reads: the
 * application's declaration, and what the routes derive from it.
 */
export interface Context<R> {
  readonly config: WordPressConfig<R>;
  readonly site: Site;
  readonly ids: WireIds<WireId, unknown, unknown, R>;
  readonly authors: AuthorSeam<R>;
  readonly policy: AccessPolicy;
  /** The REST prefix, with no trailing slash. */
  readonly prefix: string;
  /** The absolute URL of a REST route (`/wp/v2/posts`). */
  readonly restUrl: (route: string) => string;
  /** The `Link` header value naming the API root, on every response. */
  readonly apiLink: string;
  /** The leaf bound to a post type, or none. */
  readonly bound: (type: PostType) => Option.Option<BoundPostType<R>>;
  /** The bound taxonomies applying to a post type, in route order. */
  readonly taxonomiesOf: (type: PostType) => ReadonlyArray<readonly [Taxonomy, BoundTaxonomy<R>]>;
}

/** The {@link Context} of a declaration. */
export const contextOf = <R>(config: WordPressConfig<R>): Context<R> => {
  const prefix = (config.prefix ?? "/wp-json").replace(/\/+$/, "");
  const { site, ids, authors, policy } = config;
  const root = `${site.url}${prefix}`;
  return {
    config,
    site,
    ids,
    authors,
    policy,
    prefix,
    restUrl: (route) => `${root}${route}`,
    apiLink: linkValue(`${root}/`, "https://api.w.org/"),
    bound: (type) => Option.fromNullishOr(config.types[type]),
    taxonomiesOf: (type) =>
      Array.getSomes(
        TAXONOMIES.map(([, taxonomy]) =>
          Option.filter(
            Option.map(
              Option.fromNullishOr(config.taxonomies?.[taxonomy]),
              (binding) => [taxonomy, binding] as const,
            ),
            ([, binding]) => Array.contains(binding.postTypes, type),
          ),
        ),
      ),
  };
};

// ── Reading through the seams ─────────────────────────────────────────

/**
 * A failure as the WordPress error it answers: its own when it is one
 * already, 501 when a store says its backend can't do it, and 500 for any
 * other store, codec or renderer failure.
 */
export const restError = Match.type<unknown>().pipe(
  Match.withReturnType<WpRestError>(),
  Match.when(Schema.is(WpRestError), (error) => error),
  Match.orElse((error) => (Option.isSome(unsupportedOf(error)) ? notSupported() : internalError())),
);

/** A seam's read, failing as {@link restError} answers it. */
export const internal = <A, R>(
  effect: Effect.Effect<A, unknown, R>,
): Effect.Effect<A, WpRestError, R> => Effect.mapError(effect, restError);

/** One path id decoded, or `missing` (unknown to the codec, or no id at all: `SEC-AUTH-ENUM-001`). */
export const decodeOne = <R>(
  wireIds: WireIds<WireId, unknown, unknown, R>,
  rawId: string,
  missing: () => WpRestError,
) =>
  Effect.flatMap(internal(wireIds.decode([rawId])), (decoded) =>
    Effect.fromOption(Option.flatten(Array.head(decoded))).pipe(Effect.mapError(missing)),
  );

/** The row the read gate lets through, or `missing` exactly as for an unknown id. */
export const shownOr = <A, R>(
  read: Effect.Effect<Option.Option<A>, unknown, R>,
  missing: () => WpRestError,
) =>
  Effect.flatMap(internal(read), (shown) =>
    Effect.fromOption(shown).pipe(Effect.mapError(missing)),
  );

/** The decoded node ids of each id list, in one `decode`. */
export const decodeLists = Effect.fnUntraced(function* <R>(
  wireIds: WireIds<WireId, unknown, unknown, R>,
  lists: ReadonlyArray<ReadonlyArray<string>>,
) {
  const flat = Array.flatten(lists);
  const decodedIds = Array.isReadonlyArrayNonEmpty(flat)
    ? yield* internal(wireIds.decode(flat))
    : [];

  const starts = Array.scan(lists, 0, (at, list) => at + list.length);
  return lists.map((list, index) =>
    Array.getSomes(decodedIds.slice(starts[index] ?? 0, (starts[index] ?? 0) + list.length)),
  );
});

// ── Responses ─────────────────────────────────────────────────────────

export const cacheControl = (
  isPublic: boolean,
  caching?: WordPressCaching,
): readonly [string, string] => [
  "cache-control",
  isPublic
    ? [
        "public",
        ...(caching?.sMaxAge === undefined ? [] : [`s-maxage=${caching.sMaxAge}`]),
        ...(caching?.maxAge === undefined ? [] : [`max-age=${caching.maxAge}`]),
        ...(caching?.staleWhileRevalidate === undefined
          ? []
          : [`stale-while-revalidate=${caching.staleWhileRevalidate}`]),
      ].join(", ")
    : "private, no-store",
];

export const nodeTags = (type: string, ids: ReadonlyArray<string>): ReadonlyArray<string> =>
  Array.map(ids, (id) => `node:${type}:${id}`);

export const boundNodeTags = (
  binding: Option.Option<{ readonly type: string }>,
  nodeIds: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  Option.match(binding, {
    onNone: () => [],
    onSome: ({ type }) => nodeTags(type, nodeIds),
  });

export const cacheTags = <R>(
  api: Context<R>,
  isPublic: boolean,
  tags: ReadonlyArray<string>,
): ReadonlyArray<readonly [string, string]> =>
  isPublic && api.config.caching?.cacheTags === true && Array.isReadonlyArrayNonEmpty(tags)
    ? [["cache-tag", Array.dedupe(tags).join(", ")]]
    : [];

/** A JSON body as the text an `ETag` hashes: its wire form. */
const encodeBody = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

/**
 * A response with its weak `ETag`: the SHA-256 of the body, plus a
 * collection's total and paging headers. A request whose `If-None-Match`
 * matches is `304` with the tag and caching headers alone. An error, and
 * any other route, is left as it is.
 */
export const tagged =
  (request: WordPressRequest, collection = false) =>
  (response: WordPressResponse): Effect.Effect<WordPressResponse> =>
    Option.match(response.body, {
      onNone: () => Effect.succeed(response),
      onSome: (body) =>
        Effect.gen(function* () {
          const text = yield* Effect.orDie(encodeBody(body));
          const representation = collection
            ? yield* Effect.orDie(
                encodeBody([
                  text,
                  Record.filter(
                    response.headers,
                    (_, name) =>
                      name === "x-wp-total" || name === "x-wp-totalpages" || name === "link",
                  ),
                ]),
              )
            : text;
          const etag = weakEtag(yield* sha256Hex(new TextEncoder().encode(representation)));

          const matched =
            request.ifNoneMatch !== undefined && matchesIfNoneMatch(request.ifNoneMatch, etag);
          return matched
            ? {
                status: 304,
                headers: {
                  etag,
                  ...Record.filter(
                    response.headers,
                    (_, name) => name === "cache-control" || name === "cache-tag",
                  ),
                },
                body: Option.none(),
              }
            : { ...response, headers: { ...response.headers, etag } };
        }),
    });

export const withCollectionEtag =
  <R>(api: Context<R>, request: WordPressRequest) =>
  (response: WordPressResponse) =>
    api.config.caching?.collectionEtags === true
      ? tagged(request, true)(response)
      : Effect.succeed(response);

/** The paging headers WordPress sets on a collection, with no past-the-end error (as core's terms and users). */
export const pagingHeaders = <R>(
  api: Context<R>,
  route: string,
  query: Query,
  total: number,
  page: number,
  perPage: number,
): ReadonlyArray<readonly [string, string]> => {
  const maxPages = Math.ceil(total / perPage);
  const pageLink = (to: number, rel: string): readonly [string, string] => [
    "link",
    linkValue(withQuery(api.restUrl(route), query.pairs, Option.some(to)), rel),
  ];
  return [
    ["x-wp-total", String(total)],
    ["x-wp-totalpages", String(maxPages)],
    ...(page > 1 ? [pageLink(Math.min(page - 1, maxPages), "prev")] : []),
    ...(maxPages > page ? [pageLink(page + 1, "next")] : []),
  ];
};

export const respond = <R>(
  api: Context<R>,
  status: number,
  body: Schema.Json,
  headers: ReadonlyArray<readonly [string, string]> = [],
): WordPressResponse => {
  const links = Array.filter(headers, ([name]) => name === "link").map(([, value]) => value);
  return {
    status,
    headers: Record.fromEntries([
      ["content-type", "application/json; charset=UTF-8"],
      ...Array.filter(headers, ([name]) => name !== "link"),
      ["link", [api.apiLink, ...links].join(", ")],
    ]),
    body: Option.some(body),
  };
};
