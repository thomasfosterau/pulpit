/**
 * **A leaf's operations as request handlers**: the record that owns the
 * write's transaction boundary, the writer's re-read, the after hooks and the
 * resource cache's write-through ({@link subtypeHandlers}), and that record as
 * effect-jsonapi's `ResourceHandlers` ({@link subtypeResourceHandlers}), with
 * the request's locale negotiated from the request effect-jsonapi serves
 * ({@link LocaleWire}).
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#subtypehandlers.
 *
 * @copyright Thomas Foster
 * @module pulpit/subtype-handlers
 * @since 0.5.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Headers, HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as String from "effect/String";
import { ResourceHandlers, type Assemble, type Handlers } from "@thomasfosterau/effect-jsonapi";
import type { CacheEvictionFailed, ResourceCacheSeam } from "./Cache.ts";
import type { AfterWriteEvent, AfterWriteHook, WriteRejected } from "./Hooks.ts";
import { acceptLanguage, localePreferences, type LocaleLevel } from "./Localisation.ts";
import type {
  CreateRequest,
  InvalidListOrder,
  ListRequest,
  PublicationOps,
  PublicationWrite,
  RestoreRequest,
  SubtypeOps,
  UpdateRequest,
} from "./Subtype.ts";
import type {
  ChainWrite,
  NodeAlreadyExists,
  NodeNotFound,
  Precondition,
  StaleVersion,
  VersionConflict,
  VersionNotFound,
  WriteAction,
} from "./VersionChain.ts";
import type { Forbidden, Unauthorized } from "./Viewer.ts";
import { canonicalTag } from "./internal/locale-tags.ts";
import { handleAfterFailure, runAfter } from "./internal/run-hooks.ts";

/** The write gates' two refusals. */
type Gate = Unauthorized | Forbidden;

/**
 * The resource cache's write-through as an {@link AfterWriteHook}: an event
 * with a resource sets it, and one without (a `delete`, or a row that no
 * longer reads) evicts it (`CACHE-AUTH-005`). {@link subtypeHandlers} runs it
 * first, before the leaf's own after hooks, whenever its config has a cache,
 * and gives it the anonymous reader's resource. A caller running it alone
 * must do the same: the event an after hook is shown holds the writer's. Its failures reach
 * the hooks' `afterFailure` policy; a cache-fronted leaf should choose
 * `"defect"` so the client or job retries a failed eviction.
 *
 * @since 0.1.0
 */
export const cacheWriteThrough = <Resource, R>(
  cache: ResourceCacheSeam<Resource, R>,
): AfterWriteHook<Resource, CacheEvictionFailed, R> => ({
  name: "cache",
  run: ({ write, resource }) =>
    Option.match(resource, {
      onNone: () => cache.delete(write.id, write.version),
      onSome: (value) => cache.set(write.id, value, write.version),
    }),
});

/**
 * What a handler-record write answers: the committed `{ id, version }`, and
 * the resource as its writer re-read it after the commit. `resource` is
 * none when the write hid the row from its own writer (the re-read failed
 * `NodeNotFound`): the write still committed, so it answers the write
 * rather than a 404 that would invite a duplicating retry.
 *
 * @since 0.1.0
 */
export interface CommittedWrite<Resource> extends ChainWrite {
  /** The resource as the writer now reads it; none when the write hid it from them. */
  readonly resource: Option.Option<Resource>;
}

/**
 * The handler record a leaf contributes to a JSON:API server's resource
 * handlers — one entry per endpoint, the writes answering the committed
 * write and the resource the document assembler wraps
 * ({@link CommittedWrite}) — plus the version-restore command, which has no
 * JSON:API endpoint and is run SSR-direct.
 *
 * {@link subtypeResourceHandlers} turns the record into effect-jsonapi's
 * `ResourceHandlers.make` CRUD handlers.
 *
 * Every write re-reads the row after the chain write and hands it to the
 * leaf's after hooks (`LifecycleHooks`), the cache write-through
 * first; that write-through is why these exist rather than each route
 * calling the operation directly: the cache serves
 * anonymous reads, and a write that skipped it would leave them on the
 * superseded content until the TTL expired. So what it holds is the resource
 * as an anonymous reader gets it, never the writer's re-read, and a row the
 * public can't read is evicted. The re-read runs as the writer,
 * so a write that hides the row from its own writer fails it
 * (`NodeNotFound`) after the write committed; the handler then evicts the
 * entry, as it does for any re-read failure, so the cache never keeps the
 * superseded resource (`CACHE-AUTH-005`). A hidden write
 * answers its {@link CommittedWrite} with no resource, not the
 * `NodeNotFound`: the write committed. Any other re-read failure (a store
 * error, a defect, an interrupt) fails the write with its own cause. The
 * chain write runs inside `transact` (the handler seam's boundary);
 * the re-read stays outside it. An interrupt can't separate a
 * committed write from its write-through or eviction: a failure of the
 * boundary after the operation itself succeeded (an interrupt included)
 * evicts too, since the write may have committed, while a write the gate
 * or the precondition refuses never touches the cache, even when a
 * `transact` that retries internally rolled back an earlier attempt that
 * wrote: only the last attempt counts. That holds for `delete`'s eviction
 * as well.
 *
 * `restore` is the operations' `restore` with the same write-through.
 * `update`, `restore`, `delete` and `restoreVersion` take the operations' optional
 * expected version ({@link Precondition}); the HTTP layer maps a request's
 * `If-Match` onto it and a `StaleVersion` failure onto the 412.
 *
 * @since 0.1.0
 */
export interface SubtypeHandlers<Resource, E, R> {
  readonly list: SubtypeOps<Resource, E, R>["list"];
  readonly get: SubtypeOps<Resource, E, R>["get"];
  /**
   * The operations' locale fallback read, unchanged: what
   * {@link subtypeResourceHandlers} serves `get` through on a localised
   * leaf.
   *
   * @since 0.2.0
   */
  readonly getLocalised: SubtypeOps<Resource, E, R>["getLocalised"];
  /**
   * The operations' per-node locale fallback list, unchanged: what
   * {@link subtypeResourceHandlers} serves `list` through on a localised
   * leaf.
   *
   * @since 0.2.0
   */
  readonly listLocalised: SubtypeOps<Resource, E, R>["listLocalised"];
  readonly create: (
    input: CreateRequest,
  ) => Effect.Effect<
    CommittedWrite<Resource>,
    Gate | WriteRejected | NodeAlreadyExists | NodeNotFound | VersionConflict | E,
    R
  >;
  readonly update: (
    input: RestoreRequest,
  ) => Effect.Effect<
    CommittedWrite<Resource>,
    Gate | WriteRejected | NodeNotFound | StaleVersion | VersionConflict | E,
    R
  >;
  readonly restore: (
    input: RestoreRequest,
  ) => Effect.Effect<
    CommittedWrite<Resource>,
    Gate | WriteRejected | NodeNotFound | StaleVersion | VersionConflict | E,
    R
  >;
  readonly delete: (
    id: string,
    precondition?: Precondition,
  ) => Effect.Effect<
    void,
    Gate | WriteRejected | NodeNotFound | StaleVersion | VersionConflict | E,
    R
  >;
  readonly restoreVersion: (
    input: { readonly id: string; readonly version: bigint } & Precondition,
  ) => Effect.Effect<
    CommittedWrite<Resource>,
    Gate | WriteRejected | NodeNotFound | VersionNotFound | StaleVersion | VersionConflict | E,
    R
  >;
  /**
   * On a publish-gated leaf, its publication operations, each run in
   * `transact` and followed by the after hooks (`publish` / `unpublish`,
   * or `restoreVersion` for `discardDraft`) and the cache refresh. Their
   * cache stamps are the node's head, so two of them on one node compare
   * equal: the application runs them one at a time per node, the whole
   * call under one lock (docs/seams.md → the live pointer).
   */
  readonly publication: Option.Option<PublicationOps<E, R>>;
}

/**
 * What {@link subtypeHandlers} needs besides the operations.
 *
 * @since 0.1.0
 */
export interface SubtypeHandlersConfig<Resource, R> {
  /** The write boundary — always-open: a nested call is a SAVEPOINT. */
  readonly transact: <A, E2>(effect: Effect.Effect<A, E2, R>) => Effect.Effect<A, E2, R>;
  /**
   * Whether the caller is already inside a transaction, read once a write's
   * `transact` has returned. When it is, that `transact` was a SAVEPOINT and
   * nothing has committed yet, so the write refuses its cache write-through
   * and evicts instead: a resource that may still roll back is never
   * cached (`CACHE-AUTH-005`). Over `effect/sql`, it is whether
   * the fiber's context holds the client's `TransactionConnection`.
   */
  readonly inTransaction: Effect.Effect<boolean, never, R>;
  /** The leaf's cache, when it has one. */
  readonly cache: Option.Option<ResourceCacheSeam<Resource, R>>;
  /**
   * Whether the leaf is localised (it declares a locale level).
   * When it is, every write evicts the node's cache entries, every locale's,
   * at its version instead of writing a resource through: the writer's
   * re-read is the node's shared row, which is no locale's representation,
   * and the cache's entries are keyed by locale (see
   * {@link ResourceCacheSeam}). Absent or `false`, a write writes through.
   *
   * @since 0.2.0
   */
  readonly localised?: boolean;
}

/**
 * Wrap a leaf's operations as its handler record. An owned leaf may still
 * be cached — `CACHE-AUTH-005` is enforced by the cache's serveability
 * policy (`./Publication`'s `isPubliclyServeable` with `owned: true`), which
 * only ever holds its public rows, and by the handlers' own eviction when a
 * committed write can't be re-read or written through (see
 * {@link SubtypeHandlers}). Each write fails with its operation's error, or
 * with the re-read's unless that is `NodeNotFound` (a write hidden from its
 * writer, answered as a {@link CommittedWrite} with no resource).
 *
 * @since 0.1.0
 */
export const subtypeHandlers = <Resource, E, R>(
  ops: SubtypeOps<Resource, E, R>,
  config: SubtypeHandlersConfig<Resource, R>,
): SubtypeHandlers<Resource, E, R> => {
  const evict = ({ id, version }: ChainWrite) =>
    Option.match(config.cache, {
      onNone: () => Effect.void,
      onSome: (cache) =>
        Effect.flatMap(ops.hooks, (hooks) =>
          cache
            .delete(id, version)
            .pipe(
              Effect.catchCause((cause) =>
                handleAfterFailure(
                  Option.fromUndefinedOr(hooks.afterFailure),
                  `${ops.type}.after.cache`,
                  cause,
                ),
              ),
            ),
        ),
    });

  // A write runs under `uninterruptibleMask`: the chain write (inside
  // `transact`) and the re-read stay interruptible through `restore`, but
  // the step between them, and the cache step after, cannot be skipped by
  // an interrupt, so a committed write always reaches its write-through or
  // eviction (`CACHE-AUTH-005`). Once the operation itself has succeeded
  // (its gate passed and the chain write ran), any later failure of the
  // boundary, an interrupt included, evicts: the write may have committed.
  // A request the gate refused never evicts, so a forbidden request can't
  // bust the cache. The flag is cleared at the start of each attempt, so a
  // `transact` that retries internally, rolling back an attempt that wrote,
  // evicts only when its last attempt wrote.
  const committed = <A extends ChainWrite, E2>(
    restore: <AX, EX, RX>(effect: Effect.Effect<AX, EX, RX>) => Effect.Effect<AX, EX, RX>,
    operation: Effect.Effect<A, E2, R>,
  ) =>
    Effect.flatMap(Ref.make(Option.none<ChainWrite>()), (wrote) =>
      restore(
        config.transact(
          Effect.andThen(
            Ref.set(wrote, Option.none()),
            Effect.tap(operation, ({ id, version }) =>
              Ref.set(wrote, Option.some({ id, version })),
            ),
          ),
        ),
      ).pipe(
        Effect.onError(() =>
          Effect.flatMap(
            Ref.get(wrote),
            Option.match({ onNone: () => Effect.void, onSome: evict }),
          ),
        ),
      ),
    );

  /**
   * The cache write-through. The writer's re-read is shaped for the writer
   * and, on a publish-gated leaf, is the head, so it never reaches a public
   * cache: the cache is given the resource as an anonymous reader gets it,
   * or evicts (`CACHE-AUTH-005`). A row its own writer can't re-read evicts
   * without another read.
   */
  const cacheHook = (
    cache: ResourceCacheSeam<Resource, R>,
  ): AfterWriteHook<Resource, CacheEvictionFailed, R> => ({
    name: "cache",
    run: (event) =>
      Option.isNone(event.resource)
        ? cache.delete(event.write.id, event.write.version)
        : ops.publicResource(event.write.id).pipe(
            Effect.flatMap((resource) => cacheWriteThrough(cache).run({ ...event, resource })),
            Effect.catchCause(() => cache.delete(event.write.id, event.write.version)),
          ),
  });

  /**
   * The cache step inside an outer transaction: the write hasn't committed,
   * so evict at its version and cache nothing. A localised
   * leaf's every write takes it too: its entries are per locale, and the
   * writer's re-read is no locale's.
   */
  const evictHook = (
    cache: ResourceCacheSeam<Resource, R>,
  ): AfterWriteHook<Resource, CacheEvictionFailed, R> => ({
    name: "cache",
    run: ({ write }) => cache.delete(write.id, write.version),
  });

  /**
   * The after hooks for one write whose `transact` has returned: the cache
   * step first (when the leaf has a cache; a write-through, or an eviction
   * inside an outer transaction), then the leaf's own, in order.
   */
  const after = (event: AfterWriteEvent<Resource>) =>
    Effect.flatMap(Effect.zip(ops.hooks, config.inTransaction), ([hooks, nested]) =>
      runAfter<Resource, E | CacheEvictionFailed, R>(
        {
          ...hooks,
          after: [
            ...Option.toArray(
              Option.map(config.cache, nested || config.localised === true ? evictHook : cacheHook),
            ),
            ...hooks.after,
          ],
        },
        event,
      ),
    );

  /**
   * A publication fact, recorded in `transact`, then the after hooks with
   * the resource as the writer now reads it.
   */
  const published = <E2>(
    action: "publish" | "unpublish",
    operation: Effect.Effect<PublicationWrite, E2, R>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.tap(restore(config.transact(operation)), ({ fact, head }) =>
        Effect.flatMap(Effect.option(restore(ops.get(fact.id))), (resource) =>
          after({
            type: ops.type,
            action,
            write: { id: fact.id, version: head },
            resource,
            publication: Option.some(fact),
          }),
        ),
      ),
    );

  // The re-read runs as the writer, after the write committed, and its
  // outcome is the after hooks' `resource`. When it fails (the write hid
  // the row from its own writer: a corpus writer below the view-private
  // rung making a reference row `private`; a store error; an interrupt),
  // the resource is none and the cache hook evicts: the cache must never go
  // on serving the superseded resource, whatever the writer may read now
  // (`CACHE-AUTH-005`). A `NodeNotFound` re-read is a write
  // hidden from its writer: it answers the committed write with no resource,
  // not a 404 for a write that committed. Any other failure fails the
  // handler with the re-read's own cause.
  const write = <E2>(
    action: WriteAction,
    operation: Effect.Effect<ChainWrite, E2, R>,
  ): Effect.Effect<CommittedWrite<Resource>, E2 | E, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(committed(restore, operation), (written) =>
        Effect.flatMap(Effect.exit(restore(ops.get(written.id))), (reread) =>
          Effect.andThen(
            after({
              type: ops.type,
              action,
              write: { id: written.id, version: written.version },
              resource: Exit.isSuccess(reread) ? Option.some(reread.value) : Option.none(),
              publication: Option.none(),
            }),
            reread.pipe(
              Effect.asSome,
              Effect.catchTag("NodeNotFound", () => Effect.succeedNone),
              Effect.map((resource): CommittedWrite<Resource> => ({
                id: written.id,
                version: written.version,
                resource,
              })),
            ),
          ),
        ),
      ),
    );

  return {
    list: ops.list,
    get: ops.get,
    getLocalised: ops.getLocalised,
    listLocalised: ops.listLocalised,
    create: (input) => write("create", ops.create(input)),
    update: (input) => write("update", ops.update(input)),
    restore: (input) => write("restore", ops.restore(input)),
    // An already tombstoned node wrote nothing, so it emits nothing; its
    // cache entry is still evicted, as every delete's is.
    delete: (id, precondition) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(committed(restore, ops.delete(id, precondition)), (written) =>
          written.alreadyDeleted
            ? evict(written)
            : after({
                type: ops.type,
                action: "delete",
                write: { id: written.id, version: written.version },
                resource: Option.none(),
                publication: Option.none(),
              }),
        ),
      ),
    restoreVersion: ({ id, version, ...precondition }) =>
      write("restoreVersion", ops.restoreVersion(id, version, precondition)),
    publication: Option.map(ops.publication, (publication): PublicationOps<E, R> => ({
      publish: (id, options) => published("publish", publication.publish(id, options)),
      unpublish: (id) => published("unpublish", publication.unpublish(id)),
      discardDraft: (id, precondition) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.tap(committed(restore, publication.discardDraft(id, precondition)), (written) =>
            Effect.flatMap(Effect.option(restore(ops.get(written.id))), (resource) =>
              after({
                type: ops.type,
                action: "restoreVersion",
                write: written,
                resource,
                publication: Option.none(),
              }),
            ),
          ),
        ),
      facts: publication.facts,
      scheduled: publication.scheduled,
    })),
  };
};

/**
 * How a localised leaf's JSON:API handlers negotiate the request's locale
 * (the locale travels in `Accept-Language` / `Content-Language`, never a
 * query parameter). effect-jsonapi serves its handlers inside the request, so
 * they read those headers from the `HttpServerRequest` its `HttpApiBuilder`
 * provides and set the response's `Content-Language` and `Vary` themselves
 * (`HttpEffect.appendPreResponseHandler`); see docs/read-model.md →
 * `./Localisation`, "On the wire".
 *
 * @since 0.2.0
 */
export interface LocaleWire {
  /** The leaf's locale level: which payload columns are translated. */
  readonly level: LocaleLevel;
  /** The locale a read falls back to last, and a write lands in without a `Content-Language`. */
  readonly defaultLocale: string;
}

/** The request's header, by name; the lookup lowercases it. */
const requestHeader = (
  name: string,
): Effect.Effect<Option.Option<string>, never, HttpServerRequest.HttpServerRequest> =>
  Effect.map(HttpServerRequest.HttpServerRequest, (request) => Headers.get(request.headers, name));

/** `existing` with `Accept-Language` added, unless it names it already or is `*`. */
const varyLanguage = (existing: Option.Option<string>): string =>
  Option.match(
    Option.filter(existing, (value) => value.trim() !== ""),
    {
      onNone: () => "Accept-Language",
      onSome: (value) =>
        Array.some(value.split(","), (field) =>
          Array.contains(["*", "accept-language"], String.trim(field).toLowerCase()),
        )
          ? value
          : `${value}, Accept-Language`,
    },
  );

/**
 * Reports the locale a response carries: `Content-Language: <locale>` and
 * `Vary: Accept-Language`, merged with any `Vary` already set.
 */
const served = (locale: string): Effect.Effect<void, never, HttpServerRequest.HttpServerRequest> =>
  HttpEffect.appendPreResponseHandler((_, response) =>
    Effect.succeed(
      HttpServerResponse.setHeaders(response, {
        "content-language": locale,
        vary: varyLanguage(Headers.get(response.headers, "vary")),
      }),
    ),
  );

/**
 * For a response that carries no single locale (a localised list whose items
 * fell back to different locales, or an empty one): `Vary: Accept-Language`
 * alone, so no cache answers another preference with this body.
 */
const varied: Effect.Effect<void, never, HttpServerRequest.HttpServerRequest> =
  HttpEffect.appendPreResponseHandler((_, response) =>
    Effect.succeed(
      HttpServerResponse.setHeader(
        response,
        "vary",
        varyLanguage(Headers.get(response.headers, "vary")),
      ),
    ),
  );

/**
 * The first tag of the request's `Content-Language` header, canonicalised; the
 * default without one. A malformed tag is left as sent, for the write to refuse.
 */
const writeLocale = (
  wire: LocaleWire,
): Effect.Effect<string, never, HttpServerRequest.HttpServerRequest> =>
  Effect.map(requestHeader("content-language"), (header) =>
    Option.getOrElse(
      Option.map(
        Option.flatMap(header, (value) => Array.head(acceptLanguageTags(value))),
        (tag) => Option.getOrElse(canonicalTag(tag), () => tag),
      ),
      () => wire.defaultLocale,
    ),
  );

/** A comma-separated tag list's non-empty tags, in order. */
const acceptLanguageTags = (header: string): ReadonlyArray<string> =>
  Array.filter(Array.map(header.split(","), String.trim), (tag) => tag !== "");

/** Split a state or patch into its shared columns and the level's translated ones. */
const splitTranslated = <V>(
  level: LocaleLevel,
  values: { readonly [column: string]: V },
): readonly [{ readonly [column: string]: V }, { readonly [column: string]: V }] => {
  const isTranslated = (_: V, column: string) => level.columns.includes(column);
  return [
    Record.filter(values, (value, column) => !isTranslated(value, column)),
    Record.filter(values, isTranslated),
  ];
};

/**
 * `get` over the locale fallback read: the request's `Content-Language`
 * first (a write's response answers in the locale it wrote), then its
 * `Accept-Language` preferences, then the default; the locale served is
 * reported on the response as `Content-Language`.
 */
const localisedGet = <Resource, E, R>(
  handlers: SubtypeHandlers<Resource, E, R>,
  wire: LocaleWire,
) =>
  Effect.fnUntraced(function* (id: string) {
    const written = Array.flatMap(
      Option.toArray(yield* requestHeader("content-language")),
      acceptLanguageTags,
    );
    const asked = acceptLanguage(Option.getOrUndefined(yield* requestHeader("accept-language")));
    const found = yield* handlers.getLocalised(
      id,
      localePreferences([...written, ...asked], wire.defaultLocale),
    );
    yield* served(found.locale);

    return found.resource;
  });

/**
 * `list` over the per-node locale fallback: the request's
 * `Accept-Language` preferences, then the default. A page whose items all
 * share a locale reports it on the response as `Content-Language`; any
 * other gets `Vary: Accept-Language` alone.
 */
const localisedList = <Resource, E, R>(
  handlers: SubtypeHandlers<Resource, E, R>,
  wire: LocaleWire,
) =>
  Effect.fnUntraced(function* (request: ListRequest) {
    const asked = acceptLanguage(Option.getOrUndefined(yield* requestHeader("accept-language")));
    const page = yield* handlers.listLocalised({
      ...request,
      locales: localePreferences(asked, wire.defaultLocale),
    });
    const locales = Array.dedupe(Array.map(page.rows, (row) => row.locale));
    yield* locales.length === 1 && Array.isReadonlyArrayNonEmpty(locales)
      ? served(locales[0])
      : varied;

    return { ...page, rows: Array.map(page.rows, (row) => row.resource) };
  });

/**
 * What {@link subtypeResourceHandlers} needs besides the handler record:
 * effect-jsonapi's `ResourceHandlers.make` config without its `ops`, `cache`
 * and `transact` (the record already owns the write boundary, the re-read and
 * the cache write-through), plus the three mappings from the endpoint's
 * decoded inputs onto the operations' own.
 *
 * @since 0.1.0
 */
export interface SubtypeResourceHandlersConfig<
  TQuery,
  TCreate,
  TUpdate extends { readonly id: string },
  V,
  RV,
  RL,
  Targets extends Handlers.IncludeTargets,
  Type extends string = string,
> extends Omit<
  ResourceHandlers.ReadOnlyConfig<
    TQuery,
    Assemble.ResourceLike,
    string,
    V,
    never,
    never,
    RV,
    RL,
    never,
    Targets
  >,
  "ops" | "cache" | "metaNames"
> {
  /**
   * The resource's JSON:API type, which a hidden write's identifier
   * document names (`data.type`): effect-jsonapi's `hiddenWrite.type`.
   */
  readonly type: Type;
  /** The decoded list query as a {@link ListRequest}: its page, `includeDeleted`, `where` and order. */
  readonly listRequest: (query: TQuery) => ListRequest;
  /** The decoded create payload as the operation's input: the client id, if any, and the state. */
  readonly createInput: (payload: TCreate) => CreateRequest;
  /**
   * The decoded update payload as the operation's input: the id, the
   * tri-state patch and the optional expected version and change metadata.
   */
  readonly updateInput: (payload: TUpdate) => UpdateRequest;
}

/**
 * A leaf's {@link SubtypeHandlers} as effect-jsonapi's CRUD handlers
 * (`ResourceHandlers.make`), keyed by the endpoint names `Group.flat`
 * declares. Each write goes through the record, so it keeps the
 * record's `transact` boundary, writer re-read, lifecycle hooks and cache
 * write-through (`CACHE-AUTH-005`); effect-jsonapi is given no `cache` and no
 * `transact` of its own, and its mutation tail re-reads the row once more
 * with `get` to assemble the document. `list` answers the page with the
 * unpaged total, and `delete` the 204. `restore` and `restoreVersion` have no
 * JSON:API endpoint and stay on the record. The handlers fail with the
 * record's errors (and effect-jsonapi's `Conflict` for an `update` whose
 * payload id is not the route's, before any operation runs); mapping them to
 * the wire is the application's `ServerErrors`.
 *
 * A `create` / `update` whose committed write hides the row from its writer
 * (the re-read fails `NodeNotFound`) answers effect-jsonapi's committed
 * identifier document, `{ data: { type, id, meta: { version } } }` at the
 * endpoint's own status, not a 404 (effect-jsonapi's `hiddenWrite`).
 * Declare the group with `Group.flat({ …, hiddenWrites: true })`
 * so its `create` / `update` success admits that document.
 *
 * The handlers require the `HttpServerRequest` that effect-jsonapi's
 * `HttpApiBuilder` provides to every handler. Given a {@link LocaleWire},
 * they read the request's `Accept-Language` / `Content-Language` from it and
 * set the response's `Content-Language` and `Vary: Accept-Language` themselves.
 *
 * @since 0.1.0
 */
export const subtypeResourceHandlers = <
  Resource extends Assemble.ResourceLike,
  E,
  R,
  TQuery,
  TCreate,
  TUpdate extends { readonly id: string },
  V = undefined,
  RV = never,
  RL = never,
  Targets extends Handlers.IncludeTargets = never,
>(
  handlers: SubtypeHandlers<Resource, E, R>,
  config: SubtypeResourceHandlersConfig<
    TQuery,
    TCreate,
    TUpdate,
    V,
    RV,
    RL,
    Targets,
    Resource["type"]
  >,
  locale?: LocaleWire,
) => {
  const { type, listRequest, createInput, updateInput, ...rest } = config;
  const wire = Option.fromUndefinedOr(locale);
  const get = Option.match(wire, {
    onNone: () => handlers.get,
    onSome: (negotiated) => localisedGet(handlers, negotiated),
  });
  const list = Option.match(wire, {
    onNone: () => handlers.list,
    onSome: (negotiated) => localisedList(handlers, negotiated),
  });
  // On a localised leaf, the payload's translated columns land in the
  // `Content-Language` locale (the default without one) and the rest stay
  // shared; one version of the whole node either way.
  const createRequest = (
    payload: TCreate,
  ): Effect.Effect<CreateRequest, never, R | HttpServerRequest.HttpServerRequest> => {
    const input = createInput(payload);
    return Option.match(wire, {
      onNone: () => Effect.succeed(input),
      onSome: (negotiated) =>
        Effect.map(writeLocale(negotiated), (tag): CreateRequest => {
          const [shared, translated] = splitTranslated(negotiated.level, input.state);
          return Record.isEmptyRecord(translated)
            ? { id: input.id, state: shared }
            : { id: input.id, state: shared, locales: { [tag]: translated } };
        }),
    });
  };
  const updateRequest = (
    payload: TUpdate,
  ): Effect.Effect<RestoreRequest, never, R | HttpServerRequest.HttpServerRequest> => {
    const input = updateInput(payload);
    return Option.match(wire, {
      onNone: () => Effect.succeed(input),
      onSome: (negotiated) =>
        Effect.map(writeLocale(negotiated), (tag): RestoreRequest => {
          const [shared, translated] = splitTranslated(negotiated.level, input.patch);
          return Record.some(translated, (value) => value !== undefined)
            ? { ...input, patch: shared, locales: { [tag]: translated } }
            : { ...input, patch: shared };
        }),
    });
  };
  return ResourceHandlers.make<
    TQuery,
    TCreate,
    TUpdate,
    Resource,
    string,
    V,
    | E
    | Gate
    | InvalidListOrder
    | WriteRejected
    | NodeAlreadyExists
    | NodeNotFound
    | StaleVersion
    | VersionConflict,
    R | HttpServerRequest.HttpServerRequest,
    R | HttpServerRequest.HttpServerRequest,
    RV,
    RL,
    never,
    Targets,
    never,
    never,
    never,
    Resource["type"]
  >({
    ...rest,
    hiddenWrite: { type, when: (error) => Predicate.isTagged(error, "NodeNotFound") },
    ops: {
      list: (query) =>
        Effect.map(list({ ...listRequest(query), total: true }), (page) => ({
          items: page.rows,
          totalCount: page.total ?? 0,
        })),
      get,
      // The committed version rides along: a write hidden from its writer
      // answers it as `data.meta.version`.
      create: (payload) =>
        Effect.map(Effect.flatMap(createRequest(payload), handlers.create), ({ id, version }) => ({
          id,
          version,
        })),
      update: (payload) =>
        Effect.map(Effect.flatMap(updateRequest(payload), handlers.update), ({ id, version }) => ({
          id,
          version,
        })),
      delete: (id) => handlers.delete(id),
    },
  });
};
