/**
 * A derived locale's lineage as the columns of its locale state, so it
 * travels with the text through every write path, a proposal's JSON patch
 * included. `./Leaf` keeps it as the locale's effect-domain `Lineage`.
 *
 * @internal
 */
import { Locale } from "@thomasfosterau/effect-domain";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { ChainState } from "../VersionChain.ts";

const LineageState = Schema.Struct({
  derivedFrom: Locale.Tag,
  derivedFromRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  derivation: Locale.Method,
});

/** `./Translation`'s `lineageColumns`. */
export const LINEAGE_COLUMNS = ["derivedFrom", "derivedFromRevision", "derivation"] as const;

const decode = Schema.decodeUnknownOption(LineageState);

/** The lineage a locale's state holds; none for an original, or for columns that don't make one. */
export const lineageIn = (state: ChainState): Option.Option<Locale.Lineage> =>
  Option.map(decode(state), ({ derivedFrom, derivedFromRevision, derivation }) => ({
    source: derivedFrom,
    sourceRevision: derivedFromRevision,
    method: derivation,
  }));

/** Whether a locale's state sets any lineage column. */
export const setsLineage = (state: ChainState): boolean =>
  Array.some(LINEAGE_COLUMNS, (column) => Predicate.isNotNullish(state[column]));

/** The columns that hold `lineage`. */
export const lineageState = (
  lineage: Omit<Locale.Lineage, "source"> & { readonly source: string },
) => ({
  derivedFrom: lineage.source,
  derivedFromRevision: lineage.sourceRevision,
  derivation: lineage.method,
});
