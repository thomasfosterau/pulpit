/**
 * The locale on the JSON:API wire (part 2): a localised leaf's
 * effect-jsonapi handlers read the request's `Accept-Language` (reads) and
 * `Content-Language` (writes) from the `HttpServerRequest` effect-jsonapi
 * serves, set the response's `Content-Language` / `Vary` themselves, and the
 * resource cache is keyed by locale under one per-id version.
 *
 * - `acceptLanguage`: RFC 9110 ranges in weight order, the unusable dropped.
 * - `localePreferences`: each tag then its prefixes, then the default.
 * - `get` through `getLocalised`: preference, prefix fallback, default
 *   fallback, a node in none of them `NodeNotFound` (`SEC-AUTH-ENUM-001`),
 *   and the locale served reported on the response.
 * - Writes: the translated columns land in the `Content-Language` locale (the
 *   default without one), the rest stay shared.
 * - The cache: a localised leaf's write evicts every locale's entry; the
 *   fake keeps one compare-on-set version per id across its locales.
 *
 * @module tests/locale-wire
 */

import { FlatQuery, Group, Resource } from "@thomasfosterau/effect-jsonapi";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Headers as HttpHeaders, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeResourceCache } from "../src/Cache.ts";
import { always } from "../src/Filter.ts";
import { ownedAccess } from "../src/Access.ts";
import { acceptLanguage, defineLocaleLevel, localePreferences } from "../src/Localisation.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import {
  subtypeHandlers,
  subtypeResourceHandlers,
  type LocaleWire,
} from "../src/SubtypeHandlers.ts";
import type { Viewer } from "../src/Viewer.ts";
import {
  makeInMemoryVersionChain,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryResourceCache,
  makeInMemoryVersionedKv,
} from "../src/testing.ts";
import { gardeneriaPolicy, member } from "./fixtures.ts";

const tagOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

describe("acceptLanguage", () => {
  it.each([
    { header: "fr-CH, fr;q=0.9, en;q=0.8, *;q=0.5", tags: ["fr-CH", "fr", "en"] },
    { header: "en;q=0.2, de", tags: ["de", "en"] },
    { header: "en;q=0.5, fr;q=0.5", tags: ["en", "fr"] },
    { header: "en;q=0, de;Q=1.000", tags: ["de"] },
    { header: "en;q=2, de;q=0.1234, fr;q=abc, it;q=0.75", tags: ["it"] },
    { header: " , ;q=1, *", tags: [] },
    { header: "", tags: [] },
    { header: undefined, tags: [] },
  ])("$header → $tags", ({ header, tags }) => {
    expect(acceptLanguage(header)).toEqual(tags);
  });
});

describe("localePreferences", () => {
  it.each([
    { requested: ["fr-CH", "de"], tags: ["fr-CH", "fr", "de", "en"] },
    { requested: ["zh-Hant-TW"], tags: ["zh-Hant-TW", "zh-Hant", "en"] },
    { requested: ["zh-TW"], tags: ["zh-TW", "zh-Hant", "en"] },
    { requested: ["en-GB", "en"], tags: ["en-GB", "en-001", "en"] },
    { requested: ["es-mx", "pt_br"], tags: ["es-MX", "es-419", "es", "en"] },
    { requested: ["", "de", "x"], tags: ["de", "en"] },
    // An extension says how to format: its tag is kept, then the base tag's chain.
    { requested: ["fr-CA-u-ca-buddhist"], tags: ["fr-CA-u-ca-buddhist", "fr-CA", "fr", "en"] },
    { requested: ["en-t-m0-true"], tags: ["en-t-m0-true", "en"] },
    { requested: [], tags: ["en"] },
  ])("$requested → $tags", ({ requested, tags }) => {
    expect(localePreferences(requested, "en")).toEqual(tags);
  });

  it("canonicalises the default, and drops a malformed one", () => {
    expect(localePreferences(["fr"], "en-au")).toEqual(["fr", "en-AU"]);
    expect(localePreferences(["fr"], "")).toEqual(["fr"]);
  });
});

// ── The handlers ──────────────────────────────────────────────────────

const Page = Resource.make("pages", {
  attributes: { title: Schema.NullOr(Schema.String), colour: Schema.String },
});
const CreatePage = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  colour: Schema.String,
});
const UpdatePage = Schema.Struct({
  id: Schema.String,
  title: Schema.optionalKey(Schema.String),
  colour: Schema.optionalKey(Schema.String),
});
const { listQuery } = Group.flat({
  resource: Page,
  list: FlatQuery.listInput({ maxLimit: 100 }),
  create: CreatePage,
  update: UpdatePage,
  hiddenWrites: true,
});

interface PageResource {
  readonly type: "pages";
  readonly id: string;
  readonly attributes: { readonly title: unknown; readonly colour: unknown };
}

const level = defineLocaleLevel({ columns: ["title"] });

/** A request's headers, by lower-case name. */
type Headers = Record.ReadonlyRecord<string, string>;
const accepting = (header: string): Headers => ({ "accept-language": header });

/** The request state effect-http's server roots provide alongside the request. */
interface RequestState {
  preResponseHandler?: (
    request: HttpServerRequest.HttpServerRequest,
    response: HttpServerResponse.HttpServerResponse,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
}

/**
 * A test-local request state, keyed as effect-http's own: it captures the
 * pre-response handlers the handlers register, so a test can run them
 * against an empty response and read the headers they set.
 */
const CurrentRequestState = Context.Service<RequestState, RequestState>()(
  "effect/http/HttpEffect/CurrentRequestState",
);

/** A localised `pages` leaf behind effect-jsonapi's handlers, with the request's headers in hand. */
const localisedPages = () => {
  const chain = makeInMemoryVersionChain("pages");
  const leaves = makeInMemoryLeafStore(chain, {
    columns: ["title", "colour", "visibility"],
    localised: true,
  });
  const viewer: Viewer = Option.some(member);
  const ops = defineSubtype({
    type: "pages",
    access: ownedAccess(),
    chain,
    leaves,
    viewer: Effect.succeed(viewer),
    policy: gardeneriaPolicy,
    followers: makeInMemoryFollowers([]),
    toResource: (row: LeafRow): PageResource => ({
      type: "pages",
      id: row.id,
      attributes: { title: row["title"] ?? null, colour: row["colour"] ?? null },
    }),
    locales: level,
  });
  const cache = makeInMemoryResourceCache<PageResource>(() => true);
  const record = subtypeHandlers(ops, {
    inTransaction: Effect.succeed(false),
    transact: (effect) => effect,
    cache: Option.some(cache),
    localised: true,
  });
  const served: Array<string> = [];
  const wire: LocaleWire = { level, defaultLocale: "en" };
  const handlers = subtypeResourceHandlers(
    record,
    {
      type: "pages",
      segment: "pages",
      listQuery,
      linkBase: Effect.succeed("https://example.test"),
      listRequest: (query) => ({
        limit: query.limit,
        offset: query.offset,
        includeDeleted: false,
        where: always,
      }),
      createInput: (payload: typeof CreatePage.Type) => ({
        id: Option.none(),
        state: { ...payload, visibility: "public" },
      }),
      updateInput: ({ id, ...patch }: typeof UpdatePage.Type) => ({ id, patch }),
    },
    wire,
  );
  /**
   * Run `effect` as a request carrying these headers, then run any
   * pre-response handler it registered against an empty response and record
   * the locale it served (`Content-Language`), or `"*"` for `Vary` alone.
   */
  const request = <A, E>(
    carrying: Headers,
    effect: Effect.Effect<A, E, HttpServerRequest.HttpServerRequest>,
  ): Effect.Effect<A, E> => {
    const serverRequest = HttpServerRequest.fromWeb(
      new Request("https://example.test/pages", { headers: carrying }),
    );
    const state: RequestState = {};
    return effect.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, serverRequest),
      Effect.provideService(CurrentRequestState, state),
      Effect.tap(() =>
        state.preResponseHandler === undefined
          ? Effect.void
          : Effect.map(
              state.preResponseHandler(serverRequest, HttpServerResponse.empty()),
              (response) => {
                served.push(
                  Option.getOrElse(
                    HttpHeaders.get(response.headers, "content-language"),
                    () => "*",
                  ),
                );
              },
            ),
      ),
    );
  };
  const seed = ops.create({
    id: Option.none(),
    state: { colour: "red", visibility: "public" },
    locales: { en: { title: "Hello" }, fr: { title: "Bonjour" } },
  });
  return { ops, cache, handlers, request, served, seed };
};

describe("a localised leaf's get, through Accept-Language", () => {
  it.effect.each([
    { accept: "fr", headers: accepting("fr"), locale: "fr", title: "Bonjour" },
    {
      accept: "fr-CH, en;q=0.5",
      headers: accepting("fr-CH, en;q=0.5"),
      locale: "fr",
      title: "Bonjour",
    },
    {
      accept: "de, en;q=0.1, fr;q=0.2",
      headers: accepting("de, en;q=0.1, fr;q=0.2"),
      locale: "fr",
      title: "Bonjour",
    },
    { accept: "de", headers: accepting("de"), locale: "en", title: "Hello" },
    { accept: "(none)", headers: {}, locale: "en", title: "Hello" },
  ])("Accept-Language $accept → $locale", ({ headers, locale, title }) =>
    Effect.gen(function* () {
      const { handlers, request, served, seed } = localisedPages();
      const document = yield* Effect.flatMap(seed, ({ id }) =>
        request(headers, handlers.get({ params: { id } })),
      );
      expect(document.data.attributes).toEqual({ title, colour: "red" });
      expect(served).toEqual([locale]);
    }),
  );

  it.effect("answers a regional reader from the nearest CLDR ancestor the node carries", () =>
    Effect.gen(function* () {
      const { ops, handlers, request, served } = localisedPages();
      const { id } = yield* ops.create({
        id: Option.none(),
        state: { colour: "red", visibility: "public" },
        locales: {
          en: { title: "Color" },
          "en-001": { title: "Colour" },
          "es-419": { title: "Hola" },
          es: { title: "Buenas" },
        },
      });
      yield* Effect.forEach(
        ["en-AU", "en-us", "es-MX", "es-ES"],
        (tag) => request(accepting(tag), handlers.get({ params: { id } })),
        { concurrency: 1 },
      );
      expect(served).toEqual(["en-001", "en", "es-419", "es"]);
    }),
  );

  it.effect(
    "answers a node in none of the preferences, the default included, as NodeNotFound",
    () =>
      Effect.gen(function* () {
        const { ops, handlers, request, served } = localisedPages();
        const outcome = yield* tagOf(
          Effect.flatMap(
            ops.create({
              id: Option.none(),
              state: { colour: "red", visibility: "public" },
              locales: { fr: { title: "Bonjour" } },
            }),
            ({ id }) => request(accepting("de"), handlers.get({ params: { id } })),
          ),
        );
        expect(outcome).toBe("NodeNotFound");
        expect(served).toEqual([]);
      }),
  );
});

describe("a localised leaf's list, through Accept-Language", () => {
  it.effect(
    "serves one item per node in its preferred locale and reports a shared one as Content-Language",
    () =>
      Effect.gen(function* () {
        const { handlers, request, served, seed } = localisedPages();
        const document = yield* Effect.andThen(
          seed,
          request(accepting("fr"), handlers.list({ query: { offset: 0, limit: 10 } })),
        );
        expect(Array.map(document.data, (item) => item.attributes)).toEqual([
          { title: "Bonjour", colour: "red" },
        ]);
        expect(served).toEqual(["fr"]);
      }),
  );

  it.effect(
    "reports Vary alone when the items fell back to different locales, or there are none",
    () =>
      Effect.gen(function* () {
        const { ops, handlers, request, served, seed } = localisedPages();
        const [mixed, empty] = yield* Effect.gen(function* () {
          yield* seed;
          yield* ops.create({
            id: Option.none(),
            state: { colour: "blue", visibility: "public" },
            locales: { de: { title: "Hallo" } },
          });

          const query = { query: { offset: 0, limit: 10 } };
          return [
            yield* request(accepting("de, fr;q=0.5"), handlers.list(query)),
            yield* request(accepting("it"), handlers.list({ query: { offset: 5, limit: 10 } })),
          ] as const;
        });
        expect(
          Array.sort(
            Array.map(mixed.data, (item) => String(item.attributes.title)),
            Order.String,
          ),
        ).toEqual(["Bonjour", "Hallo"]);
        expect(empty.data).toEqual([]);
        expect(served).toEqual(["*", "*"]);
      }),
  );
});

describe("a localised leaf's writes, through Content-Language", () => {
  it.effect("lands the translated columns in the Content-Language locale and answers in it", () =>
    Effect.gen(function* () {
      const { ops, handlers, request, served } = localisedPages();
      const [created, german, english] = yield* Effect.gen(function* () {
        const response = yield* request(
          { "content-language": "de", "accept-language": "fr" },
          handlers.create({ payload: { title: "Hallo", colour: "red" } }),
        );

        return [
          response,
          yield* ops.getLocalised(response.data.id, ["de"]),
          yield* Effect.flip(ops.getLocalised(response.data.id, ["en"])),
        ] as const;
      });
      expect(created.data).toHaveProperty("attributes", { title: "Hallo", colour: "red" });
      expect(served).toEqual(["de"]);
      expect(german.resource.attributes).toEqual({ title: "Hallo", colour: "red" });
      expect(english._tag).toBe("NodeNotFound");
    }),
  );

  it.effect(
    "patches one locale, carries the others forward, and keeps a shared-only patch shared",
    () =>
      Effect.gen(function* () {
        const { ops, handlers, request, seed } = localisedPages();
        const [french, english] = yield* Effect.gen(function* () {
          const { id } = yield* seed;
          yield* request(
            { "content-language": "fr" },
            handlers.update({ params: { id }, payload: { id, title: "Salut" } }),
          );
          yield* request({}, handlers.update({ params: { id }, payload: { id, colour: "blue" } }));

          return [
            yield* ops.getLocalised(id, ["fr"]),
            yield* ops.getLocalised(id, ["en"]),
          ] as const;
        });
        expect(french.resource.attributes).toEqual({ title: "Salut", colour: "blue" });
        expect(english.resource.attributes).toEqual({ title: "Hello", colour: "blue" });
      }),
  );

  it.effect(
    "lands a write without Content-Language in the default locale, first tag of a list otherwise",
    () =>
      Effect.gen(function* () {
        const { ops, handlers, request } = localisedPages();
        const [plain, listed, respelt] = yield* Effect.gen(function* () {
          const plainWrite = yield* request(
            {},
            handlers.create({ payload: { title: "Hi", colour: "red" } }),
          );
          const listedWrite = yield* request(
            { "content-language": " it , de" },
            handlers.create({ payload: { title: "Ciao", colour: "red" } }),
          );
          const respeltWrite = yield* request(
            { "content-language": "pt-br" },
            handlers.create({ payload: { title: "Oi", colour: "red" } }),
          );

          return [
            yield* ops.getLocalised(plainWrite.data.id, ["en"]),
            yield* ops.getLocalised(listedWrite.data.id, ["it"]),
            yield* ops.getLocalised(respeltWrite.data.id, ["pt-BR"]),
          ] as const;
        });
        expect(plain.locale).toBe("en");
        expect(listed.locale).toBe("it");
        expect(respelt.locale).toBe("pt-BR");
      }),
  );
});
const localeTags = (...locales: ReadonlyArray<string>) => Array.map(locales, Option.some);

describe("a localised leaf's cache, keyed by locale", () => {
  it.effect("evicts every locale's entry on a write, raising the id's version", () =>
    Effect.gen(function* () {
      const { cache, handlers, request, seed } = localisedPages();
      const [before, after] = yield* Effect.gen(function* () {
        const { id, version } = yield* seed;
        const page = (title: string): PageResource => ({
          type: "pages",
          id,
          attributes: { title, colour: "red" },
        });
        yield* cache.set(id, page("Hello"), version, "en");
        yield* cache.set(id, page("Bonjour"), version, "fr");
        const cached = [cache.get(id, "en"), cache.get(id, "fr")];
        const written = yield* request(
          { "content-language": "fr" },
          handlers.update({ params: { id }, payload: { id, title: "Salut" } }),
        );

        return [cached, { id, written }] as const;
      });
      expect(Array.map(before, Option.isSome)).toEqual([true, true]);
      expect(cache.get(after.id, "en")).toEqual(Option.none());
      expect(cache.get(after.id, "fr")).toEqual(Option.none());
      expect(cache.versionOf(after.id)).toEqual(Option.some(1n));
    }),
  );

  /** The two caches the locale rules are checked on: the fake and `./Cache`'s reference cache. */
  const caches = [
    {
      label: "the in-memory fake",
      make: () => {
        const cache = makeInMemoryResourceCache<string>((resource) => resource !== "secret");
        return {
          set: cache.set,
          delete: cache.delete,
          get: (id: string, locale?: string) => Effect.succeed(cache.get(id, locale)),
        };
      },
    },
    {
      label: "./cache's makeResourceCache",
      make: () =>
        makeResourceCache({
          kv: makeInMemoryVersionedKv(),
          schema: Schema.String,
          serveable: (resource) => resource !== "secret",
          prefix: "pages:v1:",
          ttlSeconds: 60,
        }),
    },
  ] as const;

  it.effect.each(caches)(
    "keeps one compare-on-set version per id across its locales — $label",
    ({ make }) =>
      Effect.gen(function* () {
        const cache = make();
        /** Each locale's read, `Option.none()` for the id's unlocalised entry. */
        const read = (locales: ReadonlyArray<Option.Option<string>>) =>
          Effect.forEach(locales, (locale) => cache.get("p", Option.getOrUndefined(locale)), {
            concurrency: 1,
          });
        yield* Effect.gen(function* () {
          yield* cache.set("p", "hello", 1n, "en");
          yield* cache.set("p", "bonjour", 1n, "fr");
          yield* cache.set("p", "secret", 1n, "de");
        });
        expect(yield* read(localeTags("en", "fr", "de"))).toEqual([
          Option.some("hello"),
          Option.some("bonjour"),
          Option.none(),
        ]);
        yield* Effect.gen(function* () {
          yield* cache.set("p", "hi", 2n, "en");
          // A fill that read version 1 is behind the id's version now, in any locale.
          yield* cache.set("p", "bonjour", 1n, "fr");
        });
        expect(yield* read([...localeTags("en", "fr"), Option.none()])).toEqual([
          Option.some("hi"),
          Option.none(),
          Option.none(),
        ]);
        yield* cache.delete("p", 3n);
        expect(yield* read(localeTags("en", "fr"))).toEqual([Option.none(), Option.none()]);
        // A write at the evicted id's next version caches again, in its own locale only.
        yield* cache.set("p", "salut", 4n, "fr");
        expect(yield* read(localeTags("fr", "en"))).toEqual([Option.some("salut"), Option.none()]);
      }),
  );
});
