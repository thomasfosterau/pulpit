/**
 * Running `./Hooks`' lifecycle hooks: the before hooks for `./Subtype`'s
 * writes, the after hooks for `./SubtypeHandlers`.
 *
 * @module pulpit/internal/run-hooks
 */

import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  WriteRejected,
  type AfterWriteEvent,
  type BeforeWriteEvent,
  type BeforeWriteHook,
  type LifecycleHooks,
} from "../Hooks.ts";
import type { ChainPatch, LocalePatch } from "../VersionChain.ts";
import { writtenKeys } from "./locale-level.ts";

/** Run the before hooks in order, each shown the patch the previous one returned. */
export const runBefore = <E, R>(
  hooks: ReadonlyArray<BeforeWriteHook<E, R>>,
  event: BeforeWriteEvent,
): Effect.Effect<ChainPatch, WriteRejected | E, R> =>
  Effect.reduce(
    hooks,
    () => event.patch,
    (patch, hook) =>
      hook.run({ ...event, patch }).pipe(Effect.withSpan(`${event.type}.before.${hook.name}`)),
  );

/**
 * Run the before hooks' locale passes in order, each shown the previous
 * one's locale patch. A hook with no `locales` pass refuses a write that
 * carries any locale change (fail closed) and passes `{}` on.
 */
export const runBeforeLocales = <E, R>(
  hooks: ReadonlyArray<BeforeWriteHook<E, R>>,
  event: BeforeWriteEvent,
): Effect.Effect<LocalePatch, WriteRejected | E, R> =>
  Effect.reduce(
    hooks,
    (): LocalePatch => event.locales ?? {},
    (locales, hook) =>
      hook.locales === undefined
        ? Array.isReadonlyArrayNonEmpty(writtenKeys(locales))
          ? Effect.fail(
              new WriteRejected({
                type: event.type,
                id: event.id,
                action: event.action,
                reason: `before hook '${hook.name}' does not handle a locale patch`,
              }),
            )
          : Effect.succeed(locales)
        : hook
            .locales({ ...event, locales })
            .pipe(Effect.withSpan(`${event.type}.before.${hook.name}.locales`)),
  );

export const handleAfterFailure = (
  policy: Option.Option<"log" | "defect">,
  name: string,
  cause: Cause.Cause<unknown>,
) =>
  Option.exists(policy, (value) => value === "defect")
    ? Effect.die(Cause.squash(cause))
    : Effect.logError(`${name} failed`, cause);

/** Run the after hooks in order, each failure handed to the policy, never to the write. */
export const runAfter = <Resource, E, R>(
  hooks: LifecycleHooks<Resource, E, R>,
  event: AfterWriteEvent<Resource>,
): Effect.Effect<void, never, R> =>
  Effect.forEach(
    hooks.after,
    (hook) =>
      hook.run(event).pipe(
        Effect.withSpan(`${event.type}.after.${hook.name}`),
        Effect.catchCause((cause) =>
          handleAfterFailure(
            Option.fromUndefinedOr(hooks.afterFailure),
            `${event.type}.after.${hook.name}`,
            cause,
          ),
        ),
      ),
    { concurrency: 1, discard: true },
  );
