/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#leaf-store.
 *
 * @copyright Thomas Foster
 *
 * The kernel's `LeafStore` (docs/seams.md → `LeafStore`) over the
 * fail-closed current-version views effect-orm-domain's `VersionTree.views`
 * derives from a tree, plus the owner table the kernel's owned leaves stamp
 * (`core.node_owner` in the applications), which is pulpit's vocabulary and
 * so lives here, not in effect-orm.
 *
 * Each row is the leaf view's row (`id`, the head's `version` and `action`,
 * the identity extras, every level's columns, `timestamp`, `createdAt`) with
 * the node's owner LEFT JOINed in as `ownerId`. `list` renders the kernel's
 * `ListFilter` and list order (`./Filter`) and returns the unpaged total as
 * a window column; `distinct` reads one column's distinct string values
 * over the same rows. Every read and write runs in the caller's transaction,
 * as the version chain does: no store opens a connection or a transaction
 * of its own.
 *
 * @since 0.0.0
 */

import * as Table from "@thomasfosterau/effect-orm/Table";
import {
  VersionTreeError,
  type AnyTables,
  type Tree,
} from "@thomasfosterau/effect-orm-domain/VersionTree";
import type { LeafRow, LeafStore } from "@thomasfosterau/pulpit/Subtype";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import type { FilterRelations } from "./Filter.ts";
import type * as Client from "./internal/client.ts";
import { levelOf } from "./internal/level.ts";
import * as Owners from "./internal/owners.ts";
import { leafRows, localisedStoreOver, ownedKeys, relating, storeOver } from "./internal/rows.ts";

/**
 * The owner column a leaf store joins in, under the key the kernel's
 * `ownedAccess` reads (`ownerColumn: "ownerId"`).
 *
 * @since 0.0.0
 */
export const OWNER_COLUMN = Owners.OWNER_COLUMN;

/**
 * Build the owner table (`node_owner` unless `name` says otherwise): one row
 * per owned node, `node_id` its primary key and a foreign key to the
 * identity table that cascades on delete (so `purge` takes it too), and
 * `owner_id` the owning account, indexed for the owner arm of a list.
 * Declare the result (the table and its index) in the application's
 * `Database.make`, and hand its `table` to the stores.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeNodeOwnerTable } from "@thomasfosterau/pulpit-pg/LeafStore";
 *
 * const schema = PgSchema.make("core");
 * const tree = VersionTree.define({ post: { leaf: { title: Column.text().nullable() } } });
 * const tables = VersionTree.tables(tree, { schema });
 * const owners = makeNodeOwnerTable({ schema, identity: tables.root.identity });
 * strictEqual(Table.getName(owners.table), "node_owner");
 * ```
 *
 * @since 0.0.0
 */
export const makeNodeOwnerTable = Owners.makeNodeOwnerTable;

/**
 * The owner table a leaf store reads and stamps: {@link makeNodeOwnerTable}'s.
 *
 * @since 0.0.0
 */
export type NodeOwnerTable = Owners.NodeOwnerTable;

/**
 * What a store's statement fails with: effect-orm's query and write errors.
 *
 * @since 0.0.0
 */
export type StoreError = Client.StoreError;

/**
 * The application's client service, as the stores take it: its
 * `Client.Service` class for the database that declares the tree.
 *
 * @since 0.0.0
 */
export type ClientKey<I> = Client.ClientKey<I>;

/**
 * Every leaf's {@link LeafStore}, keyed by leaf name: rows are the kernel's
 * `LeafRow`.
 *
 * @since 0.0.0
 */
export type LeafStores<Leaf extends string, I> = {
  readonly [K in Leaf]: LeafStore<LeafRow, StoreError, I>;
};

/** A level's own columns: its version table's and its stable table's, but their keys. */
const levelKeys = (level: {
  readonly stable: Table.AnyTable;
  readonly version: Table.AnyTable;
}): ReadonlyArray<string> => [
  ...Array.filter(
    Record.keys(Table.getColumns(level.version)),
    (key) => key !== "id" && key !== "version",
  ),
  ...Array.filter(
    Record.keys(Table.getColumns(level.stable)),
    (key) => key !== "id" && key !== "type",
  ),
];

/** The keys a leaf view projects itself, beside the levels' columns. */
const PROJECTED = ["id", "version", "action", "timestamp", "createdAt", OWNER_COLUMN] as const;

/**
 * Refuse a leaf whose view would take one key from two sources: the later
 * would silently shadow the earlier (`VersionTreeError`, at module load).
 */
const checkMerge = (
  leaf: string,
  sources: ReadonlyArray<readonly [source: string, keys: ReadonlyArray<string>]>,
): void => {
  Array.reduce(sources, Record.empty<string, string>(), (seen, [source, keys]) =>
    Array.reduce(keys, seen, (acc, key) =>
      Option.match(Record.get(acc, key), {
        onNone: () => ({ ...acc, [key]: source }),
        onSome: (earlier) => {
          throw new VersionTreeError({
            message: `makeLeafStores: leaf "${leaf}"'s view takes "${key}" from both ${earlier} and ${source}; the later would silently shadow the earlier. Rename one.`,
          });
        },
      }),
    ),
  );
};

/**
 * Bind the kernel's {@link LeafStore} to every leaf view of a tree, with
 * the owner joined in from `owners`, in the caller's transaction.
 *
 * - `get` / `getMany` read the view by id; an id that is no canonical UUID
 *   names no row.
 * - `list` renders the kernel's filter and order over the view's columns
 *   plus `ownerId`, and pages with the unpaged total.
 * - `distinct` reads one string column's distinct values, by code point.
 * - `ownerOf` / `stampOwner` read and write the owner table.
 * - A leaf with a keyed view (`views.keyed`) lists one row per
 *   `(id, locale)`, and `listLocalised` one row per node in its most
 *   preferred locale.
 * - `relations` are the sets a list's filter may read by name (the follower
 *   and membership seams', an edge family's members): the social, membership
 *   and edge stores' `relations`, spread together. A filter over one missing
 *   here admits no row.
 *
 * Throws `VersionTreeError` at module load when a view would take a key
 * from two sources (an identity extra named like a level column, say).
 *
 * @since 0.0.0
 */
export const makeLeafStores = <S, Leaf extends string, I>(config: {
  readonly tree: Tree<S>;
  readonly tables: AnyTables;
  readonly views: {
    readonly leaves: { readonly [K in Leaf]: Table.AnyTable };
    readonly keyed?: { readonly [leaf: string]: Table.AnyTable };
  };
  readonly owners: NodeOwnerTable;
  readonly relations?: FilterRelations;
  readonly client: ClientKey<I>;
}): LeafStores<Leaf, I> => {
  const { tree, tables, owners, relations, client } = config;
  const identityExtras = Array.filter(
    Record.keys(Table.getColumns(tables.root.identity)),
    (key) => key !== "id" && key !== "type",
  );

  const storeOf = (leaf: string, view: Table.AnyTable): LeafStore<LeafRow, StoreError, I> => {
    const path = Option.match(
      Array.findFirst(tree.levels, (level) => level.name === leaf),
      {
        onNone: () => [leaf],
        onSome: (level) => [...level.ancestors, leaf],
      },
    );
    checkMerge(leaf, [
      ["the view's own projection", PROJECTED],
      ["the identity table", identityExtras],
      ...Array.flatMap(path, (name) =>
        Array.fromOption(
          Option.map(
            Record.get(tables.levels, name),
            (level) => [`level "${name}"`, levelKeys(level)] as const,
          ),
        ),
      ),
    ]);
    const shared = relating(leafRows(leaf, view, owners), relations);
    return Option.match(Record.get(config.views.keyed ?? {}, leaf), {
      onNone: () => storeOver(leaf, shared, ownedKeys(view), owners, client),
      onSome: (keyedView) =>
        localisedStoreOver(
          leaf,
          shared,
          relating(leafRows(leaf, keyedView, owners, `${leaf}_locale_rows`), relations),
          ownedKeys(keyedView),
          owners,
          client,
        ),
    });
  };

  return Record.map(config.views.leaves, (view, leaf) => storeOf(leaf, view));
};

/**
 * The kernel's `LeafStore` over the current-version view of the leaf whose
 * type is `type`: `makeLeafStores`' for that one leaf, by its type's name.
 *
 * `views` is `VersionTree.views` of `OntologyTree.make`'s tree and tables.
 * Such a view has the chain's own `createdAt`, so the ontology leaves
 * effect-domain's `Audit.createdAt` out: the views would take one key from
 * two sources, which `VersionTree.views` refuses.
 *
 * Throws `VersionTreeError` at module load when the type has no view, or as
 * `makeLeafStores` does.
 *
 * @since 0.5.0
 */
export const makeLeafStore = <S, I>(config: {
  readonly type: string;
  readonly tree: Tree<S>;
  readonly tables: AnyTables;
  /** Each type's level, by the type's name. */
  readonly leaves?: Readonly<Record<string, string>>;
  readonly views: {
    readonly leaves: Readonly<Record<string, Table.AnyTable>>;
    readonly keyed?: Readonly<Record<string, Table.AnyTable>>;
  };
  readonly owners: NodeOwnerTable;
  readonly relations?: FilterRelations;
  readonly client: ClientKey<I>;
}): LeafStore<LeafRow, StoreError, I> => {
  const { type, leaves, views, ...rest } = config;
  const level = levelOf(type, leaves);
  const stores = makeLeafStores({
    ...rest,
    views: { ...views, leaves: Record.filter(views.leaves, (_, name) => name === level) },
  });
  return Option.getOrElse(Record.get(stores, level), () => {
    throw new VersionTreeError({
      message: `makeLeafStore: type "${type}" has no view: its level would be "${level}"`,
    });
  });
};
