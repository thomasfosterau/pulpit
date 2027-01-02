/**
 * The machinery under `./Stores`: one store seam's service, the store that
 * reads it and the layer that fills it, from a list of the seam's
 * operations. The operations are called by name, so the types are erased
 * here and nowhere else; the compiler holds each list to its whole seam.
 *
 * @copyright Thomas Foster
 */

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";

/** Every operation of a seam: one you call, or one that is an effect itself (`mintId`). */
export type Operations<Seam> = {
  readonly [K in keyof Seam]-?: Seam[K] extends Effect.Effect<unknown, unknown, unknown>
    ? "effect"
    : "call";
};

/** A seam's operations, each reading the service `I`. */
type Reading<Seam, I> = {
  readonly [K in keyof Seam]-?: NonNullable<Seam[K]> extends (
    ...args: infer Args
  ) => Effect.Effect<infer A, infer E>
    ? (...args: Args) => Effect.Effect<A, E, I>
    : Seam[K] extends Effect.Effect<infer A, infer E>
      ? Effect.Effect<A, E, I>
      : never;
};

/** {@link storeService}'s parts. `layer`'s `R` is what the store it is given requires: its caller's signature says so. */
interface StoreParts<I, Seam> {
  readonly key: Context.Service<I, Seam>;
  readonly reading: Reading<Seam, I>;
  readonly layer: <R>(store: object) => Layer.Layer<I, never, R>;
}

const memberOf = (store: object, operation: string): unknown =>
  Predicate.hasProperty(store, operation) ? store[operation] : undefined;

const isOperation = (value: unknown): value is Effect.Effect<unknown, unknown> =>
  Effect.isEffect(value);

/** Call the store's `operation`, or answer it when it is an effect itself. */
const perform = (store: object, operation: string, args: ReadonlyArray<unknown>) => {
  const member = memberOf(store, operation);
  const answer: unknown = Predicate.isFunction(member) ? member.apply(store, args) : member;

  return isOperation(answer) ? answer : Effect.die(`The store has no operation ${operation}`);
};

/**
 * The service under `name`. `failure` is what each of the store's failures
 * becomes, given the operation it came from.
 */
export const storeService = <I, Seam extends object>(
  name: string,
  operations: Operations<Seam>,
  failure: (operation: string, cause: unknown) => unknown,
): StoreParts<I, Seam> => {
  const key = Context.Service<I, Seam>(`@thomasfosterau/pulpit/Stores/${name}`);
  const kinds: { readonly [operation: string]: "call" | "effect" } = operations;

  const reading = Record.map(kinds, (kind, operation) => {
    const call = (...args: ReadonlyArray<unknown>) =>
      key.use((store) => perform(store, operation, args));

    return kind === "effect" ? call() : call;
  });

  const layer = (store: object) =>
    Layer.effect(
      key,
      Effect.map(Effect.context(), (built) => {
        /** One of the store's effects, in its caller's context over the layer's. */
        const serve = (operation: string, effect: Effect.Effect<unknown, unknown>) =>
          effect.pipe(
            Effect.mapError((cause) => failure(operation, cause)),
            Effect.updateContext((caller: Context.Context<never>) => Context.merge(built, caller)),
          );
        // An optional operation the store lacks stays absent.
        const present = Record.filter(
          kinds,
          (_kind, operation) => memberOf(store, operation) !== undefined,
        );
        const served = Record.map(present, (kind, operation) =>
          kind === "effect"
            ? serve(operation, perform(store, operation, []))
            : (...args: ReadonlyArray<unknown>) =>
                serve(
                  operation,
                  Effect.suspend(() => perform(store, operation, args)),
                ),
        );

        // SAFETY: each of the seam's operations that the store has, with the
        // same arguments and answer.
        return served as unknown as Seam;
      }),
    );

  return {
    key,
    // SAFETY: each of the seam's operations, calling the service's own with
    // the same arguments.
    reading: reading as unknown as Reading<Seam, I>,
    // SAFETY: what the store requires comes from the context the layer is
    // built in, so it is the layer's requirement.
    layer: layer,
  };
};

/** One `make()` for each of `names`, keyed by the names themselves. */
export const recordOf = <Name extends string, A>(
  names: ReadonlyArray<Name>,
  make: () => A,
): Record.ReadonlyRecord<Name, A> =>
  // SAFETY: an entry for each of `names`, which `Name` is inferred from.
  Record.fromIterableWith(names, (name) => [name, make()]) as Record.ReadonlyRecord<Name, A>;

/**
 * Layers built from names the compiler knows only as a union, merged as the
 * `Services` they provide.
 */
export const mergeAs = <Services>(
  layers: readonly [Layer.Layer<never>, ...ReadonlyArray<Layer.Layer<never>>],
) =>
  // SAFETY: the caller's claim: it has built one of `layers` for each of `Services`.
  Layer.mergeAll(...layers) as Layer.Layer<Services>;
