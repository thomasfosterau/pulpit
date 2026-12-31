/**
 * @copyright Thomas Foster
 *
 * The kernel's notification stores (docs/seams.md → `OutboxStore`,
 * `InboxStore`, `PreferenceStore`) on PostgreSQL: an outbox of content
 * events written in the triggering write's own transaction, an inbox keyed
 * by the event's id, and per-account preferences. Every call runs in the
 * caller's transaction, so a write that rolls back notifies nobody.
 *
 * @since 0.7.0
 */

import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, asc, desc, eq, inArray, isNull, sql } from "@thomasfosterau/effect-orm/Expr";
import { excluded } from "@thomasfosterau/effect-orm/Query";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import {
  accountSubject,
  nodeSubject,
  type InboxEntry,
  type InboxStore,
  type NotificationEvent,
  type NotificationPreferences,
  type NotificationSubject,
  type OutboxStore,
  type PreferenceStore,
} from "@thomasfosterau/pulpit/Notifications";
import type { Page } from "@thomasfosterau/pulpit/Filter";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { loose, type ClientKey, type StoreError } from "./internal/client.ts";
import { countOf } from "./internal/count.ts";
import { storeTable } from "./internal/family.ts";
import { isNodeId } from "./internal/node-id.ts";
import { selectRows } from "./internal/query.ts";
import { rawOf } from "./internal/raw.ts";
import { equal, pageTotal } from "./internal/rows.ts";
import { refOf, timestamptz } from "./internal/tree.ts";

/**
 * Build the outbox table (`name`, `outbox` by default): one row per event,
 * `id` (a random UUID), `kind`, `recipient_id` and `actor_id` (`text`,
 * nullable; referencing `accounts`, cascading, when given: the
 * application's account key, a `text` column), the subject as
 * `subject_tag` (`Node | Account`), `subject_type` (the leaf type, `NULL`
 * exactly on an `Account` row, CHECKed) and `subject_id`, `at`
 * (`DEFAULT now()`) and `processed_at` (nullable). Indexed on
 * `(processed_at, at, id)` for `pending`, and on
 * `(recipient_id, at DESC, id DESC)` for the inbox's reads.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makeOutboxTable } from "@thomasfosterau/pulpit-pg/Notifications";
 *
 * const outbox = makeOutboxTable({ schema: PgSchema.make("notifications") });
 * strictEqual(Table.getName(outbox.table), "outbox");
 * ```
 *
 * @since 0.7.0
 */
export const makeOutboxTable = (options: {
  readonly schema: PgSchema;
  readonly accounts?: ColumnRef<string>;
  readonly name?: string;
}) => {
  const name = options.name ?? "outbox";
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
      id: Column.uuid().primaryKey(),
      kind: Column.text(),
      recipientId: account("recipient_id"),
      actorId: account("actor_id").nullable(),
      subjectTag: Column.literals(["Node", "Account"] as const).named("subject_tag"),
      subjectType: Column.text().nullable().named("subject_type"),
      subjectId: Column.text().named("subject_id"),
      at: timestamptz().named("at").defaultSql("now()"),
      processedAt: timestamptz().nullable().named("processed_at"),
    },
    (target) => [
      Constraint.check(
        `${name}_subject`,
        sql`(${target.subjectTag} = 'Account') = (${target.subjectType} IS NULL)`,
      ),
    ],
  );
  return storeTable(
    table,
    Index.make(`${name}_pending`, table, [table.processedAt, table.at, table.id]),
    Index.make(`${name}_recipient`, table, [
      table.recipientId,
      Index.key(table.at).desc(),
      Index.key(table.id).desc(),
    ]),
  );
};

/**
 * The outbox table: {@link makeOutboxTable}'s.
 *
 * @since 0.7.0
 */
export type OutboxTable = ReturnType<typeof makeOutboxTable>["table"];

/**
 * Build the inbox table (`name`, `inbox` by default) over the outbox: one
 * row per delivered event, `event_id` the primary key, referencing the
 * outbox row and cascading, and `read_at` (nullable).
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makeInboxTable, makeOutboxTable } from "@thomasfosterau/pulpit-pg/Notifications";
 *
 * const schema = PgSchema.make("notifications");
 * const outbox = makeOutboxTable({ schema });
 * const inbox = makeInboxTable({ schema, outbox: outbox.table });
 * strictEqual(Table.getName(inbox.table), "inbox");
 * ```
 *
 * @since 0.7.0
 */
export const makeInboxTable = (options: {
  readonly schema: PgSchema;
  readonly outbox: OutboxTable;
  readonly name?: string;
}) => {
  const name = options.name ?? "inbox";
  const table = options.schema.table(name, {
    eventId: Column.uuid()
      .named("event_id")
      .primaryKey()
      .references(() => refOf<string>(options.outbox, "id"), { onDelete: "cascade" }),
    readAt: timestamptz().nullable().named("read_at"),
  });
  return storeTable(table);
};

/**
 * The inbox table: {@link makeInboxTable}'s.
 *
 * @since 0.7.0
 */
export type InboxTable = ReturnType<typeof makeInboxTable>["table"];

/**
 * Build the notification preference table (`name`, `preference` by
 * default), keyed by the account: `account_id` (`text`; referencing
 * `accounts`, cascading, when given) the primary key, `channels` and
 * `muted_kinds` (`text[]`).
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makePreferenceTable } from "@thomasfosterau/pulpit-pg/Notifications";
 *
 * const preferences = makePreferenceTable({ schema: PgSchema.make("notifications") });
 * strictEqual(Table.getName(preferences.table), "preference");
 * ```
 *
 * @since 0.7.0
 */
export const makePreferenceTable = (options: {
  readonly schema: PgSchema;
  readonly accounts?: ColumnRef<string>;
  readonly name?: string;
}) => {
  const name = options.name ?? "preference";
  const { accounts } = options;
  const account = Column.text().named("account_id");
  const table = options.schema.table(name, {
    accountId:
      accounts === undefined
        ? account.primaryKey()
        : account.primaryKey().references(() => accounts, { onDelete: "cascade" }),
    channels: Column.text().array().named("channels"),
    mutedKinds: Column.text().array().named("muted_kinds"),
  });
  return storeTable(table);
};

/**
 * The preference table: {@link makePreferenceTable}'s.
 *
 * @since 0.7.0
 */
export type PreferenceTable = ReturnType<typeof makePreferenceTable>["table"];

/** A stored outbox row's fields as a read selects them; `Kind` is the caller's notification-kind union (the `kind` column holds text). */
const StoredEventFields = <Kind extends string>() => ({
  id: Schema.String,
  kind: Schema.declare((input): input is Kind => Predicate.isString(input)),
  recipientId: Schema.String,
  actorId: Schema.Option(Schema.String),
  subjectTag: Schema.Literals(["Node", "Account"]),
  subjectType: Schema.Option(Schema.String),
  subjectId: Schema.String,
  at: Schema.Date,
});

/** A stored outbox row, decoded: the kernel's `NotificationEvent`'s fields plus its minted id. */
interface StoredEventRow<Kind extends string> {
  readonly id: string;
  readonly kind: Kind;
  readonly recipientId: string;
  readonly actorId: Option.Option<string>;
  readonly subjectTag: "Node" | "Account";
  readonly subjectType: Option.Option<string>;
  readonly subjectId: string;
  readonly at: Date;
}

/** A stored outbox row as a read selects it. */
const StoredEvent = <Kind extends string>() =>
  Schema.Struct(StoredEventFields<Kind>()).pipe(
    // A Node row carries its leaf type; the table's CHECK holds it, so a row
    // without one is a defect.
    Schema.check(
      Schema.makeFilter((row) => row.subjectTag === "Account" || Option.isSome(row.subjectType), {
        identifier: "NotificationEventSubject",
        title: "A notification event's subject",
        description: "A Node row carries its leaf type",
      }),
    ),
  );
/** The event columns a read selects, over the outbox table. */
const eventFields = (outbox: OutboxTable) => ({
  id: sql`${outbox.id}::text`.as(Schema.String),
  kind: outbox.kind,
  recipientId: outbox.recipientId,
  actorId: outbox.actorId,
  subjectTag: outbox.subjectTag,
  subjectType: outbox.subjectType,
  subjectId: outbox.subjectId,
  at: outbox.at,
});

/** A decoded stored row as the kernel's `NotificationEvent`; a row outside the contract is a defect. */
const toEvent = <Kind extends string>(row: StoredEventRow<Kind>): NotificationEvent<Kind> => ({
  id: row.id,
  kind: row.kind,
  recipientId: row.recipientId,
  actorId: row.actorId,
  subject: subjectOf(row),
  at: row.at,
});

const subjectOf = <Kind extends string>(row: StoredEventRow<Kind>): NotificationSubject =>
  Match.value(row.subjectTag).pipe(
    Match.when("Account", () => accountSubject(row.subjectId)),
    Match.when("Node", () =>
      nodeSubject(
        // The row schema's filter defects a Node row without its type first,
        // so the fallback here is unreachable.
        Option.getOrElse(row.subjectType, () => ""),
        row.subjectId,
      ),
    ),
    Match.exhaustive,
  );

/** A draft's subject as the outbox columns hold it: `(subject_tag, subject_type, subject_id)`. */
const subjectColumns = (subject: NotificationSubject) =>
  Match.value(subject).pipe(
    Match.when({ _tag: "Node" }, (node) => [node._tag, node.type, node.id] as const),
    Match.when({ _tag: "Account" }, (account) => [account._tag, null, account.id] as const),
    Match.exhaustive,
  );

/**
 * Bind the kernel's `OutboxStore` to the outbox table, in the caller's
 * transaction.
 *
 * - `enqueue(drafts, at)` inserts one row per draft in one statement,
 *   minting each id with `gen_random_uuid()` and stamping `at`.
 * - `pending(limit)` reads the unprocessed rows oldest first
 *   (`at ASC, id ASC`), at most `limit` of them.
 * - `markProcessed(ids)` stamps `processed_at` with `now()`, idempotently.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Client, Database } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makeOutboxStore, makeOutboxTable } from "@thomasfosterau/pulpit-pg/Notifications";
 *
 * const schema = PgSchema.make("notifications");
 * const outbox = makeOutboxTable({ schema });
 * const app = Database.make("app", schema, outbox);
 * class Db extends Client.Service<Db>()("app/OutboxDb", [app]) {}
 *
 * const store = makeOutboxStore({ table: outbox.table, client: Db });
 * strictEqual(typeof store.enqueue, "function");
 * strictEqual(typeof store.pending, "function");
 * strictEqual(typeof store.markProcessed, "function");
 * ```
 *
 * @since 0.7.0
 */
export const makeOutboxStore = <I, Kind extends string = string>(config: {
  readonly table: OutboxTable;
  readonly client: ClientKey<I>;
}): OutboxStore<Kind, StoreError, I> => {
  const { table, client } = config;
  return {
    enqueue: (drafts, at) =>
      Array.isReadonlyArrayNonEmpty(drafts)
        ? Effect.gen(function* () {
            const db = yield* client;
            const raw = rawOf(db);
            const rows = raw.sql.join(
              ", ",
              false,
            )(
              Array.map(drafts, (draft) => {
                const [tag, type, id] = subjectColumns(draft.subject);
                return raw.sql`(gen_random_uuid(), ${draft.kind}, ${draft.recipientId}, ${Option.getOrNull(draft.actorId)}, ${tag}, ${type}, ${id}, ${at.toISOString()}::timestamptz)`;
              }),
            );
            yield* raw.sql`INSERT INTO ${raw.table(table)} (${raw.name(table.id)}, ${raw.name(table.kind)}, ${raw.name(table.recipientId)}, ${raw.name(table.actorId)}, ${raw.name(table.subjectTag)}, ${raw.name(table.subjectType)}, ${raw.name(table.subjectId)}, ${raw.name(table.at)}) VALUES ${rows}`;
          })
        : Effect.void,
    pending: (limit) => {
      const take = Math.trunc(limit);
      return take < 1
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* loose(db)
              .select(eventFields(table))
              .from(table)
              .where(isNull(table.processedAt))
              .orderBy(asc(table.at), asc(table.id))
              .limit(take);

            return Array.map(
              yield* Effect.orDie(
                Schema.decodeUnknownEffect(Schema.Array(StoredEvent<Kind>()))(rows),
              ),
              toEvent<Kind>,
            );
          });
    },
    markProcessed: (ids) => {
      const wanted = Array.dedupe(Array.filter(ids, isNodeId));
      return Array.isReadonlyArrayNonEmpty(wanted)
        ? Effect.flatMap(client, (db) =>
            Effect.asVoid(
              db
                .update(table)
                .set({ processedAt: sql`now()`.as(Schema.Date) })
                .where(inArray(table.id, wanted)),
            ),
          )
        : Effect.void;
    },
  };
};

/**
 * Bind the kernel's `InboxStore` to the inbox table over the outbox, in
 * the caller's transaction.
 *
 * - `add(event)` is `INSERT … ON CONFLICT (event_id) DO NOTHING`, answering
 *   whether a row went in.
 * - `list` pages a recipient's entries newest first (`at DESC, id DESC`),
 *   optionally unread only, with the unpaged total (a page past the end
 *   counts the matching rows again).
 * - `markRead(recipientId, ids, at)` stamps only that recipient's unread
 *   entries among `ids`, in one `UPDATE … FROM` over the outbox, and
 *   answers how many changed.
 * - `unreadCount` counts the recipient's unread entries.
 *
 * An event id that is no canonical UUID names no event: `add` answers
 * `false` and `markRead` counts nothing for it.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Client, Database } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import {
 *   makeInboxStore,
 *   makeInboxTable,
 *   makeOutboxTable,
 * } from "@thomasfosterau/pulpit-pg/Notifications";
 *
 * const schema = PgSchema.make("notifications");
 * const outbox = makeOutboxTable({ schema });
 * const inbox = makeInboxTable({ schema, outbox: outbox.table });
 * const app = Database.make("app", schema, outbox, inbox);
 * class Db extends Client.Service<Db>()("app/InboxDb", [app]) {}
 *
 * const store = makeInboxStore({ outbox: outbox.table, table: inbox.table, client: Db });
 * strictEqual(typeof store.add, "function");
 * strictEqual(typeof store.list, "function");
 * strictEqual(typeof store.markRead, "function");
 * strictEqual(typeof store.unreadCount, "function");
 * ```
 *
 * @since 0.7.0
 */
export const makeInboxStore = <I, Kind extends string = string>(config: {
  readonly outbox: OutboxTable;
  readonly table: InboxTable;
  readonly client: ClientKey<I>;
}): InboxStore<Kind, StoreError, I> => {
  const { outbox, table, client } = config;
  const where = (recipientId: string, unreadOnly: boolean) =>
    and(eq(outbox.recipientId, recipientId), ...(unreadOnly ? [isNull(table.readAt)] : []));
  return {
    add: (event) =>
      !isNodeId(event.id)
        ? Effect.succeed(false)
        : Effect.gen(function* () {
            const db = yield* client;
            const written = yield* db
              .insert(table)
              .values({ eventId: event.id, readAt: Option.none() })
              .onConflictDoNothing()
              .returning({ eventId: table.eventId });

            return Array.isReadonlyArrayNonEmpty(written);
          }),
    list: ({ recipientId, unreadOnly, limit, offset }) =>
      Effect.gen(function* () {
        const db = yield* client;
        const take = Math.max(0, Math.trunc(limit));
        const skip = Math.max(0, Math.trunc(offset));
        const predicate = where(recipientId, unreadOnly);
        /** The matching rows, counted (a page past the end reads no window total). */
        const counted = Effect.flatMap(
          loose(db)
            .select({ n: sql`count(*)::int`.as(Schema.Int) })
            .from(table)
            .innerJoin(outbox, equal(outbox.id, table.eventId))
            .where(predicate),
          countOf,
        );
        const rows = yield* loose(db)
          .select({ ...eventFields(outbox), readAt: table.readAt, pageTotal })
          .from(table)
          .innerJoin(outbox, equal(outbox.id, table.eventId))
          .where(predicate)
          .orderBy(desc(outbox.at), desc(outbox.id))
          .limit(take)
          .offset(skip);
        const decoded = yield* Effect.orDie(
          Schema.decodeUnknownEffect(
            Schema.Array(
              Schema.Struct({
                ...StoredEventFields<Kind>(),
                readAt: Schema.Option(Schema.Date),
                pageTotal: Schema.Int,
              }),
            ),
          )(rows),
        );
        const entries = Array.map(decoded, (row): InboxEntry<Kind> => {
          const { readAt, pageTotal: _total, ...event } = row;
          return { event: toEvent<Kind>(event), readAt };
        });
        const exact = yield* Option.match(Array.head(decoded), {
          onSome: (row) => Effect.succeed(row.pageTotal),
          onNone: () => (skip > 0 ? counted : Effect.succeed(0)),
        });

        return { rows: entries, total: exact } satisfies Page<InboxEntry<Kind>>;
      }),
    markRead: (recipientId, ids, at) => {
      const wanted = Array.dedupe(Array.filter(ids, isNodeId));
      return Array.isReadonlyArrayNonEmpty(wanted)
        ? Effect.gen(function* () {
            const db = yield* client;
            const raw = rawOf(db);
            const keys = raw.sql.join(", ", false)(Array.map(wanted, (id) => raw.sql`${id}::uuid`));
            const rows = yield* selectRows(
              raw.sql`UPDATE ${raw.table(table)} SET ${raw.name(table.readAt)} = ${at.toISOString()}::timestamptz FROM ${raw.table(outbox)} WHERE ${raw.column(table.eventId)} = ${raw.column(outbox.id)} AND ${raw.column(outbox.recipientId)} = ${recipientId} AND ${raw.column(table.readAt)} IS NULL AND ${raw.column(table.eventId)} IN (${keys}) RETURNING 1 AS one`,
              Schema.Struct({ one: Schema.Int }),
            );

            return rows.length;
          })
        : Effect.succeed(0);
    },
    unreadCount: (recipientId) =>
      Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* loose(db)
          .select({ n: sql`count(*)::int`.as(Schema.Int) })
          .from(table)
          .innerJoin(outbox, equal(outbox.id, table.eventId))
          .where(where(recipientId, true));
        return yield* countOf(rows);
      }),
  };
};

/** A stored preference row as a read selects it. */
const StoredPreferences = Schema.Struct({
  channels: Schema.Array(Schema.String),
  mutedKinds: Schema.Array(Schema.String),
});
const decodePreferences = Schema.decodeUnknownEffect(Schema.Array(StoredPreferences));

/**
 * Bind the kernel's `PreferenceStore` to the preference table, in the
 * caller's transaction.
 *
 * - `get(accountId)` reads the account's stored preferences, or none when
 *   it never set any.
 * - `set(accountId, preferences)` upserts them (`ON CONFLICT (account_id)
 *   DO UPDATE`).
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Client, Database } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makePreferenceStore, makePreferenceTable } from "@thomasfosterau/pulpit-pg/Notifications";
 *
 * const schema = PgSchema.make("notifications");
 * const preferences = makePreferenceTable({ schema });
 * const app = Database.make("app", schema, preferences);
 * class Db extends Client.Service<Db>()("app/PreferenceDb", [app]) {}
 *
 * const store = makePreferenceStore({ table: preferences.table, client: Db });
 * strictEqual(typeof store.get, "function");
 * strictEqual(typeof store.set, "function");
 * ```
 *
 * @since 0.7.0
 */
export const makePreferenceStore = <I>(config: {
  readonly table: PreferenceTable;
  readonly client: ClientKey<I>;
}): PreferenceStore<StoreError, I> => {
  const { table, client } = config;
  return {
    get: (accountId) =>
      Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* db
          .select({ channels: table.channels, mutedKinds: table.mutedKinds })
          .from(table)
          .where(eq(table.accountId, accountId))
          .limit(1);
        const decoded = yield* Effect.orDie(decodePreferences(rows));

        return Option.map(Array.head(decoded), (row): NotificationPreferences => ({
          channels: row.channels,
          mutedKinds: row.mutedKinds,
        }));
      }),
    set: (accountId, preferences) =>
      Effect.flatMap(client, (db) =>
        Effect.asVoid(
          db
            .insert(table)
            .values({
              accountId,
              channels: preferences.channels,
              mutedKinds: preferences.mutedKinds,
            })
            .onConflictDoUpdate({
              target: [table.accountId],
              set: {
                channels: excluded(table.channels),
                mutedKinds: excluded(table.mutedKinds),
              },
            }),
        ),
      ),
  };
};
