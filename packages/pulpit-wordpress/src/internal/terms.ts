/**
 * The category and tag handlers: one term, and a collection.
 *
 * @internal
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import {
  always,
  and,
  anyOf,
  never,
  isNull,
  MAX_SET_VALUES,
  noneOf,
  type ListFilter,
} from "@thomasfosterau/pulpit/Filter";
import { InvalidListOrder, type ListRequest } from "@thomasfosterau/pulpit/Subtype";
import type { WireId } from "../Ids.ts";
import type { Taxonomy, ShownTerm, BoundTaxonomy } from "../Api.ts";
import {
  taxonomyBase,
  invalidTerm,
  internalError,
  editRefused,
  invalidParams,
  WpRestError,
  type Query,
} from "./wire.ts";
import { termParams, fieldsFilterOf, type TermParams } from "./params.ts";
import {
  internal,
  decodeOne,
  shownOr,
  decodeLists,
  cacheControl,
  nodeTags,
  cacheTags,
  pagingHeaders,
  respond,
  type Context,
} from "./context.ts";
import { termBody } from "./bodies.ts";

const whenSome = <A>(value: Option.Option<A>, filter: (value: A) => ListFilter) =>
  Option.match(value, { onNone: () => always, onSome: filter });

/** The readable parents of `terms` (one `getMany`), so a hidden parent is `0`. */
const readableParents = <R>(binding: BoundTaxonomy<R>, terms: ReadonlyArray<ShownTerm>) => {
  const parentIds = Array.dedupe(Array.getSomes(terms.map(({ fields }) => fields.parent)));
  return Array.isReadonlyArrayNonEmpty(parentIds)
    ? internal(binding.getMany(parentIds))
    : Effect.succeed(HashMap.empty<string, ShownTerm>());
};

/** Terms on the wire: their ids and readable parents encoded in one batch. */
const termBodies = Effect.fnUntraced(function* <R>(
  api: Context<R>,
  taxonomy: Taxonomy,
  binding: BoundTaxonomy<R>,
  terms: ReadonlyArray<ShownTerm>,
  counts: HashMap.HashMap<string, number>,
  context: "view" | "embed",
) {
  const parents = yield* readableParents(binding, terms);
  const nodeIds = Array.dedupe([...terms.map(({ fields }) => fields.id), ...HashMap.keys(parents)]);
  const encoded = Array.isReadonlyArrayNonEmpty(nodeIds)
    ? yield* internal(api.ids.encode(nodeIds))
    : [];

  const wire = HashMap.fromIterable(Array.zip(nodeIds, encoded));
  const wireOfNode = (id: Option.Option<string>): WireId =>
    Option.getOrElse(
      Option.flatMap(id, (node) => HashMap.get(wire, node)),
      () => 0,
    );
  const bodies = terms.map((term) =>
    termBody(
      api,
      taxonomy,
      term,
      wireOfNode(Option.some(term.fields.id)),
      context,
      Option.getOrElse(HashMap.get(counts, term.fields.id), () => 0),
      wireOfNode(Option.filter(term.fields.parent, (parent) => HashMap.has(parents, parent))),
    ),
  );
  return {
    bodies,
    tags: Array.dedupe([
      ...nodeTags(
        binding.type,
        Array.map(terms, (term) => term.fields.id),
      ),
      ...nodeTags(binding.type, [...HashMap.keys(parents)]),
    ]),
  };
});

export const getTerm = Effect.fnUntraced(function* <R>(
  api: Context<R>,
  taxonomy: Taxonomy,
  binding: BoundTaxonomy<R>,
  rawId: string,
  query: Query,
) {
  const id = yield* decodeOne(api.ids, rawId, invalidTerm);
  const term = yield* shownOr(binding.get(id), invalidTerm);
  const viewer = yield* api.config.viewer;
  if (Option.contains(query.scalar("context"), "edit")) {
    return yield* editRefused(viewer, "Sorry, you are not allowed to edit this term.");
  }
  const context = Option.contains(query.scalar("context"), "embed") ? "embed" : "view";
  const counts = yield* internal(binding.counts([id]));
  const {
    bodies: [body = {}],
    tags,
  } = yield* termBodies(api, taxonomy, binding, [term], counts, context);

  const isPublic = Option.isNone(viewer) && term.serveable;
  return respond(api, 200, fieldsFilterOf(query)(body), [
    cacheControl(isPublic, api.config.caching),
    ...cacheTags(api, isPublic, tags),
  ]);
});

/** The item `post=` names, read through the post types the taxonomy applies to; a hidden one is unknown. */
const termsOfPost = Effect.fnUntraced(function* <R>(
  api: Context<R>,
  binding: BoundTaxonomy<R>,
  postId: string,
) {
  const found = yield* Effect.forEach(
    Array.getSomes(binding.postTypes.map(api.bound)),
    (postBinding) => internal(postBinding.get(postId)),
    { concurrency: 1 },
  );
  if (!Array.some(found, Option.isSome)) {
    return yield* new WpRestError({
      code: "rest_post_invalid_id",
      message: "Invalid post ID.",
      status: 400,
    });
  }
  const byPost = yield* internal(binding.termsOf([postId]));

  return Option.getOrElse(HashMap.get(byPost, postId), () => []);
});

/** One page of terms, an undeclared order answering `400 rest_invalid_param`. */
const termPage = <R>(binding: BoundTaxonomy<R>, request: ListRequest) =>
  binding.list(request).pipe(
    Effect.catchIf(Schema.is(InvalidListOrder), () =>
      Effect.fail(invalidParams({ orderby: "orderby is not sortable for this taxonomy." })),
    ),
    Effect.mapError((error) => (Schema.is(WpRestError)(error) ? error : internalError())),
  );

/**
 * Every matching term at once (at most `MAX_SET_VALUES`), with its count:
 * what `hide_empty` and `orderby=count` read, since neither is a column.
 * A larger match is `400 rest_invalid_param` rather than a short answer.
 */
const everyTerm = Effect.fnUntraced(function* <R>(
  binding: BoundTaxonomy<R>,
  params: TermParams,
  request: ListRequest,
) {
  const all = yield* termPage(binding, {
    ...request,
    limit: MAX_SET_VALUES,
    offset: 0,
    total: false,
  });
  if (all.more === true) {
    const name = params.hideEmpty ? "hide_empty" : "orderby";
    return yield* invalidParams({
      [name]: `${name} is not supported for more than ${MAX_SET_VALUES} matching terms.`,
    });
  }
  const counts = yield* internal(binding.counts(all.rows.map(({ fields }) => fields.id)));

  const countOf = (term: ShownTerm) =>
    Option.getOrElse(HashMap.get(counts, term.fields.id), () => 0);
  const kept = params.hideEmpty ? Array.filter(all.rows, (term) => countOf(term) > 0) : all.rows;
  const byCount = Order.mapInput(Order.Number, countOf);
  const sorted =
    params.orderby === "count"
      ? Array.sort(kept, params.order === "desc" ? Order.flip(byCount) : byCount)
      : kept;
  return { rows: sorted, total: sorted.length, counts };
});

export const listTerms = Effect.fnUntraced(function* <R>(
  api: Context<R>,
  taxonomy: Taxonomy,
  binding: BoundTaxonomy<R>,
  query: Query,
) {
  const { columns } = binding;
  const params = yield* termParams(taxonomy, query, columns, api.site.timezone);
  const viewer = yield* api.config.viewer;
  if (Option.contains(query.scalar("context"), "edit")) {
    return yield* editRefused(viewer, "Sorry, you are not allowed to edit terms in this taxonomy.");
  }
  const parentWire = Option.filter(params.parent, (parent) => parent > 0);
  const postWire = Option.filter(params.post, (post) => post > 0);
  const [include = [], exclude = [], parent = [], post = []] = yield* decodeLists(api.ids, [
    Option.getOrElse(params.include, () => []),
    params.exclude,
    Option.toArray(Option.map(parentWire, String)),
    Option.toArray(Option.map(postWire, String)),
  ]);
  const ofPost = Option.isSome(postWire)
    ? Option.some(
        yield* Option.match(Array.head(post), {
          onNone: () =>
            Effect.fail(
              new WpRestError({
                code: "rest_post_invalid_id",
                message: "Invalid post ID.",
                status: 400,
              }),
            ),
          onSome: (postId) => termsOfPost(api, binding, postId),
        }),
      )
    : Option.none<ReadonlyArray<string>>();
  const where = and(
    whenSome(params.include, () => anyOf("id", include)),
    Array.isReadonlyArrayNonEmpty(exclude) ? noneOf("id", exclude) : always,
    whenSome(params.slug, (slugs) => anyOf(columns.slug, slugs)),
    whenSome(params.parent, (wire) =>
      Option.match(Option.fromNullishOr(columns.parent), {
        onNone: () => never,
        onSome: (column) => (wire === 0 ? isNull(column) : anyOf(column, parent)),
      }),
    ),
    whenSome(ofPost, (termIds) => anyOf("id", termIds)),
  );
  const column = Match.value(params.orderby).pipe(
    Match.when("id", () => columns.id ?? "id"),
    Match.when("slug", () => columns.slug),
    Match.orElse(() => columns.name),
  );
  const request: ListRequest = {
    where,
    orderBy: [{ column, direction: params.orderby === "count" ? "asc" : params.order }],
    total: true,
    includeDeleted: false,
    limit: params.perPage,
    offset: Option.getOrElse(params.offset, () => (params.page - 1) * params.perPage),
  };
  const inMemory = params.hideEmpty || params.orderby === "count" || params.orderby === "include";
  const { rows, total, counts } = inMemory
    ? yield* Effect.map(everyTerm(binding, params, request), (all) => {
        const ordered =
          params.orderby === "include"
            ? Array.sort(
                all.rows,
                Order.mapInput(Order.Number, (term: ShownTerm) => include.indexOf(term.fields.id)),
              )
            : all.rows;
        return {
          rows: ordered.slice(request.offset, request.offset + request.limit),
          total: all.total,
          counts: all.counts,
        };
      })
    : yield* Effect.flatMap(termPage(binding, request), (page) =>
        Effect.map(
          internal(binding.counts(page.rows.map(({ fields }) => fields.id))),
          (termCounts) => ({ ...page, counts: termCounts }),
        ),
      );
  const { bodies, tags } = yield* termBodies(api, taxonomy, binding, rows, counts, params.context);

  const isPublic = Option.isNone(viewer) && Array.every(rows, (term) => term.serveable);
  return respond(api, 200, bodies.map(fieldsFilterOf(query)), [
    ...pagingHeaders(
      api,
      `/wp/v2/${taxonomyBase(taxonomy)}`,
      query,
      total ?? 0,
      params.page,
      params.perPage,
    ),
    cacheControl(isPublic, api.config.caching),
    ...cacheTags(api, isPublic, [`discovery:${binding.type}`, ...tags]),
  ]);
});
