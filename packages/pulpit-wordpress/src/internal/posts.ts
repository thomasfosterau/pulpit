/**
 * The post, page and media handlers: one item, and a collection.
 *
 * @internal
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  always,
  and,
  anyOf,
  eq,
  gt,
  isNull,
  lt,
  MAX_PAGE_LIMIT,
  never,
  noneOf,
  or,
  type ListFilter,
} from "@thomasfosterau/pulpit/Filter";
import { localePreferences } from "@thomasfosterau/pulpit/Localisation";
import { InvalidListOrder, type ListOrder } from "@thomasfosterau/pulpit/Subtype";
import type { WireId } from "../Ids.ts";
import type { PostType, PostColumns, ShownItem, BoundPostType } from "../Api.ts";
import {
  baseOf,
  invalidId,
  internalError,
  editRefused,
  invalidParams,
  linkValue,
  withQuery,
  WpRestError,
  type Query,
} from "./wire.ts";
import {
  LANG_TAG,
  LANG_MESSAGE,
  columnOf,
  collectionParams,
  embedsOf,
  statusFilter,
  checkStatuses,
  maxListParameter,
  type CollectionParams,
} from "./params.ts";
import {
  internal,
  decodeOne,
  shownOr,
  decodeLists,
  cacheControl,
  cacheTags,
  respond,
  type Context,
} from "./context.ts";
import { relate, publicly } from "./related.ts";
import { itemResponse } from "./bodies.ts";

const unless = (values: ReadonlyArray<string>, filter: () => ListFilter) =>
  Array.isReadonlyArrayNonEmpty(values) ? filter() : always;

/**
 * `column NOT IN values` as WordPress reads it: an unset column is core's
 * `0` (a top-level page's `post_parent`), which no exclusion names, so the
 * row stays; a bare `noneOf` drops it, as SQL's `NULL <> ALL(…)` does.
 */
const excluding = (column: string, values: ReadonlyArray<string>) =>
  or(isNull(column), noneOf(column, values));

const whenGiven = <A>(value: Option.Option<A>, filter: (value: A) => ListFilter) =>
  Option.match(value, { onNone: () => always, onSome: filter });

const byText = (read: (item: ShownItem) => string) => Order.mapInput(Order.String, read);

const byNumber = (read: (item: ShownItem) => number) => Order.mapInput(Order.Number, read);

/**
 * The order a `search` result is re-sorted in, from the hydrated items:
 * none for `relevance`, which keeps the search's own ranking. `order` flips a
 * column's direction; ties keep their relevance order.
 */
const searchOrder = (
  params: Pick<CollectionParams, "orderby" | "order">,
  include: ReadonlyArray<string>,
  wire: HashMap.HashMap<string, WireId>,
): Option.Option<Order.Order<ShownItem>> => {
  const wireOf = ({ fields }: ShownItem): WireId =>
    Option.getOrElse(HashMap.get(wire, fields.id), (): WireId => 0);
  const ascending = Match.value(params.orderby).pipe(
    Match.when("relevance", () => Option.none<Order.Order<ShownItem>>()),
    Match.when("author", () =>
      Option.some(byText(({ fields }) => Option.getOrElse(fields.author, () => ""))),
    ),
    Match.when("id", () =>
      Option.some(
        Order.make<ShownItem>((left, right) => {
          const [firstWireId, secondWireId] = [wireOf(left), wireOf(right)];
          return Predicate.isNumber(firstWireId) && Predicate.isNumber(secondWireId)
            ? Order.Number(firstWireId, secondWireId)
            : Order.String(String(firstWireId), String(secondWireId));
        }),
      ),
    ),
    Match.when("include", () => Option.some(byNumber(({ fields }) => include.indexOf(fields.id)))),
    Match.when("modified", () => Option.some(byNumber(({ fields }) => fields.modified.getTime()))),
    Match.when("slug", () => Option.some(byText(({ fields }) => fields.slug))),
    Match.when("title", () =>
      Option.some(byText(({ fields }) => (Predicate.isString(fields.title) ? fields.title : ""))),
    ),
    Match.when("parent", () =>
      Option.some(byText(({ fields }) => Option.getOrElse(fields.parent, () => ""))),
    ),
    Match.when("menu_order", () => Option.some(byNumber(({ fields }) => fields.menuOrder))),
    // `date`
    Match.orElse(() =>
      Option.some(
        byNumber(({ fields }) =>
          Option.match(fields.date, { onNone: () => 0, onSome: (date) => date.getTime() }),
        ),
      ),
    ),
  );
  return Option.map(ascending, (order) =>
    params.order === "desc" && params.orderby !== "include" ? Order.flip(order) : order,
  );
};

/**
 * The `categories` / `tags` filter: each taxonomy's readable members
 * (`EDGE-001`, through `memberFilter`), and for `categories_exclude` /
 * `tags_exclude` its non-members (`nonMemberFilter`), every
 * clause joined by `tax_relation` as core's `tax_query` joins them. An
 * include list whose ids all decode to none fails closed, as
 * `memberFilter` does; an exclude list excludes nothing, as
 * `nonMemberFilter` does, so an unknown or hidden term never narrows the
 * list differently from an absent one.
 */
const termMembership = Effect.fnUntraced(function* <R>(
  api: Context<R>,
  params: CollectionParams,
  decoded: ReadonlyArray<ReadonlyArray<string>>,
) {
  if (!Array.isReadonlyArrayNonEmpty(params.terms)) return always;
  const filters = yield* Effect.forEach(
    Array.zip(params.terms, decoded),
    ([[taxonomy, mode], termIds]) =>
      Option.match(Option.fromNullishOr(api.config.taxonomies?.[taxonomy]), {
        onNone: () => Effect.succeed<ListFilter>(mode === "include" ? never : always),
        onSome: (binding) =>
          internal(mode === "include" ? binding.members(termIds) : binding.nonMembers(termIds)),
      }),
    { concurrency: 1 },
  );

  return params.taxRelation === "OR" ? or(...filters) : and(...filters);
});

/**
 * The items a writer reads with no live version, shown as scheduled when
 * a publication is pending: one batched `scheduled` read per
 * page, over the rows whose `draft` the viewer is shown, so a reader of
 * the live version is never asked. The pending instant is the item's
 * `date`, and its status `future`.
 */
const withSchedules = Effect.fnUntraced(function* <R>(
  api: Context<R>,
  type: PostType,
  binding: BoundPostType<R>,
  items: ReadonlyArray<ShownItem>,
) {
  // An attachment has no `future`: it is `inherit` once it is not a draft.
  const undecided = Array.filter(
    items,
    ({ fields }) => type !== "attachment" && fields.draft && !fields.deleted,
  );
  if (!Array.isReadonlyArrayNonEmpty(undecided)) return items;
  const pending = yield* internal(
    binding.scheduled(Array.map(undecided, ({ fields }) => fields.id)),
  );

  return Array.map(items, (item) =>
    Option.match(HashMap.get(pending, item.fields.id), {
      onNone: () => item,
      onSome: (at): ShownItem => ({
        ...item,
        scheduled: Option.some(at),
        fields: { ...item.fields, date: Option.some(at) },
      }),
    }),
  );
});

/** The `?lang=` bound of a type: its localised reads, or `lang` is not supported for it. */
const localisedOf = <R>(binding: BoundPostType<R>) =>
  Effect.fromOption(binding.localised).pipe(
    Effect.mapError(() => invalidParams({ lang: "lang is not supported for this post type." })),
  );

/** One item in `tag`'s fallback order: the requested tag, its CLDR ancestors, then the leaf's default. */
const localisedItem = Effect.fnUntraced(function* <R>(
  binding: BoundPostType<R>,
  id: string,
  tag: string,
) {
  const reads = yield* localisedOf(binding);
  const found = yield* shownOr(
    reads.get(id, localePreferences([tag], reads.defaultLocale)),
    invalidId,
  );

  return { item: found.item, served: Option.some(found.locale) };
});

export const getItem = Effect.fnUntraced(function* <R>(
  api: Context<R>,
  type: PostType,
  binding: BoundPostType<R>,
  rawId: string,
  query: Query,
) {
  const lang = yield* Option.match(query.scalar("lang"), {
    onNone: () => Effect.succeedNone,
    onSome: (tag) =>
      LANG_TAG.test(tag)
        ? Effect.asSome(Effect.succeed(tag))
        : Effect.fail(invalidParams({ lang: LANG_MESSAGE })),
  });
  const id = yield* decodeOne(api.ids, rawId, invalidId);
  const { item: found, served } = yield* Option.match(lang, {
    onNone: () =>
      Effect.map(shownOr(binding.get(id), invalidId), (item) => ({
        item,
        served: Option.none<string>(),
      })),
    onSome: (tag) => localisedItem(binding, id, tag),
  });
  const [item = found] = yield* withSchedules(api, type, binding, [found]);
  const viewer = yield* api.config.viewer;
  // The 404 comes first, so a refused context never confirms the row.
  if (Option.contains(query.scalar("context"), "edit")) {
    return yield* editRefused(viewer, "Sorry, you are not allowed to edit this post.");
  }
  const context = Option.contains(query.scalar("context"), "embed") ? "embed" : "view";
  const embed = embedsOf(query);
  const related = yield* relate(api, type, [item], embed);

  const isPublic = publicly(viewer, [item], related, embed);
  return respond(api, 200, itemResponse(api, type, item, related, context, query), [
    cacheControl(isPublic, api.config.caching),
    ...cacheTags(api, isPublic, related.tags),
    ...Array.fromOption(Option.map(served, (tag) => ["content-language", tag] as const)),
  ]);
});

export const listItems = Effect.fnUntraced(function* <R>(
  api: Context<R>,
  type: PostType,
  binding: BoundPostType<R>,
  query: Query,
) {
  const { columns } = binding;
  const taxonomies = api.taxonomiesOf(type);
  const params = yield* collectionParams(
    type,
    query,
    columns,
    api.site.timezone,
    taxonomies.map(([taxonomy]) => taxonomy),
  );
  const viewer = yield* api.config.viewer;
  if (Option.contains(query.scalar("context"), "edit")) {
    return yield* editRefused(
      viewer,
      "Sorry, you are not allowed to edit posts in this post type.",
    );
  }
  yield* checkStatuses(type, params.statuses, viewer, api.policy);
  // `lang`: the fallback order of the requested tag, for a leaf that declares a default.
  const localised = yield* Option.match(params.lang, {
    onNone: () => Effect.succeedNone,
    onSome: (tag) =>
      Effect.map(localisedOf(binding), (reads) =>
        Option.some({ reads, order: localePreferences([tag], reads.defaultLocale) }),
      ),
  });

  // Every node id parameter decodes in one batch, every author id in another.
  const [include = [], exclude = [], parent = [], parentExclude = [], ...termIds] =
    yield* decodeLists(api.ids, [
      Option.getOrElse(params.include, () => []),
      params.exclude,
      Option.getOrElse(params.parent, () => []),
      params.parentExclude,
      ...params.terms.map(([, , values]) => values),
    ]);
  const membership = yield* termMembership(api, params, termIds);
  const [author = [], authorExclude = []] = yield* decodeLists(api.authors.ids, [
    Option.getOrElse(params.author, () => []),
    params.authorExclude,
  ]);

  /** A filter over a bound column; collectionParams refused a parameter whose column is absent. */
  const onColumn = (key: keyof PostColumns, filter: (column: string) => ListFilter): ListFilter =>
    Option.match(columnOf(columns, key), { onNone: () => never, onSome: filter });
  const where = and(
    or(...params.statuses.map((status) => statusFilter(type, columns, status))),
    whenGiven(params.include, () => anyOf("id", include)),
    unless(exclude, () => noneOf("id", exclude)),
    whenGiven(params.slug, (slugs) => anyOf(columns.slug, slugs)),
    whenGiven(params.author, () => onColumn("author", (column) => anyOf(column, author))),
    unless(authorExclude, () => onColumn("author", (column) => excluding(column, authorExclude))),
    whenGiven(params.parent, () => onColumn("parent", (column) => anyOf(column, parent))),
    unless(parentExclude, () => onColumn("parent", (column) => excluding(column, parentExclude))),
    whenGiven(params.menuOrder, (value) => onColumn("menuOrder", (column) => eq(column, value))),
    whenGiven(params.mimeType, (value) => onColumn("mimeType", (column) => eq(column, value))),
    whenGiven(params.mediaType, (types) => onColumn("mediaType", (column) => anyOf(column, types))),
    whenGiven(params.after, (at) => gt(columns.date, at)),
    whenGiven(params.before, (at) => lt(columns.date, at)),
    whenGiven(params.modifiedAfter, (at) => gt(columns.modified, at)),
    whenGiven(params.modifiedBefore, (at) => lt(columns.modified, at)),
    membership,
  );
  const sortBy = Match.value(params.orderby).pipe(
    Match.when("author", () => columnOf(columns, "author")),
    Match.when("id", () => Option.some(columns.id ?? "id")),
    Match.when("modified", () => Option.some(columns.modified)),
    Match.when("slug", () => Option.some(columns.slug)),
    Match.when("title", () => columnOf(columns, "title")),
    Match.when("parent", () => columnOf(columns, "parent")),
    Match.when("menu_order", () => columnOf(columns, "menuOrder")),
    // `date`, and `include`'s reading before its own reorder.
    Match.orElse(() => Option.some(columns.date)),
  );
  const column = yield* Effect.fromOption(sortBy).pipe(
    Effect.mapError(() =>
      invalidParams({
        orderby: `orderby ${params.orderby} is not supported for this post type.`,
      }),
    ),
  );
  const orderBy: ReadonlyArray<ListOrder> = [{ column, direction: params.order }];
  const offset = Option.getOrElse(params.offset, () => (params.page - 1) * params.perPage);
  // `orderby=include` orders by the include list, at most `maxListParameter` long: read it whole, then page it here.
  const byInclude = params.orderby === "include";
  const plain = Effect.fn("wordpress.listPlain")(function* () {
    const request = {
      where,
      orderBy,
      includeDeleted: Array.contains(params.statuses, "trash"),
      limit: byInclude ? maxListParameter : params.perPage,
      offset: byInclude ? 0 : offset,
    };
    const page = yield* Option.match(localised, {
      onNone: () => binding.list(request),
      // One row per node, in its best locale, paged by the store (`total` counts nodes).
      onSome: ({ reads, order }) =>
        Effect.map(reads.list({ ...request, locales: order }), ({ rows, total }) => ({
          rows: rows.map(({ item }) => item),
          total,
        })),
    }).pipe(
      Effect.catchIf(Schema.is(InvalidListOrder), () =>
        Effect.fail(
          invalidParams({
            orderby: `orderby ${params.orderby} is not sortable for this post type.`,
          }),
        ),
      ),
      Effect.mapError((error) => (Schema.is(WpRestError)(error) ? error : internalError())),
    );

    return {
      rows: byInclude
        ? Array.sort(
            page.rows,
            Order.mapInput(Order.Number, (item: ShownItem) => include.indexOf(item.fields.id)),
          ).slice(offset, offset + params.perPage)
        : page.rows,
      total: page.total,
    };
  });
  // `search`: one capped ranked read, hydrated through the viewer's own gate, ordered and paged here.
  const searched = Effect.fn("wordpress.listSearched")(function* (text: string) {
    const search = yield* Effect.fromOption(binding.search).pipe(
      Effect.mapError(() =>
        invalidParams({ search: "search is not supported for this post type." }),
      ),
    );
    const hits = Array.dedupe(
      yield* internal(
        search({
          query: text,
          where,
          includeDeleted: Array.contains(params.statuses, "trash"),
          limit: MAX_PAGE_LIMIT,
        }),
      ),
    );
    const shown = Array.isReadonlyArrayNonEmpty(hits)
      ? yield* internal(binding.getMany(hits))
      : HashMap.empty<string, ShownItem>();
    // The hits the viewer's read gate lets through, best first.
    const hydrated = Array.flatMap(hits, (id) => Option.toArray(HashMap.get(shown, id)));
    const wire =
      Array.isReadonlyArrayNonEmpty(hydrated) && params.orderby === "id"
        ? HashMap.fromIterable(
            Array.zip(
              hydrated.map(({ fields }) => fields.id),
              yield* internal(api.ids.encode(hydrated.map(({ fields }) => fields.id))),
            ),
          )
        : HashMap.empty<string, WireId>();

    const ordered = searchOrder(params, include, wire);
    const sorted = Option.match(ordered, {
      onNone: () => hydrated,
      onSome: (order) => Array.sort(hydrated, order),
    });
    return {
      rows: sorted.slice(offset, offset + params.perPage),
      total: sorted.length,
    };
  });
  const { rows: shownRows, total } = yield* Option.match(params.search, {
    onNone: () => plain(),
    onSome: searched,
  });
  const maxPages = Math.ceil(total / params.perPage);
  if (params.page > maxPages && total > 0) {
    return yield* new WpRestError({
      code: "rest_post_invalid_page_number",
      message: "The page number requested is larger than the number of pages available.",
      status: 400,
    });
  }
  const embed = embedsOf(query);
  const rows = yield* withSchedules(api, type, binding, shownRows);
  const related = yield* relate(api, type, rows, embed);

  const collection = api.restUrl(`/wp/v2/${baseOf(type)}`);
  const pageLink = (to: number, rel: string): readonly [string, string] => [
    "link",
    linkValue(withQuery(collection, query.pairs, Option.some(to)), rel),
  ];
  const isPublic = publicly(viewer, rows, related, embed);
  return respond(
    api,
    200,
    rows.map((item) => itemResponse(api, type, item, related, params.context, query)),
    [
      ["x-wp-total", String(total)],
      ["x-wp-totalpages", String(maxPages)],
      cacheControl(isPublic, api.config.caching),
      ...cacheTags(api, isPublic, [`discovery:${binding.type}`, ...related.tags]),
      ...(params.page > 1 ? [pageLink(Math.min(params.page - 1, maxPages), "prev")] : []),
      ...(maxPages > params.page ? [pageLink(params.page + 1, "next")] : []),
    ],
  );
});
