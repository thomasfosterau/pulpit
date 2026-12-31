/**
 * **A list filter's columns, renamed**: `./Edges` qualifies a leaf's filter
 * with an end's alias through it, so a store can render that filter against
 * the view it joined under the alias.
 *
 * Internal: not a package entry point (absent from `package.json`
 * `exports`) and excluded from the generated API docs (`docgen.json`).
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { isIn, membersWhere, relationshipOf, type ListFilter } from "../Filter.ts";

/**
 * Every column of `filter` rewritten by `rename`; the tree's shape and every
 * comparand are kept, and so is an `Exists` node's own filter, whose columns
 * are its relation's. Exhaustive over the expressions, so a new one cannot
 * slip through with its column unrenamed.
 */
export const renameColumns = (
  filter: ListFilter,
  rename: (column: string) => string,
): ListFilter => {
  const each = (parts: ReadonlyArray<ListFilter>) =>
    Array.map(parts, (part) => renameColumns(part, rename));
  return Match.value(filter).pipe(
    Match.tagsExhaustive({
      All: (node): ListFilter => node,
      Compare: (node): ListFilter => ({ ...node, field: rename(node.field) }),
      In: (node): ListFilter => ({ ...node, field: rename(node.field) }),
      Text: (node): ListFilter => ({ ...node, field: rename(node.field) }),
      Present: (node): ListFilter => ({ ...node, field: rename(node.field) }),
      Exists: (node): ListFilter =>
        Option.match(relationshipOf(node.relationship), {
          onNone: () => node,
          onSome: ({ column, relation }) =>
            isIn(rename(column), membersWhere(relation, node.filter)),
        }),
      And: (node): ListFilter => ({ ...node, filters: each(node.filters) }),
      Or: (node): ListFilter => ({ ...node, filters: each(node.filters) }),
      Not: (node): ListFilter => ({ ...node, filter: renameColumns(node.filter, rename) }),
    }),
  );
};
