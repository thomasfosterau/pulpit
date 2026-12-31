/**
 * @copyright Thomas Foster
 *
 * One effect-orm `VersionChain` leaf chain as the kernel's `VersionChain` port
 *: the kernel's inputs mapped onto the chain's, and
 * the chain's tagged errors mapped one to one onto the kernel's. Off the
 * public surface: `makeVersionChains` (`../VersionChain.ts`) builds every
 * leaf's port through it, and the unit suite drives it over a fake chain.
 *
 * @since 0.0.0
 */

import {
  BrokenChain,
  NodeAlreadyExists,
  NodeNotFound,
  StaleVersion,
  VersionConflict,
  VersionNotFound,
  type ColumnValue,
  type LocalePatch,
  type LocaleStates,
  type Precondition,
  type VersionChange,
  type VersionChangeMetadata,
  type VersionChangesPage,
  type VersionChangesRequest,
  type VersionChain,
  type VersionChainEntry,
  type VersionSnapshot,
  type VersionWriteMetadata,
} from "@thomasfosterau/pulpit/VersionChain";
import * as Pg from "@thomasfosterau/effect-orm-domain/VersionChain";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { isNodeId } from "./node-id.ts";
import { fromOptions, toOptions } from "./nulls.ts";

/**
 * The root version extras the kernel can record on a write: the contributor
 * whose accepted proposal a version applies, its change note and minor flag.
 *
 * @since 0.0.0
 */
export interface RootVersionExtra {
  readonly proposedBy?: string;
  readonly changeNote?: string;
  readonly minor?: boolean;
}

/**
 * A raw version read before its leaf state is reconstructed.
 *
 * @since 0.0.0
 */
export interface MetadataVersion extends VersionChainEntry {
  readonly id: string;
  readonly type: string;
  readonly createdAt: Date;
  readonly modifiedAt: Date;
}

/**
 * A raw metadata page, before state reconstruction.
 *
 * @since 0.0.0
 */
export interface MetadataPage {
  readonly rows: ReadonlyArray<MetadataVersion>;
  readonly more: boolean;
}

/**
 * The root-version reads effect-orm's leaf chain does not expose.
 *
 * @since 0.0.0
 */
export interface ChainMetadataReader<I> {
  readonly entries: (
    id: string,
    versions: ReadonlyArray<bigint>,
  ) => Effect.Effect<HashMap.HashMap<string, VersionChainEntry>, Pg.ChainError, I>;
  readonly versions: (
    request: VersionChangesRequest,
  ) => Effect.Effect<MetadataPage, Pg.ChainError, I>;
}

/** One column's value as effect-orm holds it: a nullable column's is an `Option`. */
type StoredValue = NonNullable<ColumnValue> | Option.Option<ColumnValue>;

/**
 * A state as effect-orm's chain holds it.
 *
 * @since 0.0.0
 */
export type StoredState = { readonly [column: string]: StoredValue };

/**
 * A patch as effect-orm's chain takes it: an `undefined` column carries forward.
 *
 * @since 0.0.0
 */
export type StoredPatch = Partial<StoredState>;

/**
 * A leaf's effect-orm chain operations with the leaf's own state types
 * erased: a state is a {@link StoredState} keyed by field, a patch a
 * {@link StoredPatch}, the keyed level one of each per locale. The
 * kernel's state is untyped by design (a leaf's `Resource` schema validates
 * it above the port), so this is the shape the port hands the chain. Only
 * the operations the port delegates to are named.
 *
 * @since 0.0.0
 */
export type ErasedLeafChain<I> = Pick<
  Pg.LeafChain<
    StoredState,
    StoredState,
    StoredPatch,
    never,
    RootVersionExtra,
    { readonly [locale: string]: StoredState },
    { readonly [locale: string]: Option.Option<StoredPatch> },
    StoredState,
    string,
    I
  >,
  "create" | "update" | "restore" | "delete" | "restoreVersion" | "getVersion" | "history" | "head"
> & {
  readonly metadata: ChainMetadataReader<I>;
};

/**
 * A `proposedBy` the tree's root version table has no column for: recording
 * it would drop the contributor silently, so it is a defect (the
 * application's tree is missing `versionColumns: { proposedBy }`).
 *
 * @since 0.0.0
 */
export class ProposedByUnrecorded extends Schema.TaggedError<
  ProposedByUnrecorded,
  { readonly brand: unique symbol }
>()("ProposedByUnrecorded", { type: Schema.String, id: Schema.String }) {
  override get message(): string {
    return `${this.type} ${this.id}: an update carries proposedBy, but the tree's root version table has no proposedBy column (VersionTree.tables' root.versionColumns)`;
  }
}

/**
 * Change metadata a tree's root version table has no column to record.
 *
 * @since 0.0.0
 */
export class ChangeMetadataUnrecorded extends Schema.TaggedError<
  ChangeMetadataUnrecorded,
  { readonly brand: unique symbol }
>()("ChangeMetadataUnrecorded", {
  type: Schema.String,
  id: Schema.String,
  column: Schema.Literals(["changeNote", "minor"]),
}) {
  override get message(): string {
    return `${this.type} ${this.id}: a write carries ${this.column}, but the tree's root version table has no ${this.column} column (VersionTree.tables' root.versionColumns)`;
  }
}

/**
 * What {@link fromLeafChain} needs beside the chain itself.
 *
 * @since 0.0.0
 */
export interface LeafChainOptions<I> {
  /** The leaf's wire type, which a defect this adapter raises names. */
  readonly type: string;
  /** Hard-delete the node's identity row (cascading through its chain); a no-op for an unknown id. */
  readonly purge: (id: string) => Effect.Effect<void, Pg.ChainError, I>;
  /** Whether the root version table carries a `proposedBy` column. */
  readonly recordsProposedBy: boolean;
  /** Whether the root version table carries a `changeNote` column. */
  readonly recordsChangeNote: boolean;
  /** Whether the root version table carries a `minor` column. */
  readonly recordsMinor: boolean;
}

/**
 * The chain's write options from the kernel's actor and precondition: the
 * actor is required (`undefined` for no session), and an absent
 * `expectedVersion` is left out.
 */
const writeOptions = (actorId: Option.Option<string>, { expectedVersion }: Precondition) => ({
  actor: Option.getOrUndefined(actorId),
  ...(expectedVersion !== undefined && { expectedVersion }),
});

/** The kernel's locale level as the chain's keyed level, left out when absent. */
const keyedStates = ({ locales }: { readonly locales?: LocaleStates }) =>
  locales === undefined ? {} : { keyed: Record.map(locales, toOptions) };

/** The kernel's locale patch as the chain's: `null` drops the locale, `undefined` carries it. */
const keyedPatch = ({ locales }: { readonly locales?: LocalePatch }) =>
  locales === undefined
    ? {}
    : {
        keyed: Record.map(
          Record.filter(locales, (patch) => patch !== undefined),
          (patch) => Option.map(Option.fromNullishOr(patch), toOptions),
        ),
      };

/** An entry in the kernel's shape, with its root version metadata. */
const toEntry = (entry: Pg.Entry, metadata: VersionChangeMetadata): VersionChainEntry => ({
  version: entry.version,
  action: entry.action,
  timestamp: DateTime.toDateUtc(entry.timestamp),
  ...metadata,
});

const metadataOnly = (entry: VersionChainEntry): VersionChangeMetadata => ({
  changeNote: entry.changeNote,
  minor: entry.minor,
});

/** A snapshot in the kernel's shape: the keyed level as `locales`, omitted when it carries none. */
const toSnapshot = (
  snapshot: Pg.Snapshot<StoredState, { readonly [locale: string]: StoredState }>,
  metadata: VersionChangeMetadata,
): VersionSnapshot => {
  const entry = {
    ...toEntry(snapshot, metadata),
    state: fromOptions(snapshot.state),
  };
  return Record.isEmptyRecord(snapshot.keyed)
    ? entry
    : { ...entry, locales: Record.map(snapshot.keyed, fromOptions) };
};

// The chain's errors carry the kernel's names and fields (effect-orm-domain's
// `VersionChain`), so each maps onto the kernel's class of the same name. The
// mapping narrows by class, since the driver's own errors pass through.
const nodeNotFound = (error: Pg.NodeNotFound) =>
  new NodeNotFound({ type: error.type, id: error.id });
const versionNotFound = (error: Pg.VersionNotFound) =>
  new VersionNotFound({ type: error.type, id: error.id, version: error.version });
const nodeAlreadyExists = (error: Pg.NodeAlreadyExists) =>
  new NodeAlreadyExists({ type: error.type, id: error.id });
const staleVersion = (error: Pg.StaleVersion) =>
  new StaleVersion({
    type: error.type,
    id: error.id,
    expected: error.expected,
    current: error.current,
  });
const versionConflict = (error: Pg.VersionConflict) =>
  new VersionConflict({ id: error.id, version: error.version });

/** A write's errors: not found, stale or raced. */
const writeError = <E>(error: E | Pg.NodeNotFound | Pg.StaleVersion | Pg.VersionConflict) =>
  Schema.is(Pg.NodeNotFound)(error)
    ? nodeNotFound(error)
    : Schema.is(Pg.StaleVersion)(error)
      ? staleVersion(error)
      : Schema.is(Pg.VersionConflict)(error)
        ? versionConflict(error)
        : error;

/**
 * One leaf's effect-orm chain operations as the kernel's {@link VersionChain}
 * port. `actorId` becomes the chain's `actor`, `proposedBy` the root version
 * row's `proposedBy` extra, `locales` the chain's keyed level (`keyed`),
 * `stable` the levels' stable columns, and
 * each of the chain's tagged errors the kernel's of the same name
 * (`NodeAlreadyExists`, `NodeNotFound`, `VersionNotFound`, `StaleVersion`,
 * `VersionConflict`; `BrokenChain` stays a defect). `purge` is the
 * caller's identity delete. A `proposedBy` the root version table cannot
 * record dies {@link ProposedByUnrecorded}. An id that is no canonical UUID
 * (the identity table's type) names no node: `NodeNotFound` or
 * `VersionNotFound` as for an unknown id, none from `head`, and a no-op
 * `purge`, without reaching the chain.
 *
 * @since 0.0.0
 */
export const fromLeafChain = <I>(
  chain: ErasedLeafChain<I>,
  options: LeafChainOptions<I>,
): VersionChain<Pg.ChainError, I> => {
  const rootOf = (
    id: string,
    input: VersionWriteMetadata & { readonly proposedBy?: Option.Option<string> },
  ): Effect.Effect<Pick<Pg.Actor<RootVersionExtra>, "root">> =>
    Effect.gen(function* () {
      const proposedBy = input.proposedBy ?? Option.none();
      if (Option.isSome(proposedBy) && !options.recordsProposedBy) {
        return yield* Effect.die(new ProposedByUnrecorded({ type: options.type, id }));
      }
      if (input.changeNote !== undefined && !options.recordsChangeNote) {
        return yield* Effect.die(
          new ChangeMetadataUnrecorded({ type: options.type, id, column: "changeNote" }),
        );
      }
      if (input.minor !== undefined && !options.recordsMinor) {
        return yield* Effect.die(
          new ChangeMetadataUnrecorded({ type: options.type, id, column: "minor" }),
        );
      }

      const root: { -readonly [K in keyof RootVersionExtra]: RootVersionExtra[K] } = {};
      let recorded = false;
      if (Option.isSome(proposedBy)) {
        root.proposedBy = proposedBy.value;
        recorded = true;
      }
      if (input.changeNote !== undefined) {
        root.changeNote = input.changeNote;
        recorded = true;
      }
      if (input.minor !== undefined) {
        root.minor = input.minor;
        recorded = true;
      }
      return recorded ? { root } : {};
    });

  const metadataAt = (id: string, version: bigint) =>
    Effect.flatMap(chain.metadata.entries(id, [version]), (entries) =>
      Option.match(HashMap.get(entries, String(version)), {
        onNone: () => Effect.die(new BrokenChain({ type: options.type, id, version })),
        onSome: (entry) => Effect.succeed(metadataOnly(entry)),
      }),
    );

  const merge =
    (write: ErasedLeafChain<I>["update"]): VersionChain<Pg.ChainError, I>["update"] =>
    (input) =>
      Effect.flatMap(rootOf(input.id, input), (root) =>
        write({
          id: input.id,
          patch: toOptions(input.patch),
          ...keyedPatch(input),
          ...root,
          ...writeOptions(input.actorId, input),
        }),
      ).pipe(Effect.mapError(writeError));

  const port: VersionChain<Pg.ChainError, I> = {
    create: (input) =>
      Effect.flatMap(
        rootOf(
          Option.getOrElse(input.id, () => ""),
          input,
        ),
        (root) =>
          chain.create({
            ...Option.match(input.id, { onNone: () => ({}), onSome: (id) => ({ id }) }),
            state: toOptions(input.state),
            ...keyedStates(input),
            ...(input.stable !== undefined && { stable: toOptions(input.stable) }),
            ...root,
            actor: Option.getOrUndefined(input.actorId),
          }),
      ).pipe(
        Effect.mapError((error) =>
          Schema.is(Pg.NodeAlreadyExists)(error)
            ? nodeAlreadyExists(error)
            : Schema.is(Pg.VersionConflict)(error)
              ? versionConflict(error)
              : error,
        ),
      ),
    update: merge(chain.update),
    restore: merge(chain.restore),
    delete: (id, actorId, precondition = {}) =>
      Effect.flatMap(rootOf(id, precondition), (root) =>
        chain.delete(id, { ...writeOptions(actorId, precondition), ...root }),
      ).pipe(Effect.mapError(writeError)),
    restoreVersion: (id, version, actorId, precondition = {}) =>
      Effect.flatMap(rootOf(id, precondition), (root) =>
        chain.restoreVersion(id, version, { ...writeOptions(actorId, precondition), ...root }),
      ).pipe(
        Effect.mapError((error) =>
          Schema.is(Pg.VersionNotFound)(error)
            ? versionNotFound(error)
            : Schema.is(Pg.StaleVersion)(error)
              ? staleVersion(error)
              : Schema.is(Pg.VersionConflict)(error)
                ? versionConflict(error)
                : error,
        ),
      ),
    getVersion: (id, version) =>
      Effect.zipWith(chain.getVersion(id, version), metadataAt(id, version), (snapshot, metadata) =>
        toSnapshot(snapshot, metadata),
      ).pipe(
        Effect.mapError((error) =>
          Schema.is(Pg.VersionNotFound)(error) ? versionNotFound(error) : error,
        ),
      ),
    history: (id, limit) =>
      Effect.flatMap(chain.history(id, limit), (entries) =>
        Effect.flatMap(
          chain.metadata.entries(
            id,
            Array.map(entries, (entry) => entry.version),
          ),
          (metadata) =>
            Effect.forEach(
              entries,
              (entry) =>
                Option.match(HashMap.get(metadata, String(entry.version)), {
                  onNone: () =>
                    Effect.die(new BrokenChain({ type: options.type, id, version: entry.version })),
                  onSome: (found) => Effect.succeed(toEntry(entry, metadataOnly(found))),
                }),
              { concurrency: 1 },
            ),
        ),
      ).pipe(
        Effect.mapError((error) =>
          Schema.is(Pg.NodeNotFound)(error) ? nodeNotFound(error) : error,
        ),
      ),
    head: (id) =>
      Effect.flatMap(chain.head(id), (head) =>
        Option.match(head, {
          onNone: () => Effect.succeedNone,
          onSome: (entry) =>
            Effect.map(metadataAt(id, entry.version), (metadata) =>
              Option.some(toEntry(entry, metadata)),
            ),
        }),
      ),
    versions: (request) =>
      Effect.flatMap(chain.metadata.versions(request), (page) =>
        Effect.map(
          Effect.forEach(
            page.rows,
            (ref) =>
              Effect.map(chain.getVersion(ref.id, ref.version), (snapshot) => ({
                ref,
                snapshot: toSnapshot(snapshot, metadataOnly(ref)),
              })).pipe(
                Effect.catchTag("VersionNotFound", () =>
                  Effect.die(
                    new BrokenChain({ type: options.type, id: ref.id, version: ref.version }),
                  ),
                ),
              ),
            { concurrency: 1 },
          ),
          (rows): VersionChangesPage => ({
            rows: Array.map(rows, ({ ref, snapshot }): VersionChange => ({
              ...snapshot,
              id: ref.id,
              type: ref.type,
              createdAt: ref.createdAt,
              modifiedAt: ref.modifiedAt,
            })),
            more: page.more,
          }),
        ),
      ),
    purge: options.purge,
  };

  // The identity `id` is a `uuid`: an id of any other form names no node,
  // so it answers as an unknown one does, never as a query error.
  const { type } = options;
  return {
    ...port,
    update: (input) =>
      isNodeId(input.id)
        ? port.update(input)
        : Effect.fail(new NodeNotFound({ type, id: input.id })),
    restore: (input) =>
      isNodeId(input.id)
        ? port.restore(input)
        : Effect.fail(new NodeNotFound({ type, id: input.id })),
    delete: (id, actorId, precondition) =>
      isNodeId(id)
        ? port.delete(id, actorId, precondition)
        : Effect.fail(new NodeNotFound({ type, id })),
    restoreVersion: (id, version, actorId, precondition) =>
      isNodeId(id)
        ? port.restoreVersion(id, version, actorId, precondition)
        : Effect.fail(new VersionNotFound({ type, id, version })),
    getVersion: (id, version) =>
      isNodeId(id)
        ? port.getVersion(id, version)
        : Effect.fail(new VersionNotFound({ type, id, version })),
    history: (id, limit) =>
      isNodeId(id) ? port.history(id, limit) : Effect.fail(new NodeNotFound({ type, id })),
    head: (id) => (isNodeId(id) ? port.head(id) : Effect.succeedNone),
    purge: (id) => (isNodeId(id) ? port.purge(id) : Effect.void),
  };
};
