/**
 * @copyright Thomas Foster
 *
 * The reads every leaf-shaped seam shares (`LeafStore`, a gated leaf's
 * head store, `LiveView`, `SearchBranch`), over a **row source**: a subquery
 * that yields one kernel `LeafRow` per row (the leaf view's columns with the
 * owner joined in, a gated head's computed `draft`, a live row's pointed
 * version), with its columns by field key. Each read renders the kernel's
 * filter and order over the source's columns (`../Filter.ts`), so every
 * seam reads, pages and counts the same way, in the caller's transaction.
 *
 * @since 0.0.0
 */

import {
  and,
  asc,
  desc,
  isNotNull,
  nullable,
  sql,
  type AnyExpr,
} from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import { VersionTreeError } from "@thomasfosterau/effect-orm-domain/VersionTree";
import {
  always,
  LOCALE_COLUMN,
  MAX_SET_VALUES,
  pageWindow,
  type ListFilter,
  type Page,
} from "@thomasfosterau/pulpit/Filter";
import type { BranchRequest, RankedHit, SearchBranch } from "@thomasfosterau/pulpit/Search";
import type {
  DistinctQuery,
  LeafRow,
  LeafStore,
  ListOrder,
  LocalisedListQuery,
} from "@thomasfosterau/pulpit/Subtype";
import { VersionAction } from "@thomasfosterau/pulpit/VersionChain";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  distinctKey,
  renderListOrder,
  renderWhere,
  type FilterColumn,
  type FilterColumns,
  type FilterRelations,
} from "../Filter.ts";
import { loose, type ClientKey, type StoreClient, type StoreError } from "./client.ts";
import { isNodeId } from "./node-id.ts";
import { fromOptions } from "./nulls.ts";
import { OWNER_COLUMN, type NodeOwnerTable } from "./owners.ts";

/**
 * A subquery of kernel rows and its columns, by field key, referenced
 * through the subquery's alias.
 *
 * @since 0.0.0
 */
export interface RowSource {
  readonly relation: Table.AnyTable;
  readonly columns: FilterColumns;
  readonly id: FilterColumn;
  /** The relations a filter over the rows may read ({@link relating}); none until given. */
  readonly relations: FilterRelations;
}

/**
 * A row source as a read builds it: over the client the read runs on, since
 * a subquery runs on the database its select was built for.
 *
 * @since 0.0.0
 */
export type Source = (db: StoreClient) => RowSource;

/**
 * A source whose filters may read `relations`.
 *
 * @since 0.5.0
 */
export const relating =
  (source: Source, relations: FilterRelations = {}): Source =>
  (db) => ({ ...source(db), relations });

/**
 * A view's or subquery's own columns, by field key.
 *
 * @since 0.0.0
 */
const columnsOf = (relation: Table.AnyTable): FilterColumns => Table.getColumns(relation);

/**
 * A subquery's columns as a source's: each selected key, referenced through
 * the subquery (so a read against it names the alias).
 *
 * @since 0.0.0
 */
export const sourceOf = (
  relation: Table.AnyTable,
  keys: ReadonlyArray<string>,
  leaf: string,
): RowSource => {
  const all = columnsOf(relation);
  const columns = Record.filter(all, (_, key) => Array.contains(keys, key));
  const id = Option.getOrElse(Record.get(columns, "id"), () => {
    throw new VersionTreeError({ message: `pulpit-pg: leaf "${leaf}"'s rows have no id` });
  });
  return { relation, columns, id, relations: {} };
};

/**
 * A row as the kernel reads it: `id` a uuid string, `version` the row's
 * `bigint`, `action` the root version table's CHECKed text, and every other
 * column a `ColumnValue`. A row that fails this is a view outside the
 * contract (a `bytea` column, say): a defect.
 */
const decodeLeafRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.StructWithRest(
      Schema.Struct({ id: Schema.String, version: Schema.BigInt, action: VersionAction }),
      [
        Schema.Record(
          Schema.String,
          Schema.Union([
            // The chain's timestamps (effect-orm's `DateTime.Utc`), as the kernel's `Date`s.
            Schema.flip(Schema.DateTimeUtcFromDate),
            Schema.Date,
            Schema.BigInt,
            Schema.Json,
          ]),
        ),
      ],
    ),
  ),
);

/**
 * `a = b` as a predicate, for the derived columns a store compares (a view's
 * id against an owner row's, a subquery's against its outer row's).
 *
 * @since 0.0.0
 */
export const equal = (left: AnyExpr, right: AnyExpr) => sql`${left} = ${right}`.as(Schema.Boolean);

/**
 * The unpaged total a page reads beside its rows: `count(*) OVER ()`.
 *
 * @since 0.0.0
 */
export const pageTotal = sql`(count(*) over ())::int`.as(Schema.Int);

const emptyPage = <A>(query: { readonly total?: boolean }): Page<A> =>
  query.total === false ? { rows: [], more: false } : { rows: [], total: 0 };

/**
 * The reads over a {@link Source}, in the caller's transaction.
 *
 * @since 0.0.0
 */
export const readsOver = <I>(leaf: string, client: ClientKey<I>) => {
  /** The rows as the kernel's `LeafRow`s, or a defect naming the leaf. */
  const asLeafRows = <A>(
    rows: ReadonlyArray<{ readonly [column: string]: A | Option.Option<A> }>,
  ): Effect.Effect<ReadonlyArray<LeafRow>> =>
    decodeLeafRows(Array.map(rows, fromOptions)).pipe(
      Effect.catch(() =>
        Effect.die(
          new VersionTreeError({
            message: `pulpit-pg: leaf "${leaf}" read a row outside the kernel's LeafRow (a column type ColumnValue cannot hold)`,
          }),
        ),
      ),
    );

  /** The source's rows under `predicate`, at most `limit` of them. */
  const where = Effect.fnUntraced(function* (
    sourceFor: Source,
    predicate: (source: RowSource) => AnyExpr,
    limit: number,
  ) {
    const db = yield* client;
    const source = sourceFor(db);
    const rows = yield* loose(db)
      .select(source.columns)
      .from(source.relation)
      .where(predicate(source))
      .limit(limit);
    return yield* asLeafRows(rows);
  });

  /** The source's rows with these ids (canonical UUIDs, deduplicated by the caller). */
  const byIds = (sourceFor: Source, ids: Array.NonEmptyReadonlyArray<string>) =>
    where(sourceFor, (source) => sql`${source.id} IN (${sql.join(ids, ", ")})`, ids.length);

  /** A page under the kernel's filter and order, with its total or the next-row flag. */
  const page = Effect.fnUntraced(function* (
    sourceFor: Source,
    query: {
      readonly where: ListFilter;
      readonly orderBy: ReadonlyArray<ListOrder>;
      readonly limit: number;
      readonly offset: number;
      readonly total?: boolean;
    },
  ) {
    const db = yield* client;
    const source = sourceFor(db);
    if (query.total === false) {
      const rows = yield* loose(db)
        .select(source.columns)
        .from(source.relation)
        .where(renderWhere(query.where, source.columns, source.relations))
        .orderBy(...renderListOrder(query.orderBy, source.columns, source.id))
        .limit(query.limit + 1)
        .offset(query.offset);
      return {
        rows: yield* asLeafRows(rows.slice(0, query.limit)),
        more: rows.length > query.limit,
      };
    }
    const rows = yield* loose(db)
      .select({ ...source.columns, pageTotal })
      .from(source.relation)
      .where(renderWhere(query.where, source.columns, source.relations))
      .orderBy(...renderListOrder(query.orderBy, source.columns, source.id))
      .limit(query.limit)
      .offset(query.offset);

    return {
      rows: yield* asLeafRows(Array.map(rows, ({ pageTotal: _total, ...row }) => row)),
      total: Option.getOrElse(
        Option.map(Array.head(rows), (row) => row.pageTotal),
        () => 0,
      ),
    };
  });

  /** One column's distinct string values under the filter, by code point, with its total or next-row flag. */
  const distinct = (sourceFor: Source, query: DistinctQuery) =>
    Effect.gen(function* () {
      const db = yield* client;
      const source = sourceFor(db);
      const chosen = Option.flatMap(Record.get(source.columns, query.column), (column) =>
        Option.map(distinctKey(column), (key) => ({ column, key })),
      );
      if (Option.isNone(chosen)) return emptyPage<string>(query);
      const { column, key } = chosen.value;
      const values = loose(db)
        .selectDistinct({ value: sql`${key}`.as(Schema.String) })
        .from(source.relation)
        .where(and(renderWhere(query.where, source.columns, source.relations), isNotNull(column)))
        .as("distinct_values");
      const valueColumn = yield* Option.match(Record.get(columnsOf(values), "value"), {
        onNone: () =>
          Effect.die(
            new VersionTreeError({ message: "pulpit-pg: distinct values have no value column" }),
          ),
        onSome: (selected) => Effect.succeed(selected),
      });
      if (query.total === false) {
        const rows = yield* loose(db)
          .select({ value: valueColumn })
          .from(values)
          .orderBy(asc(valueColumn))
          .limit(query.limit + 1)
          .offset(query.offset);
        return {
          rows: Array.map(rows.slice(0, query.limit), (row) => row.value),
          more: rows.length > query.limit,
        } satisfies Page<string>;
      }
      const rows = yield* loose(db)
        .select({ value: valueColumn, total: pageTotal })
        .from(values)
        .orderBy(asc(valueColumn))
        .limit(query.limit)
        .offset(query.offset);

      return {
        rows: Array.map(rows, (row) => row.value),
        total: Option.getOrElse(
          Option.map(Array.head(rows), (row) => row.total),
          () => 0,
        ),
      } satisfies Page<string>;
    });

  /** `get` / `getMany` over a source: an id that is no canonical UUID names no row. */
  const byId = (sourceFor: Source) => ({
    get: (nodeId: string) =>
      isNodeId(nodeId)
        ? Effect.map(
            where(sourceFor, (source) => sql`${source.id} = ${nodeId}`, 1),
            Array.head,
          )
        : Effect.succeedNone,
    getMany: (ids: ReadonlyArray<string>) => {
      const valid = Array.dedupe(Array.filter(ids, isNodeId));
      return Array.isReadonlyArrayNonEmpty(valid) ? byIds(sourceFor, valid) : Effect.succeed([]);
    },
  });

  return { where, byIds, byId, page, distinct };
};

/**
 * A leaf view's id column, or a thrown `VersionTreeError` for a view that
 * has none.
 *
 * @since 0.0.0
 */
export const viewId = (leaf: string, view: Table.AnyTable): FilterColumn =>
  Option.getOrElse(Record.get(columnsOf(view), "id"), () => {
    throw new VersionTreeError({ message: `pulpit-pg: leaf "${leaf}"'s view has no id column` });
  });

/** The keyed column `OntologyTree` holds a translatable field's text in. */
const translationField = (field: string): string => `${field}InLocale`;

/** The columns an ontology's locale level keeps beside its text. */
const FACET_COLUMNS = { base: "localeBase", revision: "localeRevision", lineage: "localeLineage" };

/**
 * A view's columns as a row reads them. A keyed view of `OntologyTree`'s
 * holds the base locale's text under each field and a translation beside it:
 * a row reads its own locale's text, or the base's for a field it lacks, and
 * its lineage in the kernel's `lineageColumns`.
 */
const rowColumnsOf = (view: Table.AnyTable): FilterColumns => {
  const columns = columnsOf(view);
  const lineage = Record.get(columns, FACET_COLUMNS.lineage);
  if (Option.isNone(lineage) || !Record.has(columns, FACET_COLUMNS.base)) return columns;
  const translations = Record.fromEntries(
    Array.getSomes(
      Array.map(Record.toEntries(columns), ([field, base]) =>
        Option.map(
          Record.get(columns, translationField(field)),
          (own) => [field, sql`coalesce(${own}, ${base})`.as(base.schema)] as const,
        ),
      ),
    ),
  );
  const helpers = [
    ...Record.values(FACET_COLUMNS),
    ...Array.map(Record.keys(translations), translationField),
  ];
  return {
    ...Record.filter(columns, (_, key) => !Array.contains(helpers, key)),
    ...translations,
    derivedFrom: sql`${lineage.value}->>'source'`.as(nullable(Schema.String)),
    derivedFromRevision: sql`(${lineage.value}->>'sourceRevision')::int`.as(nullable(Schema.Int)),
    derivation: sql`${lineage.value}->>'method'`.as(nullable(Schema.String)),
  };
};

/**
 * A view's columns plus the owner, LEFT JOINed in as `ownerId`, and
 * `extra` (computed or overriding columns): the selection a row source
 * subquery takes.
 *
 * @since 0.0.0
 */
export const ownedSelection = (
  view: Table.AnyTable,
  owners: NodeOwnerTable,
  extra: FilterColumns = {},
): FilterColumns => ({ ...rowColumnsOf(view), [OWNER_COLUMN]: owners.ownerId, ...extra });

/**
 * A view's rows with the owner LEFT JOINed in, under `selection`, as a
 * subquery named `name`.
 *
 * @since 0.0.0
 */
export const ownedRows = (
  db: StoreClient,
  leaf: string,
  view: Table.AnyTable,
  owners: NodeOwnerTable,
  selection: FilterColumns,
  name: string,
): RowSource =>
  sourceOf(
    loose(db)
      .select(selection)
      .from(view)
      .leftJoin(owners, equal(owners.nodeId, viewId(leaf, view)))
      .as(name),
    Record.keys(selection),
    leaf,
  );

/**
 * A leaf view's rows as a row source: the view's own columns, with the
 * node's owner LEFT JOINed in as `ownerId`.
 *
 * @since 0.0.0
 */
export const leafRows =
  (leaf: string, view: Table.AnyTable, owners: NodeOwnerTable, name = `${leaf}_rows`): Source =>
  (db) =>
    ownedRows(db, leaf, view, owners, ownedSelection(view, owners), name);

/**
 * One row per node of a localised source: of the node's rows matching
 * `where` whose locale is one of `locales`, the one whose locale comes
 * first, as `LocalisedListQuery` spells it (`DISTINCT ON (id) … ORDER BY
 * id, array_position($locales, locale)`). `locales` is non-empty and within
 * `MAX_SET_VALUES`; the caller answers none otherwise.
 */
const localeChoice =
  (
    leaf: string,
    sourceFor: Source,
    locales: Array.NonEmptyReadonlyArray<string>,
    where: ListFilter,
  ): Source =>
  (db) => {
    const source = sourceFor(db);
    const locale = Option.getOrElse(Record.get(source.columns, LOCALE_COLUMN), () => {
      throw new VersionTreeError({
        message: `pulpit-pg: leaf "${leaf}"'s localised rows have no locale`,
      });
    });
    const preference = sql`ARRAY[${sql.join(locales, ", ")}]::text[]`;
    const relation = loose(db)
      .selectDistinctOn([source.id], source.columns)
      .from(source.relation)
      .where(
        and(
          renderWhere(where, source.columns, source.relations),
          sql`${locale} = ANY(${preference})`.as(Schema.Boolean),
        ),
      )
      .orderBy(asc(source.id), asc(sql`array_position(${preference}, ${locale})`))
      .as(`${leaf}_chosen_locale`);
    return sourceOf(relation, Record.keys(source.columns), leaf);
  };

/**
 * The kernel's localised `LeafStore` (docs/seams.md → `LeafStore` → "A
 * localised leaf's view"): `get` / `getMany` and the owner stamp over the
 * shared rows, `list` / `distinct` over the `(id, locale)` rows (`columns`
 * includes `locale`), and `listLocalised` one row per node in its most
 * preferred locale.
 *
 * @since 0.0.0
 */
export const localisedStoreOver = <I>(
  leaf: string,
  shared: Source,
  keyed: Source,
  keyedColumns: HashSet.HashSet<string>,
  owners: NodeOwnerTable,
  client: ClientKey<I>,
): LeafStore<LeafRow, StoreError, I> => {
  const reads = readsOver(leaf, client);
  return {
    ...storeOver(leaf, shared, keyedColumns, owners, client),
    list: (query) => reads.page(keyed, query),
    distinct: (query) => reads.distinct(keyed, query),
    listLocalised: (query) => localisedPage(leaf, keyed, query, client),
  };
};

/**
 * One page of a localised source's rows, one per node in its most preferred
 * carried locale of `query.locales` ({@link localeChoice}), then the filter,
 * order and page; none for an empty `locales` or one past `MAX_SET_VALUES`.
 * The read `LeafStore.listLocalised` and a gated leaf's
 * `LiveView.listLocalised` share.
 *
 * @since 0.0.0
 */
export const localisedPage = <I>(
  leaf: string,
  source: Source,
  query: LocalisedListQuery,
  client: ClientKey<I>,
): Effect.Effect<Page<LeafRow>, StoreError, I> =>
  Array.isReadonlyArrayNonEmpty(query.locales) && query.locales.length <= MAX_SET_VALUES
    ? readsOver(leaf, client).page(localeChoice(leaf, source, query.locales, query.where), {
        ...query,
        where: always,
      })
    : Effect.succeed(emptyPage<LeafRow>(query));

/**
 * The kernel's `LeafStore` over one row source: id reads, the page, the
 * distinct values and the owner stamp, in the caller's transaction.
 * `columns` is the source's key set, which a store reads without a query.
 *
 * @since 0.0.0
 */
export const storeOver = <I>(
  leaf: string,
  source: Source,
  columns: HashSet.HashSet<string>,
  owners: NodeOwnerTable,
  client: ClientKey<I>,
): LeafStore<LeafRow, StoreError, I> => {
  const reads = readsOver(leaf, client);
  return {
    columns,
    ...reads.byId(source),
    list: (query) => reads.page(source, query),
    distinct: (query) => reads.distinct(source, query),
    // A leaf view has no locale level (the localised store reads the keyed
    // view instead), so it carries no locale rows to choose among.
    listLocalised: (query) => Effect.succeed(emptyPage<LeafRow>(query)),
    ownerOf: (nodeId) =>
      isNodeId(nodeId)
        ? Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* loose(db)
              .select({ ownerId: owners.ownerId })
              .from(owners)
              .where(sql`${owners.nodeId} = ${nodeId}`.as(Schema.Boolean))
              .limit(1);

            return Option.map(Array.head(rows), (row) => row.ownerId);
          })
        : Effect.succeedNone,
    stampOwner: (nodeId, ownerId) =>
      Effect.gen(function* () {
        const db = yield* client;
        yield* db.insert(owners).values({ nodeId, ownerId });
      }),
  };
};

/**
 * The key set of a view's owned rows: the view's columns and `ownerId`, as
 * `LeafStore.columns`.
 *
 * @since 0.0.0
 */
export const ownedKeys = (view: Table.AnyTable, extra: ReadonlyArray<string> = []) =>
  HashSet.fromIterable([...Record.keys(rowColumnsOf(view)), OWNER_COLUMN, ...extra]);

/**
 * How a search branch ranks a source's rows for a query (docs/seams.md →
 * `SearchBranch`): `matches`, the predicate a hit satisfies, and `score`, a
 * number read as `double precision`, higher first; none when the query can
 * match nothing (a literal-id branch handed a query that is no identifier,
 * say).
 *
 * @since 0.0.0
 */
export type SearchRank = (
  columns: FilterColumns,
  query: string,
) => Option.Option<{ readonly matches: AnyExpr; readonly score: AnyExpr }>;

/**
 * The kernel's `SearchBranch` over the row source `sourceFor` picks for a
 * request (one source for every request on an ungated leaf; a gated leaf's
 * chosen rows for `request.headFor`): one statement that ranks the rows
 * matching the query and the scope together (never rank, then filter), best
 * score first, ties by id, at most `request.limit` (clamped to `[1,
 * MAX_PAGE_LIMIT]`; a non-finite limit reads as `MAX_PAGE_LIMIT`).
 *
 * @since 0.0.0
 */
export const searchOver = <I>(
  sourceFor: (request: BranchRequest) => Source,
  options: {
    readonly name: string;
    readonly weight?: number;
    readonly rank: SearchRank;
  },
  client: ClientKey<I>,
): SearchBranch<StoreError, I> => {
  const branch: SearchBranch<StoreError, I> = {
    name: options.name,
    search: (request) =>
      Effect.gen(function* () {
        const limit = pageWindow({ limit: request.limit, offset: 0 }).limit;
        const db = yield* client;
        const source = sourceFor(request)(db);
        const ranked = options.rank(source.columns, request.query);
        if (Option.isNone(ranked)) return [];
        const { matches, score } = ranked.value;
        // The score is read as a `double precision`: a cast, so even a
        // constant score (`0`) is an expression, never an `ORDER BY`
        // column position.
        const rows = yield* loose(db)
          .select({ id: sql`${source.id}::text`.as(Schema.String) })
          .from(source.relation)
          .where(and(matches, renderWhere(request.scope, source.columns, source.relations)))
          .orderBy(
            desc(sql`(${score})::float8`, { nulls: "last" }),
            ...renderListOrder([], source.columns, source.id),
          )
          .limit(limit);

        return Array.map(rows, ({ id }): RankedHit => ({ id }));
      }),
  };
  return options.weight === undefined ? branch : { ...branch, weight: options.weight };
};
