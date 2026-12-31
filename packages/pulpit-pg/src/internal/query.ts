/**
 * Raw-SQL reads, decoded: a statement on the client's `effect/sql` client,
 * each row checked against the schema the store's own statement promises.
 * A row that fails it is a defect (the store wrote the SQL that produced
 * it), so its `SchemaError` dies instead of widening every seam's error
 * channel. A query failure keeps its `SqlError`.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { StoreClient } from "./client.ts";

/** The rows `statement` reads, each decoded with `row`; a row that fails `row` is a defect. */
export const selectRows = <S extends Schema.Decoder<unknown>, E>(
  statement: Effect.Effect<ReadonlyArray<unknown>, E>,
  row: S,
): Effect.Effect<ReadonlyArray<S["Type"]>, E, S["DecodingServices"]> =>
  Effect.flatMap(statement, (rows) => Effect.orDie(Schema.decodeEffect(Schema.Array(row))(rows)));

/** A fresh row id, `gen_random_uuid()` as text: what a store's `mintId` answers. */
export const mintUuid = (db: StoreClient) =>
  Effect.flatMap(
    selectRows(db.sql`SELECT gen_random_uuid()::text AS id`, Schema.Struct({ id: Schema.String })),
    (rows) => Effect.orDie(Effect.fromOption(Option.map(Array.head(rows), (row) => row.id))),
  );
