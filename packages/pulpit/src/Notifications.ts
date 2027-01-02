/**
 * **Notifications** — an outbox of content events written in
 * the triggering write's own transaction, a fan-out that tells each
 * recipient only what they may read, per-account preferences, an inbox,
 * and a delivery seam the application's transports fill.
 *
 * The behavioural spec is gardeneria's `packages/jobs/src/notifications/`
 * queue and its `social.notification_preferences` table. The kernel owns
 * **who is told what**; the application owns **how it is delivered**
 * (web-push, APNs, FCM, email) and the copy.
 *
 * ## The model
 *
 * - **An event is an outbox row**, `(kind, recipient, actor, subject)`,
 *   written by the write that caused it, inside that write's transaction:
 *   a write that rolls back notifies nobody. A chain write emits through a
 *   before hook ({@link notificationHook}, the place `./Hooks` names for
 *   an outbox); a write that appends no version (a report, a proposal's
 *   decision, a follow) emits through {@link emitting}, inside the same
 *   transaction as the write it wraps. A draft addressed to its own actor
 *   is dropped.
 * - **Kinds** are the kernel's ({@link KernelNotificationKind}:
 *   `comment.replied`, `comment.moderated`, `content.flagged`,
 *   `proposal.decided`, `follow.created`, `mention.created`) or the
 *   application's: every type here is generic in `Kind extends string`.
 * - **Mentions**: {@link mentionCreatedHook} emits
 *   `mention.created` for the accounts a write's documents newly mention,
 *   through the application's {@link MentionExtractor}, and
 *   {@link mentionEdgesHook} keeps the mention edge family (node → account)
 *   in step with the head's documents, so "where was I mentioned" is a gated
 *   `./Edges` list. The reference seam is the wider
 *   {@link DocumentReferencesExtractor} (`{ accounts, nodes }`, for
 *   backlinks); the kernel never reads a document's grammar.
 * - **Fan-out** ({@link NotificationOps.sweep}) reads the outbox oldest
 *   first in bounded batches (`PERF-DB-001`) and, per event, writes the
 *   recipient's inbox entry and hands it to each channel the recipient
 *   enabled, unless:
 *   - the recipient muted the kind;
 *   - the actor and the recipient are muted or blocked
 *     ({@link SocialSuppression}, `./Social`);
 *   - the recipient can't read the subject: each node subject is checked
 *     through its leaf's own read, as the recipient ({@link SubjectGate}),
 *     so nobody is told about a node they can't read
 *     (`SEC-AUTH-ENUM-001`). The gate is read at fan-out: an event whose
 *     subject the recipient can't read then is dropped for good. A node
 *     subject of a type with no declared gate is dropped (fail closed).
 * - **Delivery is at-least-once.** A batch's events are marked processed
 *   after their delivery, so a sweep that stops part-way re-delivers the
 *   unprocessed ones; each delivery carries the event's id as its
 *   idempotency key, and the inbox entry is keyed by it, so a re-run adds
 *   no second entry.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#notifications.
 *
 * @copyright Thomas Foster
 * @module pulpit/notifications
 * @since 0.2.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { DocumentHash, DocumentStore } from "./Documents.ts";
import { nowDate, signedIn, writing } from "./internal/plain-rows.ts";
import type { ProposalStore } from "./Proposals.ts";
import type { ReportStore } from "./Moderation.ts";
import { hasAny, type SocialStore } from "./Social.ts";
import {
  and,
  anyOf,
  eq,
  MAX_PAGE_LIMIT,
  pageWindow,
  type ListFilter,
  type Page,
} from "./Filter.ts";
import type { EdgeRow, EdgeStore } from "./Edges.ts";
import type { BeforeWriteEvent, BeforeWriteHook } from "./Hooks.ts";
import type { Forbidden, Unauthorized, Viewer } from "./Viewer.ts";
import {
  applyLocalePatch,
  applyPatch,
  localesOf,
  type ChainPatch,
  type ChainState,
  type ColumnValue,
  type LocaleStates,
  type NodeNotFound,
} from "./VersionChain.ts";
import { knownViewerOf } from "./internal/delegated-access.ts";

// ── Vocabulary ────────────────────────────────────────────────────────

/**
 * The notification kinds the kernel derives from its own modules. An
 * application adds its own by widening the `Kind` parameter every type
 * here takes (`KernelNotificationKind | "task.due"`).
 *
 * @since 0.2.0
 */
export const KernelNotificationKind = Schema.Literals([
  "comment.replied",
  "comment.moderated",
  "content.flagged",
  "proposal.decided",
  "follow.created",
  "mention.created",
]);
/**
 * The {@link KernelNotificationKind} literal union.
 *
 * @since 0.2.0
 */
export type KernelNotificationKind = typeof KernelNotificationKind.Type;

/**
 * What a notification is about: a node (read through its leaf's gate at
 * fan-out) or an account (a new follower).
 *
 * @since 0.2.0
 */
export type NotificationSubject =
  | { readonly _tag: "Node"; readonly type: string; readonly id: string }
  | { readonly _tag: "Account"; readonly id: string };

/**
 * A node subject.
 *
 * @since 0.2.0
 */
export const nodeSubject = (type: string, id: string): NotificationSubject => ({
  _tag: "Node",
  type,
  id,
});

/**
 * An account subject.
 *
 * @since 0.2.0
 */
export const accountSubject = (id: string): NotificationSubject => ({ _tag: "Account", id });

/**
 * One notification a write derives, before it is stored.
 *
 * @since 0.2.0
 */
export interface NotificationDraft<Kind extends string = KernelNotificationKind> {
  readonly kind: Kind;
  readonly recipientId: string;
  /** Who caused it; none for a system write. */
  readonly actorId: Option.Option<string>;
  readonly subject: NotificationSubject;
}

/**
 * A stored outbox event: a draft with its id and the instant it was written.
 *
 * @since 0.2.0
 */
export interface NotificationEvent<
  Kind extends string = KernelNotificationKind,
> extends NotificationDraft<Kind> {
  readonly id: string;
  readonly at: Date;
}

/**
 * One inbox entry: the event and when its recipient read it.
 *
 * @since 0.2.0
 */
export interface InboxEntry<Kind extends string = KernelNotificationKind> {
  readonly event: NotificationEvent<Kind>;
  readonly readAt: Option.Option<Date>;
}

/**
 * An account's notification preferences: the delivery channels it enabled
 * (the application's names: `push`, `email`, …; the inbox is always
 * written) and the kinds it muted (no inbox entry, no delivery).
 *
 * @since 0.2.0
 */
export interface NotificationPreferences {
  readonly channels: ReadonlyArray<string>;
  readonly mutedKinds: ReadonlyArray<string>;
}

// ── The seams ─────────────────────────────────────────────────────────

/**
 * The outbox table an application supplies. A store seam: no policy, never
 * opens a transaction (`enqueue` runs inside the caller's, which is what
 * makes a rolled-back write notify nobody), fails only with its `E`. See
 * docs/seams.md.
 *
 * @since 0.2.0
 */
export interface OutboxStore<Kind extends string, E, R> {
  /** Insert the drafts, one row each, minting their ids, stamped `at`. */
  readonly enqueue: (
    drafts: ReadonlyArray<NotificationDraft<Kind>>,
    at: Date,
  ) => Effect.Effect<void, E, R>;
  /** At most `limit` unprocessed events, oldest first (`at ASC, id ASC`). */
  readonly pending: (limit: number) => Effect.Effect<ReadonlyArray<NotificationEvent<Kind>>, E, R>;
  /** Mark the events processed, so `pending` no longer returns them. Idempotent. */
  readonly markProcessed: (ids: ReadonlyArray<string>) => Effect.Effect<void, E, R>;
}

/**
 * The inbox table an application supplies, keyed by the event's id (one
 * recipient per event). A store seam, as {@link OutboxStore} is.
 *
 * @since 0.2.0
 */
export interface InboxStore<Kind extends string, E, R> {
  /** Insert the entry (`ON CONFLICT DO NOTHING`); whether a row was written. */
  readonly add: (event: NotificationEvent<Kind>) => Effect.Effect<boolean, E, R>;
  /** One page of a recipient's entries, newest first (`at DESC, id DESC`), with the unpaged total. */
  readonly list: (query: {
    readonly recipientId: string;
    readonly unreadOnly: boolean;
    readonly limit: number;
    readonly offset: number;
  }) => Effect.Effect<Page<InboxEntry<Kind>>, E, R>;
  /** Stamp the recipient's own unread entries among `ids` read; how many changed. */
  readonly markRead: (
    recipientId: string,
    ids: ReadonlyArray<string>,
    at: Date,
  ) => Effect.Effect<number, E, R>;
  readonly unreadCount: (recipientId: string) => Effect.Effect<number, E, R>;
}

/**
 * The per-account preferences table an application supplies.
 *
 * @since 0.2.0
 */
export interface PreferenceStore<E, R> {
  /** The account's stored preferences; none when it never set any. */
  readonly get: (accountId: string) => Effect.Effect<Option.Option<NotificationPreferences>, E, R>;
  readonly set: (
    accountId: string,
    preferences: NotificationPreferences,
  ) => Effect.Effect<void, E, R>;
}

/**
 * The delivery seam the application's transports fill. `event.id` is the
 * idempotency key: delivery is at-least-once (see the module doc).
 *
 * @since 0.2.0
 */
export interface DeliverySeam<Kind extends string, E, R> {
  readonly deliver: (channel: string, event: NotificationEvent<Kind>) => Effect.Effect<void, E, R>;
}

/**
 * Whether a recipient may read a node: the subject leaf's own read, run as
 * the recipient. Build it with {@link subjectGateFromGet}; never re-spell a
 * read rule here.
 *
 * @since 0.2.0
 */
export interface SubjectGate<E, R> {
  readonly canRead: (recipientId: string, id: string) => Effect.Effect<boolean, E, R>;
}

/**
 * A {@link SubjectGate} over a leaf's own `get`: `asRecipient` runs an
 * effect as the recipient (the application provides its viewer for that
 * account), and `NodeNotFound` reads as "can't read". Any other failure is
 * the sweep's.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import { subjectGateFromGet } from "@thomasfosterau/pulpit/Notifications";
 * import { NodeNotFound } from "@thomasfosterau/pulpit/VersionChain";
 *
 * // A leaf whose `get` serves its row to "u-1" alone.
 * let current = "";
 * const get = (id: string) =>
 *   Effect.suspend(() =>
 *     current === "u-1"
 *       ? Effect.succeed({ id })
 *       : Effect.fail(new NodeNotFound({ type: "posts", id })),
 *   );
 * const gate = subjectGateFromGet(get, (recipientId) => (effect) =>
 *   Effect.suspend(() => {
 *     current = recipientId;
 *     return effect;
 *   }),
 * );
 * strictEqual(Effect.runSync(gate.canRead("u-1", "p-1")), true);
 * strictEqual(Effect.runSync(gate.canRead("u-2", "p-1")), false);
 * ```
 *
 * @since 0.2.0
 */
export const subjectGateFromGet = <E, R>(
  get: (id: string) => Effect.Effect<unknown, NodeNotFound | E, R>,
  asRecipient: (
    recipientId: string,
  ) => <A, E1, R1>(effect: Effect.Effect<A, E1, R1>) => Effect.Effect<A, E1, R1>,
): SubjectGate<E, R> => {
  const notFound = (error: NodeNotFound | E): error is NodeNotFound =>
    Predicate.isTagged(error, "NodeNotFound");
  return {
    canRead: (recipientId, id) =>
      Effect.flatMap(Effect.result(asRecipient(recipientId)(get(id))), (result) => {
        if (Result.isSuccess(result)) return Effect.succeed(true);
        const error = result.failure;
        return notFound(error) ? Effect.succeed(false) : Effect.fail(error);
      }),
  };
};

/**
 * Whether a notification between two accounts is suppressed: either blocks
 * the other, or the recipient muted the actor.
 *
 * @since 0.2.0
 */
export interface SocialSuppression<E, R> {
  readonly suppressed: (recipientId: string, actorId: string) => Effect.Effect<boolean, E, R>;
}

/**
 * The {@link SocialSuppression} a social store fills (`./Social`): a block
 * either way, or the recipient's mute of the actor.
 *
 * @since 0.2.0
 */
export const socialSuppression = <E, R>(
  store: Pick<SocialStore<E, R>, "has" | "anyOf">,
): SocialSuppression<E, R> => ({
  suppressed: (recipientId, actorId) =>
    hasAny(store, [
      { kind: "block", from: recipientId, to: actorId },
      { kind: "block", from: actorId, to: recipientId },
      { kind: "mute", from: recipientId, to: actorId },
    ]),
});

// ── Emitting ──────────────────────────────────────────────────────────

/** Drop drafts addressed to their own actor; enqueue the rest, if any, stamped now. */
const enqueueDrafts = <Kind extends string, E, R>(
  outbox: OutboxStore<Kind, E, R>,
  drafts: ReadonlyArray<NotificationDraft<Kind>>,
): Effect.Effect<void, E, R> => {
  const addressed = Array.filter(
    drafts,
    (draft) => !Option.contains(draft.actorId, draft.recipientId),
  );
  return Array.isReadonlyArrayNonEmpty(addressed)
    ? Effect.flatMap(nowDate, (at) => outbox.enqueue(addressed, at))
    : Effect.void;
};

/**
 * A before hook that writes the drafts `derive` returns to the outbox,
 * inside the write's transaction, and passes the write's patch through
 * unchanged (its locale patch too). Every kernel derivation below is one;
 * so is {@link mentionCreatedHook}, and an application's own.
 *
 * @since 0.2.0
 */
export const notificationHook = <Kind extends string, E, R>(options: {
  readonly name: string;
  readonly outbox: OutboxStore<Kind, E, R>;
  readonly derive: (
    event: BeforeWriteEvent,
  ) => Effect.Effect<ReadonlyArray<NotificationDraft<Kind>>, E, R>;
}): BeforeWriteHook<E, R> => ({
  name: options.name,
  run: (event) =>
    Effect.as(
      Effect.flatMap(options.derive(event), (drafts) => enqueueDrafts(options.outbox, drafts)),
      event.patch,
    ),
  locales: (event) => Effect.succeed(event.locales ?? {}),
});

/**
 * Run `write`, then write the drafts `derive` returns from its result to
 * the outbox, as one effect: run inside the transaction that runs `write`,
 * so a write that rolls back notifies nobody, and a failed derive fails the
 * write. For writes that append no version (a report, a proposal's
 * decision, a follow).
 *
 * @since 0.2.0
 */
export const emitting = <A, Kind extends string, E1, R1, E2, R2>(
  outbox: OutboxStore<Kind, E2, R2>,
  write: Effect.Effect<A, E1, R1>,
  derive: (result: A) => Effect.Effect<ReadonlyArray<NotificationDraft<Kind>>, E2, R2>,
): Effect.Effect<A, E1 | E2, R1 | R2> =>
  Effect.tap(write, (result) =>
    Effect.flatMap(derive(result), (drafts) => enqueueDrafts(outbox, drafts)),
  );

const actorOf = (event: BeforeWriteEvent): Option.Option<string> =>
  Option.map(event.viewer, (account) => account.id);

// oxlint-disable-next-line effect/prefer-option-over-null -- reads a `ChainPatch` / `ChainState` cell, whose absent key is `undefined` (the tri-state patch convention)
const stringColumn = (value: ColumnValue | undefined): Option.Option<string> =>
  Option.liftPredicate(value, Predicate.isString);

/**
 * `comment.replied`: a comment created as a reply notifies the author of
 * the comment it replies to. For the comment leaf's hooks (`./Comments`).
 * `authorOf` reads the parent's author (the comment leaf's view row's
 * author column); the subject is the reply.
 *
 * @since 0.2.0
 */
export const commentRepliedHook = <E, R>(options: {
  readonly outbox: OutboxStore<KernelNotificationKind, E, R>;
  readonly authorOf: (parentId: string) => Effect.Effect<Option.Option<string>, E, R>;
  /** The reply's parent column; `parentId` when omitted. */
  readonly parentColumn?: string;
}): BeforeWriteHook<E, R> =>
  notificationHook({
    name: "notifications.commentReplied",
    outbox: options.outbox,
    derive: (event) =>
      event.action !== "create"
        ? Effect.succeed([])
        : Option.match(stringColumn(event.patch[options.parentColumn ?? "parentId"]), {
            onNone: () => Effect.succeed([]),
            onSome: (parentId) =>
              Effect.map(options.authorOf(parentId), (author) =>
                Option.toArray(
                  Option.map(author, (recipientId): NotificationDraft => ({
                    kind: "comment.replied",
                    recipientId,
                    actorId: actorOf(event),
                    subject: nodeSubject(event.type, event.id),
                  })),
                ),
              ),
          }),
  });

/**
 * `comment.moderated` (or `kind`): a moderation decision, a write that
 * moves the row's moderation column to `approved` or `rejected` from
 * anything else, notifies the row's owner. For a moderated leaf's hooks
 * (`./Moderation`); the subject is the row.
 *
 * @since 0.2.0
 */
export const moderationDecidedHook = <Kind extends string, E, R>(options: {
  readonly outbox: OutboxStore<Kind, E, R>;
  readonly kind: Kind;
  /** The moderation state column (`./Moderation`'s `moderationState`). */
  readonly column: string;
  /** The owner column (`ownerId`). */
  readonly ownerColumn: string;
}): BeforeWriteHook<E, R> =>
  notificationHook({
    name: "notifications.moderationDecided",
    outbox: options.outbox,
    derive: (event) => {
      const next = event.patch[options.column];
      const decided = next === "approved" || next === "rejected";
      const prior = Option.map(event.prior, (head) => head.state);
      const changed = Option.exists(prior, (state) => state[options.column] !== next);
      const owner = Option.flatMap(prior, (state) => stringColumn(state[options.ownerColumn]));
      return Effect.succeed(
        decided && changed
          ? Option.toArray(
              Option.map(owner, (recipientId): NotificationDraft<Kind> => ({
                kind: options.kind,
                recipientId,
                actorId: actorOf(event),
                subject: nodeSubject(event.type, event.id),
              })),
            )
          : [],
      );
    },
  });

/**
 * `content.flagged`: a filed report notifies each moderator. For
 * {@link emitting} around `./Moderation`'s `ReportOps.file`; the subject is
 * the reported node, and the actor its reporter.
 *
 * @since 0.2.0
 */
export const contentFlagged =
  <E, R>(options: {
    readonly reports: Pick<ReportStore<E, R>, "get">;
    readonly moderators: Effect.Effect<ReadonlyArray<string>, E, R>;
  }) =>
  (filed: { readonly id: string }): Effect.Effect<ReadonlyArray<NotificationDraft>, E, R> =>
    Effect.flatMap(options.reports.get(filed.id), (row) =>
      Option.match(row, {
        onNone: () => Effect.succeed([]),
        onSome: (report) =>
          Effect.map(options.moderators, (moderators) =>
            Array.map(moderators, (recipientId): NotificationDraft => ({
              kind: "content.flagged",
              recipientId,
              actorId: Option.some(report.reporterId),
              subject: nodeSubject(report.targetType, report.targetId),
            })),
          ),
      }),
    );

/**
 * `proposal.decided`: an accepted or rejected proposal notifies its author.
 * For {@link emitting} around `./Proposals`' `accept` / `reject` (a
 * withdrawal notifies nobody); the subject is the proposal's target node,
 * and the actor whoever decided it.
 *
 * @since 0.2.0
 */
export const proposalDecided =
  <E, R>(proposals: Pick<ProposalStore<E, R>, "get">, id: string) =>
  (): Effect.Effect<ReadonlyArray<NotificationDraft>, E, R> =>
    Effect.map(proposals.get(id), (listing) =>
      Option.toArray(
        Option.flatMap(listing, ({ row }) =>
          row.status === "accepted" || row.status === "rejected"
            ? Option.some<NotificationDraft>({
                kind: "proposal.decided",
                recipientId: row.authorId,
                actorId: row.decidedBy,
                subject: nodeSubject(row.targetType, row.targetId),
              })
            : Option.none(),
        ),
      ),
    );

/**
 * `follow.created`: a new approved follow notifies the account followed. For
 * {@link emitting} around `./Social`'s `follow`; a follow that changed
 * nothing or is pending approval notifies nobody. The subject is the
 * follower's account.
 *
 * @since 0.2.0
 */
export const followCreated =
  <R>(viewer: Effect.Effect<Viewer, never, R>, accountId: string) =>
  (result: {
    readonly changed: boolean;
    readonly status?: "following" | "pending";
  }): Effect.Effect<ReadonlyArray<NotificationDraft>, never, R> =>
    Effect.map(knownViewerOf(viewer), (current) =>
      result.changed && result.status !== "pending"
        ? Option.toArray(
            Option.map(current, (follower): NotificationDraft => ({
              kind: "follow.created",
              recipientId: accountId,
              actorId: Option.some(follower.id),
              subject: accountSubject(follower.id),
            })),
          )
        : [],
    );

/**
 * `mention.created` drafts for the accounts a write newly mentions, one per
 * account (duplicates dropped). {@link mentionCreatedHook} derives the new
 * mentions from a write's documents and emits these.
 *
 * @since 0.2.0
 */
export const mentionDrafts = (options: {
  readonly mentioned: ReadonlyArray<string>;
  readonly actorId: Option.Option<string>;
  readonly subject: NotificationSubject;
}): ReadonlyArray<NotificationDraft> =>
  Array.map(Array.dedupe(options.mentioned), (recipientId): NotificationDraft => ({
    kind: "mention.created",
    recipientId,
    actorId: options.actorId,
    subject: options.subject,
  }));

/**
 * The mention seam: the account ids a document mentions, in
 * any order, duplicates allowed. The kernel never reads a document's
 * grammar, so the application fills it (for ProseKit, prosekit-utilities'
 * `extractMentions` over the editor's `mention` atom); it is pure and total,
 * and a document that mentions nobody returns `[]`. `./testing`'s
 * `jsonMentionExtractor` is its reference fake.
 *
 * @since 0.2.0
 */
export type MentionExtractor<Document> = (document: Document) => ReadonlyArray<string>;

/**
 * The references a document holds: the account ids it **mentions** and the
 * node ids it **references** (a backlink to another node). Both in any
 * order, duplicates allowed; a document that references nothing returns
 * empty arrays. This is the widened extractor seam: {@link MentionExtractor}
 * reads only the `accounts` half (see {@link mentionsOf}), and a document's
 * node references are what a backlink feature reads.
 *
 * @since 0.7.0
 */
export interface DocumentReferences {
  readonly accounts: ReadonlyArray<string>;
  readonly nodes: ReadonlyArray<string>;
}

/**
 * The document-reference seam: what a document mentions and references,
 * widening {@link MentionExtractor} to node references. Like the mention
 * seam, it is pure and total over the stored document type, the kernel
 * never reads a document's grammar (the application fills it), and it
 * returns ids as the document stores them: the kernel doesn't check that
 * one names an account or a node. `./testing`'s
 * `jsonDocumentReferencesExtractor` is its reference fake.
 *
 * @since 0.7.0
 */
export type DocumentReferencesExtractor<Document> = (document: Document) => DocumentReferences;

/**
 * The account mentions of a {@link DocumentReferencesExtractor}, as a
 * {@link MentionExtractor}: `extract(document).accounts`.
 *
 * @since 0.7.0
 */
export const mentionsOf =
  <Document>(extract: DocumentReferencesExtractor<Document>): MentionExtractor<Document> =>
  (document) =>
    extract(document).accounts;

/**
 * A {@link MentionExtractor} as a {@link DocumentReferencesExtractor}: the
 * document's references are its mentions alone, its `nodes` empty.
 *
 * @since 0.7.0
 */
export const referencesFromMentions =
  <Document>(extract: MentionExtractor<Document>): DocumentReferencesExtractor<Document> =>
  (document) => ({ accounts: extract(document), nodes: [] });

/**
 * What {@link mentionCreatedHook} reads: the leaf's document reference
 * columns, the store their documents are read back from, and the mention
 * seam.
 *
 * @since 0.2.0
 */
export interface MentionDeclaration<Document, E, R> {
  readonly outbox: OutboxStore<KernelNotificationKind, E, R>;
  /** The columns that hold a document hash (`./Documents`' `documentRef`); any other column is never read. */
  readonly fields: ReadonlyArray<string>;
  /** Where the hook reads the documents back (one `getMany` per write that sets a new one). */
  readonly documents: Pick<DocumentStore<Document, E, R>, "getMany">;
  readonly extract: MentionExtractor<Document>;
}

/** The document hashes the declared fields hold in a state or a patch: a string each (`null` clears, absent carries forward). */
const hashesIn = (fields: ReadonlyArray<string>, cells: ChainPatch): ReadonlyArray<DocumentHash> =>
  Array.getSomes(Array.map(fields, (field) => stringColumn(cells[field])));

/** The patches a write sets: its shared columns' and, on a localised leaf, each locale's it writes. */
const writtenPatches = (event: BeforeWriteEvent): ReadonlyArray<ChainPatch> => [
  event.patch,
  ...Array.filter(Record.values(event.locales ?? {}), Predicate.isNotNullish),
];

/** The states the head holds: its shared columns' and each locale's. None for a create. */
const priorStates = (event: BeforeWriteEvent): ReadonlyArray<ChainState> =>
  Option.match(event.prior, {
    onNone: () => [],
    onSome: (head) => [head.state, ...Record.values(localesOf(head))],
  });

/**
 * `mention.created`: a write that sets a document mentioning an account
 * the head's documents didn't mention notifies that account, once. For the
 * hooks of a leaf whose documents carry mentions; the subject is the node,
 * and the actor the writer.
 *
 * - **Only new mentions.** The accounts the written documents mention
 *   (every declared field the patch sets, and on a localised leaf every
 *   locale's) less those the head's documents already mention (every
 *   declared field, every locale), so an edit that keeps a mention, or moves
 *   it to another field or locale, emits nothing. A field the patch leaves
 *   absent carries its documents forward and adds no mention. The diff is
 *   over the head the write extends, whatever the action: a `restoreVersion`
 *   that brings back a mention a later edit removed notifies again.
 * - **Reads only when a new document is set.** A write whose documents are
 *   all the head's (or that sets none: a `delete`, a publication write) reads
 *   nothing; any other reads the new and the head's documents with one
 *   `getMany`. A hash with no stored document mentions nobody.
 * - **Gated at fan-out, as every node subject is.** The hook writes the
 *   drafts inside the write's transaction ({@link notificationHook}); the
 *   sweep drops a mention whose recipient can't read the node then (its
 *   {@link SubjectGate}, `SEC-AUTH-ENUM-001`: a notification never reveals
 *   a node), or who blocks or is blocked by the author
 *   ({@link SocialSuppression}). A self-mention is dropped at the outbox.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Array from "effect/Array";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { mentionCreatedHook } from "@thomasfosterau/pulpit/Notifications";
 * import type { BeforeWriteEvent } from "@thomasfosterau/pulpit/Hooks";
 * import {
 *   jsonMentionExtractor,
 *   makeInMemoryDocumentStore,
 *   makeInMemoryOutbox,
 * } from "@thomasfosterau/pulpit/testing";
 * import type { KernelNotificationKind } from "@thomasfosterau/pulpit/Notifications";
 *
 * const mention = (id: string) => ({ type: "mention", attrs: { id } });
 * const documents = makeInMemoryDocumentStore();
 * const outbox = makeInMemoryOutbox<KernelNotificationKind>();
 * const hook = mentionCreatedHook({
 *   outbox,
 *   fields: ["body"],
 *   documents,
 *   extract: jsonMentionExtractor,
 * });
 *
 * const program = Effect.gen(function* () {
 *   const first = yield* documents.put({ content: [mention("u-1")] });
 *   const second = yield* documents.put({ content: [mention("u-1"), mention("u-2")] });
 *   const edit: BeforeWriteEvent = {
 *     action: "update",
 *     type: "posts",
 *     id: "p-1",
 *     prior: Option.some({
 *       version: 0n,
 *       action: "create",
 *       timestamp: new Date(0),
 *       changeNote: Option.none(),
 *       minor: false,
 *       state: { body: first.hash },
 *     }),
 *     patch: { body: second.hash },
 *     actorId: Option.some("u-author"),
 *     viewer: Option.some({ id: "u-author", role: "user" }),
 *   };
 *   yield* hook.run(edit);
 * });
 * await Effect.runPromise(program);
 * // "u-1" was already mentioned; only "u-2" is told.
 * deepStrictEqual(
 *   Array.map(outbox.events(), (event) => event.recipientId),
 *   ["u-2"],
 * );
 * ```
 *
 * @since 0.2.0
 */
export const mentionCreatedHook = <Document, E, R>(
  declaration: MentionDeclaration<Document, E, R>,
): BeforeWriteHook<E, R> => {
  const { outbox, fields, documents, extract } = declaration;
  return notificationHook({
    name: "notifications.mentionCreated",
    outbox,
    derive: (event) => {
      const before = Array.dedupe(
        Array.flatMap(priorStates(event), (state) => hashesIn(fields, state)),
      );
      const written = Array.filter(
        Array.dedupe(Array.flatMap(writtenPatches(event), (patch) => hashesIn(fields, patch))),
        (hash) => !Array.contains(before, hash),
      );
      return Array.match(written, {
        onEmpty: () => Effect.succeed([]),
        onNonEmpty: (added) =>
          Effect.map(documents.getMany(Array.appendAll(added, before)), (found) => {
            const mentionedIn = (hashes: ReadonlyArray<DocumentHash>) =>
              Array.flatMap(hashes, (hash) =>
                Option.match(HashMap.get(found, hash), { onNone: () => [], onSome: extract }),
              );
            const known = HashSet.fromIterable(mentionedIn(before));
            return mentionDrafts({
              mentioned: Array.filter(mentionedIn(added), (id) => !HashSet.has(known, id)),
              actorId: actorOf(event),
              subject: nodeSubject(event.type, event.id),
            });
          }),
      });
    },
  });
};

/**
 * What {@link mentionEdgesHook} reads: the leaf's document reference
 * columns, the store their documents are read back from, the reference seam,
 * and the mention edge family's table with its two end columns. The family
 * itself is declared with `./Edges`' `defineEdgeOps` (ends `node` and
 * `account`), so "where was I mentioned" is that family's gated
 * {@link EdgeOps.list}.
 *
 * @since 0.7.0
 */
export interface MentionEdgesDeclaration<Document, E, R> {
  /** The columns that hold a document hash (`./Documents`' `documentRef`); any other column is never read. */
  readonly fields: ReadonlyArray<string>;
  /** Where the hook reads the documents back (one `getMany` per write whose documents change). */
  readonly documents: Pick<DocumentStore<Document, E, R>, "getMany">;
  /** The reference seam; only its `accounts` half is recorded as edges. */
  readonly extract: DocumentReferencesExtractor<Document>;
  /**
   * The mention edge family's table — the same store its `defineEdgeOps`
   * reads — written inside the write's transaction, so a write that rolls
   * back leaves the family as it was. The family's unique key must cover
   * `nodeColumn` and `accountColumn`, so a re-asserted mention inserts
   * nothing (`insert` answers none and the hook moves on).
   */
  readonly edges: Pick<EdgeStore<EdgeRow, E, R>, "list" | "insert" | "delete">;
  /** The edge column holding the mentioning node's id (the family's node end). */
  readonly nodeColumn: string;
  /** The edge column holding the mentioned account's id (the family's account end). */
  readonly accountColumn: string;
}

/** The states the write leaves behind: its shared columns' and each locale's, the patch applied over the head's (a create's head is none). */
const afterStates = (event: BeforeWriteEvent): ReadonlyArray<ChainState> => {
  const base: ChainState = Option.match(event.prior, {
    onNone: () => ({}),
    onSome: (head) => head.state,
  });
  const baseLocales: LocaleStates = Option.match(event.prior, {
    onNone: () => ({}),
    onSome: (head) => localesOf(head),
  });
  return [
    applyPatch(base, event.patch),
    ...Record.values(applyLocalePatch(baseLocales, event.locales ?? {})),
  ];
};

/**
 * The mention edge family — node → account — kept in step with the head's
 * documents, so "where was I mentioned" is the family's gated
 * `./Edges` `list`. A sibling before hook of {@link mentionCreatedHook},
 * for a leaf whose documents carry references: every write adds an edge for
 * each account the resulting documents newly mention and hard-deletes the
 * edges of the accounts the head's documents no longer mention
 * (`EDGE-002`: a hard `DELETE`, never an update), all inside the write's
 * transaction, leaving the version chain untouched. The family's own
 * `defineEdgeOps` declaration is what gates the reads: `EDGE-001` hides an
 * edge whose node end the viewer can't read, so a mention on an unreadable
 * node is never listed.
 *
 * - **The diff is over the head the write extends**, whatever the action:
 *   the mentions of the documents the resulting state holds (every declared
 *   field, every locale, the tri-state patch applied over the head's) less
 *   those the head's documents already hold, and vice versa for removals. An
 *   edit that keeps a mention changes nothing; one that moves it to another
 *   field or locale changes nothing; a `restoreVersion` that brings back a
 *   mention a later edit removed re-adds its edge, and one that drops it
 *   deletes the edge. A `delete` carries the head's documents forward, so
 *   it leaves the family alone (the tombstoned node end hides the edges
 *   from every viewer below the view-deleted rung, and a `restore` brings
 *   them back).
 * - **Reads only when the documents change.** A write whose resulting
 *   documents are all the head's (a publication write, a `delete`) reads
 *   nothing; any other reads the head's and the resulting documents with one
 *   `getMany`. A hash with no stored document mentions nobody.
 * - **Adds are idempotent.** An edge is inserted per new mention; when the
 *   family's unique key is already taken, `insert` answers none and the
 *   stored edge stands. **Removals list the node's edges** (the store's
 *   joins apply, so an edge whose account end has no row is never found nor
 *   deleted — it is unreadable through `./Edges` too) and hard-delete each
 *   found one, in bounded pages.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Array from "effect/Array";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { mentionEdgesHook } from "@thomasfosterau/pulpit/Notifications";
 * import type { BeforeWriteEvent } from "@thomasfosterau/pulpit/Hooks";
 * import {
 *   jsonDocumentReferencesExtractor,
 *   makeInMemoryDocumentStore,
 *   makeInMemoryEdgeStore,
 *   makeInMemoryNodes,
 * } from "@thomasfosterau/pulpit/testing";
 *
 * const mention = (id: string) => ({ type: "mention", attrs: { id } });
 * const documents = makeInMemoryDocumentStore();
 * const nodes = makeInMemoryNodes([]);
 * nodes.put({ id: "p-1", version: 0n, action: "create" });
 * const accounts = makeInMemoryNodes([]);
 * accounts.put({ id: "u-1", version: 0n, action: "create" });
 * accounts.put({ id: "u-2", version: 0n, action: "create" });
 * const edges = makeInMemoryEdgeStore({
 *   ends: {
 *     node: { column: "nodeId", type: "posts", access: { kind: "reference" }, nodes },
 *     account: { column: "accountId", type: "accounts", access: { kind: "reference" }, nodes: accounts },
 *   },
 *   uniqueKey: ["nodeId", "accountId"],
 * });
 * const hook = mentionEdgesHook({
 *   fields: ["body"],
 *   documents,
 *   extract: jsonDocumentReferencesExtractor,
 *   edges,
 *   nodeColumn: "nodeId",
 *   accountColumn: "accountId",
 * });
 *
 * const program = Effect.gen(function* () {
 *   const first = yield* documents.put({ content: [mention("u-1")] });
 *   const second = yield* documents.put({ content: [mention("u-2")] });
 *   const write: BeforeWriteEvent = {
 *     action: "update",
 *     type: "posts",
 *     id: "p-1",
 *     prior: Option.some({
 *       version: 0n,
 *       action: "create",
 *       timestamp: new Date(0),
 *       changeNote: Option.none(),
 *       minor: false,
 *       state: { body: first.hash },
 *     }),
 *     patch: { body: second.hash },
 *     actorId: Option.some("u-author"),
 *     viewer: Option.some({ id: "u-author", role: "user" }),
 *   };
 *   yield* hook.run(write);
 * });
 * await Effect.runPromise(program);
 * // "u-1" is no longer mentioned (its edge is gone); "u-2" is new.
 * deepStrictEqual(
 *   Array.map(edges.rows(), (row) => [row.nodeId, row.accountId]),
 *   [["p-1", "u-2"]],
 * );
 * ```
 *
 * @since 0.7.0
 */
export const mentionEdgesHook = <Document, E, R>(
  declaration: MentionEdgesDeclaration<Document, E, R>,
): BeforeWriteHook<E, R> => {
  const { fields, documents, extract, edges, nodeColumn, accountColumn } = declaration;
  const accountsOf = mentionsOf(extract);

  /** Every stored edge the `where` admits, in pages of `MAX_PAGE_LIMIT` (the total is read once, from the first page's window). */
  const listAll = (where: ListFilter): Effect.Effect<ReadonlyArray<EdgeRow>, E, R> => {
    const go = (
      offset: number,
      acc: ReadonlyArray<EdgeRow>,
    ): Effect.Effect<ReadonlyArray<EdgeRow>, E, R> =>
      Effect.flatMap(edges.list({ where, limit: MAX_PAGE_LIMIT, offset }), (page) => {
        const rows = Array.appendAll(acc, page.rows);
        return Array.isReadonlyArrayNonEmpty(page.rows) && rows.length < (page.total ?? rows.length)
          ? go(offset + page.rows.length, rows)
          : Effect.succeed(rows);
      });
    return go(0, []);
  };

  return {
    name: "mentions.edges",
    run: (event) =>
      Effect.gen(function* () {
        const before = Array.dedupe(
          Array.flatMap(priorStates(event), (state) => hashesIn(fields, state)),
        );
        const after = Array.dedupe(
          Array.flatMap(afterStates(event), (state) => hashesIn(fields, state)),
        );
        const changed = Array.filter(after, (hash) => !Array.contains(before, hash));
        const dropped = Array.filter(before, (hash) => !Array.contains(after, hash));
        // A write whose resulting documents are all the head's reads nothing.
        if (!Array.isReadonlyArrayNonEmpty(changed) && !Array.isReadonlyArrayNonEmpty(dropped)) {
          return event.patch;
        }
        const found = yield* documents.getMany(Array.dedupe(Array.appendAll(before, after)));
        const mentionedIn = (hashes: ReadonlyArray<DocumentHash>) =>
          Array.flatMap(hashes, (hash) =>
            Option.match(HashMap.get(found, hash), { onNone: () => [], onSome: accountsOf }),
          );
        const known = HashSet.fromIterable(mentionedIn(before));
        const resulting = mentionedIn(after);
        const toAdd = Array.filter(Array.dedupe(resulting), (id) => !HashSet.has(known, id));
        const toRemove = Array.filter(
          Array.dedupe(mentionedIn(before)),
          (id) => !Array.contains(resulting, id),
        );
        // New mentions: one edge each, idempotent on the family's unique key.
        yield* Effect.forEach(
          toAdd,
          (accountId) => edges.insert({ [nodeColumn]: event.id, [accountColumn]: accountId }),
          { concurrency: 1, discard: true },
        );
        // Removed mentions: hard-delete the node's edges to them (EDGE-002).
        if (Array.isReadonlyArrayNonEmpty(toRemove)) {
          const stored = yield* listAll(
            and(eq(nodeColumn, event.id), anyOf(accountColumn, toRemove)),
          );
          yield* Effect.forEach(stored, (row) => edges.delete(row.id), {
            concurrency: 1,
            discard: true,
          });
        }

        return event.patch;
      }),
    locales: (event) => Effect.succeed(event.locales ?? {}),
  };
};

// ── Fan-out and the inbox ─────────────────────────────────────────────

/**
 * A notifications family's declaration.
 *
 * @since 0.2.0
 */
export interface NotificationsDefinition<Kind extends string, E, R> {
  readonly outbox: OutboxStore<Kind, E, R>;
  readonly inbox: InboxStore<Kind, E, R>;
  readonly preferences: PreferenceStore<E, R>;
  readonly delivery: DeliverySeam<Kind, E, R>;
  /** Each node subject's gate, by leaf type; a type absent here is never delivered. */
  readonly subjects: { readonly [type: string]: SubjectGate<E, R> };
  /** Mute and block; none suppresses nothing. */
  readonly suppression: Option.Option<SocialSuppression<E, R>>;
  /** The preferences of an account that never set any. */
  readonly defaults: NotificationPreferences;
  /** The request's viewer (the inbox reads are the viewer's own). */
  readonly viewer: Effect.Effect<Viewer, never, R>;
}

/**
 * What one {@link NotificationOps.sweep} did: how many events it read, how
 * many it wrote to an inbox, and how many deliveries it made.
 *
 * @since 0.2.0
 */
export interface SweepSummary {
  readonly processed: number;
  readonly delivered: number;
  readonly suppressed: number;
}

/**
 * The operations {@link defineNotifications} produces.
 *
 * @since 0.2.0
 */
export interface NotificationOps<Kind extends string, E, R> {
  /**
   * Fan out at most `limit` (clamped to `[1, MAX_PAGE_LIMIT]`) pending
   * events, oldest first, then mark them processed. Idempotent: a re-run
   * finds nothing left.
   */
  readonly sweep: (limit: number) => Effect.Effect<SweepSummary, E, R>;
  /** The viewer's inbox, newest first (`limit` clamped). `Unauthorized` when anonymous. */
  readonly inbox: (request: {
    readonly unreadOnly: boolean;
    readonly limit: number;
    readonly offset: number;
  }) => Effect.Effect<Page<InboxEntry<Kind>>, Unauthorized | E, R>;
  /** Mark the viewer's own entries read; how many changed. Another account's ids change nothing. */
  readonly markRead: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<number, Unauthorized | Forbidden | E, R>;
  readonly unreadCount: Effect.Effect<number, Unauthorized | E, R>;
  /** The viewer's preferences (the declared defaults until set). */
  readonly preferences: Effect.Effect<NotificationPreferences, Unauthorized | E, R>;
  readonly setPreferences: (
    preferences: NotificationPreferences,
  ) => Effect.Effect<void, Unauthorized | Forbidden | E, R>;
}

/**
 * Bind a notifications family. See the module doc for the fan-out rules.
 *
 * @since 0.2.0
 */
export const defineNotifications = <Kind extends string, E, R>(
  definition: NotificationsDefinition<Kind, E, R>,
): NotificationOps<Kind, E, R> => {
  const { outbox, inbox, preferences, delivery, subjects, suppression, defaults } = definition;

  const preferencesOf = (accountId: string) =>
    Effect.map(
      preferences.get(accountId),
      Option.getOrElse(() => defaults),
    );

  const subjectReadable = (event: NotificationEvent<Kind>): Effect.Effect<boolean, E, R> =>
    event.subject._tag === "Account"
      ? Effect.succeed(true)
      : Option.match(Option.fromUndefinedOr(subjects[event.subject.type]), {
          onNone: () => Effect.succeed(false),
          onSome: (gate) => gate.canRead(event.recipientId, event.subject.id),
        });

  const actorSuppressed = (event: NotificationEvent<Kind>): Effect.Effect<boolean, E, R> =>
    Option.match(Option.all([suppression, event.actorId]), {
      onNone: () => Effect.succeed(false),
      onSome: ([social, actorId]) => social.suppressed(event.recipientId, actorId),
    });

  /** Whether the event reaches its recipient; cheapest checks first. */
  const allowed = (event: NotificationEvent<Kind>, prefs: NotificationPreferences) =>
    Array.contains(prefs.mutedKinds, event.kind)
      ? Effect.succeed(false)
      : Effect.flatMap(actorSuppressed(event), (muted) =>
          muted ? Effect.succeed(false) : subjectReadable(event),
        );

  /** One event's fan-out: how many deliveries it made, or none when it was suppressed. */
  const fanOut = (event: NotificationEvent<Kind>) =>
    Effect.flatMap(preferencesOf(event.recipientId), (prefs) =>
      Effect.flatMap(allowed(event, prefs), (reaches) =>
        reaches
          ? Effect.as(
              Effect.andThen(
                inbox.add(event),
                Effect.forEach(prefs.channels, (channel) => delivery.deliver(channel, event), {
                  concurrency: 1,
                  discard: true,
                }),
              ),
              Option.some(prefs.channels.length),
            )
          : Effect.succeed(Option.none<number>()),
      ),
    );

  const sweep = Effect.fn("notifications.sweep")(function* (limit: number) {
    const events = yield* outbox.pending(pageWindow({ limit, offset: 0 }).limit);
    const outcomes = yield* Effect.forEach(events, fanOut, { concurrency: 1 });
    yield* outbox.markProcessed(Array.map(events, (event) => event.id));

    const reached = Array.getSomes(outcomes);
    return {
      processed: events.length,
      delivered: Array.reduce(reached, 0, (total, count) => total + count),
      suppressed: outcomes.length - reached.length,
    };
  });

  const me = signedIn(knownViewerOf(definition.viewer));
  const writer = writing(knownViewerOf(definition.viewer));

  return {
    sweep,
    inbox: (request) =>
      Effect.flatMap(me, (account) =>
        inbox.list({
          recipientId: account.id,
          unreadOnly: request.unreadOnly,
          ...pageWindow(request),
        }),
      ),
    markRead: (ids) =>
      Effect.flatMap(writer, (account) =>
        Effect.flatMap(nowDate, (at) => inbox.markRead(account.id, ids, at)),
      ),
    unreadCount: Effect.flatMap(me, (account) => inbox.unreadCount(account.id)),
    preferences: Effect.flatMap(me, (account) => preferencesOf(account.id)),
    setPreferences: (prefs) =>
      Effect.flatMap(writer, (account) => preferences.set(account.id, prefs)),
  };
};
