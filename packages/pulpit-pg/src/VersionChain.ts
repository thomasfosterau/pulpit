/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#version-chain.
 *
 * @copyright Thomas Foster
 *
 * The kernel's `VersionChain` port over effect-orm-domain's `VersionChain`: one
 * port per leaf of an application's tree, written straight over the tables
 * `VersionTree.tables` derives from it.
 *
 * Every operation but `purge` is the effect-orm chain's own, so every
 * invariant of the kernel's `./VersionChain` (append-only, never an upsert,
 * no resurrection by a plain update, no partial restore, bounded history,
 * and the expected-version precondition checked against the head the append
 * extends) is held by the chain; this module maps the kernel's inputs onto
 * it and its tagged errors one to one onto the kernel's. `purge` deletes the
 * node's identity row, which cascades through every level of its chain:
 * the erasure's one write (`VERSION-CHAIN-001/002`'s documented exception).
 * Each write runs in a savepoint of the caller's transaction; none opens a
 * transaction of its own. Every operation requires the application's
 * client service, as the kernel's `R`.
 *
 * @since 0.0.0
 */

import { and, eq } from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Pg from "@thomasfosterau/effect-orm-domain/VersionChain";
import { columnOf, type AnyTables, type Tree } from "@thomasfosterau/effect-orm-domain/VersionTree";
import type { VersionChain } from "@thomasfosterau/pulpit/VersionChain";
import * as Effect from "effect/Effect";
import * as R from "effect/Record";
import type { ClientKey } from "./internal/client.ts";
import { fromLeafChain, type ErasedLeafChain } from "./internal/leaf-chain.ts";
import { versionMetadataReader } from "./internal/version-metadata.ts";

/**
 * What a chain operation fails with besides the kernel's errors: effect-orm's
 * query and write errors.
 *
 * @since 0.0.0
 */
export type ChainError = Pg.ChainError;

/**
 * Every leaf's kernel {@link VersionChain} port, keyed by leaf name, as
 * {@link makeVersionChains} returns them: `I` the application's client
 * service.
 *
 * @since 0.0.0
 */
export type VersionChains<Leaf extends string, I> = {
  readonly [K in Leaf]: VersionChain<ChainError, I>;
};

/**
 * Bind the kernel's `VersionChain` port to every leaf of a tree: effect-orm-domain's
 * `VersionChain.make` over the same `{ tree, tables, client }`, each leaf's
 * chain mapped onto the port.
 *
 * - `create` / `update` / `restore` / `delete` / `restoreVersion` /
 *   `getVersion` / `history` / `head` are the chain's, with its errors mapped
 *   one to one (`NodeAlreadyExists`, `NodeNotFound`, `VersionNotFound`,
 *   `StaleVersion`, `VersionConflict`; `BrokenChain` stays a defect). State
 *   is keyed by column key across the leaf's whole path, and a key that
 *   names no column of it is not stored. The chain's `DateTime` timestamps
 *   reach the kernel as `Date`s.
 * - `actorId` is the root version row's actor; `locales` the leaf's keyed
 *   level (`keyed: { name: "locale", … }` in the tree), which `getVersion`
 *   returns as `locales`, omitting the key for a version that carries none.
 * - `stable` is the stable columns of the leaf's path (`stableColumns` in
 *   `VersionTree.tables`' `levels`), written once by `create`; the leaf's
 *   view reads them beside its versioned columns.
 * - `proposedBy` is the root version row's `proposedBy` extra: declare it in
 *   `VersionTree.tables`' `root.versionColumns` to accept proposals. An
 *   update that carries one over a tree without that column dies, rather
 *   than dropping the contributor.
 * - `purge(id)` deletes the node's identity row, scoped to the leaf, which
 *   cascades through every level of its chain; a no-op for an unknown id or
 *   another leaf's node.
 *
 * Throws effect-orm-domain's `VersionTreeError` at module load when the tables
 * were not built from the tree.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { Client, Database } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeVersionChains } from "@thomasfosterau/pulpit-pg/VersionChain";
 * import { defineVersionChain } from "@thomasfosterau/pulpit/VersionChain";
 * import * as Option from "effect/Option";
 *
 * const content = PgSchema.make("content");
 * const tree = VersionTree.define({ post: { leaf: { title: Column.text().nullable() } } });
 * const tables = VersionTree.tables(tree, {
 *   schema: content,
 *   root: { versionColumns: { proposedBy: Column.text().nullable().named("proposed_by") } },
 * });
 * const app = Database.make("app", content, VersionTree.group(tables));
 * class Db extends Client.Service<Db>()("app/Db", [app]) {}
 *
 * const chains = makeVersionChains({ tree, tables, client: Db });
 * const posts = defineVersionChain("post", chains.post);
 *
 * // An Effect requiring the database; run it with the application's layer.
 * const created = posts.create({
 *   id: Option.none(),
 *   state: { title: "Hello" },
 *   actorId: Option.none(),
 * });
 * deepStrictEqual(Object.keys(chains), ["post"]);
 * deepStrictEqual(typeof created, "object");
 * ```
 *
 * @since 0.0.0
 */
export const makeVersionChains = <S, I>(config: {
  readonly tree: Tree<S>;
  readonly tables: AnyTables;
  readonly client: ClientKey<I>;
}) => {
  const chains = Pg.make(config);
  type Chains = typeof chains;
  const { client, tables } = config;
  const identity = tables.root.identity;
  const identityId = columnOf(identity, "id");
  const identityType = columnOf(identity, "type");
  const versionColumns = Table.getColumns(tables.root.version);
  const recordsProposedBy = R.has(versionColumns, "proposedBy");
  const recordsChangeNote = R.has(versionColumns, "changeNote");
  const recordsMinor = R.has(versionColumns, "minor");

  const purge = (leaf: string) =>
    Effect.fn(`${leaf}.purge`)(function* (id: string) {
      const db = yield* client;
      yield* db.deleteFrom(identity).where(and(eq(identityId, id), eq(identityType, leaf)));
    });

  // SAFETY: the kernel's state is untyped by design (a leaf's `Resource`
  // schema validates it above the port), so each typed leaf chain is read as
  // its erased form: the same runtime operations, over the same keys
  // (`ErasedLeafChain`); only the per-leaf precision is dropped.
  const erased = chains as unknown as Readonly<Record<string, ErasedLeafChain<I>>>;
  const ports = R.map(erased, (chain, leaf) =>
    fromLeafChain(
      { ...chain, metadata: versionMetadataReader({ type: leaf, tables, client }) },
      {
        type: leaf,
        purge: purge(leaf),
        recordsProposedBy,
        recordsChangeNote,
        recordsMinor,
      },
    ),
  );
  // SAFETY: `ports` has exactly `chains`' keys, the tree's leaves.
  return ports as VersionChains<keyof Chains & string, I>;
};
