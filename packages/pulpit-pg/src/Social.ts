/**
 * @copyright Thomas Foster
 *
 * The kernel's `SocialStore` (docs/seams.md → `SocialStore`)
 * on PostgreSQL: follows, mutes and blocks between accounts,
 * one relationship table keyed `(kind, from_id, to_id)`. `followingOf` and
 * `silencedBy` name a relation the store's `relations` give, which a filter
 * reads as a subquery, never materialised. Every call runs in the caller's transaction.
 *
 * @since 0.0.0
 */

import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, asc, desc, eq, or, sql } from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import * as Filter from "@thomasfosterau/pulpit/Filter";
import type {
  Relationship,
  RelationshipKey,
  RelationshipKind,
  SocialStore,
} from "@thomasfosterau/pulpit/Social";
import type { Page } from "@thomasfosterau/pulpit/Filter";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { tableRelation, type FilterRelations } from "./Filter.ts";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { countOf } from "./internal/count.ts";
import { eraseBatch } from "./internal/erase.ts";
import { storeTable } from "./internal/family.ts";
import { selectRows } from "./internal/query.ts";
import { rawOf, type RawFragment } from "./internal/raw.ts";
import { timestamptz } from "./internal/tree.ts";

/**
 * Build the relationship table (`name`, `relationship` by default):
 * `kind` (`follow | follow_request | mute | block`, CHECKed), `from_id` and
 * `to_id` (`text`; referencing `accounts`, cascading, when given: the
 * application's account key, a `text` column) and `at` (`DEFAULT now()`), primary key `(kind,
 * from_id, to_id)`, indexed on `(kind, to_id, at DESC)` and `(kind,
 * from_id, at DESC)`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makeRelationshipTable } from "@thomasfosterau/pulpit-pg/Social";
 *
 * const relationships = makeRelationshipTable({ schema: PgSchema.make("social") });
 * strictEqual(Table.getName(relationships.table), "relationship");
 * ```
 *
 * @since 0.0.0
 */
export const makeRelationshipTable = (options: {
  readonly schema: PgSchema;
  readonly accounts?: ColumnRef<string>;
  readonly name?: string;
}) => {
  const name = options.name ?? "relationship";
  const { accounts } = options;
  const account = (column: string) => {
    const built = Column.text().named(column);
    return accounts === undefined
      ? built
      : built.references(() => accounts, { onDelete: "cascade" });
  };
  const table = options.schema.table(
    name,
    {
      kind: Column.literals(["follow", "follow_request", "mute", "block"] as const),
      fromId: account("from_id"),
      toId: account("to_id"),
      at: timestamptz().defaultSql("now()"),
    },
    (target) => [
      Constraint.primaryKey({
        name: `${name}_pkey`,
        columns: [target.kind, target.fromId, target.toId],
      }),
      Constraint.check(
        `${name}_kind`,
        sql`${target.kind} IN ('follow', 'follow_request', 'mute', 'block')`,
      ),
    ],
  );
  return storeTable(
    table,
    Index.make(`${name}_to`, table, [table.kind, table.toId, Index.key(table.at).desc()]),
    Index.make(`${name}_from`, table, [table.kind, table.fromId, Index.key(table.at).desc()]),
  );
};

/**
 * The relationship table: {@link makeRelationshipTable}'s.
 *
 * @since 0.0.0
 */
export type RelationshipTable = ReturnType<typeof makeRelationshipTable>["table"];

const relatedFields = { accountId: Schema.String, at: Schema.Date };
const decodeRelated = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct(relatedFields)));
const decodeRelatedPage = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...relatedFields, total: Schema.Int })),
);

/**
 * Bind the kernel's `SocialStore` to the relationship table, in the
 * caller's transaction. The `followingOf` and `silencedBy` sets are read
 * through `relations`, which a store that filters by them takes
 * (`makeLeafStores`).
 *
 * - `addFollow`, `approveFollow`, `addBlock` and removal of either follow kind
 *   first take `pg_advisory_xact_lock` on the unordered account pair (its two
 *   keys hash the table's schema-qualified name with the lesser and greater
 *   account id), so their checks and writes are atomic against one another.
 *   `addFollow` writes an approved follow or pending request unless blocked;
 *   `approveFollow` turns an existing request into an approved follow;
 *   `addBlock` deletes both follows and requests in both directions.
 * - `add` (a mute) is `INSERT … ON CONFLICT DO NOTHING RETURNING`, `remove`
 *   `DELETE … RETURNING`, `has` and `isFollowing` an `EXISTS` (the latter over
 *   approved `follow` rows alone), and `anyOf` one `EXISTS` over several key
 *   tuples; relationship failures reach the caller as `StoreError`.
 * - `list` is one page by `from_id` or `to_id`, `ORDER BY at DESC`, then the
 *   other account's id. It reads the window total by default (a page past
 *   the end counts the rows instead), or one extra row and `more` with
 *   `total: false`.
 * - `followingOf(follower)` is `SELECT to_id … WHERE kind = 'follow' AND
 *   from_id = $follower`, `silencedBy(viewer)` the same over `kind IN
 *   ('mute', 'block')`.
 * - `eraseAccount(accountId, limit)` deletes at most `limit` of the rows
 *   from or to the account and counts them (`PERF-DB-001`).
 *
 * @since 0.0.0
 */
export const makeSocialStore = <I>(config: {
  readonly table: RelationshipTable;
  readonly client: ClientKey<I>;
}): SocialStore<StoreError, I> & { readonly relations: FilterRelations } => {
  const { table, client } = config;
  // The lock's namespace: the table's schema-qualified name, so same-named
  // relationship tables in two schemas never share a pair's lock.
  const qualified = Table.qualifiedName(table);
  const lockKey = `${qualified.includes(".") ? qualified : `public.${qualified}`}:`;
  const key = (kind: RelationshipKind, from: string, to: string) =>
    and(eq(table.kind, kind), eq(table.fromId, from), eq(table.toId, to));
  /** A pair's statement over the raw names, under the pair lock the follow writes share. */
  const underPairLock = <S extends Schema.Decoder<unknown>>(
    pair: Pick<Relationship, "from" | "to">,
    statement: (names: {
      readonly raw: ReturnType<typeof rawOf>;
      readonly relationships: ReturnType<ReturnType<typeof rawOf>["table"]>;
      readonly direct: (kind: RelationshipKind) => RawFragment;
      readonly eitherWay: (kind: RelationshipKind) => RawFragment;
      readonly at: (at: Date) => RawFragment;
    }) => Effect.Effect<ReadonlyArray<unknown>, StoreError>,
    row: S,
  ) =>
    Effect.gen(function* () {
      const db = yield* client;
      const raw = rawOf(db);
      const { from, to } = pair;
      const kindColumn = raw.column(table.kind);
      const fromColumn = raw.column(table.fromId);
      const toColumn = raw.column(table.toId);
      yield* raw.sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey} || least(${from}::text, ${to}::text)), hashtext(${lockKey} || greatest(${from}::text, ${to}::text)))`;
      return yield* selectRows(
        statement({
          raw,
          relationships: raw.table(table),
          direct: (kind) =>
            raw.sql`${kindColumn} = ${kind} AND ${fromColumn} = ${from} AND ${toColumn} = ${to}`,
          eitherWay: (kind) =>
            raw.sql`${kindColumn} = ${kind} AND ((${fromColumn} = ${from} AND ${toColumn} = ${to}) OR (${fromColumn} = ${to} AND ${toColumn} = ${from}))`,
          at: (at) => raw.sql`${at.toISOString()}::timestamptz`,
        }),
        row,
      );
    });
  /** The accounts `from` relates to by one of `kinds`, over {@link relations}. */
  const toIdsOf = (from: string, kinds: ReadonlyArray<RelationshipKind>): Filter.MemberSet =>
    Filter.membersWhere(
      qualified,
      Filter.and(Filter.anyOf("kind", kinds), Filter.eq("fromId", from)),
    );
  const relations: FilterRelations = { [qualified]: tableRelation(table, "toId") };
  const exists = Effect.fnUntraced(function* (kind: RelationshipKind, from: string, to: string) {
    const db = yield* client;
    const rows = yield* db
      .select({ kind: table.kind })
      .from(table)
      .where(key(kind, from, to))
      .limit(1);

    return Array.isReadonlyArrayNonEmpty(rows);
  });
  const anyOf = Effect.fnUntraced(function* (relationships: ReadonlyArray<RelationshipKey>) {
    if (Array.isReadonlyArrayEmpty(relationships)) return false;
    const db = yield* client;
    const raw = rawOf(db);
    const keys = raw.sql.join(
      ", ",
      false,
    )(Array.map(relationships, ({ kind, from, to }) => raw.sql`(${kind}, ${from}, ${to})`));
    const rows = yield* selectRows(
      raw.sql`SELECT EXISTS (
        SELECT 1 FROM ${raw.table(table)}
        WHERE (${raw.column(table.kind)}, ${raw.column(table.fromId)}, ${raw.column(table.toId)})
          IN (${keys})
      ) AS "hasRelationship"`,
      Schema.Struct({ hasRelationship: Schema.Boolean }),
    );

    return Option.getOrElse(
      Option.map(Array.head(rows), (row) => row.hasRelationship),
      () => false,
    );
  });

  return {
    relations,
    add: (relationship) =>
      Effect.gen(function* () {
        const db = yield* client;
        const written = yield* db
          .insert(table)
          .values({
            kind: relationship.kind,
            fromId: relationship.from,
            toId: relationship.to,
            at: relationship.at,
          })
          .onConflictDoNothing()
          .returning({ kind: table.kind });

        return Array.isReadonlyArrayNonEmpty(written);
      }),
    addFollow: (relationship) => {
      const { from, to, kind } = relationship;
      return Effect.gen(function* () {
        const outcome = yield* underPairLock(
          relationship,
          ({ raw, relationships, direct, eitherWay, at }) => raw.sql`WITH blocked AS (
            SELECT EXISTS (SELECT 1 FROM ${relationships} WHERE ${eitherWay("block")}) AS blocked
          ),
          existing AS (
            SELECT EXISTS (SELECT 1 FROM ${relationships} WHERE ${direct(kind)}) AS present,
                   EXISTS (SELECT 1 FROM ${relationships} WHERE ${direct("follow")}) AS following
          ),
          inserted AS (
            INSERT INTO ${relationships} (kind, from_id, to_id, at)
            SELECT ${kind}, ${from}, ${to}, ${at(relationship.at)}
            WHERE NOT (SELECT blocked FROM blocked)
              AND NOT (SELECT present FROM existing)
              AND (${kind} = 'follow' OR NOT (SELECT following FROM existing))
            ON CONFLICT DO NOTHING
            RETURNING 1
          ),
          removed AS (
            DELETE FROM ${relationships}
            WHERE ${direct("follow_request")}
              AND ${kind} = 'follow'
              AND NOT (SELECT blocked FROM blocked)
            RETURNING 1
          )
          SELECT (SELECT blocked FROM blocked) AS "wasBlocked", EXISTS (SELECT 1 FROM inserted) AS "wasInserted"`,
          Schema.Struct({ wasBlocked: Schema.Boolean, wasInserted: Schema.Boolean }),
        );

        return Option.match(Array.head(outcome), {
          onNone: () => "present" as const,
          onSome: ({ wasBlocked, wasInserted }) =>
            wasBlocked
              ? ("blocked" as const)
              : wasInserted
                ? ("added" as const)
                : ("present" as const),
        });
      });
    },
    approveFollow: (relationship) => {
      const { from, to } = relationship;
      return Effect.gen(function* () {
        const outcome = yield* underPairLock(
          relationship,
          ({ raw, relationships, direct, eitherWay, at }) => raw.sql`WITH blocked AS (
            SELECT EXISTS (SELECT 1 FROM ${relationships} WHERE ${eitherWay("block")}) AS blocked
          ),
          request AS (
            SELECT EXISTS (SELECT 1 FROM ${relationships} WHERE ${direct("follow_request")}) AS present
          ),
          existing AS (
            SELECT EXISTS (SELECT 1 FROM ${relationships} WHERE ${direct("follow")}) AS present
          ),
          inserted AS (
            INSERT INTO ${relationships} (kind, from_id, to_id, at)
            SELECT 'follow', ${from}, ${to}, ${at(relationship.at)}
            WHERE (SELECT present FROM request)
              AND NOT (SELECT blocked FROM blocked)
              AND NOT (SELECT present FROM existing)
            ON CONFLICT DO NOTHING
            RETURNING 1
          ),
          removed AS (
            DELETE FROM ${relationships}
            WHERE ${direct("follow_request")}
              AND (SELECT present FROM request)
              AND NOT (SELECT blocked FROM blocked)
            RETURNING 1
          )
          SELECT (SELECT blocked FROM blocked) AS "wasBlocked",
                 (SELECT present FROM request) AS "wasRequested",
                 EXISTS (SELECT 1 FROM inserted) AS "wasInserted"`,
          Schema.Struct({
            wasBlocked: Schema.Boolean,
            wasRequested: Schema.Boolean,
            wasInserted: Schema.Boolean,
          }),
        );

        return Option.match(Array.head(outcome), {
          onNone: () => "missing" as const,
          onSome: ({ wasBlocked, wasRequested, wasInserted }) =>
            wasBlocked
              ? ("blocked" as const)
              : !wasRequested
                ? ("missing" as const)
                : wasInserted
                  ? ("approved" as const)
                  : ("present" as const),
        });
      });
    },
    addBlock: (relationship) => {
      const { from, to } = relationship;
      return Effect.gen(function* () {
        const rows = yield* underPairLock(
          relationship,
          ({ raw, relationships, eitherWay, at }) => raw.sql`WITH unfollowed AS (
            DELETE FROM ${relationships}
            WHERE ${eitherWay("follow")} OR ${eitherWay("follow_request")}
          ),
          blocked AS (
            INSERT INTO ${relationships} (kind, from_id, to_id, at)
            VALUES ('block', ${from}, ${to}, ${at(relationship.at)})
            ON CONFLICT DO NOTHING
            RETURNING 1
          )
          SELECT count(*)::int AS n FROM blocked`,
          Schema.Struct({ n: Schema.Int }),
        );

        return (yield* countOf(rows)) > 0;
      });
    },
    remove: (kind, from, to) => {
      if (kind !== "follow" && kind !== "follow_request") {
        return Effect.gen(function* () {
          const db = yield* client;
          const gone = yield* db
            .deleteFrom(table)
            .where(key(kind, from, to))
            .returning({ kind: table.kind });

          return Array.isReadonlyArrayNonEmpty(gone);
        });
      }
      return Effect.gen(function* () {
        const gone = yield* underPairLock(
          { from, to },
          ({ raw, relationships, direct }) =>
            raw.sql`DELETE FROM ${relationships} WHERE ${direct(kind)} RETURNING kind`,
          Schema.Struct({ kind: Schema.String }),
        );

        return Array.isReadonlyArrayNonEmpty(gone);
      });
    },
    has: exists,
    anyOf,
    list: ({ kind, side, accountId, limit, offset, total }) =>
      Effect.gen(function* () {
        const db = yield* client;
        const take = Math.max(0, Math.trunc(limit));
        const skip = Math.max(0, Math.trunc(offset));
        const [mine, other] =
          side === "from" ? [table.fromId, table.toId] : [table.toId, table.fromId];
        const where = and(eq(table.kind, kind), eq(mine, accountId));
        if (total === false) {
          const rows = yield* db
            .select({ accountId: other, at: table.at })
            .from(table)
            .where(where)
            .orderBy(desc(table.at), asc(other))
            .limit(take + 1)
            .offset(skip);
          const page = yield* Effect.orDie(decodeRelated(rows));
          return {
            rows: Array.map(page.slice(0, take), ({ accountId: id, at: since }) => ({
              accountId: id,
              at: since,
            })),
            more: page.length > take,
          } satisfies Page<{ readonly accountId: string; readonly at: Date }>;
        }
        const rows = yield* db
          .select({
            accountId: other,
            at: table.at,
            total: sql`(count(*) over ())::int`.as(Schema.Int),
          })
          .from(table)
          .where(where)
          .orderBy(desc(table.at), asc(other))
          .limit(take)
          .offset(skip);
        const page = yield* Effect.orDie(decodeRelatedPage(rows));
        const exact = yield* Option.match(Array.head(page), {
          onSome: ({ total: counted }) => Effect.succeed(counted),
          onNone: () =>
            Effect.flatMap(
              db
                .select({ n: sql`count(*)::int`.as(Schema.Int) })
                .from(table)
                .where(where),
              countOf,
            ),
        });

        return {
          rows: Array.map(page, ({ accountId: id, at: since }) => ({ accountId: id, at: since })),
          total: exact,
        } satisfies Page<{ readonly accountId: string; readonly at: Date }>;
      }),
    isFollowing: (follower, followed) => exists("follow", follower, followed),
    followingOf: (follower) => toIdsOf(follower, ["follow"]),
    silencedBy: (viewer) => toIdsOf(viewer, ["mute", "block"]),
    eraseAccount: (accountId, limit) =>
      Effect.flatMap(client, (db) =>
        eraseBatch(db, {
          table,
          key: [table.kind, table.fromId, table.toId],
          where: or(eq(table.fromId, accountId), eq(table.toId, accountId)),
          limit,
        }),
      ),
  };
};
