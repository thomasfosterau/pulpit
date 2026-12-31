/**
 * The root-version reads behind the kernel's change metadata and cross-node
 * version enumeration. Writes stay in effect-orm's chain; this reader only
 * selects the root columns and reconstructs no leaf state.
 *
 * @since 0.0.0
 */

import {
  and,
  asc,
  desc,
  eq,
  gt,
  lt,
  lte,
  max,
  nullable,
  or,
  scalar,
  sql,
  type AnyExpr,
} from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import {
  columnOf,
  VersionTreeError,
  type AnyTables,
} from "@thomasfosterau/effect-orm-domain/VersionTree";
import {
  MAX_HISTORY_LIMIT,
  VersionAction,
  type VersionChainEntry,
  type VersionChangesRequest,
} from "@thomasfosterau/pulpit/VersionChain";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { ClientKey } from "./client.ts";
import { loose } from "./client.ts";
import type { ChainMetadataReader, MetadataVersion } from "./leaf-chain.ts";
import { isNodeId } from "./node-id.ts";
import { fromOptions } from "./nulls.ts";

const MetadataRow = Schema.Struct({
  id: Schema.String,
  version: Schema.BigInt,
  action: VersionAction,
  timestamp: Schema.DateTimeUtc,
  changeNote: Schema.OptionFromNullOr(Schema.String),
  minor: Schema.OptionFromNullOr(Schema.Boolean),
  createdAt: Schema.OptionFromNullOr(Schema.DateTimeUtc),
  modifiedAt: Schema.OptionFromNullOr(Schema.DateTimeUtc),
});
type MetadataRow = typeof MetadataRow.Type;

const decodeMetadataRows = Schema.decodeUnknownEffect(Schema.Array(MetadataRow));

const validRequest = (request: VersionChangesRequest): boolean =>
  (request.id === undefined || isNodeId(request.id)) &&
  (request.after === undefined || isNodeId(request.after.id));

const pageLimit = (limit: number): number =>
  Number.isFinite(limit)
    ? Math.max(1, Math.min(Math.trunc(limit), MAX_HISTORY_LIMIT))
    : MAX_HISTORY_LIMIT;

const requiredInstant = (
  value: Option.Option<DateTime.Utc>,
  leaf: string,
  field: string,
): DateTime.Utc =>
  Option.getOrElse(value, () => {
    throw new VersionTreeError({
      message: `pulpit-pg: leaf "${leaf}" has no ${field} for a version`,
    });
  });

const entryOf = (row: MetadataRow): VersionChainEntry => ({
  version: row.version,
  action: row.action,
  timestamp: DateTime.toDateUtc(row.timestamp),
  changeNote: row.changeNote,
  minor: Option.getOrElse(row.minor, () => false),
});

const versionOf = (leaf: string, row: MetadataRow): MetadataVersion => ({
  ...entryOf(row),
  id: row.id,
  type: leaf,
  createdAt: DateTime.toDateUtc(requiredInstant(row.createdAt, leaf, "createdAt")),
  modifiedAt: DateTime.toDateUtc(requiredInstant(row.modifiedAt, leaf, "modifiedAt")),
});

/**
 * Build the root-version metadata reader for one leaf.
 *
 * @since 0.0.0
 */
export const versionMetadataReader = <I>(config: {
  /** The wire type its rows name. */
  readonly type: string;
  /** The leaf's level in the tree. */
  readonly level: string;
  readonly tables: AnyTables;
  readonly client: ClientKey<I>;
}): ChainMetadataReader<I> => {
  const { type, level, tables, client } = config;
  const identity = tables.root.identity;
  const version = tables.root.version;
  const identityId = columnOf(identity, "id");
  const identityType = columnOf(identity, "type");
  const id = columnOf(version, "id");
  const number = columnOf(version, "version");
  const action = columnOf(version, "action");
  const timestamp = columnOf(version, "timestamp");
  const orderTimestamp = sql`date_trunc('milliseconds', ${timestamp})`.as(Schema.Date);
  const columns = Table.getColumns(version);
  // An application's own column, or the one `OntologyTree` declares.
  const changeNote = Option.orElse(Record.get(columns, "changeNote"), () =>
    Record.get(columns, "note"),
  );
  const minor = Record.get(columns, "minor");

  const selection = (db: Parameters<typeof loose>[0]) => {
    const zero = Table.alias(version, "change_version_zero");
    const prior = Table.alias(version, "change_substantive_version");
    const zeroId = columnOf(zero, "id");
    const zeroVersion = columnOf(zero, "version");
    const zeroTimestamp = columnOf(zero, "timestamp");
    const priorId = columnOf(prior, "id");
    const priorVersion = columnOf(prior, "version");
    const priorTimestamp = columnOf(prior, "timestamp");
    const createdAt = scalar(
      loose(db)
        .select({ value: zeroTimestamp })
        .from(zero)
        .correlate(version)
        .where(and(eq(zeroId, id), eq(zeroVersion, 0n))),
    );
    const substantive = Option.match(minor, {
      onNone: () => and(eq(priorId, id), lte(priorVersion, number)),
      onSome: () =>
        and(
          eq(priorId, id),
          lte(priorVersion, number),
          sql`${columnOf(prior, "minor")} IS NOT TRUE`.as(Schema.Boolean),
        ),
    });
    const modifiedAt = scalar(
      loose(db)
        .select({ value: max(priorTimestamp) })
        .from(prior)
        .correlate(version)
        .where(substantive),
    );
    return {
      id,
      version: number,
      action,
      timestamp,
      changeNote: Option.getOrElse(
        Option.map(changeNote, (column) => column),
        () => sql`null`.as(nullable(Schema.String)),
      ),
      minor: Option.getOrElse(
        Option.map(minor, (column) => column),
        () => sql`false`.as(Schema.Boolean),
      ),
      createdAt,
      modifiedAt,
    };
  };

  const rows = (
    db: Parameters<typeof loose>[0],
    predicates: ReadonlyArray<AnyExpr>,
    limit: number,
    ordered: boolean,
  ) => {
    const query = loose(db)
      .select(selection(db))
      .from(version)
      .innerJoin(identity, eq(identityId, id))
      .where(and(eq(identityType, level), ...predicates));
    return ordered
      ? query.orderBy(desc(orderTimestamp), asc(id), desc(number)).limit(limit)
      : query.limit(limit);
  };

  const predicatesFor = (request: VersionChangesRequest): ReadonlyArray<AnyExpr> => {
    const predicates: Array<AnyExpr> = [];
    if (request.id !== undefined) predicates.push(eq(id, request.id));
    if (request.version !== undefined) predicates.push(eq(number, request.version));
    if (request.excludeMinor === true && Option.isSome(minor)) {
      predicates.push(sql`${minor.value} IS NOT TRUE`.as(Schema.Boolean));
    }
    if (request.after !== undefined) {
      const after = request.after;
      const at = after.timestamp;
      predicates.push(
        or(
          lt(orderTimestamp, at),
          and(eq(orderTimestamp, at), gt(id, after.id)),
          and(eq(orderTimestamp, at), eq(id, after.id), lt(number, after.version)),
        ),
      );
    }
    return predicates;
  };

  return {
    entries: (nodeId, versions) =>
      Effect.gen(function* () {
        if (!isNodeId(nodeId) || Array.isReadonlyArrayEmpty(versions)) {
          return HashMap.empty<string, VersionChainEntry>();
        }
        const db = yield* client;
        const found = yield* Effect.flatMap(
          rows(
            db,
            [eq(id, nodeId), sql`${number} IN (${sql.join(versions, ", ")})`],
            versions.length,
            false,
          ),
          (input) => decodeMetadataRows(Array.map(input, fromOptions)).pipe(Effect.orDie),
        );

        return HashMap.fromIterable(
          Array.map(found, (row) => [String(row.version), entryOf(row)] as const),
        );
      }),
    versions: (request: VersionChangesRequest) =>
      Effect.gen(function* () {
        if (!validRequest(request)) return { rows: [], more: false };
        const limit = pageLimit(request.limit);
        const db = yield* client;
        const found = yield* Effect.flatMap(
          rows(db, predicatesFor(request), limit + 1, true),
          (input) => decodeMetadataRows(Array.map(input, fromOptions)).pipe(Effect.orDie),
        );

        const page = found.slice(0, limit);
        return {
          rows: Array.map(page, (row) => versionOf(type, row)),
          more: Array.length(found) > limit,
        };
      }),
  };
};
