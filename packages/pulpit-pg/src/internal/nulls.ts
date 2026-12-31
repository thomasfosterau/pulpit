/**
 * @copyright Thomas Foster
 *
 * SQL `NULL` at the kernel's edge. The kernel spells an unset column `null`
 * (`ColumnValue`); effect-orm reads and writes it as `Option.none()`.
 *
 * @since 0.0.0
 */

import * as Option from "effect/Option";
import * as Record from "effect/Record";

/**
 * A row as effect-orm reads it, in the kernel's spelling: each nullable
 * column's value, or `null`.
 *
 * @since 0.0.0
 */
export const fromOptions = <A>(row: { readonly [column: string]: A | Option.Option<A> }) =>
  Record.map(row, (value) => (Option.isOption(value) ? Option.getOrNull(value) : value));

/**
 * The kernel's column values as effect-orm writes them: `null` as
 * `Option.none()`, anything else as it is.
 *
 * @since 0.0.0
 */
export const toOptions = <A>(values: { readonly [column: string]: A }) =>
  Record.map(values, (value) => (value === null ? Option.none() : value));
