/**
 * The `wp/v2` query parameters: each collection's, parsed and checked, the
 * `_embed` and `_fields` options, and the `status` parameter's filter and
 * scope check.
 *
 * @internal
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  always,
  and,
  anyOf,
  eq,
  ne,
  never,
  notPublished,
  or,
  published,
  type ListFilter,
} from "@thomasfosterau/pulpit/Filter";
import type { AccessPolicy, Viewer } from "@thomasfosterau/pulpit/Viewer";
import type { PostType, PostColumns, Taxonomy, TermColumns } from "../Api.ts";
import {
  TAXONOMIES,
  taxonomyBase,
  authorizationStatus,
  fieldTree,
  invalidParams,
  parseDateTime,
  projectFields,
  WpRestError,
  type Query,
} from "./wire.ts";

/** The parameters the adapter refuses rather than silently ignores. */
const UNSUPPORTED = [
  "search_columns",
  "search_semantics",
  "sticky",
  "ignore_sticky",
  "format",
] as const;

export interface CollectionParams {
  readonly context: "view" | "embed";
  readonly page: number;
  readonly perPage: number;
  readonly offset: Option.Option<number>;
  readonly order: "asc" | "desc";
  readonly orderby: string;
  readonly include: Option.Option<ReadonlyArray<string>>;
  readonly exclude: ReadonlyArray<string>;
  readonly slug: Option.Option<ReadonlyArray<string>>;
  readonly statuses: ReadonlyArray<string>;
  readonly author: Option.Option<ReadonlyArray<string>>;
  readonly authorExclude: ReadonlyArray<string>;
  readonly parent: Option.Option<ReadonlyArray<string>>;
  readonly parentExclude: ReadonlyArray<string>;
  readonly menuOrder: Option.Option<number>;
  readonly mimeType: Option.Option<string>;
  readonly mediaType: Option.Option<ReadonlyArray<string>>;
  readonly after: Option.Option<Date>;
  readonly before: Option.Option<Date>;
  readonly modifiedAfter: Option.Option<Date>;
  readonly modifiedBefore: Option.Option<Date>;
  /**
   * Each taxonomy's term lists as given: `categories` / `tags` include,
   * `categories_exclude` / `tags_exclude` exclude.
   */
  readonly terms: ReadonlyArray<readonly [Taxonomy, "include" | "exclude", ReadonlyArray<string>]>;
  readonly taxRelation: "AND" | "OR";
  /** The `search` text, when asked and not blank (core ignores an empty one). */
  readonly search: Option.Option<string>;
  /** The `lang` tag, when asked (the adapter's own parameter). */
  readonly lang: Option.Option<string>;
}

/** A BCP 47 language tag's shape: a primary subtag, then any number of hyphenated subtags. */
export const LANG_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;

export const LANG_MESSAGE = "lang is not a BCP 47 language tag.";

/** The most values one list parameter may carry (`SEC-INPUT-003`); `./Api` publishes it as `MAX_LIST_PARAMETER`. */
export const maxListParameter = 100;

const integerSyntax = /^-?\d+$/;

const STATUSES = [
  "publish",
  "future",
  "draft",
  "pending",
  "private",
  "trash",
  "inherit",
  "any",
] as const;

export const MEDIA_TYPES = ["image", "video", "text", "application", "audio"] as const;

/** A binding's optional column, by its key. */
export const columnOf = (columns: PostColumns, key: keyof PostColumns): Option.Option<string> =>
  Option.fromNullishOr(columns[key]);

/** The parameters each post type takes beyond the shared ones, and the column each needs. */
const typedParameters = (
  type: PostType,
): ReadonlyArray<readonly [name: string, column: keyof PostColumns]> => [
  ["author", "author"],
  ["author_exclude", "author"],
  ...(type === "post"
    ? []
    : ([
        ["parent", "parent"],
        ["parent_exclude", "parent"],
      ] as const)),
  ...(type === "page" ? ([["menu_order", "menuOrder"]] as const) : []),
  ...(type === "attachment"
    ? ([
        ["mime_type", "mimeType"],
        ["media_type", "mediaType"],
      ] as const)
    : []),
];

/** Every type-specific parameter, for refusing one a post type doesn't take. */
const TYPED = ["parent", "parent_exclude", "menu_order", "mime_type", "media_type"] as const;

/**
 * The parameter readers every collection shares: each records a bad value
 * in `bad` (one `rest_invalid_param` collects them all, as WordPress's
 * argument validation does) and answers its fallback.
 */
const readerOf = (query: Query, timeZone: string) => {
  const bad: Array<readonly [string, string]> = [];
  const refuse = (name: string, message: string) => {
    bad.push([name, message]);
  };
  const present = (name: string) => Array.contains(query.names, name);
  const integer = (name: string, min: number, max: number, fallback: number): number =>
    Option.match(query.scalar(name), {
      onNone: () => fallback,
      onSome: (raw) => {
        const value = integerSyntax.test(raw) ? Number(raw) : Number.NaN;
        if (!Number.isSafeInteger(value)) {
          refuse(name, `${name} is not of type integer.`);
          return fallback;
        }
        if (value < min || value > max) {
          refuse(
            name,
            max === Number.MAX_SAFE_INTEGER
              ? `${name} must be greater than or equal to ${min}`
              : `${name} must be between ${min} (inclusive) and ${max} (inclusive)`,
          );
          return fallback;
        }
        return value;
      },
    });
  const oneOf = <A extends string>(name: string, allowed: ReadonlyArray<A>, fallback: A): A =>
    Option.match(query.scalar(name), {
      onNone: () => fallback,
      onSome: (raw) => {
        const found = Array.findFirst(allowed, (value) => value === raw);
        if (Option.isNone(found)) refuse(name, `${name} is not one of ${allowed.join(", ")}.`);
        return Option.getOrElse(found, () => fallback);
      },
    });
  const list = (name: string): Option.Option<ReadonlyArray<string>> =>
    Option.map(query.list(name), (values) => {
      if (values.length > maxListParameter) {
        refuse(name, `${name} must contain at most ${maxListParameter} items.`);
        return [];
      }
      return values;
    });
  const date = (name: string): Option.Option<Date> =>
    Option.flatMap(query.scalar(name), (raw) => {
      const parsed = parseDateTime(raw, timeZone);
      if (Option.isNone(parsed)) refuse(name, "Invalid date.");
      return parsed;
    });
  const boolean = (name: string, fallback: boolean): boolean =>
    Option.match(query.scalar(name), {
      onNone: () => fallback,
      onSome: (raw) => {
        // rest_sanitize_boolean: "1", "true" and "0", "false", "" (any case).
        const value = raw.toLowerCase();
        if (value === "1" || value === "true") return true;
        if (value === "0" || value === "false" || value === "") return false;
        refuse(name, `${name} is not of type boolean.`);
        return fallback;
      },
    });
  /** The paging, order and id-list parameters every collection takes. */
  const paging = (defaultOrder: "asc" | "desc") => ({
    page: integer("page", 1, Number.MAX_SAFE_INTEGER, 1),
    perPage: integer("per_page", 1, 100, 10),
    offset: Option.map(query.scalar("offset"), () =>
      integer("offset", 0, Number.MAX_SAFE_INTEGER, 0),
    ),
    order: oneOf("order", ["asc", "desc"] as const, defaultOrder),
    include: list("include"),
    exclude: Option.getOrElse(list("exclude"), () => []),
    slug: list("slug"),
  });
  /** `context`, as `/terms` and `/users` read it (`edit` is refused by the handler). */
  const context = (): "view" | "embed" =>
    oneOf("context", ["view", "embed", "edit"] as const, "view") === "embed" ? "embed" : "view";
  return { bad, refuse, present, integer, oneOf, list, date, boolean, paging, context };
};

/**
 * A collection's parsed parameters, or the one `rest_invalid_param` naming
 * every bad one, or core's error for `orderby=include` without `include`.
 */
const checked = <P extends { readonly orderby: string; readonly include: Option.Option<unknown> }>(
  bad: ReadonlyArray<readonly [string, string]>,
  params: P,
): Effect.Effect<P, WpRestError> => {
  if (Array.isReadonlyArrayNonEmpty(bad))
    return Effect.fail(invalidParams(Record.fromEntries(bad)));
  if (params.orderby === "include" && Option.isNone(params.include)) {
    return Effect.fail(
      new WpRestError({
        code: "rest_orderby_include_missing_include",
        message: "You need to define an include parameter to order by include.",
        status: 400,
      }),
    );
  }
  return Effect.succeed(params);
};

/**
 * Parse and check a collection's parameters, collecting every bad one into
 * one `rest_invalid_param`, as WordPress's argument validation does.
 */
export const collectionParams = (
  type: PostType,
  query: Query,
  columns: PostColumns,
  timeZone: string,
  taxonomies: ReadonlyArray<Taxonomy>,
): Effect.Effect<CollectionParams, WpRestError> =>
  Effect.suspend(() => {
    const { bad, refuse, present, integer, oneOf, list, date, paging } = readerOf(query, timeZone);

    Array.filter(UNSUPPORTED, present).forEach((name) =>
      refuse(name, `${name} is not supported by this API.`),
    );
    const typed = typedParameters(type);
    Array.filter(
      TYPED,
      (name) => present(name) && !Array.some(typed, ([taken]) => taken === name),
    ).forEach((name) => refuse(name, `${name} is not supported for this post type.`));
    Array.filter(
      typed,
      ([name, column]) => present(name) && Option.isNone(columnOf(columns, column)),
    ).forEach(([name]) => refuse(name, `${name} is not supported for this post type.`));

    Array.filter(TAXONOMIES, ([, taxonomy]) => !Array.contains(taxonomies, taxonomy)).forEach(
      ([base]) =>
        [base, `${base}_exclude`]
          .filter(present)
          .forEach((name) => refuse(name, `${name} is not supported for this post type.`)),
    );
    const terms = Array.getSomes(
      Array.flatMap(taxonomies, (taxonomy) =>
        (["include", "exclude"] as const).map((mode) =>
          Option.map(
            list(mode === "include" ? taxonomyBase(taxonomy) : `${taxonomyBase(taxonomy)}_exclude`),
            (values) => [taxonomy, mode, values] as const,
          ),
        ),
      ),
    );

    const search = Option.filter(query.scalar("search"), (text) => text.trim() !== "");
    const orderbys = [
      "author",
      "date",
      "id",
      "include",
      "modified",
      "relevance",
      "slug",
      "title",
      ...(type === "post" ? [] : ["parent"]),
      ...(type === "page" ? ["menu_order"] : []),
    ];
    const context = Option.match(query.scalar("context"), {
      onNone: () => "view" as const,
      onSome: (raw) => {
        if (raw === "view" || raw === "embed") return raw;
        if (raw !== "edit") refuse("context", "context is not one of view, embed, edit.");
        return "view" as const;
      },
    });
    const statuses = Option.getOrElse(list("status"), () => [
      type === "attachment" ? "inherit" : "publish",
    ]);
    Array.filter(statuses, (status) => !Array.contains(STATUSES, status)).forEach((status) =>
      refuse("status", `status[${status}] is not one of ${STATUSES.join(", ")}.`),
    );
    const mediaType = list("media_type");
    Array.filter(
      Option.getOrElse(mediaType, () => []),
      (value) => !Array.contains(MEDIA_TYPES, value),
    ).forEach((value) =>
      refuse("media_type", `media_type[${value}] is not one of ${MEDIA_TYPES.join(", ")}.`),
    );
    const params: CollectionParams = {
      context,
      ...paging("desc"),
      orderby: oneOf("orderby", orderbys, Option.isSome(search) ? "relevance" : "date"),
      search,
      statuses,
      author: list("author"),
      authorExclude: Option.getOrElse(list("author_exclude"), () => []),
      parent: list("parent"),
      parentExclude: Option.getOrElse(list("parent_exclude"), () => []),
      menuOrder: Option.map(query.scalar("menu_order"), () =>
        integer("menu_order", Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 0),
      ),
      mimeType: query.scalar("mime_type"),
      mediaType,
      after: date("after"),
      before: date("before"),
      modifiedAfter: date("modified_after"),
      modifiedBefore: date("modified_before"),
      terms,
      taxRelation: oneOf("tax_relation", ["AND", "OR"] as const, "AND"),
      lang: Option.filter(query.scalar("lang"), (tag) => {
        const valid = LANG_TAG.test(tag);
        if (!valid) refuse("lang", LANG_MESSAGE);
        // A search ranks rows in the leaf's own view, not per locale.
        if (valid && Option.isSome(search)) {
          refuse("lang", "lang cannot be combined with search.");
        }
        return valid;
      }),
    };
    return checked(bad, params);
  });

export interface TermParams {
  readonly context: "view" | "embed";
  readonly page: number;
  readonly perPage: number;
  readonly offset: Option.Option<number>;
  readonly order: "asc" | "desc";
  readonly orderby: "id" | "include" | "name" | "slug" | "count";
  readonly include: Option.Option<ReadonlyArray<string>>;
  readonly exclude: ReadonlyArray<string>;
  readonly slug: Option.Option<ReadonlyArray<string>>;
  readonly hideEmpty: boolean;
  readonly parent: Option.Option<number>;
  readonly post: Option.Option<number>;
}

/** The term orders the adapter serves. */
const TERM_ORDERS = ["id", "include", "name", "slug", "count"] as const;

/** The term orders core takes that the adapter has no column for (`400 rest_invalid_param`). */
const UNSUPPORTED_TERM_ORDERS = ["include_slugs", "term_group", "description"] as const;

/**
 * Parse and check a taxonomy's collection parameters, as core's terms
 * controller registers them: `parent` only on a hierarchical taxonomy, and
 * `search` refused (no search yet).
 */
export const termParams = (
  taxonomy: Taxonomy,
  query: Query,
  columns: TermColumns,
  timeZone: string,
): Effect.Effect<TermParams, WpRestError> =>
  Effect.suspend(() => {
    const { bad, refuse, present, integer, oneOf, boolean, paging, context } = readerOf(
      query,
      timeZone,
    );
    if (present("search")) refuse("search", "search is not supported by this API.");
    if (present("parent") && (taxonomy !== "category" || columns.parent === undefined)) {
      refuse("parent", "parent is not supported for this taxonomy.");
    }
    const requested = oneOf("orderby", [...TERM_ORDERS, ...UNSUPPORTED_TERM_ORDERS], "name");
    const orderby = Option.getOrElse(
      Array.findFirst(TERM_ORDERS, (order) => order === requested),
      () => {
        refuse("orderby", `orderby ${requested} is not supported for this taxonomy.`);
        return "name" as const;
      },
    );
    const params: TermParams = {
      context: context(),
      ...paging("asc"),
      orderby,
      hideEmpty: boolean("hide_empty", false),
      parent: Option.map(query.scalar("parent"), () =>
        integer("parent", 0, Number.MAX_SAFE_INTEGER, 0),
      ),
      post: Option.map(query.scalar("post"), () => integer("post", 0, Number.MAX_SAFE_INTEGER, 0)),
    };
    return checked(bad, params);
  });

interface UserParams {
  readonly context: "view" | "embed";
  readonly page: number;
  readonly perPage: number;
  readonly offset: Option.Option<number>;
  readonly order: "asc" | "desc";
  readonly orderby: (typeof USER_ORDERS)[number];
  /** An order core reserves for `list_users` (`rest_forbidden_orderby`, 401 / 403). */
  readonly forbiddenOrderby: Option.Option<string>;
  readonly include: Option.Option<ReadonlyArray<string>>;
  readonly exclude: ReadonlyArray<string>;
  readonly slug: Option.Option<ReadonlyArray<string>>;
}

/** The user orders the adapter serves, the ones core reserves, and the ones it has no field for. */
const USER_ORDERS = ["id", "include", "name", "slug"] as const;

const FORBIDDEN_USER_ORDERS = ["registered_date", "email"] as const;

const UNSUPPORTED_USER_ORDERS = ["include_slugs", "url"] as const;

/** The user parameters the adapter refuses: no search yet, and no roles or capabilities to filter by. */
const UNSUPPORTED_USER_PARAMS = [
  "search",
  "search_columns",
  "roles",
  "capabilities",
  "has_published_posts",
] as const;

/**
 * Parse and check `/users`' parameters, as core's users controller registers
 * them. `who` takes only `authors`, which every listed account already is.
 */
export const userParams = (
  query: Query,
  timeZone: string,
): Effect.Effect<UserParams, WpRestError> =>
  Effect.suspend(() => {
    const { bad, refuse, present, oneOf, paging, context } = readerOf(query, timeZone);
    Array.filter(UNSUPPORTED_USER_PARAMS, present).forEach((name) =>
      refuse(name, `${name} is not supported by this API.`),
    );
    oneOf("who", ["authors"] as const, "authors");
    const requested = oneOf(
      "orderby",
      [...USER_ORDERS, ...FORBIDDEN_USER_ORDERS, ...UNSUPPORTED_USER_ORDERS],
      "name",
    );
    if (Array.contains<string>(UNSUPPORTED_USER_ORDERS, requested)) {
      refuse("orderby", `orderby ${requested} is not supported by this API.`);
    }
    const params: UserParams = {
      context: context(),
      ...paging("asc"),
      orderby: Option.getOrElse(
        Array.findFirst(USER_ORDERS, (order) => order === requested),
        () => "name" as const,
      ),
      forbiddenOrderby: Option.liftPredicate(requested, (order) =>
        Array.contains<string>(FORBIDDEN_USER_ORDERS, order),
      ),
    };
    return checked(bad, params);
  });

// ── Response options ──────────────────────────────────────────────────

/** Which `_embed` rels a request asks for: none without `_embed`, every one for a bare `_embed`. */
export const embedsOf = (query: Query): ((rel: string) => boolean) =>
  Option.match(query.list("_embed"), {
    onNone: () => () => false,
    onSome: (rels) => {
      const named = Array.filter(rels, (rel) => rel !== "1" && rel !== "true");
      return Array.isReadonlyArrayNonEmpty(named)
        ? (rel: string) => Array.contains(named, rel)
        : () => true;
    },
  });

/** The `_fields` filter a request asks for, or every field. */
export const fieldsFilterOf = (query: Query): ((body: Schema.JsonObject) => Schema.Json) =>
  Option.match(query.list("_fields"), {
    onNone: () => (body) => body,
    onSome: (requested) => {
      const tree = fieldTree(requested);
      return (body) => projectFields(body, tree);
    },
  });

// ── Status ────────────────────────────────────────────────────────────

/** The filter one `status` value selects: the same facts `statusOf` (`./bodies.ts`) reads. */
export const statusFilter = (type: PostType, columns: PostColumns, status: string): ListFilter => {
  const live = ne("action", "delete");
  const draftColumn = columnOf(columns, "draft");
  const visibilityColumn = columnOf(columns, "visibility");
  const isPublic = Option.match(visibilityColumn, {
    onNone: () => always,
    onSome: (column) => eq(column, "public"),
  });
  const notDraft = Option.match(draftColumn, {
    onNone: () => always,
    onSome: (column) => eq(column, false),
  });
  const shown = and(live, isPublic, notDraft);
  const attachment = type === "attachment";
  return Match.value(status).pipe(
    Match.when("publish", () => (attachment ? never : and(shown, published(columns.date)))),
    Match.when("future", () => (attachment ? never : and(shown, notPublished(columns.date)))),
    Match.when("inherit", () => (attachment ? shown : never)),
    Match.when("draft", () =>
      Option.match(draftColumn, {
        onNone: () => never,
        onSome: (column) => and(live, eq(column, true)),
      }),
    ),
    Match.when("private", () =>
      Option.match(visibilityColumn, {
        onNone: () => never,
        onSome: (column) => and(live, notDraft, anyOf(column, ["private", "followers", "group"])),
      }),
    ),
    Match.when("trash", () => eq("action", "delete")),
    Match.when("any", () =>
      or(
        ...["publish", "future", "inherit", "draft", "private"].map((value) =>
          statusFilter(type, columns, value),
        ),
      ),
    ),
    // `pending` (no such state in the kernel) matches nothing.
    Match.orElse(() => never),
  );
};

/**
 * The `status` parameter's scope check: a status
 * other than the default asks for rows only a signed-in viewer may see, so an
 * anonymous caller gets `rest_forbidden_status` (401); `trash` needs the
 * view-deleted rung (403 for a signed-in caller below it). It names no row.
 */
export const checkStatuses = (
  type: PostType,
  statuses: ReadonlyArray<string>,
  viewer: Viewer,
  policy: AccessPolicy,
): Effect.Effect<void, WpRestError> => {
  const fallback = type === "attachment" ? "inherit" : "publish";
  const beyond = Option.match(viewer, {
    onNone: () => Array.some(statuses, (status) => status !== fallback),
    onSome: (account) => Array.contains(statuses, "trash") && !policy.canViewDeleted(account),
  });
  return beyond
    ? Effect.fail(
        new WpRestError({
          code: "rest_forbidden_status",
          message: "Status is forbidden.",
          status: authorizationStatus(Option.isSome(viewer)),
        }),
      )
    : Effect.void;
};
