/**
 * The `VersionChain` port's mapping, with no database: `fromLeafChain` over a
 * fake effect-orm leaf chain (the kernel's in-memory chain re-spoken in
 * effect-orm-domain's inputs and errors) passes the kernel's conformance suite,
 * so every input and error crosses the seam one to one. The same suite runs
 * over the fixture's tables in `version-chain-database.test.ts`.
 */

import * as Pg from "@thomasfosterau/effect-orm-domain/VersionChain";
import {
  makeInMemoryVersionChain,
  versionChainConformance,
  type InMemoryVersionChain,
} from "@thomasfosterau/pulpit/testing";
import {
  NodeAlreadyExists,
  NodeNotFound,
  StaleVersion,
  VersionConflict,
  VersionNotFound,
  type VersionChange,
  type VersionChainEntry,
} from "@thomasfosterau/pulpit/VersionChain";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as Match from "effect/Match";
import { identity } from "effect/Function";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import * as String from "effect/String";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import {
  ChangeMetadataUnrecorded,
  fromLeafChain,
  ProposedByUnrecorded,
  type ErasedLeafChain,
} from "../src/internal/leaf-chain.ts";
import { fromOptions, toOptions } from "../src/internal/nulls.ts";
import { makeVersionChains } from "../src/VersionChain.ts";
import { Db, plainTables, tables, tree } from "./fixtures/tree.ts";

/** Each kernel error re-raised as effect-orm-domain's class of the same name. */
const pg = {
  NodeNotFound: (error: NodeNotFound) => new Pg.NodeNotFound({ type: error.type, id: error.id }),
  VersionNotFound: (error: VersionNotFound) =>
    new Pg.VersionNotFound({ type: error.type, id: error.id, version: error.version }),
  NodeAlreadyExists: (error: NodeAlreadyExists) =>
    new Pg.NodeAlreadyExists({ type: error.type, id: error.id }),
  StaleVersion: (error: StaleVersion) =>
    new Pg.StaleVersion({
      type: error.type,
      id: error.id,
      expected: error.expected,
      current: error.current,
    }),
  VersionConflict: (error: VersionConflict) =>
    new Pg.VersionConflict({ id: error.id, version: error.version }),
};

/** A create's errors, as effect-orm-domain raises them. */
const createErrors = Match.type<NodeAlreadyExists | VersionConflict>().pipe(
  Match.tagsExhaustive({
    NodeAlreadyExists: pg.NodeAlreadyExists,
    VersionConflict: pg.VersionConflict,
  }),
);
/** An update's, restore's or delete's errors. */
const writeErrors = Match.type<NodeNotFound | StaleVersion | VersionConflict>().pipe(
  Match.tagsExhaustive({
    NodeNotFound: pg.NodeNotFound,
    StaleVersion: pg.StaleVersion,
    VersionConflict: pg.VersionConflict,
  }),
);
/** A restoreVersion's errors. */
const restoreErrors = Match.type<VersionNotFound | StaleVersion | VersionConflict>().pipe(
  Match.tagsExhaustive({
    VersionNotFound: pg.VersionNotFound,
    StaleVersion: pg.StaleVersion,
    VersionConflict: pg.VersionConflict,
  }),
);

/** Every root extra each write was handed, in order. */
type RootLog = Array<Option.Option<string>>;

/** A key the kernel's inputs carry only when present (they are bare `?:`). */
const present = <K extends string, V>(key: K, value: Option.Option<V>) =>
  Option.match(value, {
    onNone: () => ({}),
    onSome: (defined) => Record.singleton(key, defined),
  });

const toMetadataVersion = (change: VersionChange) => ({
  version: change.version,
  action: change.action,
  timestamp: change.timestamp,
  changeNote: change.changeNote,
  minor: change.minor,
  id: change.id,
  type: change.type,
  createdAt: change.createdAt,
  modifiedAt: change.modifiedAt,
});

const metadataReader = (memory: InMemoryVersionChain): ErasedLeafChain<never>["metadata"] => ({
  entries: (id, versions) =>
    Effect.sync(() =>
      HashMap.fromIterable(
        Array.map(
          Array.filter(
            memory.rows(),
            (row) => row.id === id && Array.contains(versions, row.version),
          ),
          (row) =>
            [
              globalThis.String(row.version),
              {
                version: row.version,
                action: row.action,
                timestamp: row.timestamp,
                changeNote: row.changeNote,
                minor: row.minor,
              },
            ] as const,
        ),
      ),
    ),
  versions: (request) =>
    Effect.map(memory.versions(request), (page) => ({
      rows: Array.map(page.rows, toMetadataVersion),
      more: page.more,
    })),
});

/** An effect-orm leaf chain over the kernel's in-memory one. */
const fakeLeafChain = (memory: InMemoryVersionChain, roots: RootLog): ErasedLeafChain<never> => {
  const merge =
    (write: InMemoryVersionChain["update"]): ErasedLeafChain<never>["update"] =>
    (input) => {
      roots.push(Option.fromUndefinedOr(input.root?.proposedBy));
      return Effect.mapError(
        write({
          id: input.id,
          patch: fromOptions(input.patch),
          ...present(
            "locales",
            Option.map(Option.fromUndefinedOr(input.keyed), (keyed) =>
              Record.map(
                keyed,
                Option.match({ onNone: () => null, onSome: (patch) => fromOptions(patch) }),
              ),
            ),
          ),
          actorId: Option.fromUndefinedOr(input.actor),
          ...present("expectedVersion", Option.fromUndefinedOr(input.expectedVersion)),
          ...present("changeNote", Option.fromUndefinedOr(input.root?.changeNote)),
          ...present("minor", Option.fromUndefinedOr(input.root?.minor)),
        }),
        writeErrors,
      );
    };
  return {
    create: (input) =>
      Effect.mapError(
        memory.create({
          id: Option.fromUndefinedOr(input.id),
          state: fromOptions(input.state),
          ...present(
            "locales",
            Option.map(Option.fromUndefinedOr(input.keyed), (keyed) =>
              Record.map(keyed, fromOptions),
            ),
          ),
          actorId: Option.fromUndefinedOr(input.actor),
          ...present("changeNote", Option.fromUndefinedOr(input.root?.changeNote)),
          ...present("minor", Option.fromUndefinedOr(input.root?.minor)),
        }),
        createErrors,
      ),
    update: merge(memory.update),
    restore: merge(memory.restore),
    delete: (id, options) =>
      Effect.mapError(
        memory.delete(id, Option.fromUndefinedOr(options.actor), {
          ...present("expectedVersion", Option.fromUndefinedOr(options.expectedVersion)),
          ...present("changeNote", Option.fromUndefinedOr(options.root?.changeNote)),
          ...present("minor", Option.fromUndefinedOr(options.root?.minor)),
        }),
        writeErrors,
      ),
    restoreVersion: (id, version, options) =>
      Effect.mapError(
        memory.restoreVersion(id, version, Option.fromUndefinedOr(options.actor), {
          ...present("expectedVersion", Option.fromUndefinedOr(options.expectedVersion)),
          ...present("changeNote", Option.fromUndefinedOr(options.root?.changeNote)),
          ...present("minor", Option.fromUndefinedOr(options.root?.minor)),
        }),
        restoreErrors,
      ),
    metadata: metadataReader(memory),
    getVersion: (id, version) =>
      Effect.mapBoth(memory.getVersion(id, version), {
        onFailure: pg.VersionNotFound,
        onSuccess: (snapshot) => ({
          version: snapshot.version,
          action: snapshot.action,
          timestamp: DateTime.fromDateUnsafe(snapshot.timestamp),
          state: toOptions(snapshot.state),
          keyed: Record.map(snapshot.locales ?? {}, toOptions),
        }),
      }),
    head: (id) => Effect.map(memory.head(id), Option.map(toChainEntry)),
    history: (id, limit) =>
      Effect.mapBoth(memory.history(id, limit), {
        onFailure: pg.NodeNotFound,
        onSuccess: Array.map(toChainEntry),
      }),
  };
};

/** The kernel's entry as the chain answers it: the timestamp a `DateTime.Utc`. */
const toChainEntry = (entry: VersionChainEntry) => ({
  version: entry.version,
  action: entry.action,
  timestamp: DateTime.fromDateUnsafe(entry.timestamp),
});

const harness = (recordsProposedBy: boolean) => {
  const memory = makeInMemoryVersionChain("notes");
  const roots: RootLog = [];
  const chain = fromLeafChain(fakeLeafChain(memory, roots), {
    type: "notes",
    purge: memory.purge,
    recordsProposedBy,
    recordsChangeNote: recordsProposedBy,
    recordsMinor: recordsProposedBy,
  });
  return { memory, roots, chain };
};

versionChainConformance(
  {
    type: "notes",
    make: Effect.sync(() => {
      const { memory, chain } = harness(true);
      return {
        chain,
        dropState: (id, version) => Effect.sync(() => memory.dropState(id, version)),
        raceNextAppend: (id) => Effect.sync(() => memory.raceNextAppend(id)),
      };
    }),
    run: identity,
  },
  { describe, it: it.effect },
);

describe("fromLeafChain — proposedBy, the root version extra", () => {
  const ID = "00000000-0000-4000-8000-000000000001";
  const actorId = Option.some("u-editor");
  const created = (recordsProposedBy: boolean) =>
    Effect.gen(function* () {
      const context = harness(recordsProposedBy);
      yield* context.chain.create({ id: Option.some(ID), state: { title: "A" }, actorId });

      return context;
    });

  it.effect("records the contributor of an accepted proposal, and nothing for a plain write", () =>
    Effect.gen(function* () {
      const { roots } = yield* Effect.tap(created(true), ({ chain }) =>
        Effect.andThen(
          chain.update({ id: ID, patch: {}, actorId, proposedBy: Option.some("u-contributor") }),
          chain.restore({ id: ID, patch: {}, actorId, proposedBy: Option.none() }),
        ),
      );
      expect(roots).toEqual([Option.some("u-contributor"), Option.none()]);
    }),
  );

  it.effect("dies rather than dropping a contributor the tree cannot record", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.flatMap(created(false), ({ chain }) =>
          chain.update({ id: ID, patch: {}, actorId, proposedBy: Option.some("u-contributor") }),
        ),
      );
      expect(Exit.isFailure(exit) && Exit.hasDies(exit)).toBe(true);
      const defect = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      expect(Schema.is(ProposedByUnrecorded)(defect)).toBe(true);
      expect(Schema.is(ProposedByUnrecorded)(defect) ? defect.message : "").toContain(
        "no proposedBy column",
      );
    }),
  );

  it.effect("writes a plain update over a tree without the column", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.flatMap(created(false), ({ chain }) => chain.update({ id: ID, patch: {}, actorId })),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
    }),
  );
});

describe("fromLeafChain — change metadata root extras", () => {
  const ID = "00000000-0000-4000-8000-000000000003";
  const actorId = Option.some("u-editor");

  it.effect.each(["changeNote", "minor"] as const)(
    "dies rather than dropping %s the tree cannot record",
    (column) =>
      Effect.gen(function* () {
        const memory = makeInMemoryVersionChain("notes");
        const chain = fromLeafChain(fakeLeafChain(memory, []), {
          type: "notes",
          purge: memory.purge,
          recordsProposedBy: false,
          recordsChangeNote: false,
          recordsMinor: false,
        });
        yield* chain.create({ id: Option.some(ID), state: {}, actorId });
        const exit = yield* Effect.exit(
          chain.update({
            id: ID,
            patch: {},
            actorId,
            ...(column === "changeNote" ? { changeNote: "Edited" } : { minor: true }),
          }),
        );
        const defect = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
        expect(Schema.is(ChangeMetadataUnrecorded)(defect)).toBe(true);
        expect(Schema.is(ChangeMetadataUnrecorded)(defect) ? defect.column : "").toBe(column);
        expect(yield* memory.history(ID)).toHaveLength(1);
      }),
  );
});

describe("fromLeafChain — the driver's own failure", () => {
  const failure = new SqlError.SqlError({
    reason: new SqlError.ConnectionError({ cause: "the pool is gone" }),
  });
  const failed = Effect.fail(failure);
  const failing: ErasedLeafChain<never> = {
    create: () => failed,
    update: () => failed,
    restore: () => failed,
    delete: () => failed,
    restoreVersion: () => failed,
    getVersion: () => failed,
    head: () => failed,
    history: () => failed,
    metadata: { entries: () => failed, versions: () => failed },
  };
  const chain = fromLeafChain(failing, {
    type: "notes",
    purge: () => failed,
    recordsProposedBy: true,
    recordsChangeNote: true,
    recordsMinor: true,
  });
  const ID = "00000000-0000-4000-8000-000000000002";
  const actorId = Option.none<string>();

  it.effect("passes through every operation unchanged", () =>
    Effect.gen(function* () {
      const outcomes = yield* Effect.all(
        [
          Effect.flip(chain.create({ id: Option.none(), state: {}, actorId })),
          Effect.flip(chain.update({ id: ID, patch: {}, actorId })),
          Effect.flip(chain.restore({ id: ID, patch: {}, actorId })),
          Effect.flip(chain.delete(ID, actorId)),
          Effect.flip(chain.restoreVersion(ID, 0n, actorId)),
          Effect.flip(chain.getVersion(ID, 0n)),
          Effect.flip(chain.history(ID)),
          Effect.flip(chain.head(ID)),
          Effect.flip(chain.versions({ limit: 10 })),
          Effect.flip(chain.purge(ID)),
        ],
        { concurrency: 1 },
      );
      expect(Array.map(outcomes, (error) => error === failure)).toEqual(Array.replicate(true, 10));
    }),
  );
});
const tag = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

describe("fromLeafChain — an id that is no UUID names no node", () => {
  const { chain } = harness(true);
  const actorId = Option.none<string>();
  it.effect("answers as an unknown id does, without reaching the chain", () =>
    Effect.gen(function* () {
      expect(yield* tag(chain.update({ id: "not-a-uuid", patch: {}, actorId }))).toBe(
        "NodeNotFound",
      );
      expect(yield* tag(chain.restore({ id: "1", patch: {}, actorId }))).toBe("NodeNotFound");
      expect(yield* tag(chain.delete("X", actorId))).toBe("NodeNotFound");
      expect(yield* tag(chain.history("x"))).toBe("NodeNotFound");
      expect(yield* tag(chain.getVersion("x", 0n))).toBe("VersionNotFound");
      expect(yield* tag(chain.restoreVersion("x", 0n, actorId))).toBe("VersionNotFound");
      expect(yield* chain.head("00000000-0000-4000-8000-00000000ABCD")).toEqual(Option.none());
      yield* chain.purge("x");
    }),
  );
});

describe("makeVersionChains", () => {
  it("binds one port per leaf of the tree", () => {
    const chains = makeVersionChains({
      tree,
      tables,
      client: Db,
    });
    expect(Array.sort(Record.keys(chains), String.Order)).toEqual(["links", "notes", "posts"]);
    expect(Array.sort(Record.keys(chains.notes), String.Order)).toEqual([
      "create",
      "delete",
      "getVersion",
      "head",
      "history",
      "purge",
      "restore",
      "restoreVersion",
      "update",
      "versions",
    ]);
  });

  it("builds over a tree whose root version table records no proposedBy", () => {
    const chains = makeVersionChains({
      tree,
      tables: plainTables,
      client: Db,
    });
    expect(Array.sort(Record.keys(chains), String.Order)).toEqual(["links", "notes", "posts"]);
  });
});
