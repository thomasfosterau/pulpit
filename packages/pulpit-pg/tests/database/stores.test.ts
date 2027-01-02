/**
 * The one layer over the whole fixture database: the same cases run over the
 * stores built by hand and over the ready-made ones through the layer. Every
 * service is used, which finds one the layer promises and doesn't provide,
 * and a list reads each of the sets the kernel names.
 */

import { beforeEach, it } from "@effect/vitest";
import type { AreaRoleStore } from "@thomasfosterau/pulpit/AreaRoles";
import type { MembershipStore } from "@thomasfosterau/pulpit/Audience";
import { ContentHash } from "@thomasfosterau/pulpit/Blobs";
import type { DocumentStore } from "@thomasfosterau/pulpit/Documents";
import { always, isIn, type ListFilter } from "@thomasfosterau/pulpit/Filter";
import {
  nodeSubject,
  type InboxStore,
  type OutboxStore,
} from "@thomasfosterau/pulpit/Notifications";
import { PathTaken } from "@thomasfosterau/pulpit/Paths";
import type { SocialStore } from "@thomasfosterau/pulpit/Social";
import * as Stores from "@thomasfosterau/pulpit/Stores";
import type { LeafRow, LeafStore } from "@thomasfosterau/pulpit/Subtype";
import type { TagStore } from "@thomasfosterau/pulpit/Tags";
import { StaleVersion, type VersionChain } from "@thomasfosterau/pulpit/VersionChain";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import { makeAreaRoleStore } from "../../src/AreaRoles.ts";
import { makeWriteCountStore } from "../../src/Budgets.ts";
import { makeCollectionStore } from "../../src/Collections.ts";
import { makeDocumentStore } from "../../src/Documents.ts";
import { makeEdgeStore } from "../../src/Edges.ts";
import { makeEmbeddingStore } from "../../src/Embeddings.ts";
import { makeAccountErasureStore, makePurgeStore } from "../../src/Erasure.ts";
import { makeExternalIdStore } from "../../src/ExternalIds.ts";
import { makeImageEmbeddingStore } from "../../src/ImageEmbeddings.ts";
import { makeGroupOwners, makeMembershipStore } from "../../src/Memberships.ts";
import { makeInboxStore, makeOutboxStore, makePreferenceStore } from "../../src/Notifications.ts";
import { makePathStore } from "../../src/Paths.ts";
import { makeProposalStore } from "../../src/Proposals.ts";
import { makeReactionStore } from "../../src/Reactions.ts";
import { makeReportStore } from "../../src/Reports.ts";
import { makeShareLinkStore } from "../../src/ShareLinks.ts";
import { makeSocialStore } from "../../src/Social.ts";
import { makeStores } from "../../src/Stores.ts";
import { makeTagStore } from "../../src/Tags.ts";
import { makeWorkingCopyStore } from "../../src/WorkingCopy.ts";
import { testDatabase, truncate, withDb } from "../fixtures/database.ts";
import * as Photos from "../fixtures/photos.ts";
import {
  accounts,
  areaRoles,
  budgetWrites,
  collection,
  Db,
  documents,
  embeddings,
  externalIds,
  groups,
  inbox,
  memberships,
  outbox,
  owners,
  paths,
  preferences,
  proposals,
  reactions,
  relations,
  relationships,
  reports,
  shareLinks,
  tables,
  tagTables,
  tree,
  views,
  workingCopies,
} from "../fixtures/tree.ts";

const { direct, exec, transact } = testDatabase();

const Body = Schema.Struct({ text: Schema.String });
type Body = typeof Body.Type;
const Bodies = Stores.documents<Body>()("bodies");

const notes = tables.levels.notes.version;
const photos = Photos.tables.levels.photos.version;
const edgeFamily = {
  table: relations,
  ends: {
    subject: { column: "subjectId", view: views.leaves.posts },
    object: { column: "objectId", view: views.leaves.posts },
  },
  uniqueKey: ["subjectId", "objectId", "role"],
};
const groupOwners = { table: groups, id: groups.id, owner: groups.ownerId };
const writeCounts = {
  table: budgetWrites,
  accountId: budgetWrites.accountId,
  createdAt: budgetWrites.createdAt,
};
const queue = { tables: embeddings, documents };
const images = {
  table: Photos.imageEmbeddings,
  images: [
    { table: photos, contentHash: photos.contentHash, bytesPending: photos.bytesPending },
  ] as const,
};
const references = {
  documents: {
    tables: [documents],
    references: [{ table: notes, id: notes.id, column: notes.body }],
  },
} as const;

const postgres = makeStores({
  tree,
  tables,
  views,
  owners,
  client: Db,
  published: "live",
  site: {
    proposals,
    reports,
    reactions,
    tags: tagTables,
    shareLinks,
    workingCopies,
    social: relationships,
    memberships,
    areaRoles,
    preferences,
    externalIds,
    groupOwners,
    writeCounts,
    embeddings: queue,
    imageEmbeddings: images,
    purge: references,
  },
  paths: { site: paths },
  edges: { relations: edgeFamily },
  collections: { entries: collection },
  documents: { service: Bodies, table: documents, document: Body },
  notifications: { outbox, inbox, kinds: ["comment.replied"] },
});
type Services = Layer.Success<typeof postgres.layer>;

type Plain =
  | "AccountErasure"
  | "Collection"
  | "EdgeValidity"
  | "Edges"
  | "Embeddings"
  | "ExternalIds"
  | "GroupOwners"
  | "ImageEmbeddings"
  | "LiveView"
  | "Paths"
  | "Preferences"
  | "Proposals"
  | "Publication"
  | "Purge"
  | "Reactions"
  | "Reports"
  | "ShareLinks"
  | "WorkingCopies"
  | "WriteCounts";

/** A store behind every service the layer provides. */
interface Backend<E, R> extends Pick<Stores.Seams<E, R>, Plain> {
  readonly links: VersionChain<E, R>;
  readonly linkRows: LeafStore<LeafRow, E, R>;
  readonly posts: VersionChain<E, R>;
  readonly postRows: LeafStore<LeafRow, E, R>;
  readonly Social: SocialStore<E, R>;
  readonly Memberships: MembershipStore<E, R>;
  readonly AreaRoles: AreaRoleStore<E, R>;
  readonly Tags: TagStore<E, R>;
  readonly Bodies: DocumentStore<Body, E, R>;
  readonly Outbox: OutboxStore<"comment.replied", E, R>;
  readonly Inbox: InboxStore<"comment.replied", E, R>;
}

const client = Db;
const { identity } = tables.root;
const byHand = {
  links: postgres.chains.links,
  linkRows: postgres.leaves.links,
  posts: postgres.chains.posts,
  postRows: postgres.leaves.posts,
  LiveView: postgres.publications.posts.live,
  Publication: postgres.publications.posts.facts,
  Social: makeSocialStore({ table: relationships, client }),
  Memberships: makeMembershipStore({ table: memberships, client }),
  AreaRoles: makeAreaRoleStore({ table: areaRoles, client }),
  Tags: makeTagStore({ tables: tagTables, client }),
  Edges: makeEdgeStore({ ...edgeFamily, identity, owners, client }),
  EdgeValidity: makeEdgeStore({ ...edgeFamily, identity, owners, client }),
  Collection: makeCollectionStore({ table: collection, client }),
  Paths: makePathStore({ table: paths, client }),
  Bodies: makeDocumentStore({ table: documents, document: Body, client }),
  Proposals: makeProposalStore({ table: proposals, root: tables.root, owners, client }),
  Reports: makeReportStore({ table: reports, identity, client }),
  Reactions: makeReactionStore({ table: reactions, client }),
  ShareLinks: makeShareLinkStore({ table: shareLinks, client }),
  WorkingCopies: makeWorkingCopyStore({ table: workingCopies, client }),
  Preferences: makePreferenceStore({ table: preferences, client }),
  ExternalIds: makeExternalIdStore({ table: externalIds, client }),
  GroupOwners: makeGroupOwners({ ...groupOwners, client }),
  WriteCounts: makeWriteCountStore({ ...writeCounts, client }),
  Embeddings: makeEmbeddingStore({ ...queue, client }),
  ImageEmbeddings: makeImageEmbeddingStore({ ...images, client }),
  Purge: makePurgeStore({ ...references, client }),
  AccountErasure: makeAccountErasureStore({ root: tables.root, owners, client }),
  Outbox: makeOutboxStore<Db, "comment.replied">({ table: outbox, client }),
  Inbox: makeInboxStore<Db, "comment.replied">({ outbox, table: inbox, client }),
};
const readyMade = {
  links: Stores.chain("links").store,
  linkRows: Stores.leaves("links", ["title", "href", "ownerId"]).store,
  posts: Stores.chain("posts").store,
  postRows: Stores.leaves("posts", ["title", "draft", "groupId", "ownerId"]).store,
  LiveView: Stores.liveView("posts").store,
  Publication: Stores.publication("posts").store,
  Social: Stores.Social.store,
  Memberships: Stores.Memberships.store,
  AreaRoles: Stores.AreaRoles.store,
  Tags: Stores.Tags.store,
  Edges: Stores.edges("relations").store,
  EdgeValidity: Stores.edgeValidity("relations").store,
  Collection: Stores.collection("entries").store,
  Paths: Stores.paths("site").store,
  Bodies: Bodies.store,
  Proposals: Stores.Proposals.store,
  Reports: Stores.Reports.store,
  Reactions: Stores.Reactions.store,
  ShareLinks: Stores.ShareLinks.store,
  WorkingCopies: Stores.WorkingCopies.store,
  Preferences: Stores.Preferences.store,
  ExternalIds: Stores.ExternalIds.store,
  GroupOwners: Stores.GroupOwners.store,
  WriteCounts: Stores.WriteCounts.store,
  Embeddings: Stores.Embeddings.store,
  ImageEmbeddings: Stores.ImageEmbeddings.store,
  Purge: Stores.Purge.store,
  AccountErasure: Stores.AccountErasure.store,
  Outbox: Stores.outbox<"comment.replied">().store,
  Inbox: Stores.inbox<"comment.replied">().store,
};

const AT = DateTime.toDate(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"));
const id = (count: number) => `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`;
const hash = ContentHash.make("a".repeat(64));
const model = { model: "test", provider: "test", dimensions: 2 };
const none = Option.none();
const ana = Option.some("ana");
const page = { limit: 10, offset: 0 };
const area = { type: "group", id: "g-2" };

const suite = <E, R>(
  stores: Backend<E, R>,
  run: <A, X>(effect: Effect.Effect<A, X, R>) => Effect.Effect<A>,
) => {
  const idsIn = (where: ListFilter) =>
    Effect.map(
      stores.linkRows.list({ ...page, where, orderBy: [{ column: "id", direction: "asc" }] }),
      ({ rows }) => Array.map(rows, (row) => row.id),
    );
  const create = (count: number, title: string) =>
    stores.links.create({ id: Option.some(id(count)), state: { title }, actorId: ana });
  const post = (count: number, groupId: string) =>
    stores.posts.create({
      id: Option.some(id(count)),
      state: { title: `Post ${count}`, groupId },
      actorId: ana,
    });

  it.live("a list reads the follows, mutes, tags, edges, memberships and area roles", () =>
    run(
      Effect.gen(function* () {
        yield* Effect.forEach([1, 2, 3], (count) => create(count, "A link"), { concurrency: 1 });
        yield* stores.linkRows.stampOwner(id(1), "ben");
        yield* stores.linkRows.stampOwner(id(2), "cy");
        yield* stores.Social.add({ kind: "follow", from: "ana", to: "ben", at: AT });
        yield* stores.Social.add({ kind: "mute", from: "ana", to: "cy", at: AT });
        const [ferns] = yield* stores.Tags.ensure([{ key: "ferns", name: "Ferns" }]);
        yield* stores.Tags.replace(id(3), ferns === undefined ? [] : [ferns.id]);

        expect(yield* idsIn(isIn("ownerId", stores.Social.followingOf("ana")))).toEqual([id(1)]);
        expect(yield* idsIn(isIn("ownerId", stores.Social.silencedBy("ana")))).toEqual([id(2)]);
        expect(yield* idsIn(stores.Tags.tagged(ferns?.id ?? ""))).toEqual([id(3)]);

        yield* post(4, "g-1");
        yield* post(5, "g-2");
        yield* stores.Edges.insert({
          subjectId: id(4),
          objectId: id(5),
          role: null,
          validFrom: null,
          validTo: null,
        });
        const objects = yield* stores.Edges.members({
          column: "objectId",
          otherColumn: "subjectId",
          ids: [id(4)],
          where: always,
        });
        yield* stores.Memberships.add({
          groupId: "g-1",
          accountId: "ana",
          role: "member",
          at: AT,
        });
        yield* stores.Memberships.invite({
          groupId: "g-2",
          accountId: "ana",
          invitedBy: "ben",
          role: "member",
          at: AT,
        });
        yield* stores.AreaRoles.assign({ area, accountId: "ana", role: "moderator", at: AT }, none);
        const postsIn = (where: ListFilter) =>
          Effect.map(stores.postRows.list({ ...page, where, orderBy: [] }), ({ rows }) =>
            Array.map(rows, (row) => row.id),
          );

        expect(yield* postsIn(isIn("id", objects))).toEqual([id(5)]);
        expect(yield* postsIn(isIn("groupId", stores.Memberships.groupsOf("ana")))).toEqual([
          id(4),
        ]);
        const moderated = stores.AreaRoles.areasOf("ana", "group", ["moderator"]);
        expect(yield* postsIn(isIn("groupId", moderated))).toEqual([id(5)]);
      }),
    ),
  );

  it.live("a published leaf is read gated", () =>
    run(
      Effect.gen(function* () {
        yield* post(4, "g-1");
        const draft = yield* stores.postRows.get(id(4));
        yield* stores.Publication.record({
          id: id(4),
          version: Option.some(0n),
          at: AT,
          actorId: ana,
          recordedAt: AT,
        });
        const shown = yield* stores.postRows.get(id(4));

        expect(Option.map(draft, (row) => row["draft"])).toEqual(Option.some(true));
        expect(Option.map(shown, (row) => row["draft"])).toEqual(Option.some(false));
        expect(Option.isSome(yield* stores.LiveView.get(id(4)))).toBe(true);
      }),
    ),
  );

  it.live("a seam's own refusals arrive as they are", () =>
    run(
      Effect.gen(function* () {
        yield* Effect.forEach([1, 2], (count) => create(count, "A link"), { concurrency: 1 });
        yield* stores.Paths.claim(id(1), "/ferns");
        const taken = yield* Effect.flip(stores.Paths.claim(id(2), "/ferns"));
        const stale = yield* Effect.flip(
          stores.links.update({
            id: id(1),
            patch: { title: "Later" },
            actorId: ana,
            expectedVersion: 9n,
          }),
        );

        expect(taken).toBeInstanceOf(PathTaken);
        expect(stale).toBeInstanceOf(StaleVersion);
        expect(yield* stores.Paths.canonicalOf(id(1))).toEqual(Option.some("/ferns"));
      }),
    ),
  );

  it.live("every other store keeps what it is given", () =>
    run(
      Effect.gen(function* () {
        yield* Effect.forEach([1, 2], (count) => create(count, "A link"), { concurrency: 1 });
        yield* stores.linkRows.stampOwner(id(1), "ana");

        yield* stores.Collection.replace(id(1), [{ memberId: id(2), position: 1, data: none }]);
        expect(yield* stores.Collection.entries(id(1), 10)).toHaveLength(1);

        const { hash: body } = yield* stores.Bodies.put({ text: "Hello" });
        expect(yield* stores.Bodies.get(body)).toEqual(Option.some({ text: "Hello" }));
        yield* stores.Embeddings.enqueue(body);
        expect(yield* stores.Embeddings.pending(10, model)).toEqual([body]);
        yield* stores.Embeddings.discard([body]);
        expect(yield* stores.Purge.deleteUnreferencedDocuments([body])).toEqual([body]);

        yield* stores.Reactions.upsert({
          nodeId: id(1),
          accountId: "ana",
          kind: "like",
          reactedAt: AT,
        });
        expect(HashMap.get(yield* stores.Reactions.tally([id(1)]), id(1))).toEqual(
          Option.some({ like: 1 }),
        );

        const report = yield* stores.Reports.mintId;
        yield* stores.Reports.insert({
          id: report,
          targetId: id(1),
          targetType: "links",
          reporterId: "ana",
          reason: "spam",
          details: none,
          status: "open",
          filedAt: AT,
          resolvedAt: none,
          resolvedBy: none,
          resolutionNote: none,
        });
        expect(Option.isSome(yield* stores.Reports.get(report))).toBe(true);

        const proposal = yield* stores.Proposals.mintId;
        yield* stores.Proposals.insert({
          id: proposal,
          targetId: id(1),
          targetType: "links",
          authorId: "ana",
          patch: { title: "Better" },
          locales: none,
          rationale: none,
          baseVersion: 0n,
          status: "pending",
          submittedAt: AT,
          decidedAt: none,
          decidedBy: none,
          decisionNote: none,
          appliedVersion: none,
        });
        expect(Option.isSome(yield* stores.Proposals.get(proposal))).toBe(true);

        const link = {
          id: id(8),
          targetType: "links",
          targetId: id(1),
          sharerId: "ana",
          shows: "content",
          createdAt: AT,
          expiresAt: none,
        } as const;
        yield* stores.ShareLinks.insert(link, hash);
        expect(yield* stores.ShareLinks.byToken(hash)).toEqual(Option.some(link));

        const copy = { patch: { title: "Draft" }, baseVersion: 0n, savedAt: AT };
        yield* stores.WorkingCopies.put({ id: id(1), userId: "ana" }, copy);
        expect(yield* stores.WorkingCopies.get({ id: id(1), userId: "ana" })).toEqual(
          Option.some(copy),
        );

        const wanted = { channels: ["email"], mutedKinds: [] };
        yield* stores.Preferences.set("ana", wanted);
        expect(yield* stores.Preferences.get("ana")).toEqual(Option.some(wanted));

        expect(yield* stores.ExternalIds.link("isbn", "1", id(1))).toBe("linked");
        expect(yield* stores.GroupOwners.ownerOf("g-1")).toEqual(Option.some("ben"));
        expect(
          yield* stores.WriteCounts.countSince({
            type: "links",
            action: "create",
            accountId: "ana",
            since: AT,
          }),
        ).toBe(0);
        expect(yield* stores.ImageEmbeddings.pending(10, model)).toEqual([]);
        expect(
          yield* stores.AccountErasure.ownedNodes({ accountId: "ana", type: "links", limit: 10 }),
        ).toEqual([id(1)]);
        expect(yield* stores.EdgeValidity.closeValidity(id(9), "validTo", AT)).toBe(false);

        const subject = nodeSubject("links", id(1));
        yield* stores.Outbox.enqueue(
          [{ kind: "comment.replied", recipientId: "ana", actorId: none, subject }],
          AT,
        );
        yield* Effect.forEach(yield* stores.Outbox.pending(10), stores.Inbox.add, {
          concurrency: 1,
        });
        expect(yield* stores.Inbox.unreadCount("ana")).toBe(1);
      }),
    ),
  );
};

beforeEach(() =>
  Effect.gen(function* () {
    yield* transact(truncate);
    yield* transact(
      withDb((db) => db.insert(accounts).values([{ id: "ana" }, { id: "ben" }, { id: "cy" }])),
    );
    yield* transact(
      withDb((db) =>
        db.insert(groups).values([
          { id: "g-1", ownerId: "ben" },
          { id: "g-2", ownerId: "ben" },
        ]),
      ),
    );
  }),
);

describe("the stores by hand", () => {
  suite(byHand, exec);
});
describe("the stores through the layer", () => {
  suite<Stores.StoreFailure, Services>(readyMade, (effect) =>
    exec(Effect.provide(effect, postgres.layer)),
  );
});

describe("the layer and the caller's transaction", () => {
  const { store } = Stores.AreaRoles;
  const assign = (accountId: string) =>
    store.assign({ area, accountId, role: "moderator", at: AT }, Option.none());

  it.live("a write in a transaction that fails is rolled back with it", () =>
    Effect.gen(function* () {
      yield* withDb((db) => db.transaction(assign("ana")));
      const failed = yield* Effect.exit(
        withDb((db) => db.transaction(Effect.andThen(assign("ben"), Effect.fail("refused")))),
      );

      expect(failed._tag).toBe("Failure");
      expect(yield* store.roleOf(area, "ana")).toEqual(Option.some("moderator"));
      expect(yield* store.roleOf(area, "ben")).toEqual(Option.none());
    }).pipe(Effect.provide(postgres.layer), direct),
  );

  it.live("the database's own error is the cause of a StoreFailure", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(assign("nobody"));

      expect(failure).toMatchObject({
        _tag: "StoreFailure",
        store: "AreaRoles",
        operation: "assign",
      });
      expect(failure.cause).toBeDefined();
    }).pipe(Effect.provide(postgres.layer), direct),
  );
});
