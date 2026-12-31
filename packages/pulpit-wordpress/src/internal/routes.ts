/**
 * The discovery index and the dispatch of a request to its handler.
 *
 * @internal
 */

import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { WordPressRequest, WordPressResponse } from "../Api.ts";
import {
  ROUTES,
  typeOf,
  TAXONOMIES,
  gmtOffset,
  noRoute,
  readQuery,
  WpRestError,
  type Query,
} from "./wire.ts";
import { cacheControl, tagged, withCollectionEtag, respond, type Context } from "./context.ts";
import { getItem, listItems } from "./posts.ts";
import { getTerm, listTerms } from "./terms.ts";
import { getUser, listUsers } from "./users.ts";

/** `/users` is routed when any post type is bound: its authors are the only accounts it lists. */
const servesUsers = <R>(api: Context<R>) =>
  Array.some(ROUTES, ([, type]) => Option.isSome(api.bound(type)));

const routesBody = <R>(api: Context<R>): Schema.JsonObject => {
  const idPattern = api.ids.mode === "integer" ? "(?P<id>[\\d]+)" : "(?P<id>[^/]+)";
  const userPattern = api.authors.ids.mode === "integer" ? "(?P<id>[\\d]+)" : "(?P<id>[^/]+)";
  const routed: ReadonlyArray<readonly [base: string, pattern: string]> = [
    ...Array.filter(ROUTES, ([, type]) => Option.isSome(api.bound(type))).map(
      ([base]) => [base, idPattern] as const,
    ),
    ...Array.filter(
      TAXONOMIES,
      ([, taxonomy]) => api.config.taxonomies?.[taxonomy] !== undefined,
    ).map(([base]) => [base, idPattern] as const),
    ...(servesUsers(api) ? [["users", userPattern] as const] : []),
  ];
  return Record.fromEntries(
    Array.flatMap(routed, ([base, pattern]) =>
      [`/wp/v2/${base}`, `/wp/v2/${base}/${pattern}`].map(
        (route) =>
          [
            route,
            {
              namespace: "wp/v2",
              methods: ["GET"],
              endpoints: [{ methods: ["GET"], args: {} }],
            },
          ] as const,
      ),
    ),
  );
};

const indexBody = <R>(api: Context<R>) =>
  Effect.map(DateTime.now, (now): Schema.JsonObject => ({
    name: api.site.name,
    description: api.site.description,
    url: api.site.url,
    home: api.site.url,
    gmt_offset: gmtOffset(DateTime.toDateUtc(now), api.site.timezone),
    timezone_string: api.site.timezone,
    namespaces: ["wp/v2"],
    authentication: [],
    routes: routesBody(api),
  }));

/** A taxonomy or `/users` route, or none for a post type's. */
const routeOther = <R>(
  api: Context<R>,
  base: Option.Option<string>,
  id: Option.Option<string>,
  query: Query,
  withEtag: (response: WordPressResponse) => Effect.Effect<WordPressResponse>,
  collectionEtag: (response: WordPressResponse) => Effect.Effect<WordPressResponse>,
): Effect.Effect<Option.Option<WordPressResponse>, WpRestError, R> => {
  const taxonomy = Option.flatMap(
    Array.findFirst(TAXONOMIES, ([routed]) => Option.contains(base, routed)),
    ([, found]) =>
      Option.map(
        Option.fromNullishOr(api.config.taxonomies?.[found]),
        (binding) => [found, binding] as const,
      ),
  );
  if (Option.isSome(taxonomy)) {
    const [found, binding] = taxonomy.value;
    return Option.match(id, {
      onNone: () =>
        Effect.asSome(Effect.flatMap(listTerms(api, found, binding, query), collectionEtag)),
      onSome: (rawId) =>
        api.ids.mode === "integer" && !/^\d+$/.test(rawId)
          ? Effect.fail(noRoute())
          : Effect.asSome(
              Effect.flatMap(
                getTerm(api, found, binding, decodeURIComponent(rawId), query),
                withEtag,
              ),
            ),
    });
  }
  if (Option.contains(base, "users") && servesUsers(api)) {
    return Option.match(id, {
      onNone: () => Effect.asSome(Effect.flatMap(listUsers(api, query), collectionEtag)),
      onSome: (rawId) =>
        api.authors.ids.mode === "integer" && !/^\d+$/.test(rawId)
          ? Effect.fail(noRoute())
          : Effect.asSome(Effect.flatMap(getUser(api, decodeURIComponent(rawId), query), withEtag)),
    });
  }
  return Effect.succeedNone;
};

export const route = Effect.fnUntraced(function* <R>(api: Context<R>, request: WordPressRequest) {
  if (request.method !== "GET" && request.method !== "HEAD") return yield* noRoute();
  if (!request.path.startsWith(api.prefix)) return yield* noRoute();
  const rest = request.path.slice(api.prefix.length).replace(/\/+$/, "");
  const query = readQuery(request.query);
  if (rest === "") {
    return respond(api, 200, yield* indexBody(api), [cacheControl(true, api.config.caching)]);
  }
  if (rest === "/wp/v2") {
    return respond(api, 200, { namespace: "wp/v2", routes: routesBody(api) }, [
      cacheControl(true, api.config.caching),
    ]);
  }
  const [, base, rawId] = /^\/wp\/v2\/([a-z]+)(?:\/([^/]+))?$/.exec(rest) ?? [];
  const routed = yield* routeOther(
    api,
    Option.fromNullishOr(base),
    Option.fromNullishOr(rawId),
    query,
    tagged(request),
    withCollectionEtag(api, request),
  );
  if (Option.isSome(routed)) return routed.value;
  const type = yield* Effect.fromOption(Option.flatMap(Option.fromNullishOr(base), typeOf)).pipe(
    Effect.mapError(noRoute),
  );
  const binding = yield* Effect.fromOption(api.bound(type)).pipe(Effect.mapError(noRoute));
  if (rawId === undefined) {
    return yield* Effect.flatMap(
      listItems(api, type, binding, query),
      withCollectionEtag(api, request),
    );
  }
  // An integer route matches digits only, as core's `(?P<id>[\d]+)` does.
  if (api.ids.mode === "integer" && !/^\d+$/.test(rawId)) return yield* noRoute();
  return yield* Effect.flatMap(
    getItem(api, type, binding, decodeURIComponent(rawId), query),
    tagged(request),
  );
});
