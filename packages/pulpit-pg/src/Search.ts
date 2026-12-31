/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#search.
 *
 * @copyright Thomas Foster
 *
 * The kernel's `SearchBranch` (docs/seams.md → `SearchBranch`)
 * over a tree's views: one ranked statement per branch that renders the
 * leaf's read scope (`searchScopeFilter`) through `./Filter` beside the rank,
 * so a row outside the scope is never ranked and never shifts another hit's
 * rank (`SEC-AUTH-ENUM-001`). A publish-gated leaf's branch is
 * `./Publication`'s `searchBranch`, over the rows `LiveView.list` reads for
 * the request's `headFor`.
 *
 * @since 0.0.0
 */

import { sql, type AnyExpr } from "@thomasfosterau/effect-orm/Expr";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import type { SearchBranch } from "@thomasfosterau/pulpit/Search";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import type { FilterColumns, FilterRelations } from "./Filter.ts";
import type { ClientKey, StoreError } from "./internal/client.ts";
import type { NodeOwnerTable } from "./internal/owners.ts";
import * as Rows from "./internal/rows.ts";

/**
 * How a branch ranks a row for a query: `matches`, the predicate every hit
 * satisfies, and `score`, a number (read as `double precision`), best
 * (highest) first, ties by id; none when the
 * query can match nothing, so the branch reads nothing (a literal-id branch
 * handed a query that is no identifier, say). `columns` are the branch's
 * row source's, by field key: the view's, a branch view's `project`
 * columns among them, and `ownerId`.
 *
 * @since 0.0.0
 */
export type SearchRank = Rows.SearchRank;

/**
 * A branch's name (the key `FusedHit.ranks` reports it under), its fusion
 * weight (`1` when omitted) and its rank.
 *
 * @since 0.0.0
 */
export interface SearchBranchOptions {
  readonly name: string;
  readonly weight?: number;
  readonly rank: SearchRank;
}

/**
 * Bind the kernel's `SearchBranch` to one view of a tree: a leaf view
 * (`views.leaves[leaf]`), or a branch view (`views.branches[marker]`, a
 * `UNION ALL` over the marker's leaves with its `project` columns), the
 * owner joined in as `ownerId` as `./LeafStore` reads it.
 *
 * `search({ query, scope, limit })` is one statement: `SELECT id … WHERE
 * rank.matches AND scope ORDER BY (rank.score)::float8 DESC NULLS LAST, id LIMIT
 * limit`, `scope` rendered by `renderListFilter` over the same columns
 * `./LeafStore`'s `list` renders it over, so the leaf's
 * `searchScopeFilter` scopes the ranking itself. A scope node over a column
 * the view lacks is `false`, so a branch view without a leaf's access
 * columns ranks none of its rows; `relations` are the sets it may read, as
 * `makeLeafStores` takes them. `limit` is clamped to `[0,
 * MAX_PAGE_LIMIT]`. `request.headFor` is ignored: a leaf or branch view
 * has no live pointer (a gated leaf's branch is `./Publication`'s
 * `searchBranch`). Applies no other policy, never opens a transaction, and
 * fails only with the driver's query error. The hits are ids for
 * `hydrateSearchHits`, which re-reads each through the leaf's gated
 * `getMany`.
 *
 * Throws effect-orm-domain's `VersionTreeError` at module load for a view with
 * no `id` column.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Client, Database, Expr } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeNodeOwnerTable } from "@thomasfosterau/pulpit-pg/LeafStore";
 * import { fullTextRank, makeSearchBranch } from "@thomasfosterau/pulpit-pg/Search";
 *
 * const schema = PgSchema.make("content");
 * const tree = VersionTree.define({ post: { leaf: { title: Column.text().nullable() } } });
 * const tables = VersionTree.tables(tree, { schema });
 * const views = VersionTree.views(tree, tables, { schema });
 * const owners = makeNodeOwnerTable({ schema, identity: tables.root.identity });
 * const app = Database.make("app", schema, VersionTree.group(tables, views), owners);
 * class Db extends Client.Service<Db>()("app/Db", [app]) {}
 *
 * const text_ = makeSearchBranch({
 *   view: views.leaves.post,
 *   owners: owners.table,
 *   name: "text",
 *   rank: fullTextRank({
 *     vector: (columns) => Expr.sql`to_tsvector('simple', coalesce(${columns["title"]}, ''))`,
 *   }),
 *   client: Db,
 * });
 * strictEqual(text_.name, "text");
 * ```
 *
 * @since 0.0.0
 */
export const makeSearchBranch = <I>(
  config: SearchBranchOptions & {
    readonly view: Table.AnyTable;
    readonly owners: NodeOwnerTable;
    readonly relations?: FilterRelations;
    readonly client: ClientKey<I>;
  },
): SearchBranch<StoreError, I> => {
  const rows = Rows.relating(
    Rows.leafRows(config.name, config.view, config.owners, `${config.name}_search_rows`),
    config.relations,
  );
  return Rows.searchOver(() => rows, config, config.client);
};

/**
 * The full-text {@link SearchRank} the seam describes: `matches` is
 * `vector @@ websearch_to_tsquery(config, query)` and `score`
 * `ts_rank_cd(vector, websearch_to_tsquery(config, query))`, where `vector`
 * is the row's `tsvector` (a branch view's `project` column, say
 * `setweight(to_tsvector(…), 'A') || …`, or one built from the columns).
 * `config` is the text-search configuration (`'simple'` when omitted). A
 * blank query matches nothing.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Expr } from "@thomasfosterau/effect-orm";
 * import { fullTextRank } from "@thomasfosterau/pulpit-pg/Search";
 * import * as Option from "effect/Option";
 *
 * const rank = fullTextRank({ vector: () => Expr.sql`to_tsvector('simple', 'tomato')` });
 * strictEqual(Option.isNone(rank({}, "  ")), true);
 * strictEqual(Option.isSome(rank({}, "tomato")), true);
 * ```
 *
 * @since 0.0.0
 */
export const fullTextRank =
  (options: {
    readonly vector: (columns: FilterColumns) => AnyExpr;
    readonly config?: string;
  }): SearchRank =>
  (columns, query) => {
    const vector = options.vector(columns);
    const tsquery = sql`websearch_to_tsquery(${options.config ?? "simple"}::regconfig, ${query})`;
    return String.isEmpty(String.trim(query))
      ? Option.none()
      : Option.some({
          matches: sql`(${vector}) @@ ${tsquery}`.as(Schema.Boolean),
          score: sql`ts_rank_cd(${vector}, ${tsquery})`.as(Schema.Finite),
        });
  };
