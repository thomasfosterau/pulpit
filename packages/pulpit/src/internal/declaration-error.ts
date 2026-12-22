/**
 * `./Subtype`'s declaration error, here so that the modules which declare
 * parts of a leaf can throw it without importing the factory.
 *
 * @module pulpit/internal/declaration-error
 */

import * as Schema from "effect/Schema";

export class SubtypeDeclarationError extends Schema.TaggedError<
  SubtypeDeclarationError,
  { readonly brand: unique symbol }
>()("SubtypeDeclarationError", { message: Schema.String }) {}
