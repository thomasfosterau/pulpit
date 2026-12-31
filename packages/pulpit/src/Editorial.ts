/**
 * **Editorial metadata** — an optional version facet for a leaf's status,
 * confidence and importance, with per-leaf vocabularies and the chain-derived
 * created / last-substantive-change dates Discovery projects.
 *
 * @copyright Thomas Foster
 * @module pulpit/editorial
 * @since 0.4.0
 */

import { Resource } from "@thomasfosterau/effect-jsonapi";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { ChainPatch, VersionChange } from "./VersionChain.ts";

/**
 * A leaf's editorial vocabularies. Each axis is nonempty; its values are
 * stored in the shared version column of the same name.
 *
 * @since 0.4.0
 */
export interface EditorialFacet<
  Status extends string = string,
  Confidence extends string = string,
  Importance extends string = string,
> {
  readonly status: readonly [Status, ...Status[]];
  readonly confidence: readonly [Confidence, ...Confidence[]];
  readonly importance: readonly [Importance, ...Importance[]];
}

/**
 * The shared version columns an editorial facet reads and writes.
 *
 * @since 0.4.0
 */
export const EDITORIAL_COLUMNS = ["status", "confidence", "importance"] as const;

/**
 * One editorial column name.
 *
 * @since 0.4.0
 */
export type EditorialColumn = (typeof EDITORIAL_COLUMNS)[number];

const vocabulary = (facet: EditorialFacet, column: EditorialColumn): ReadonlyArray<string> =>
  facet[column];

/**
 * The resource fields for an editorial facet: required, nullable attributes
 * that are optional at create / update and clearable with `null`.
 *
 * @since 0.4.0
 */
export const editorialResourceFields = <
  const Status extends string,
  const Confidence extends string,
  const Importance extends string,
>(
  facet: EditorialFacet<Status, Confidence, Importance>,
) => ({
  status: Resource.attribute(Schema.NullOr(Schema.Literals(facet.status)), {
    create: "optional",
  }),
  confidence: Resource.attribute(Schema.NullOr(Schema.Literals(facet.confidence)), {
    create: "optional",
  }),
  importance: Resource.attribute(Schema.NullOr(Schema.Literals(facet.importance)), {
    create: "optional",
  }),
});

/**
 * Why a patch is outside a facet's vocabularies, or none when every supplied
 * value is valid. `null` clears and `undefined` carries forward.
 *
 * @since 0.4.0
 */
export const editorialViolation = (
  facet: EditorialFacet,
  patch: ChainPatch,
): Option.Option<string> =>
  Array.findFirst(EDITORIAL_COLUMNS, (column) => {
    const value = patch[column];
    return (
      value !== undefined &&
      value !== null &&
      (!Predicate.isString(value) || !Array.contains(vocabulary(facet, column), value))
    );
  }).pipe(
    Option.map(
      (column) => `${column} must be null or one of: ${vocabulary(facet, column).join(", ")}`,
    ),
  );

/**
 * One version's editorial projection. Values outside the declared vocabulary
 * read as absent; the dates come from the chain, not from writable columns.
 *
 * @since 0.4.0
 */
export interface EditorialMetadata {
  readonly status: Option.Option<string>;
  readonly confidence: Option.Option<string>;
  readonly importance: Option.Option<string>;
  readonly createdAt: Date;
  readonly modifiedAt: Date;
}

/**
 * Project one reconstructed version through a leaf's editorial facet.
 *
 * @since 0.4.0
 */
export const editorialMetadata = (
  facet: EditorialFacet,
  change: VersionChange,
): EditorialMetadata => {
  const value = (column: EditorialColumn) =>
    Option.filter(Option.liftPredicate(change.state[column], Predicate.isString), (candidate) =>
      Array.contains(vocabulary(facet, column), candidate),
    );
  return {
    status: value("status"),
    confidence: value("confidence"),
    importance: value("importance"),
    createdAt: change.createdAt,
    modifiedAt: change.modifiedAt,
  };
};
