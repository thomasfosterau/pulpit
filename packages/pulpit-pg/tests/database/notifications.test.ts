/**
 * The notification stores (outbox, inbox, preferences) against PostgreSQL,
 * checked against the kernel's in-memory fakes over the same calls:
 * `enqueue` / `pending` / `markProcessed`, `add` / `list` / `markRead` /
 * `unreadCount`, and the preferences' `get` / `set`. Beyond the fakes, a
 * write that rolls back enqueues nothing, and a malformed event id names
 * no event. (The fakes mint their own ids, so comparisons drop the id and
 * every enqueued event gets its own `at` to keep the order deterministic.)
 */

import { eq } from "@thomasfosterau/effect-orm/Expr";
import type {
  InboxEntry,
  KernelNotificationKind,
  NotificationDraft,
  NotificationEvent,
} from "@thomasfosterau/pulpit/Notifications";
import { accountSubject, nodeSubject } from "@thomasfosterau/pulpit/Notifications";
import {
  makeInMemoryInbox,
  makeInMemoryOutbox,
  makeInMemoryPreferenceStore,
} from "@thomasfosterau/pulpit/testing";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { beforeEach, it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { makeInboxStore, makeOutboxStore, makePreferenceStore } from "../../src/Notifications.ts";
import { testDatabase, truncate } from "../fixtures/database.ts";
import { accounts, Db, inbox, outbox, preferences } from "../fixtures/tree.ts";

const { transact: run } = testDatabase();

const outboxStore = makeOutboxStore<Db, KernelNotificationKind>({ table: outbox, client: Db });
const inboxStore = makeInboxStore<Db, KernelNotificationKind>({ outbox, table: inbox, client: Db });
const preferenceStore = makePreferenceStore({ table: preferences, client: Db });
let memoryOutbox = makeInMemoryOutbox<KernelNotificationKind>();
let memoryInbox = makeInMemoryInbox<KernelNotificationKind>();
let memoryPreferences = makeInMemoryPreferenceStore();

const node = (count: number) => `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`;
const [n1 = "", n2 = ""] = Array.map([1, 2], node);
const at = (minute: number) =>
  DateTime.toDate(DateTime.makeUnsafe(`2026-11-01T12:${String(minute).padStart(2, "0")}:00.000Z`));

const repliedDraft: NotificationDraft = {
  kind: "comment.replied",
  recipientId: "ana",
  actorId: Option.some("ben"),
  subject: nodeSubject("links", n1),
};
const followDraft: NotificationDraft = {
  kind: "follow.created",
  recipientId: "ben",
  actorId: Option.some("ana"),
  subject: accountSubject("ana"),
};
const mentionDraft: NotificationDraft = {
  kind: "mention.created",
  recipientId: "ana",
  actorId: Option.none(),
  subject: nodeSubject("links", n2),
};
const drafts = [repliedDraft, followDraft, mentionDraft];

beforeEach(() =>
  run(
    Effect.gen(function* () {
      memoryOutbox = makeInMemoryOutbox<KernelNotificationKind>();
      memoryInbox = makeInMemoryInbox<KernelNotificationKind>();
      memoryPreferences = makeInMemoryPreferenceStore();
      yield* truncate;
      const db = yield* Db;
      yield* db.insert(accounts).values([{ id: "ana" }, { id: "ben" }]);
    }),
  ),
);

/** An event as the fakes cannot share its minted id: every field but the id. */
const comparable = (event: NotificationEvent) => ({
  kind: event.kind,
  recipientId: event.recipientId,
  actorId: event.actorId,
  subject: event.subject,
  at: event.at,
});

const comparableEntry = (entry: InboxEntry) => ({
  event: comparable(entry.event),
  readAt: entry.readAt,
});

/** Enqueue `batch` stamped `stamp` through both stores. */
const enqueueBoth = (batch: ReadonlyArray<NotificationDraft>, stamp: Date) =>
  Effect.andThen(run(outboxStore.enqueue(batch, stamp)), memoryOutbox.enqueue(batch, stamp));

/** Seed both stores with the three drafts, each at its own minute. */
const seedEvents = () =>
  Effect.forEach(
    Array.map(drafts, (draft, index) => [draft, at(index + 1)] as const),
    ([draft, stamp]) => enqueueBoth([draft], stamp),
    { concurrency: 1 },
  );

describe("OutboxStore over PostgreSQL agrees with the in-memory outbox", () => {
  it.live("enqueue writes one row per draft; pending reads them oldest first, bounded", () =>
    Effect.gen(function* () {
      yield* seedEvents();
      const pending = (limit: number) =>
        Effect.gen(function* () {
          return {
            sql: Array.map(yield* run(outboxStore.pending(limit)), comparable),
            memory: Array.map(yield* memoryOutbox.pending(limit), comparable),
          };
        });
      expect(yield* pending(10)).toEqual({
        sql: Array.map(memoryOutbox.events(), comparable),
        memory: Array.map(memoryOutbox.events(), comparable),
      });
      expect(Array.map((yield* pending(10)).sql, (event) => event.kind)).toEqual([
        "comment.replied",
        "follow.created",
        "mention.created",
      ]);
      expect((yield* pending(2)).sql).toEqual((yield* pending(2)).memory);
      expect(yield* run(outboxStore.pending(0))).toEqual([]);
      // Empty enqueue writes nothing.
      yield* run(outboxStore.enqueue([], at(9)));
      expect(yield* run(outboxStore.pending(10))).toHaveLength(3);
    }),
  );

  it.live("markProcessed stamps the events, idempotently, and pending leaves them out", () =>
    Effect.gen(function* () {
      yield* seedEvents();
      const ids = Array.map(yield* run(outboxStore.pending(10)), (event) => event.id);
      const memoryIds = Array.map(yield* memoryOutbox.pending(10), (event) => event.id);
      const [firstId = ""] = ids;
      const [firstMemoryId = ""] = memoryIds;
      yield* run(outboxStore.markProcessed([firstId]));
      yield* memoryOutbox.markProcessed([firstMemoryId]);
      const after = yield* Effect.gen(function* () {
        return {
          sql: Array.map(yield* run(outboxStore.pending(10)), comparable),
          memory: Array.map(yield* memoryOutbox.pending(10), comparable),
        };
      });
      expect(after.sql).toEqual(after.memory);
      expect(Array.map(after.sql, (event) => event.kind)).toEqual([
        "follow.created",
        "mention.created",
      ]);
      // Idempotent: stamping every id again leaves nothing pending, in either store.
      yield* run(outboxStore.markProcessed(ids));
      yield* memoryOutbox.markProcessed(memoryIds);
      yield* run(outboxStore.markProcessed(ids));
      expect(yield* run(outboxStore.pending(10))).toEqual([]);
      expect(yield* memoryOutbox.pending(10)).toEqual([]);
    }),
  );
});

describe("InboxStore over PostgreSQL agrees with the in-memory inbox", () => {
  it.live("add answers whether a row went in, once per event", () =>
    Effect.gen(function* () {
      yield* seedEvents();
      const events = yield* run(outboxStore.pending(10));
      const memoryEvents = yield* memoryOutbox.pending(10);
      yield* Effect.forEach(
        Array.zip(events, memoryEvents),
        ([sqlEvent, memoryEvent]) =>
          Effect.gen(function* () {
            expect(yield* run(inboxStore.add(sqlEvent))).toBe(true);
            expect(yield* memoryInbox.add(memoryEvent)).toBe(true);
            expect(yield* run(inboxStore.add(sqlEvent))).toBe(false);
            expect(yield* memoryInbox.add(memoryEvent)).toBe(false);
          }),
        { concurrency: 1 },
      );
    }),
  );

  it.live(
    "list pages a recipient's entries newest first with the total, unread only on request",
    () =>
      Effect.gen(function* () {
        yield* seedEvents();
        yield* enqueueBoth([{ ...repliedDraft, recipientId: "ana" }], at(5));
        const events = yield* run(outboxStore.pending(10));
        yield* Effect.forEach(events, (event) => run(inboxStore.add(event)), { concurrency: 1 });
        yield* Effect.forEach(memoryOutbox.events(), (event) => memoryInbox.add(event), {
          concurrency: 1,
        });

        const list = (query: {
          readonly recipientId: string;
          readonly unreadOnly: boolean;
          readonly limit: number;
          readonly offset: number;
        }) =>
          Effect.gen(function* () {
            const sql = yield* run(inboxStore.list(query));
            const memory = yield* memoryInbox.list(query);

            return {
              sql: { rows: Array.map(sql.rows, comparableEntry), total: sql.total },
              memory: { rows: Array.map(memory.rows, comparableEntry), total: memory.total },
            };
          });

        const all = yield* list({ recipientId: "ana", unreadOnly: false, limit: 10, offset: 0 });
        expect(all.sql).toEqual(all.memory);
        expect(all.sql.total).toBe(3);
        expect(Array.map(all.sql.rows, (entry) => entry.event.kind)).toEqual([
          "comment.replied",
          "mention.created",
          "comment.replied",
        ]);
        const page = yield* list({ recipientId: "ana", unreadOnly: false, limit: 1, offset: 1 });
        expect(page.sql).toEqual(page.memory);
        expect(page.sql.total).toBe(3);
        expect(
          (yield* list({ recipientId: "ana", unreadOnly: true, limit: 10, offset: 0 })).sql.total,
        ).toBe(3);
        expect(
          (yield* list({ recipientId: "ben", unreadOnly: false, limit: 10, offset: 0 })).sql.total,
        ).toBe(1);
        // A page past the end still reports the total.
        expect(
          (yield* list({ recipientId: "ana", unreadOnly: false, limit: 5, offset: 9 })).sql.total,
        ).toBe(3);
      }),
  );

  it.live("markRead stamps only the recipient's own unread entries among the ids", () =>
    Effect.gen(function* () {
      yield* seedEvents();
      const events = yield* run(outboxStore.pending(10));
      const memoryEvents = yield* memoryOutbox.pending(10);
      yield* Effect.forEach(events, (event) => run(inboxStore.add(event)), { concurrency: 1 });
      yield* Effect.forEach(memoryEvents, (event) => memoryInbox.add(event), { concurrency: 1 });
      const ids = Array.map(events, (event) => event.id);
      const memoryIds = Array.map(memoryEvents, (event) => event.id);
      const anaIds = Array.map(
        Array.filter(events, (event) => event.recipientId === "ana"),
        (event) => event.id,
      );
      const anaMemoryIds = Array.map(
        Array.filter(memoryEvents, (event) => event.recipientId === "ana"),
        (event) => event.id,
      );
      const [, bensId = ""] = ids;
      const [, bensMemoryId = ""] = memoryIds;

      const markRead = (
        recipientId: string,
        among: ReadonlyArray<string>,
        memoryAmong: ReadonlyArray<string>,
        stamp: Date,
      ) =>
        Effect.gen(function* () {
          return {
            sql: yield* run(inboxStore.markRead(recipientId, among, stamp)),
            memory: yield* memoryInbox.markRead(recipientId, memoryAmong, stamp),
          };
        });

      // Ben's event id changes nothing for ana.
      expect(yield* markRead("ana", [bensId], [bensMemoryId], at(3))).toEqual({
        sql: 0,
        memory: 0,
      });
      expect(yield* markRead("ana", anaIds, anaMemoryIds, at(3))).toEqual({ sql: 2, memory: 2 });
      // Already read: nothing changes again.
      expect(yield* markRead("ana", anaIds, anaMemoryIds, at(4))).toEqual({ sql: 0, memory: 0 });

      const counts = (recipientId: string) =>
        Effect.gen(function* () {
          return {
            sql: yield* run(inboxStore.unreadCount(recipientId)),
            memory: yield* memoryInbox.unreadCount(recipientId),
          };
        });
      expect(yield* counts("ana")).toEqual({ sql: 0, memory: 0 });
      expect(yield* counts("ben")).toEqual({ sql: 1, memory: 1 });

      const read = yield* run(
        inboxStore.list({ recipientId: "ana", unreadOnly: false, limit: 10, offset: 0 }),
      );
      expect(Array.map(read.rows, (entry) => entry.readAt)).toEqual([
        Option.some(at(3)),
        Option.some(at(3)),
      ]);
    }),
  );
});

describe("PreferenceStore over PostgreSQL agrees with the in-memory store", () => {
  it.live("get answers none until set; set replaces the stored preferences", () =>
    Effect.gen(function* () {
      const initial = yield* Effect.gen(function* () {
        return {
          sql: yield* run(preferenceStore.get("ana")),
          memory: yield* memoryPreferences.get("ana"),
        };
      });
      expect(initial).toEqual({ sql: Option.none(), memory: Option.none() });

      const first = { channels: ["push"], mutedKinds: ["follow.created"] };
      yield* Effect.andThen(
        run(preferenceStore.set("ana", first)),
        memoryPreferences.set("ana", first),
      );
      const stored = yield* Effect.gen(function* () {
        return {
          sql: yield* run(preferenceStore.get("ana")),
          memory: yield* memoryPreferences.get("ana"),
        };
      });
      expect(stored).toEqual({ sql: Option.some(first), memory: Option.some(first) });

      const second = { channels: ["push", "email"], mutedKinds: [] };
      yield* Effect.andThen(
        run(preferenceStore.set("ana", second)),
        memoryPreferences.set("ana", second),
      );
      expect(yield* run(preferenceStore.get("ana"))).toEqual(Option.some(second));
      expect(yield* run(preferenceStore.get("ben"))).toEqual(Option.none());
    }),
  );
});

describe("beyond the in-memory fakes", () => {
  it.live("a malformed event id names no event; deleting an account cascades", () =>
    Effect.gen(function* () {
      yield* enqueueBoth([repliedDraft], at(1));
      const pending = yield* run(outboxStore.pending(10));
      const present = yield* Option.match(Array.head(pending), {
        onNone: () => Effect.die("expected a pending event"),
        onSome: (event) => Effect.succeed(event),
      });
      expect(yield* run(inboxStore.add({ ...present, id: "nope" }))).toBe(false);
      expect(yield* run(inboxStore.markRead("ana", ["nope"], at(2)))).toBe(0);
      yield* run(outboxStore.markProcessed(["nope"]));
      expect(Array.map(yield* run(outboxStore.pending(1)), comparable)).toEqual([
        comparable(present),
      ]);
      yield* run(inboxStore.add(present));
      yield* run(
        Effect.gen(function* () {
          const db = yield* Db;
          yield* db.deleteFrom(accounts).where(eq(accounts.id, present.recipientId));
        }),
      );
      expect(yield* run(outboxStore.pending(10))).toEqual([]);
      expect(yield* run(inboxStore.unreadCount("ana"))).toBe(0);
    }),
  );

  it.live("a write that rolls back enqueues nothing", () =>
    Effect.gen(function* () {
      const exit = yield* run(
        Effect.andThen(outboxStore.enqueue(drafts, at(1)), Effect.fail("boom")),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* run(outboxStore.pending(10))).toEqual([]);
      const rows = yield* run(
        Effect.gen(function* () {
          const db = yield* Db;
          return yield* db.select({ id: outbox.id }).from(outbox);
        }),
      );
      expect(rows).toEqual([]);
    }),
  );
});
