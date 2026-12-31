import { Aggregate } from "@thomasfosterau/effect-domain";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Leaf from "../Leaf.ts";
import type { ColumnValue } from "../VersionChain.ts";

/** A column value under its own tag, so a stored `Date` never reads back as the string of its instant. */
const Stored = Schema.Union([
  Schema.Struct({ date: Schema.Date }),
  Schema.Struct({ bigint: Schema.BigInt }),
  Schema.Struct({ number: Schema.Number }),
  Schema.Struct({ json: Schema.Json }),
]);

const Column = Stored.pipe(
  Schema.decodeTo(
    Schema.Union([Schema.Date, Schema.BigInt, Schema.Number, Schema.Json]),
    SchemaTransformation.transform<ColumnValue, typeof Stored.Type>({
      decode: (stored) => {
        if ("date" in stored) return stored.date;
        if ("bigint" in stored) return stored.bigint;
        return "number" in stored ? stored.number : stored.json;
      },
      encode: (value) => {
        if (Predicate.isDate(value)) return { date: value };
        if (Predicate.isBigInt(value)) return { bigint: value };
        return Predicate.isNumber(value) ? { number: value } : { json: value };
      },
    }),
  ),
);

const Columns = Schema.Record(Schema.String, Column);

const ColumnState = Schema.Struct({
  isArchived: Schema.Boolean,
  state: Columns,
  locales: Schema.Record(Schema.String, Columns),
  stable: Columns,
});
type ColumnState = typeof ColumnState.Type;

/**
 * A leaf whose content is any set of columns, with no type to check them: what
 * the in-memory chain holds, since a test names a leaf before declaring one.
 */
export const columnLeaf = (type: string) =>
  Leaf.makePlain(Aggregate.make(type, { id: Schema.String, state: ColumnState, events: [] }), {
    type,
    contentOf: Option.some<ColumnState>,
    isArchived: ({ isArchived }: ColumnState) => isArchived,
    archived: (state: ColumnState) => ({ ...state, isArchived: true }),
    build: ({ state, locales, stable }) =>
      Effect.succeed({ state, locales, stable, isArchived: false }),
  });
