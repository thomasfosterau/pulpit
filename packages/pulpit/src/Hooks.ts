/**
 * **Lifecycle hooks**: a leaf's write side effects, composed by the
 * application. Before hooks run inside each write, after its gate and before
 * the append, and may transform the patch or refuse the write
 * ({@link WriteRejected}). After hooks run in `./SubtypeHandlers`'
 * `subtypeHandlers` once the write's transaction has returned, and never fail
 * it.
 *
 * Events fire on explicit writes only: a future `publishedAt` arriving emits
 * nothing (`./Publication`'s `duePublications` drives an application's sweep
 * instead).
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#hooks.
 *
 * @copyright Thomas Foster
 * @module pulpit/hooks
 * @since 0.5.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { PublicationFact } from "./Publication.ts";
import type {
  ChainAppendEvent,
  ChainPatch,
  ChainWrite,
  LocalePatch,
  WriteAction,
} from "./VersionChain.ts";
import type { Viewer } from "./Viewer.ts";

/**
 * A before hook's refusal: the write it was shown does not happen, and the
 * caller's transaction rolls back with it. `reason` is the hook's own,
 * for the wire's 422 (or whatever the application maps it to).
 *
 * @since 0.1.0
 */
export class WriteRejected extends Schema.TaggedError<
  WriteRejected,
  { readonly brand: unique symbol }
>()("WriteRejected", {
  type: Schema.String,
  id: Schema.String,
  action: Schema.String,
  reason: Schema.String,
}) {}

/**
 * What a {@link BeforeWriteHook} is shown: the chain's {@link ChainAppendEvent}
 * (the action, the node, the head the write extends, the patch), plus the
 * leaf's type and the request's viewer.
 *
 * @since 0.1.0
 */
export interface BeforeWriteEvent extends ChainAppendEvent {
  readonly type: string;
  readonly viewer: Viewer;
}

/**
 * A hook that runs inside the write, after its gate and its head read and
 * before the version is appended, in the caller's transaction. It returns
 * the patch the write applies (the event's, or a transformed one: a derived
 * slug, a normalised field), or fails the write, appending nothing, with
 * {@link WriteRejected} or the store's `E` (an outbox insert that failed). A
 * side effect that must not be lost belongs here, as a row the same
 * transaction writes (an outbox), never in an {@link AfterWriteHook}.
 *
 * @since 0.1.0
 */
export interface BeforeWriteHook<E, R> {
  /** Names the hook in its span and in a logged failure. */
  readonly name: string;
  readonly run: (event: BeforeWriteEvent) => Effect.Effect<ChainPatch, WriteRejected | E, R>;
  /**
   * The hook's locale-level pass on a localised leaf: shown the
   * same event, it returns the {@link LocalePatch} the write applies (the
   * event's `locales`, or a transformed one), or fails the write as `run`
   * does. **Fails closed:** a write carrying a locale patch through a hook
   * that declares no `locales` is refused with {@link WriteRejected}, so a
   * hook that validates or rewrites a column can never be bypassed by
   * writing it per locale. A hook with nothing to do per locale passes the
   * event's patch through (`(event) => Effect.succeed(event.locales ?? {})`).
   */
  readonly locales?: (event: BeforeWriteEvent) => Effect.Effect<LocalePatch, WriteRejected | E, R>;
}

/**
 * What an {@link AfterWriteHook} is shown, once the write has committed:
 * the leaf's type, the action, the version entry the write landed at, and
 * the resource as its writer now reads it (none for a `delete`, or when the
 * write hid the row from its own writer or the re-read failed).
 *
 * @since 0.1.0
 */
export interface AfterWriteEvent<Resource> {
  readonly type: string;
  readonly action: WriteAction;
  /**
   * The version the write landed at; for a `publish` or `unpublish`, which
   * append no version, the node's head, so the resource cache's
   * compare-on-set orders it after the writes before it. The
   * version a `publish` made live is the fact's.
   */
  readonly write: ChainWrite;
  readonly resource: Option.Option<Resource>;
  /** The fact a `publish` / `unpublish` recorded; none for a chain write. */
  readonly publication: Option.Option<PublicationFact>;
}

/**
 * A hook that runs after the write's transaction has committed
 * (`subtypeHandlers`, which owns the boundary). It never fails the
 * write: its failure, a defect included, goes to the hooks'
 * {@link LifecycleHooks.afterFailure} policy, and the next hook still runs
 * under `"log"`. It runs uninterruptibly, so a committed write always
 * reaches it; a delivery that must survive a crash is an outbox row
 * written by a {@link BeforeWriteHook} instead.
 *
 * @since 0.1.0
 */
export interface AfterWriteHook<Resource, E, R> {
  /** Names the hook in its span and in a logged failure. */
  readonly name: string;
  readonly run: (event: AfterWriteEvent<Resource>) => Effect.Effect<void, E, R>;
}

/**
 * A leaf's write side effects, composed per leaf type by the application:
 * provide them from a `Context` service (a `Layer`) through
 * `SubtypeDefinition.hooks`. The hooks run in array order, so their
 * order is deterministic and is the application's to choose; the default is
 * none ({@link noHooks}).
 *
 * Events fire on explicit writes only: `create`, `update`, `restore`,
 * `delete` (not an already tombstoned node's, which writes nothing) and
 * `restoreVersion`. A scheduled version whose `publishedAt` stamp arrives
 * later writes nothing and emits nothing; an application that needs a side
 * effect when scheduled content goes live drives a sweep from its cron with
 * `./Publication`'s `duePublications`.
 *
 * @since 0.1.0
 */
export interface LifecycleHooks<Resource, E, R> {
  readonly before: ReadonlyArray<BeforeWriteHook<E, R>>;
  readonly after: ReadonlyArray<AfterWriteHook<Resource, E, R>>;
  /**
   * What an after hook's failure becomes: `"log"` (the default) logs its
   * cause at error level and goes on; `"defect"` dies with it, so the
   * handler fails with a defect although the write committed.
   */
  readonly afterFailure?: "log" | "defect";
}

/**
 * No hooks: the default for a leaf that declares none.
 *
 * @since 0.1.0
 */
export const noHooks = <Resource = never, E = never, R = never>(): LifecycleHooks<
  Resource,
  E,
  R
> => ({ before: [], after: [] });

/**
 * Concatenate hook sets in order: `a`'s before hooks run before `b`'s, and
 * likewise after. The first set's `afterFailure` that is given wins.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import { composeHooks, noHooks, type BeforeWriteHook } from "@thomasfosterau/pulpit/Hooks";
 *
 * const audit: BeforeWriteHook<never, never> = {
 *   name: "audit",
 *   run: (event) => Effect.succeed(event.patch),
 * };
 * const hooks = composeHooks({ before: [audit], after: [] }, noHooks());
 * strictEqual(hooks.before[0]?.name, "audit");
 * ```
 *
 * @since 0.1.0
 */
export const composeHooks = <Resource, E, R>(
  ...sets: ReadonlyArray<LifecycleHooks<Resource, E, R>>
): LifecycleHooks<Resource, E, R> => {
  const composed: LifecycleHooks<Resource, E, R> = {
    before: Array.flatMap(sets, (set) => set.before),
    after: Array.flatMap(sets, (set) => set.after),
  };
  return Option.match(
    Array.findFirst(sets, (set) => Option.fromUndefinedOr(set.afterFailure)),
    {
      onNone: () => composed,
      onSome: (afterFailure) => ({ ...composed, afterFailure }),
    },
  );
};
