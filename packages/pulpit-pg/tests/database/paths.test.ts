/**
 * The path store against PostgreSQL, checked step by step against the
 * kernel's `makeInMemoryPathStore` over the same claims and releases, and
 * the uniqueness guard under two concurrent claims of one path (serialised
 * on PGlite's one connection, racing on a server).
 */

import type { PathStore, PathTaken } from "@thomasfosterau/pulpit/Paths";
import { makeInMemoryPathStore } from "@thomasfosterau/pulpit/testing";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makePathStore } from "../../src/Paths.ts";
import { makeVersionChains } from "../../src/VersionChain.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { Db, paths, tables, tree } from "../fixtures/tree.ts";

const { transact, exec } = testDatabase();

/** `effect`'s exit, in a transaction of its own. */
const run = <A, E>(effect: Effect.Effect<A, E, Db>) => Effect.exit(transact(effect));

const store = makePathStore({ table: paths, client: Db });
const chains = makeVersionChains({ tree, tables, client: Db });
const id = (count: number) => `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`;
const firstText = id(1);
const secondText = id(2);
const thirdText = id(3);

/** A step's outcome, comparable across the two stores: its value, or its failure's tag. */
const outcome = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.match(exit, {
    onSuccess: (value) => ({ ok: value }),
    onFailure: (cause) => ({
      failed: Option.match(Exit.findErrorOption(Exit.failCause(cause)), {
        onNone: () => "defect",
        onSome: (error) => (Predicate.isTagged(error, "PathTaken") ? "PathTaken" : "error"),
      }),
    }),
  });

/** One step over either store. */
type Step = <E, R>(paths: PathStore<E, R>) => Effect.Effect<unknown, E | PathTaken, R>;

let memory = makeInMemoryPathStore();

beforeEach(() => {
  memory = makeInMemoryPathStore();
  return exec(
    Effect.andThen(
      truncate,
      Effect.forEach(
        [firstText, secondText, thirdText],
        (node) => chains.links.create({ id: Option.some(node), state: {}, actorId: Option.none() }),
        { concurrency: 1 },
      ),
    ),
  );
});

describe("PathStore over PostgreSQL agrees with the in-memory store", () => {
  const steps: ReadonlyArray<readonly [string, Step]> = [
    ["A claims about", (pathStore) => pathStore.claim(firstText, "about")],
    ["B claims about: taken", (pathStore) => pathStore.claim(secondText, "about")],
    [
      "A moves to about-us: about becomes A's alias",
      (pathStore) => pathStore.claim(firstText, "about-us"),
    ],
    ["lookup about", (pathStore) => pathStore.lookup("about")],
    ["lookup about-us", (pathStore) => pathStore.lookup("about-us")],
    ["B takes over A's alias about", (pathStore) => pathStore.claim(secondText, "about")],
    ["lookup about after the takeover", (pathStore) => pathStore.lookup("about")],
    [
      "A claims about, B's canonical now: taken",
      (pathStore) => pathStore.claim(firstText, "about"),
    ],
    [
      "A re-claims its canonical path: a no-op",
      (pathStore) => pathStore.claim(firstText, "about-us"),
    ],
    ["canonicalOf A", (pathStore) => pathStore.canonicalOf(firstText)],
    [
      "canonicalOfMany A, B, C and an invalid id",
      (pathStore) =>
        pathStore.canonicalOfMany?.([firstText, secondText, thirdText, "x"]) ?? Effect.succeedNone,
    ],
    [
      "A moves to team, then back to about-us (its alias is promoted)",
      (pathStore) =>
        Effect.andThen(pathStore.claim(firstText, "team"), pathStore.claim(firstText, "about-us")),
    ],
    ["lookup team (A's alias)", (pathStore) => pathStore.lookup("team")],
    [
      "release A: its canonical row goes, its aliases stay",
      (pathStore) => pathStore.release(firstText),
    ],
    ["canonicalOf A after release", (pathStore) => pathStore.canonicalOf(firstText)],
    ["lookup team after release", (pathStore) => pathStore.lookup("team")],
    ["C claims about-us, freed", (pathStore) => pathStore.claim(thirdText, "about-us")],
    ["lookup a path nobody holds", (pathStore) => pathStore.lookup("nowhere")],
    ["canonicalOf an id that is no UUID", (pathStore) => pathStore.canonicalOf("x")],
  ];
  it.live("claims, lookups and releases agree at every step", () =>
    Effect.forEach(
      steps,
      ([_name, step]) =>
        Effect.gen(function* () {
          expect(outcome(yield* run(step(store)))).toEqual(
            outcome(yield* Effect.exit(step(memory))),
          );
        }),
      { concurrency: 1 },
    ),
  );
});

describe("the uniqueness guard", () => {
  it.live("two concurrent claims of one free path: exactly one wins, the other is PathTaken", () =>
    Effect.gen(function* () {
      const results = yield* Effect.all(
        [run(store.claim(firstText, "race")), run(store.claim(secondText, "race"))],
        { concurrency: "unbounded" },
      );
      expect(Array.filter(results, Exit.isSuccess).length).toBe(1);
      const failure = Array.findFirst(results, Exit.isFailure);
      expect(Option.map(failure, (exit) => String(exit.cause).includes("PathTaken"))).toEqual(
        Option.some(true),
      );
    }),
  );
});
