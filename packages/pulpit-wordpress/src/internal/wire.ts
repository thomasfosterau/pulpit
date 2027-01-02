/**
 * The WordPress REST wire's own vocabulary, checked against
 * `WordPress/wordpress-develop` trunk at `9063498`
 * (`rest-api/endpoints/class-wp-rest-{posts,controller}.php`,
 * `class-wp-rest-server.php`): the error envelope, the date format, the
 * query string's list parameters, the `Link` header and `_fields`. It also
 * holds the routes' and the errors' names. Internal.
 *
 * @internal
 */

import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { Viewer } from "@thomasfosterau/pulpit/Viewer";
import type { PostType, Taxonomy } from "../Api.ts";

// ── Errors ────────────────────────────────────────────────────────────

/**
 * A WordPress REST error, answered as `{ code, message, data: { status } }`
 * (plus `data.params` for `rest_invalid_param`), as `WP_REST_Server` does.
 */
export class WpRestError extends Schema.TaggedError<
  WpRestError,
  { readonly brand: unique symbol }
>()("WpRestError", {
  code: Schema.String,
  message: Schema.String,
  status: Schema.Finite,
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
}) {}

/** `rest_no_route` (404): no GET route matches. */
export const noRoute = (): WpRestError =>
  new WpRestError({
    code: "rest_no_route",
    message: "No route was found matching the URL and request method.",
    status: 404,
  });

/** `rest_invalid_param` (400), naming each bad parameter. */
export const invalidParams = (params: Readonly<Record<string, string>>): WpRestError =>
  new WpRestError({
    code: "rest_invalid_param",
    message: `Invalid parameter(s): ${Record.keys(params).join(", ")}`,
    status: 400,
    params,
  });

/** The 401 an anonymous caller gets, the 403 a signed-in one does (`rest_authorization_required_code`). */
export const authorizationStatus = (signedIn: boolean): number => (signedIn ? 403 : 401);

export const invalidId = () =>
  new WpRestError({ code: "rest_post_invalid_id", message: "Invalid post ID.", status: 404 });

export const invalidUser = () =>
  new WpRestError({ code: "rest_user_invalid_id", message: "Invalid user ID.", status: 404 });

export const invalidTerm = () =>
  new WpRestError({ code: "rest_term_invalid", message: "Term does not exist.", status: 404 });

export const internalError = () =>
  new WpRestError({
    code: "internal_server_error",
    message: "There has been a critical error on this website.",
    status: 500,
  });

/** A store can't do what the request needs (the kernel's `Unsupported`). */
export const notSupported = () =>
  new WpRestError({
    code: "rest_not_supported",
    message: "This site can't do that.",
    status: 501,
  });

export const editRefused = (viewer: Viewer, message: string) =>
  new WpRestError({
    code: "rest_forbidden_context",
    message,
    status: authorizationStatus(Option.isSome(viewer)),
  });

/** The error's response body. */
export const errorBody = (error: WpRestError): Schema.JsonObject => ({
  code: error.code,
  message: error.message,
  data:
    error.params === undefined
      ? { status: error.status }
      : { status: error.status, params: error.params, details: {} },
});

// ── Routes ────────────────────────────────────────────────────────────

export const ROUTES: ReadonlyArray<readonly [base: string, type: PostType]> = [
  ["posts", "post"],
  ["pages", "page"],
  ["media", "attachment"],
];

export const baseOf = (type: PostType): string =>
  Option.getOrElse(
    Option.map(
      Array.findFirst(ROUTES, ([, routed]) => routed === type),
      ([base]) => base,
    ),
    () => "posts",
  );

export const typeOf = (base: string): Option.Option<PostType> =>
  Option.map(
    Array.findFirst(ROUTES, ([routed]) => routed === base),
    ([, type]) => type,
  );

/** The type a page's or an attachment's `parent` names: a page's parent page, an attachment's post. */
export const parentTypeOf = (type: PostType): PostType => (type === "page" ? "page" : "post");

/** Each taxonomy's route base, which is also its item filter parameter. */
export const TAXONOMIES: ReadonlyArray<readonly [base: string, taxonomy: Taxonomy]> = [
  ["categories", "category"],
  ["tags", "post_tag"],
];

/** A taxonomy's route base: `categories` or `tags`. */
export const taxonomyBase = (taxonomy: Taxonomy): string =>
  taxonomy === "category" ? "categories" : "tags";

// ── Entity tags ───────────────────────────────────────────────────────

/** A weak entity tag over a body's content hash: `W/"<hash>"`. */
export const weakEtag = (hash: string): string => `W/"${hash}"`;

const opaque = (tag: string) => (tag.startsWith("W/") ? tag.slice(2) : tag);

/**
 * Whether an `If-None-Match` header matches `etag`, by the weak comparison
 * RFC 9110 §13.1.2 prescribes for it: `*` matches any current
 * representation, otherwise any listed tag with the same opaque value
 * does, whether either side is marked weak.
 */
export const matchesIfNoneMatch = (header: string, etag: string): boolean => {
  return header
    .split(",")
    .map((tag) => tag.trim())
    .some((tag) => tag === "*" || opaque(tag) === opaque(etag));
};

// ── Dates ─────────────────────────────────────────────────────────────

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

const formatParts = (parts: DateTime.DateTime.Parts): string =>
  `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;

/** WordPress's `date`: the site's wall-clock time, `YYYY-MM-DDTHH:MM:SS`, with no offset. */
export const formatLocal = (date: Date, timeZone: string): string =>
  formatParts(DateTime.toParts(DateTime.makeZonedUnsafe(date, { timeZone })));

/** WordPress's `date_gmt`: UTC, `YYYY-MM-DDTHH:MM:SS`. */
export const formatGmt = (date: Date): string =>
  formatParts(DateTime.toPartsUtc(DateTime.makeUnsafe(date)));

/** The site's UTC offset now, in hours, as WordPress's `gmt_offset` string. */
export const gmtOffset = (now: Date, timeZone: string): string =>
  String(DateTime.zonedOffset(DateTime.makeZonedUnsafe(now, { timeZone })) / 3_600_000);

const offsetSuffix = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const dateTimeSyntax = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * A `date-time` query value (`after`, `before`, …), as `rest_parse_date`
 * reads it: RFC 3339, its offset optional, and a value without one is the
 * site's wall-clock time. None when it is no such value.
 */
export const parseDateTime = (value: string, timeZone: string): Option.Option<Date> => {
  if (!dateTimeSyntax.test(value)) return Option.none();
  return offsetSuffix.test(value)
    ? Option.map(DateTime.make(value), DateTime.toDateUtc)
    : Option.map(
        DateTime.makeZoned(`${value}Z`, { timeZone, adjustForTimeZone: true }),
        DateTime.toDateUtc,
      );
};

// ── The query string ──────────────────────────────────────────────────

/**
 * A request's query, as WordPress reads it: a key spelled `name[]` adds to a
 * list, a repeated plain key keeps its last value, and a list parameter also
 * splits a plain value on commas (`include=1,2`, `wp_parse_list`).
 */
export interface Query {
  /** The last value of a scalar parameter. */
  readonly scalar: (name: string) => Option.Option<string>;
  /** Every value of a list parameter, comma lists split; none when absent. */
  readonly list: (name: string) => Option.Option<ReadonlyArray<string>>;
  /** The parameters present, by name (`[]` dropped). */
  readonly names: ReadonlyArray<string>;
  /** The query as given, for the collection's `Link` headers. */
  readonly pairs: ReadonlyArray<readonly [string, string]>;
}

const bare = (key: string) => (key.endsWith("[]") ? key.slice(0, -2) : key);

/** Read a query string's pairs as {@link Query}. */
export const readQuery = (pairs: ReadonlyArray<readonly [string, string]>): Query => {
  const valuesOf = (name: string) =>
    Array.filter(pairs, ([key]) => bare(key) === name).map(([key, value]) => ({
      listed: key.endsWith("[]"),
      value,
    }));
  return {
    scalar: (name) => Option.map(Array.last(valuesOf(name)), ({ value }) => value),
    list: (name) => {
      const values = valuesOf(name);
      if (!Array.isReadonlyArrayNonEmpty(values)) return Option.none();
      return Option.some(
        Array.flatMap(values, ({ listed, value }) =>
          listed ? [value] : Array.filter(value.split(","), (part) => part.trim() !== ""),
        ).map((value) => value.trim()),
      );
    },
    names: Array.dedupe(pairs.map(([key]) => bare(key))),
    pairs,
  };
};

/** `href` with `pairs` as its query, each value encoded, and `page` set (WordPress's `add_query_arg`). */
export const withQuery = (
  href: string,
  pairs: ReadonlyArray<readonly [string, string]>,
  page: Option.Option<number>,
): string => {
  const kept = Option.match(page, {
    onNone: () => pairs,
    onSome: (value) => [
      ...Array.filter(pairs, ([key]) => key !== "page"),
      ["page", String(value)] as const,
    ],
  });
  if (!Array.isReadonlyArrayNonEmpty(kept)) return href;
  return `${href}?${kept.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&")}`;
};

/** One `Link` header value: `<href>; rel="rel"`. */
export const linkValue = (href: string, rel: string): string => `<${href}>; rel="${rel}"`;

// ── `_fields` ─────────────────────────────────────────────────────────

/** A requested-field tree: a leaf keeps a whole value, a node keeps the listed sub-fields. */
export interface FieldTree {
  readonly [key: string]: FieldTree | true;
}

const addPath = (tree: FieldTree, path: ReadonlyArray<string>): FieldTree => {
  const [head, ...rest] = path;
  if (head === undefined) return tree;
  const current = tree[head];
  if (current === true) return tree;
  const next: FieldTree | true = Array.isReadonlyArrayNonEmpty(rest)
    ? addPath(current ?? {}, rest)
    : true;
  return { ...tree, [head]: next };
};

/** The `_fields` request (`title.rendered,id`) as a tree. */
export const fieldTree = (fields: ReadonlyArray<string>): FieldTree =>
  Array.reduce(fields, {}, (tree: FieldTree, field) => addPath(tree, field.split(".")));

/** A JSON object: not `null`, not an array, not a scalar. */
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject =>
  Predicate.isObject(value) && !globalThis.Array.isArray(value);

/** Keep only the requested fields of a response object, as `rest_filter_response_fields` does. */
export const projectFields = (value: Schema.Json, tree: FieldTree): Schema.Json => {
  if (!isJsonObject(value)) return value;
  const source = value;
  return Record.fromEntries(
    Array.flatMap(Record.toEntries(tree), ([key, sub]) => {
      const field = source[key];
      if (field === undefined) return [];
      return [[key, sub === true ? field : projectFields(field, sub)] as const];
    }),
  );
};
