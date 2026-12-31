/**
 * @copyright Thomas Foster
 *
 * The kernel's `MembershipStore` and `GroupOwnerStore` (docs/seams.md →
 * `MembershipStore` and `GroupOwnerStore`) on
 * PostgreSQL: a group's members and pending invitations in one
 * membership table keyed `(group_id, account_id)`, and the bounded owner
 * reassignment over the application's own group table. A pending row is an
 * invitation, not a membership: every membership read and write takes the
 * `active` rows alone. `groupsOf` names a relation the store's `relations`
 * give, which a filter reads as a subquery, never materialised. Every call runs in the caller's
 * transaction.
 *
 * @since 0.0.0
 */

import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, asc, eq, ne, or, sql, type AnyExpr } from "@thomasfosterau/effect-orm/Expr";
import { excluded } from "@thomasfosterau/effect-orm/Query";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import { VersionTreeError } from "@thomasfosterau/effect-orm-domain/VersionTree";
import {
  MembershipRole,
  type GroupOwnerStore,
  type GroupOwnership,
  type Invitation,
  type Membership,
  type MembershipStore,
} from "@thomasfosterau/pulpit/Audience";
import * as Filter from "@thomasfosterau/pulpit/Filter";
import type { Page } from "@thomasfosterau/pulpit/Filter";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { tableRelation, type FilterRelations } from "./Filter.ts";
import { loose, type ClientKey, type StoreError } from "./internal/client.ts";
import { countOf } from "./internal/count.ts";
import { eraseBatch } from "./internal/erase.ts";
import { storeTable } from "./internal/family.ts";
import { timestamptz } from "./internal/tree.ts";

const key = (column: string, target?: ColumnRef<string>) => {
  const built = Column.text().named(column);
  return target === undefined ? built : built.references(() => target, { onDelete: "cascade" });
};

/**
 * Build the membership table (`name`, `membership` by default): `group_id`,
 * `account_id`, `role` (`member | admin`), `status` (`active | pending`),
 * `invited_by` (the inviting account, `NULL` exactly on an active row) and
 * `at` (`DEFAULT now()`), primary key `(group_id, account_id)`, indexed on
 * `account_id`. The keys are `text`; `groups` (the application's group id)
 * and `accounts` (its account key), when given, make `group_id`, and
 * `account_id` and `invited_by`, reference them `ON DELETE CASCADE`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makeMembershipTable } from "@thomasfosterau/pulpit-pg/Memberships";
 *
 * const memberships = makeMembershipTable({ schema: PgSchema.make("social") });
 * strictEqual(Table.getName(memberships.table), "membership");
 * ```
 *
 * @since 0.0.0
 */
export const makeMembershipTable = (options: {
  readonly schema: PgSchema;
  readonly groups?: ColumnRef<string>;
  readonly accounts?: ColumnRef<string>;
  readonly name?: string;
}) => {
  const name = options.name ?? "membership";
  const table = options.schema.table(
    name,
    {
      groupId: key("group_id", options.groups),
      accountId: key("account_id", options.accounts),
      role: Column.literals(["member", "admin"] as const),
      status: Column.literals(["active", "pending"] as const),
      invitedBy: key("invited_by", options.accounts).nullable(),
      at: timestamptz().defaultSql("now()"),
    },
    (target) => [
      Constraint.primaryKey({ name: `${name}_pkey`, columns: [target.groupId, target.accountId] }),
      Constraint.check(`${name}_role`, sql`${target.role} IN ('member', 'admin')`),
      Constraint.check(`${name}_status`, sql`${target.status} IN ('active', 'pending')`),
      Constraint.check(
        `${name}_inviter`,
        sql`(${target.status} = 'active') = (${target.invitedBy} IS NULL)`,
      ),
    ],
  );
  return storeTable(table, Index.make(`${name}_account`, table, [table.accountId]));
};

/**
 * The membership table: {@link makeMembershipTable}'s.
 *
 * @since 0.0.0
 */
export type MembershipTable = ReturnType<typeof makeMembershipTable>["table"];

const memberRow = { accountId: Schema.String, role: MembershipRole, at: Schema.Date };
const decodeMembers = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct(memberRow)));
const decodeMemberPage = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...memberRow, total: Schema.Int })),
);
const invitationRow = {
  groupId: Schema.String,
  accountId: Schema.String,
  role: MembershipRole,
  invitedBy: Schema.String,
  at: Schema.Date,
};
const decodeInvitations = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct(invitationRow)));
const decodeInvitationPage = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...invitationRow, total: Schema.Int })),
);
const decodeRoles = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ role: MembershipRole })),
);

/**
 * Bind the kernel's `MembershipStore` to the membership table, in the
 * caller's transaction. `groupsOf`'s set is read through `relations`, which a
 * store that filters by it takes (`makeLeafStores`).
 *
 * - `add` is `INSERT … ON CONFLICT (group_id, account_id) DO UPDATE SET
 *   status = 'active', role, at, invited_by = NULL WHERE status =
 *   'pending' RETURNING`: a direct add activates a pending invitation, and an
 *   active row is untouched.
 * - `setRole` is `UPDATE … WHERE … AND role <> $role RETURNING`, `remove`
 *   `DELETE … RETURNING`, `roleOf` one row's role, `isMember` an `EXISTS`, all
 *   over active rows; membership failures reach the caller as `StoreError`.
 * - `list` and `invitations` are one page `ORDER BY at`, then the other key,
 *   with the window total by default (a page past the end counts the rows
 *   instead), or one extra row and `more` with `total: false`.
 * - `removeGroup` deletes both statuses; `eraseAccount(accountId, limit)`
 *   deletes at most `limit` of the account's rows of both statuses and the
 *   pending rows it invited, counted together (`PERF-DB-001`).
 * - `invite` is `INSERT … status = 'pending' … ON CONFLICT DO NOTHING`,
 *   `accept` `UPDATE … SET status = 'active', at, invited_by = NULL WHERE …
 *   AND status = 'pending'`, `removeInvitation` the pending row's `DELETE`.
 *
 * @since 0.0.0
 */
export const makeMembershipStore = <I>(config: {
  readonly table: MembershipTable;
  readonly client: ClientKey<I>;
}): MembershipStore<StoreError, I> & { readonly relations: FilterRelations } => {
  const { table, client } = config;
  const qualified = Table.qualifiedName(table);
  const relations: FilterRelations = { [qualified]: tableRelation(table, "groupId") };
  const keyed = (groupId: string, accountId: string, status: "active" | "pending") =>
    and(eq(table.groupId, groupId), eq(table.accountId, accountId), eq(table.status, status));
  const count = sql`count(*)::int`.as(Schema.Int);
  /** The rows matching `where`, counted (a page past the end reads no window total). */
  const counted = Effect.fnUntraced(function* (where: AnyExpr) {
    const db = yield* client;
    const rows = yield* loose(db).select({ n: count }).from(table).where(where);
    return yield* countOf(rows);
  });
  const totalOf = (page: ReadonlyArray<{ readonly total: number }>, where: AnyExpr) =>
    Option.match(Array.head(page), {
      onSome: ({ total }) => Effect.succeed(total),
      onNone: () => counted(where),
    });
  const window = sql`(count(*) over ())::int`.as(Schema.Int);
  const roleOf = Effect.fnUntraced(function* (groupId: string, accountId: string) {
    const db = yield* client;
    const rows = yield* db
      .select({ role: table.role })
      .from(table)
      .where(keyed(groupId, accountId, "active"))
      .limit(1);
    const roles = yield* Effect.orDie(decodeRoles(rows));

    return Option.map(Array.head(roles), ({ role }) => role);
  });
  const invitationFields = {
    groupId: table.groupId,
    accountId: table.accountId,
    role: table.role,
    // A pending row always names its inviter (the table's check), so it reads as a bare string.
    invitedBy: sql`${table.invitedBy}`.as(Schema.String),
    at: table.at,
  };

  return {
    relations,
    add: (membership: Membership) =>
      Effect.gen(function* () {
        const db = yield* client;
        const written = yield* db
          .insert(table)
          .values({
            groupId: membership.groupId,
            accountId: membership.accountId,
            role: membership.role,
            status: "active",
            at: membership.at,
          })
          .onConflictDoUpdate({
            target: [table.groupId, table.accountId],
            set: {
              status: "active",
              role: excluded(table.role),
              at: excluded(table.at),
              invitedBy: Option.none(),
            },
            setWhere: eq(table.status, "pending"),
          })
          .returning({ role: table.role });

        return Array.isReadonlyArrayNonEmpty(written);
      }),
    setRole: (groupId, accountId, role) =>
      Effect.gen(function* () {
        const db = yield* client;
        const changed = yield* db
          .update(table)
          .set({ role })
          .where(and(keyed(groupId, accountId, "active"), ne(table.role, role)))
          .returning({ role: table.role });

        return Array.isReadonlyArrayNonEmpty(changed);
      }),
    remove: (groupId, accountId) =>
      Effect.gen(function* () {
        const db = yield* client;
        const gone = yield* db
          .deleteFrom(table)
          .where(keyed(groupId, accountId, "active"))
          .returning({ role: table.role });

        return Array.isReadonlyArrayNonEmpty(gone);
      }),
    roleOf,
    list: ({ groupId, limit, offset, total }) =>
      Effect.gen(function* () {
        const db = yield* client;
        const take = Math.max(0, Math.trunc(limit));
        const skip = Math.max(0, Math.trunc(offset));
        const where = and(eq(table.groupId, groupId), eq(table.status, "active"));
        if (total === false) {
          const rows = yield* db
            .select({ accountId: table.accountId, role: table.role, at: table.at })
            .from(table)
            .where(where)
            .orderBy(asc(table.at), asc(table.accountId))
            .limit(take + 1)
            .offset(skip);
          const page = yield* Effect.orDie(decodeMembers(rows));
          return {
            rows: Array.map(page.slice(0, take), ({ accountId, role, at: since }) => ({
              accountId,
              role,
              at: since,
            })),
            more: page.length > take,
          } satisfies Page<Omit<Membership, "groupId">>;
        }
        const rows = yield* db
          .select({ accountId: table.accountId, role: table.role, at: table.at, total: window })
          .from(table)
          .where(where)
          .orderBy(asc(table.at), asc(table.accountId))
          .limit(take)
          .offset(skip);
        const page = yield* Effect.orDie(decodeMemberPage(rows));

        return {
          rows: Array.map(page, ({ accountId, role, at: since }) => ({
            accountId,
            role,
            at: since,
          })),
          total: yield* totalOf(page, where),
        } satisfies Page<Omit<Membership, "groupId">>;
      }),
    removeGroup: (groupId) =>
      Effect.gen(function* () {
        const db = yield* client;
        const gone = yield* db
          .deleteFrom(table)
          .where(eq(table.groupId, groupId))
          .returning({ role: table.role });

        return gone.length;
      }),
    isMember: (accountId, groupId) => Effect.map(roleOf(groupId, accountId), Option.isSome),
    groupsOf: (accountId) =>
      Filter.membersWhere(
        qualified,
        Filter.and(Filter.eq("accountId", accountId), Filter.eq("status", "active")),
      ),
    eraseAccount: (accountId, limit) =>
      Effect.flatMap(client, (db) =>
        eraseBatch(db, {
          table,
          key: [table.groupId, table.accountId],
          where: or(
            eq(table.accountId, accountId),
            and(eq(table.status, "pending"), eq(table.invitedBy, accountId)),
          ),
          limit,
        }),
      ),
    invite: (invitation: Invitation) =>
      Effect.gen(function* () {
        const db = yield* client;
        const written = yield* db
          .insert(table)
          .values({
            groupId: invitation.groupId,
            accountId: invitation.accountId,
            role: invitation.role,
            status: "pending",
            invitedBy: invitation.invitedBy,
            at: invitation.at,
          })
          .onConflictDoNothing()
          .returning({ role: table.role });

        return Array.isReadonlyArrayNonEmpty(written);
      }),
    invitationOf: (groupId, accountId) =>
      Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* db
          .select({ ...invitationFields, total: sql`1`.as(Schema.Int) })
          .from(table)
          .where(keyed(groupId, accountId, "pending"))
          .limit(1);
        const found = yield* Effect.orDie(decodeInvitationPage(rows));

        return Option.map(Array.head(found), ({ total: _total, ...invitation }) => invitation);
      }),
    accept: (groupId, accountId, joinedAt) =>
      Effect.gen(function* () {
        const db = yield* client;
        const changed = yield* db
          .update(table)
          .set({ status: "active", at: joinedAt, invitedBy: Option.none() })
          .where(keyed(groupId, accountId, "pending"))
          .returning({ role: table.role });

        return Array.isReadonlyArrayNonEmpty(changed);
      }),
    removeInvitation: (groupId, accountId) =>
      Effect.gen(function* () {
        const db = yield* client;
        const gone = yield* db
          .deleteFrom(table)
          .where(keyed(groupId, accountId, "pending"))
          .returning({ role: table.role });

        return Array.isReadonlyArrayNonEmpty(gone);
      }),
    invitations: (query) =>
      Effect.gen(function* () {
        const db = yield* client;
        const take = Math.max(0, Math.trunc(query.limit));
        const skip = Math.max(0, Math.trunc(query.offset));
        const [mine, other] =
          query.by === "group"
            ? [eq(table.groupId, query.groupId), table.accountId]
            : [eq(table.accountId, query.accountId), table.groupId];
        const where = and(mine, eq(table.status, "pending"));
        if (query.total === false) {
          const rows = yield* db
            .select(invitationFields)
            .from(table)
            .where(where)
            .orderBy(asc(table.at), asc(other))
            .limit(take + 1)
            .offset(skip);
          const page = yield* Effect.orDie(decodeInvitations(rows));
          return {
            rows: page.slice(0, take),
            more: page.length > take,
          } satisfies Page<Invitation>;
        }
        const rows = yield* db
          .select({ ...invitationFields, total: window })
          .from(table)
          .where(where)
          .orderBy(asc(table.at), asc(other))
          .limit(take)
          .offset(skip);
        const page = yield* Effect.orDie(decodeInvitationPage(rows));

        return {
          rows: Array.map(page, ({ total: _total, ...invitation }) => invitation),
          total: yield* totalOf(page, where),
        } satisfies Page<Invitation>;
      }),
  };
};

/**
 * Bind the kernel's `GroupOwnership` and `GroupOwnerStore` to the
 * application's group table, `table`, by its `id` and `owner` columns, in
 * the caller's transaction. Both compare as text, so a `uuid` id
 * column takes any string.
 *
 * - `ownerOf(groupId)` reads the group's owner, or none.
 * - `reassignOwner(accountId, to, limit)` is `UPDATE … SET owner = $to
 *   WHERE id IN (SELECT id … WHERE owner = $accountId ORDER BY id LIMIT
 *   $limit)` and counts the rows (`PERF-DB-001`); a limit below one changes
 *   nothing. Memberships and invitations are left alone.
 *
 * @since 0.0.0
 */
export const makeGroupOwners = <I>(config: {
  readonly table: Table.AnyTable;
  readonly id: Table.AnyColumn;
  readonly owner: Table.AnyColumn;
  readonly client: ClientKey<I>;
}): GroupOwnership<StoreError, I> & GroupOwnerStore<StoreError, I> => {
  const { table, id, owner, client } = config;
  const ownerKey = Option.getOrElse(
    Array.findFirst(Record.toEntries(Table.getColumns(table)), ([, column]) => column === owner),
    () => {
      throw new VersionTreeError({
        message: "makeGroupOwners: `owner` is not a column of `table`",
      });
    },
  )[0];
  return {
    ownerOf: (groupId) =>
      Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* loose(db)
          .select({ owner: sql`${owner}::text`.as(Schema.String) })
          .from(table)
          .where(sql`${id}::text = ${groupId}`.as(Schema.Boolean))
          .limit(1);

        return Option.map(Array.head(rows), (row) => row.owner);
      }),
    reassignOwner: (accountId, to, limit) =>
      limit < 1
        ? Effect.succeed(0)
        : Effect.gen(function* () {
            const db = yield* client;
            const chosen = loose(db)
              .select({ id })
              .from(table)
              .where(sql`${owner}::text = ${accountId}`.as(Schema.Boolean))
              .orderBy(asc(id))
              .limit(Math.trunc(limit));
            const moved = yield* db
              .update(table)
              .set({ [ownerKey]: to })
              .where(sql`${id} IN ${chosen}`.as(Schema.Boolean))
              .returning({ id });

            return moved.length;
          }),
  };
};
