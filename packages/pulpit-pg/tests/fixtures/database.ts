/**
 * The suites' database: PGlite (PostgreSQL compiled to WebAssembly, with
 * `pgcrypto`) for `test:unit`, migrated once per worker and cloned per file;
 * or, when `DATABASE_URL_TEST` names one (the integration suite's global
 * setup provisions it), a real PostgreSQL server. Each file gets its own
 * runtime; cases start from `truncate`.
 */

import { PgliteClient } from "@effect/sql-pglite";
import * as PgClient from "@effect/sql-pg/PgClient";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Migrator } from "@thomasfosterau/effect-orm-pg";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { afterAll } from "vite-plus/test";
import { Db, fixtureDatabase } from "./tree.ts";

/** Create every fixture object, through the `SqlClient` in context. */
export const migrate = Effect.asVoid(Migrator.apply(fixtureDatabase));

/** PGlite failing to boot, clone or close: the driver's fault. */
const driverFault = (cause: unknown) =>
  new SqlError.SqlError({ reason: new SqlError.ConnectionError({ cause }) });

/** Boot PGlite and migrate the fixture into it. */
const bootTemplate = Effect.fn("pulpit-pg/test.bootTemplate")(function* () {
  const instance = yield* Effect.tryPromise({
    try: () => PGlite.create({ extensions: { pgcrypto } }),
    catch: driverFault,
  });
  yield* Effect.scoped(
    Effect.provideServiceEffect(
      migrate,
      SqlClient.SqlClient,
      PgliteClient.fromClient({ liveClient: instance }),
    ),
  ).pipe(Effect.provide(Reactivity.layer));
  return instance;
}, Effect.orDie);

/** The migrated PGlite instance, booted once per worker. */
let template = Option.none<Promise<PGlite>>();
const migratedTemplate = () => {
  const booted = Option.getOrElse(template, () => Effect.runPromise(bootTemplate()));
  template = Option.some(booted);
  return booted;
};

/** A fresh clone of the migrated template. */
const pglite: Layer.Layer<SqlClient.SqlClient, SqlError.SqlError> = PgliteClient.layerFrom(
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => migratedTemplate().then((instance) => instance.clone()),
      catch: driverFault,
    }),
    (instance) =>
      Effect.orDie(Effect.tryPromise({ try: () => instance.close(), catch: driverFault })),
  ).pipe(Effect.flatMap((liveClient) => PgliteClient.fromClient({ liveClient }))),
);

/** The server `DATABASE_URL_TEST` names, if it is set; else PGlite. */
const sqlLayer = (maxConnections: number) =>
  Layer.unwrap(
    Effect.map(Config.option(Config.Redacted("DATABASE_URL_TEST")), (given) =>
      Option.match(given, {
        onNone: () => pglite,
        onSome: (url) => PgClient.layer({ url, maxConnections }),
      }),
    ),
  );

/**
 * Whether the suite runs against a real PostgreSQL server, where a case may
 * hold two connections at once (PGlite has one).
 */
// @effect-diagnostics-next-line processEnv:off -- read when the file is collected, before any Effect runs
export const isServer = process.env["DATABASE_URL_TEST"] !== undefined;

/**
 * Every fixture table, emptied: the tables of every test schema, in one
 * `TRUNCATE … CASCADE`.
 */
export const truncate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
    WHERE schemaname IN ('pulpit_test', 'pulpit_plain', 'pulpit_typed')`;
  yield* sql.unsafe(`TRUNCATE ${rows.map((row) => row.name).join(", ")} CASCADE`);
}).pipe(Effect.orDie);

/** Run `f` with the suites' database client. */
export const withDb = <A, E, R>(f: (db: Db["Service"]) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    return yield* f(yield* Db);
  });

/**
 * A file's database: its runtime (disposed after the file), and runners
 * that execute an effect in a committed transaction of its own. A driver
 * fault (`SqlError`) is a defect; every other failure is the effect's own.
 */
export const testDatabase = (options: { readonly connections?: number } = {}) => {
  const runtime = ManagedRuntime.make(
    Layer.orDie(Db.layer({ pulpit_test: sqlLayer(options.connections ?? 4) })),
  );
  afterAll(() => runtime.dispose());

  /** Run `effect` in its own transaction; its failure is the result's. */
  const transact = <A, E>(effect: Effect.Effect<A, E, Db | SqlClient.SqlClient>) =>
    Effect.flatMap(runtime.contextEffect, (context) =>
      Effect.provide(
        withDb((db) => db.transaction(effect)).pipe(
          Effect.catchIf(SqlError.isSqlError, (error) => Effect.die(error)),
        ),
        context,
      ),
    );

  /** Run `effect` in its own transaction, failing the case on any error. */
  const exec = <A, E>(effect: Effect.Effect<A, E, Db | SqlClient.SqlClient>) =>
    Effect.orDie(transact(effect));

  /** Run `effect` on the runtime's client without opening a transaction or remapping its errors. */
  const direct = <A, E>(effect: Effect.Effect<A, E, Db | SqlClient.SqlClient>) =>
    Effect.flatMap(runtime.contextEffect, (context) => Effect.provide(effect, context));

  return {
    transact,
    direct,
    exec,
    /** `transact`'s exit, as a promise, for the kernel's conformance suites. */
    runPromise: <A, E>(effect: Effect.Effect<A, E, Db | SqlClient.SqlClient>) =>
      Effect.runPromiseExit(transact(effect)),
  };
};
