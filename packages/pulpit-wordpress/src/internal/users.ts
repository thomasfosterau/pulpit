/**
 * The `/users` handlers: the accounts owning an item the viewer can read.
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
import { MAX_PAGE_LIMIT } from "@thomasfosterau/pulpit/Filter";
import { readableOwners } from "@thomasfosterau/pulpit/Subtype";
import type { Author } from "../Api.ts";
import {
  ROUTES,
  invalidUser,
  internalError,
  editRefused,
  authorizationStatus,
  WpRestError,
  type Query,
} from "./wire.ts";
import { userParams, fieldsFilterOf } from "./params.ts";
import {
  internal,
  decodeOne,
  decodeLists,
  cacheControl,
  pagingHeaders,
  respond,
  type Context,
} from "./context.ts";
import { authorBody, userBody } from "./bodies.ts";

/**
 * The accounts owning a row the viewer may list, across every bound post
 * type (`readableOwners`, `SEC-AUTH-ENUM-001`), narrowed to `among`.
 */
const readableAuthors = Effect.fnUntraced(function* <R>(
  api: Context<R>,
  among: Option.Option<ReadonlyArray<string>>,
) {
  const leaves = Array.getSomes(
    ROUTES.map(([, type]) =>
      Option.map(api.bound(type), (binding) => ({ type, owners: binding.owners })),
    ),
  );
  const request = { limit: MAX_PAGE_LIMIT, offset: 0, total: false, includeDeleted: false };
  const page = yield* internal(
    readableOwners(
      leaves,
      Option.match(among, {
        onNone: () => request,
        onSome: (accounts) => ({ ...request, among: accounts }),
      }),
    ),
  );
  // The union of several leaves can pass one page; answering a short list would hide authors.
  if (page.more === true) return yield* internalError();

  return page.rows;
});

export const getUser = Effect.fnUntraced(function* <R>(
  api: Context<R>,
  rawId: string,
  query: Query,
) {
  const id = yield* decodeOne(api.authors.ids, rawId, invalidUser);
  const owners = yield* readableAuthors(api, Option.some([id]));
  if (!Array.contains(owners, id)) return yield* invalidUser();
  const profile = yield* Effect.fromOption(
    HashMap.get(yield* internal(api.authors.getMany([id])), id),
  ).pipe(Effect.mapError(invalidUser));
  const viewer = yield* api.config.viewer;
  if (Option.contains(query.scalar("context"), "edit")) {
    return yield* editRefused(viewer, "Sorry, you are not allowed to edit this user.");
  }
  const [wireId = 0] = yield* internal(api.authors.ids.encode([id]));

  const body = Option.contains(query.scalar("context"), "embed")
    ? authorBody(api, wireId, profile)
    : userBody(api, wireId, profile);
  return respond(api, 200, fieldsFilterOf(query)(body), [cacheControl(false, api.config.caching)]);
});

export const listUsers = Effect.fnUntraced(function* <R>(api: Context<R>, query: Query) {
  const params = yield* userParams(query, api.site.timezone);
  const viewer = yield* api.config.viewer;
  if (Option.contains(query.scalar("context"), "edit")) {
    return yield* editRefused(viewer, "Sorry, you are not allowed to list users.");
  }
  if (Option.isSome(params.forbiddenOrderby)) {
    return yield* new WpRestError({
      code: "rest_forbidden_orderby",
      message: "Sorry, you are not allowed to order users by this parameter.",
      status: authorizationStatus(Option.isSome(viewer)),
    });
  }
  const [include = [], exclude = []] = yield* decodeLists(api.authors.ids, [
    Option.getOrElse(params.include, () => []),
    params.exclude,
  ]);
  const owners = Array.filter(
    yield* readableAuthors(
      api,
      Option.map(params.include, () => include),
    ),
    (owner) => !Array.contains(exclude, owner),
  );
  const profiles = Array.isReadonlyArrayNonEmpty(owners)
    ? yield* internal(api.authors.getMany(owners))
    : HashMap.empty<string, Author>();
  const shown = Array.filter(
    Array.getSomes(
      owners.map((owner) =>
        Option.map(HashMap.get(profiles, owner), (profile) => [owner, profile] as const),
      ),
    ),
    ([, profile]) =>
      Option.match(params.slug, {
        onNone: () => true,
        onSome: (slugs) => Array.contains(slugs, profile.slug),
      }),
  );
  const encoded = Array.isReadonlyArrayNonEmpty(shown)
    ? yield* internal(api.authors.ids.encode(shown.map(([owner]) => owner)))
    : [];

  const users = Array.zip(shown, encoded).map(([[owner, profile], wireId]) => ({
    owner,
    profile,
    wireId,
  }));
  type User = (typeof users)[number];
  // An integer id sorts by value (zero-padded past any safe integer), a string id by code point.
  const byWireId = Order.mapInput(Order.String, (user: User) =>
    Predicate.isNumber(user.wireId) ? String(user.wireId).padStart(20, "0") : user.wireId,
  );
  const ascending = Match.value(params.orderby).pipe(
    Match.when("id", () => byWireId),
    Match.when("slug", () => Order.mapInput(Order.String, (user: User) => user.profile.slug)),
    Match.when("include", () =>
      Order.mapInput(Order.Number, (user: User) => include.indexOf(user.owner)),
    ),
    Match.orElse(() => Order.mapInput(Order.String, (user: User) => user.profile.name)),
  );
  const sorted = Array.sort(
    users,
    params.order === "desc" && params.orderby !== "include" ? Order.flip(ascending) : ascending,
  );
  const offset = Option.getOrElse(params.offset, () => (params.page - 1) * params.perPage);
  const rows = sorted.slice(offset, offset + params.perPage);
  return respond(
    api,
    200,
    rows.map(({ wireId, profile }) =>
      fieldsFilterOf(query)(
        params.context === "embed"
          ? authorBody(api, wireId, profile)
          : userBody(api, wireId, profile),
      ),
    ),
    [
      ...pagingHeaders(api, "/wp/v2/users", query, sorted.length, params.page, params.perPage),
      cacheControl(false, api.config.caching),
    ],
  );
});
