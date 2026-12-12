/**
 * The integration suite's global setup: a PostgreSQL database with the
 * fixture migrated, published to the suites as `DATABASE_URL_TEST`. An
 * explicit `DATABASE_URL_TEST` is migrated and used as it is; otherwise a
 * fresh database is created on the server the `PG*` variables name (and
 * dropped after the run).
 */

import * as PgClient from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { migrate } from "../fixtures/database.ts";

const env = (name: string) => Option.fromNullishOr(process.env[name]);

/** The `PG*` server's URL, naming `database`. */
const serverUrl = (database: string) => {
  const url = new URL("postgres://localhost");
  url.hostname = Option.getOrElse(env("PGHOST"), () => "localhost");
  url.port = Option.getOrElse(env("PGPORT"), () => "5432");
  url.username = Option.getOrElse(env("PGUSER"), () => "postgres");
  url.password = Option.getOrElse(env("PGPASSWORD"), () => "");
  url.pathname = `/${database}`;
  return url.toString();
};

/** Run `effect` with a one-connection client on `url`. */
const on = <A, E>(url: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.provide(
      effect,
      Layer.orDie(PgClient.layer({ url: Redacted.make(url), maxConnections: 1 })),
    ),
  );

export default async function setup() {
  const given = env("DATABASE_URL_TEST");
  if (Option.isSome(given)) {
    await on(given.value, migrate);
    return () => Promise.resolve();
  }
  const name = `pulpit_pg_${process.pid}`;
  const admin = serverUrl(Option.getOrElse(env("PGDATABASE"), () => "postgres"));
  const url = serverUrl(name);
  await on(
    admin,
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`CREATE DATABASE ${name}`)),
  );
  await on(url, migrate);
  process.env["DATABASE_URL_TEST"] = url;
  return () =>
    on(
      admin,
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`),
      ),
    );
}
