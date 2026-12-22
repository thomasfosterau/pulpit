/**
 * @copyright Thomas Foster
 *
 * The database client every store reads and writes through: the
 * application's effect-orm `Client.Service` for the database that declares
 * the tree, erased to the builders the stores use. A store never opens a
 * transaction: its statements join the caller's, as effect-orm's do.
 *
 * @since 0.0.0
 */

import type * as Client from "@thomasfosterau/effect-orm/Client";
import type { AnyExpr, Expr, OrderTerm, Subquery } from "@thomasfosterau/effect-orm/Expr";
import { unbound } from "@thomasfosterau/effect-orm/Query";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import type { ChainError } from "@thomasfosterau/effect-orm-domain/VersionChain";
import type * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/**
 * The client a store yields: the application's database client, its tables
 * erased (a store is generic over the application's tree, so its own
 * statements are typed by the tables it builds, not the database's: a
 * database type that names none of them would refuse every one).
 *
 * @since 0.0.0
 */
export type StoreClient = Client.DatabaseClient<any>;

/**
 * The builders bound to no database, for a select another statement embeds.
 *
 * @since 0.5.0
 */
export const unboundClient: StoreClient =
  // SAFETY: `unbound` has the client's own select builders. A select from it
  // fails if it is run, so it is only ever embedded in a store's statement.
  unbound as unknown as StoreClient;

/**
 * The application's client service: its `Client.Service` class, whose
 * identifier is the stores' requirement.
 *
 * @since 0.0.0
 */
export type ClientKey<I> = Context.Key<I, StoreClient>;

/**
 * What a store's statement fails with: effect-orm's query and write errors
 * (the driver's `SqlError`, an encode or decode failure, a constraint
 * violation).
 *
 * @since 0.0.0
 */
export type StoreError = ChainError;

/**
 * A select over the tree's derived relations (row sources, views and their
 * subqueries), typed by its rows only: the relations a store composes are
 * built at run time from the application's tree, so effect-orm's static
 * scope checks (each table in the query, no table twice) have no names to
 * check. The SQL is the builders' own.
 *
 * @since 0.0.0
 */
export interface LooseQuery<Row>
  extends Effect.Effect<ReadonlyArray<Row>, StoreError>, Subquery<Row, string> {
  readonly where: (predicate: AnyExpr) => LooseQuery<Row>;
  readonly leftJoin: (relation: Table.AnyTable, on: AnyExpr) => LooseQuery<Row>;
  readonly innerJoin: (relation: Table.AnyTable, on: AnyExpr) => LooseQuery<Row>;
  readonly orderBy: (...terms: ReadonlyArray<AnyExpr | OrderTerm<string>>) => LooseQuery<Row>;
  readonly groupBy: (...columns: ReadonlyArray<AnyExpr>) => LooseQuery<Row>;
  readonly limit: (n: number) => LooseQuery<Row>;
  readonly offset: (n: number) => LooseQuery<Row>;
  readonly for: (
    strength: "update" | "no key update" | "share" | "key share",
    options?: { readonly of?: ReadonlyArray<Table.AnyTable> },
  ) => LooseQuery<Row>;
  readonly correlate: (...relations: ReadonlyArray<Table.AnyTable>) => LooseQuery<Row>;
  readonly unionAll: (other: LooseQuery<Row>) => {
    readonly as: (alias: string) => Table.AnyTable;
  };
  readonly as: (alias: string) => Table.AnyTable;
}

/**
 * The selects of {@link LooseQuery}, over a store's client.
 *
 * @since 0.0.0
 */
export interface LooseBuilders {
  readonly select: <S extends Readonly<Record<string, AnyExpr>>>(
    selection: S,
  ) => { readonly from: (relation: Table.AnyTable) => LooseQuery<RowOf<S>> };
  readonly selectDistinct: <S extends Readonly<Record<string, AnyExpr>>>(
    selection: S,
  ) => { readonly from: (relation: Table.AnyTable) => LooseQuery<RowOf<S>> };
  readonly selectDistinctOn: <S extends Readonly<Record<string, AnyExpr>>>(
    on: ReadonlyArray<AnyExpr>,
    selection: S,
  ) => { readonly from: (relation: Table.AnyTable) => LooseQuery<RowOf<S>> };
}

/** A loose select's row: each selected expression's decoded type. */
export type RowOf<S> = {
  readonly [K in keyof S]: S[K] extends Expr<infer T, string> ? T : unknown;
};

/**
 * A store's client as {@link LooseBuilders}: the same builders, their
 * static scope checks dropped.
 *
 * @since 0.0.0
 */
export const loose = (db: StoreClient): LooseBuilders =>
  // SAFETY: the client's own select builders, whose methods `LooseBuilders`
  // names with their static scope checks dropped; nothing else is reached.
  db as unknown as LooseBuilders;
