/**
 * Account erasure against the in-memory seams.
 *
 * - The owner's dispositions: an owned leaf's nodes are purged, a
 *   reference leaf's contributions reassigned to the tombstone account,
 *   and comments anonymised, so a reply under an erased member's comment
 *   keeps its thread.
 * - The chain stays append-only: every earlier version row is unchanged,
 *   and each node the account wrote gets exactly one redacting version
 *   (the head's state, attributed per the disposition, no `proposedBy`,
 *   declared account columns redacted). Nothing current stays attributed
 *   to the account: no owner record, no head version, no proposal, report,
 *   reaction, relationship or working copy.
 * - Proposals: pending, rejected and withdrawn ones go; an accepted one
 *   stays under the tombstone account.
 * - A re-run changes nothing and appends nothing; a run cut short at a
 *   batch boundary resumes to the same end state. A tombstoned node gets no
 *   redacting version until it is restored and erasure runs again.
 * - Memberships: more membership rows and invitations than a
 *   batch go in bounded batches, and an interrupted run resumes to one
 *   uninterrupted run's end state.
 * - Owned groups (owner decision 2026-11-12): every group the
 *   account owns is reassigned to the tombstone account in bounded
 *   batches, before its memberships go, so the other members still read
 *   the group's rows; `disposeGroups` overrides the reassignment.
 * - The gate: anonymous, a refused actor and the tombstone account itself
 *   are refused before anything is read.
 * - The cache: an anonymised comment is evicted at its redacting version.
 *
 * @module tests/erasure
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import {
  type AccountErasureDefinition,
  defineAccountErasure,
  ErasurePresets,
} from "../src/Erasure.ts";
import { audienceSeam } from "../src/Audience.ts";
import type { ProposalRow } from "../src/Proposals.ts";
import type { ReportRow } from "../src/Moderation.ts";
import type { Viewer } from "../src/Viewer.ts";
import { defineVersionChain, type VersionRow } from "../src/VersionChain.ts";
import { NOW as AT } from "./fixtures.ts";
import {
  makeInMemoryAccountErasureStore,
  makeInMemoryDocumentStore,
  makeInMemoryGroupOwners,
  makeInMemoryLeafStore,
  makeInMemoryAreaRoleStore,
  makeInMemoryMembershipStore,
  makeInMemoryProposalStore,
  makeInMemoryPurgeStore,
  makeInMemoryReactionStore,
  makeInMemoryReportStore,
  makeInMemoryResourceCache,
  makeInMemorySocialStore,
  makeInMemoryVersionChain,
  makeInMemoryShareLinkStore,
  makeInMemoryWorkingCopyStore,
} from "../src/testing.ts";

const GONE = "u-gone";
const OTHER = "u-other";
const TOMBSTONE = "u-deleted";
const ADMIN: Viewer = Option.some({ id: "u-admin", role: "admin" });

/** One application: posts (owned, purged), comments (owned, anonymised), taxa (reference, reassigned). */
const makeWorld = () => {
  const postChain = makeInMemoryVersionChain("posts");
  const posts = makeInMemoryLeafStore(postChain, { columns: ["body"] });
  const commentChain = makeInMemoryVersionChain("comments");
  const comments = makeInMemoryLeafStore(commentChain, { columns: ["body", "parentId"] });
  const taxonChain = makeInMemoryVersionChain("taxa");
  const taxa = makeInMemoryLeafStore(taxonChain, { columns: ["name", "creditedTo"] });
  const documents = makeInMemoryDocumentStore();
  const proposals = makeInMemoryProposalStore({ chain: postChain, leaves: posts });
  const reports = makeInMemoryReportStore();
  const reactions = makeInMemoryReactionStore();
  const social = makeInMemorySocialStore();
  const workingCopies = makeInMemoryWorkingCopyStore();
  const shareLinks = makeInMemoryShareLinkStore();
  const memberships = makeInMemoryMembershipStore();
  const areaRoles = makeInMemoryAreaRoleStore();
  const groups = makeInMemoryGroupOwners();
  const commentCache = makeInMemoryResourceCache<unknown>(() => true);
  const chains = [postChain, commentChain, taxonChain];
  const ops = {
    posts: defineVersionChain("posts", postChain),
    comments: defineVersionChain("comments", commentChain),
    taxa: defineVersionChain("taxa", taxonChain),
  };
  return {
    postChain,
    posts,
    commentChain,
    comments,
    taxonChain,
    taxa,
    documents,
    proposals,
    reports,
    reactions,
    social,
    workingCopies,
    shareLinks,
    memberships,
    areaRoles,
    groups,
    commentCache,
    chains,
    ops,
    erasure: (
      options: {
        readonly viewer?: Viewer;
        readonly batchSize?: number;
        readonly disposeGroups?: (query: {
          readonly accountId: string;
          readonly replacement: string;
          readonly limit: number;
        }) => Effect.Effect<number>;
      } = {},
    ) => {
      const definition = {
        viewer: Effect.succeed(options.viewer ?? ADMIN),
        canErase: (actor, accountId) => actor.role === "admin" || actor.id === accountId,
        tombstoneAccountId: TOMBSTONE,
        transact: (effect) => effect,
        store: makeInMemoryAccountErasureStore([
          { type: "posts", chain: postChain, leaves: posts },
          { type: "comments", chain: commentChain, leaves: comments },
          { type: "taxa", chain: taxonChain, leaves: taxa },
        ]),
        purge: makeInMemoryPurgeStore({
          chains,
          documents,
          documentColumns: ["body"],
          dependents: [(id) => Effect.sync(() => posts.dropOwner(id))],
        }),
        families: [
          { type: "posts", disposition: ErasurePresets.ownedLeaf, chain: postChain },
          {
            type: "comments",
            disposition: ErasurePresets.comments,
            chain: commentChain,
            cache: commentCache,
          },
          {
            type: "taxa",
            disposition: ErasurePresets.referenceLeaf,
            chain: taxonChain,
            accountColumns: ["creditedTo"],
          },
        ],
        proposals,
        reports,
        reactions,
        social,
        workingCopies,
        shareLinks,
        memberships,
        areaRoles,
        groups,
        relations: [{ name: "app.notifications", erase: () => Effect.succeed(0) }],
      } satisfies AccountErasureDefinition<never, never, never>;
      // The batch size and the override, only when the test names them: each key is omitted otherwise.
      const sized =
        options.batchSize === undefined
          ? definition
          : { ...definition, batchSize: options.batchSize };
      return defineAccountErasure(
        options.disposeGroups === undefined
          ? sized
          : { ...sized, disposeGroups: options.disposeGroups },
      );
    },
  };
};

type World = ReturnType<typeof makeWorld>;

const proposal = (
  id: string,
  authorId: string,
  status: ProposalRow["status"],
  targetId: string,
): ProposalRow => ({
  id,
  targetId,
  targetType: "posts",
  authorId,
  patch: {},
  locales: Option.none(),
  rationale: Option.none(),
  baseVersion: 0n,
  status,
  submittedAt: AT,
  decidedAt: status === "pending" ? Option.none() : Option.some(AT),
  decidedBy: status === "pending" ? Option.none() : Option.some(OTHER),
  decisionNote: Option.none(),
  appliedVersion: Option.none(),
});

const report = (id: string, reporterId: string, resolvedBy: Option.Option<string>): ReportRow => ({
  id,
  targetId: "n-1",
  targetType: "posts",
  reporterId,
  reason: "spam",
  details: Option.none(),
  status: Option.isSome(resolvedBy) ? "resolved" : "open",
  filedAt: AT,
  resolvedAt: Option.map(resolvedBy, () => AT),
  resolvedBy,
  resolutionNote: Option.none(),
});

/** Seed the world: the account owns, wrote, proposed, reported, reacted and followed. */
const seed = (world: World) =>
  Effect.gen(function* () {
    const { hash } = yield* world.documents.put({ text: "personal" });
    const mine = yield* world.ops.posts.create({
      id: Option.some("n-post-mine"),
      state: { body: hash },
      actorId: Option.some(GONE),
    });
    yield* world.posts.stampOwner(mine.id, GONE);
    const theirs = yield* world.ops.posts.create({
      id: Option.some("n-post-theirs"),
      state: { body: "theirs" },
      actorId: Option.some(OTHER),
    });
    yield* world.posts.stampOwner(theirs.id, OTHER);
    // The account, a moderator once, edited someone else's post.
    yield* world.ops.posts.update({
      id: theirs.id,
      patch: { body: "edited" },
      actorId: Option.some(GONE),
    });
    const comment = yield* world.ops.comments.create({
      id: Option.some("n-comment"),
      state: { body: "first", parentId: null },
      actorId: Option.some(GONE),
    });
    yield* world.comments.stampOwner(comment.id, GONE);
    const reply = yield* world.ops.comments.create({
      id: Option.some("n-reply"),
      state: { body: "reply", parentId: comment.id },
      actorId: Option.some(OTHER),
    });
    yield* world.comments.stampOwner(reply.id, OTHER);
    yield* world.commentCache.set(comment.id, { id: comment.id }, 0n);
    const taxon = yield* world.ops.taxa.create({
      id: Option.some("n-taxon"),
      state: { name: "Rosa", creditedTo: GONE },
      actorId: Option.some(GONE),
    });
    // An accepted proposal of theirs, applied by a curator.
    yield* world.ops.taxa.update({
      id: taxon.id,
      patch: { name: "Rosa canina" },
      actorId: Option.some(OTHER),
      proposedBy: Option.some(GONE),
    });
    yield* world.proposals.insert(proposal("p-pending", GONE, "pending", theirs.id));
    yield* world.proposals.insert(proposal("p-rejected", GONE, "rejected", theirs.id));
    yield* world.proposals.insert(proposal("p-accepted", GONE, "accepted", theirs.id));
    yield* world.proposals.insert(proposal("p-other", OTHER, "pending", theirs.id));
    // A proposal the account decided as a moderator: its row stays, the decider goes.
    yield* world.proposals.insert({
      ...proposal("p-decided", OTHER, "rejected", theirs.id),
      decidedBy: Option.some(GONE),
    });
    yield* world.reports.insert(report("r-filed", GONE, Option.none()));
    yield* world.reports.insert(report("r-resolved", OTHER, Option.some(GONE)));
    yield* world.reactions.upsert({
      nodeId: theirs.id,
      accountId: GONE,
      kind: "like",
      reactedAt: AT,
    });
    yield* world.reactions.upsert({
      nodeId: mine.id,
      accountId: OTHER,
      kind: "like",
      reactedAt: AT,
    });
    yield* world.social.add({ kind: "follow", from: GONE, to: OTHER, at: AT });
    yield* world.social.add({ kind: "follow", from: OTHER, to: GONE, at: AT });
    yield* world.social.add({ kind: "mute", from: OTHER, to: TOMBSTONE, at: AT });
    yield* world.memberships.add({ groupId: "g-1", accountId: GONE, role: "admin", at: AT });
    yield* world.memberships.add({ groupId: "g-1", accountId: OTHER, role: "member", at: AT });
    yield* Effect.forEach(
      [GONE, OTHER],
      (accountId) =>
        world.areaRoles.assign(
          { area: { type: "category", id: "general" }, accountId, role: "moderator", at: AT },
          Option.none(),
        ),
      { concurrency: 1, discard: true },
    );
    // A group the account owns, with its owner's own membership (audience's model).
    yield* world.groups.put("g-own", GONE);
    yield* world.memberships.add({ groupId: "g-own", accountId: GONE, role: "admin", at: AT });
    yield* world.memberships.add({ groupId: "g-own", accountId: OTHER, role: "member", at: AT });
    yield* Effect.forEach(
      [GONE, OTHER],
      (sharerId) =>
        world.shareLinks.insert(
          {
            id: `link-${sharerId}`,
            targetType: "posts",
            targetId: theirs.id,
            sharerId,
            shows: "content",
            createdAt: AT,
            expiresAt: Option.none(),
          },
          "0".repeat(64),
        ),
      { concurrency: 1 },
    );
    yield* world.workingCopies.put(
      { id: theirs.id, userId: GONE },
      { patch: {}, baseVersion: 0n, savedAt: AT },
    );

    return {
      mine: mine.id,
      theirs: theirs.id,
      comment: comment.id,
      reply: reply.id,
      taxon: taxon.id,
    };
  });

/** Each node's head row, in the order the chain first saw it. */
const heads = (world: World): ReadonlyArray<VersionRow> =>
  Array.flatMap(world.chains, (chain) =>
    Array.flatMap(Array.dedupe(Array.map(chain.rows(), (row) => row.id)), (id) =>
      Option.toArray(Array.last(Array.filter(chain.rows(), (row) => row.id === id))),
    ),
  );

/**
 * Every account id the world currently records: owner records, each head
 * version's attribution and declared account column, and every other
 * store. Earlier versions keep their attribution by design, so they are
 * not read here.
 */
const recordedAccounts = (world: World): ReadonlyArray<string> => [
  ...Array.flatMap([world.posts, world.comments, world.taxa], (leaves) =>
    HashMap.toValues(leaves.owners()),
  ),
  ...Array.flatMap(heads(world), (row) => [
    ...Option.toArray(row.actorId),
    ...Option.toArray(row.proposedBy),
    ...Array.filter([row.state["creditedTo"]], Predicate.isString),
  ]),
  ...Array.flatMap(world.proposals.rows(), (row) => [
    row.authorId,
    ...Option.toArray(row.decidedBy),
  ]),
  ...Array.flatMap(world.reports.rows(), (row) => [
    row.reporterId,
    ...Option.toArray(row.resolvedBy),
  ]),
  ...Array.map(world.reactions.rows(), (row) => row.accountId),
  ...Array.map(world.shareLinks.stored(), ({ link }) => link.sharerId),
  ...Array.flatMap(world.social.rows(), (row) => [row.from, row.to]),
  ...Array.map(world.memberships.rows(), (row) => row.accountId),
  ...Array.flatMap(world.memberships.pending(), (row) => [row.accountId, row.invitedBy]),
  ...Array.map(world.areaRoles.rows(), (row) => row.accountId),
  ...HashMap.toValues(world.groups.owners()),
  ...Array.map(Array.fromIterable(HashMap.keys(world.workingCopies.copies())), (key) =>
    key.slice(key.indexOf(":") + 1),
  ),
];

const byGroupId = Order.mapInput(Order.String, ([groupId]: readonly [string, string]) => groupId);

/** The world's state, comparable across runs. */
const snapshot = (world: World) => ({
  // The seed runs on the wall clock, so two worlds differ only in their timestamps.
  rows: Array.map(world.chains, (chain) =>
    Array.map(chain.rows(), (row) => ({ ...row, timestamp: AT })),
  ),
  owners: Array.map([world.posts, world.comments, world.taxa], (leaves) =>
    HashMap.toEntries(leaves.owners()),
  ),
  proposals: world.proposals.rows(),
  reports: world.reports.rows(),
  reactions: world.reactions.rows(),
  shareLinks: world.shareLinks.stored(),
  social: world.social.rows(),
  memberships: world.memberships.rows(),
  areaRoles: world.areaRoles.rows(),
  invitations: world.memberships.pending(),
  groups: Array.sort(HashMap.toEntries(world.groups.owners()), byGroupId),
  copies: HashMap.toEntries(world.workingCopies.copies()),
  documents: HashMap.size(world.documents.stored()),
});
/** More of `GONE`'s membership rows than a batch: 4 memberships, 2 invitations to it, 2 from it. */
const seedMemberships = (world: World) => {
  const { memberships } = world;
  const invite = (groupId: string, accountId: string, invitedBy: string) =>
    memberships.invite({ groupId, accountId, role: "member", invitedBy, at: AT });
  return Effect.all(
    [
      Effect.forEach(
        ["g-1", "g-2", "g-3", "g-4"],
        (groupId) =>
          Effect.andThen(
            memberships.add({ groupId, accountId: GONE, role: "admin", at: AT }),
            memberships.add({ groupId, accountId: OTHER, role: "member", at: AT }),
          ),
        { concurrency: 1 },
      ),
      Effect.forEach(["g-5", "g-6"], (groupId) => invite(groupId, GONE, OTHER), {
        concurrency: 1,
      }),
      Effect.forEach(
        ["u-invited-1", "u-invited-2"],
        (accountId) => invite("g-1", accountId, GONE),
        { concurrency: 1 },
      ),
      // An invitation neither to nor from the account stays.
      invite("g-2", "u-invited-3", OTHER),
    ],
    { concurrency: 1, discard: true },
  );
};

const audience = (world: World) => audienceSeam(world.memberships);

describe("defineAccountErasure", () => {
  it.effect("leaves nothing recorded against the account", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* seed(world);
      expect(recordedAccounts(world)).toContain(GONE);
      const summary = yield* world.erasure().erase(GONE);
      expect(summary.complete).toBe(true);
      expect(recordedAccounts(world)).not.toContain(GONE);
    }),
  );

  it.effect.each([Number.NaN, Number.POSITIVE_INFINITY])(
    "treats a non-finite batch size (%s) as the page cap",
    (batchSize) =>
      Effect.gen(function* () {
        const world = makeWorld();
        yield* seed(world);
        const summary = yield* world.erasure({ batchSize }).erase(GONE);
        expect(summary.complete).toBe(true);
        expect(recordedAccounts(world)).not.toContain(GONE);
      }),
  );

  it.effect(
    "purges the account's owned posts, document included, and anonymises its edit of another's",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        const ids = yield* seed(world);
        const summary = yield* world.erasure().erase(GONE);
        expect(Array.map(summary.purged, (purged) => purged.id)).toEqual([ids.mine]);
        expect(summary.purged[0]?.documents.length).toBe(1);
        expect(Array.filter(world.postChain.rows(), (row) => row.id === ids.mine)).toEqual([]);
        const edits = Array.filter(world.postChain.rows(), (row) => row.id === ids.theirs);
        expect(Array.map(edits, (row) => [row.action, row.state["body"], row.actorId])).toEqual([
          ["create", "theirs", Option.some(OTHER)],
          ["update", "edited", Option.some(GONE)],
          // The redacting version: the head's state, no actor.
          ["update", "edited", Option.none()],
        ]);
        expect(HashMap.get(world.posts.owners(), ids.theirs)).toEqual(Option.some(OTHER));
      }),
  );

  it.effect(
    "anonymises a comment: content and its reply survive, the owner record and the actor go",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        const ids = yield* seed(world);
        yield* world.erasure().erase(GONE);
        const comment = yield* world.comments.get(ids.comment);
        const reply = yield* world.comments.get(ids.reply);
        expect(Option.map(comment, (row) => [row["body"], row["ownerId"]])).toEqual(
          Option.some(["first", undefined]),
        );
        expect(Option.map(reply, (row) => [row["parentId"], row["ownerId"]])).toEqual(
          Option.some([ids.comment, OTHER]),
        );
        const versions = Array.filter(world.commentChain.rows(), (row) => row.id === ids.comment);
        expect(Array.map(versions, (row) => [row.version, row.actorId, row.state["body"]])).toEqual(
          [
            [0n, Option.some(GONE), "first"],
            [1n, Option.none(), "first"],
          ],
        );
        expect(world.commentCache.get(ids.comment)).toEqual(Option.none());
        expect(world.commentCache.versionOf(ids.comment)).toEqual(Option.some(1n));
      }),
  );

  it.effect(
    "reassigns a reference contribution with a redacting version under the tombstone, its declared column redacted",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        const ids = yield* seed(world);
        yield* world.erasure().erase(GONE);
        const versions = Array.filter(world.taxonChain.rows(), (row) => row.id === ids.taxon);
        expect(Array.map(versions, (row) => [row.actorId, row.proposedBy, row.state])).toEqual([
          [Option.some(GONE), Option.none(), { name: "Rosa", creditedTo: GONE }],
          [Option.some(OTHER), Option.some(GONE), { name: "Rosa canina", creditedTo: GONE }],
          [Option.some(TOMBSTONE), Option.none(), { name: "Rosa canina", creditedTo: TOMBSTONE }],
        ]);
      }),
  );

  it.effect(
    "leaves every earlier version row unchanged and appends exactly one redacting version per node",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        const ids = yield* seed(world);
        // Every row of a node that survives (the account's own post is purged).
        const before = Array.map(world.chains, (chain) =>
          Array.filter(chain.rows(), (row) => row.id !== ids.mine),
        );
        yield* world.erasure().erase(GONE);
        const after = Array.map(world.chains, (chain) => chain.rows());
        Array.forEach(before, (rows, index) => {
          const kept = (after[index] ?? []).slice(0, rows.length);
          expect(kept).toEqual(rows);
          // The very same row objects: nothing was rewritten, not even to an equal value.
          Array.forEach(rows, (row, at) => expect(kept[at]).toBe(row));
        });
        const appended = Array.flatMap(after, (rows, index) =>
          rows.slice((before[index] ?? []).length),
        );
        expect(
          Array.map(appended, (row) => [row.id, row.action, row.actorId, row.proposedBy]),
        ).toEqual([
          [ids.theirs, "update", Option.none(), Option.none()],
          [ids.comment, "update", Option.none(), Option.none()],
          [ids.taxon, "update", Option.some(TOMBSTONE), Option.none()],
        ]);
      }),
  );

  it.effect("appends no redacting version to a tombstoned node", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const ids = yield* seed(world);
      yield* world.ops.comments.delete(ids.comment, Option.some(GONE));
      const before = world.commentChain.rows();
      const summary = yield* world.erasure().erase(GONE);
      expect(summary.complete).toBe(true);
      expect(world.commentChain.rows()).toEqual(before);
      expect(summary.changed["comments.redact"]).toBeUndefined();
    }),
  );

  it.effect("redacts a tombstoned node on restore, when erasure is run again", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const ids = yield* seed(world);
      yield* world.ops.comments.delete(ids.comment, Option.some(GONE));
      yield* world.erasure().erase(GONE);
      yield* world.commentChain.restore({
        id: ids.comment,
        patch: {},
        actorId: Option.some(OTHER),
      });
      const before = world.commentChain.rows().length;
      const again = yield* world.erasure().erase(GONE);
      expect(again.complete).toBe(true);
      const appended = Array.filter(
        world.commentChain.rows().slice(before),
        (row) => row.id === ids.comment,
      );
      expect(Array.map(appended, (row) => [row.action, row.actorId, row.proposedBy])).toEqual([
        ["update", Option.none(), Option.none()],
      ]);
    }),
  );

  it.effect(
    "deletes pending, rejected and filed rows, and keeps an accepted proposal and a resolution under the tombstone",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        yield* seed(world);
        yield* world.erasure().erase(GONE);
        expect(Array.map(world.proposals.rows(), (row) => [row.id, row.authorId])).toEqual([
          ["p-accepted", TOMBSTONE],
          ["p-other", OTHER],
          ["p-decided", OTHER],
        ]);
        expect(
          Array.map(
            Array.filter(world.proposals.rows(), (row) => row.id === "p-decided"),
            (row) => row.decidedBy,
          ),
        ).toEqual([Option.some(TOMBSTONE)]);
        expect(Array.map(world.reports.rows(), (row) => [row.id, row.resolvedBy])).toEqual([
          ["r-resolved", Option.some(TOMBSTONE)],
        ]);
        expect(Array.map(world.reactions.rows(), (row) => row.accountId)).toEqual([OTHER]);
        expect(Array.map(world.social.rows(), (row) => row.kind)).toEqual(["mute"]);
        expect(HashMap.size(world.workingCopies.copies())).toBe(0);
        expect(Array.map(world.shareLinks.stored(), ({ link }) => link.sharerId)).toEqual([OTHER]);
        expect(Array.map(world.memberships.rows(), (row) => [row.groupId, row.accountId])).toEqual([
          ["g-1", OTHER],
          ["g-own", OTHER],
        ]);
        expect(Array.map(world.areaRoles.rows(), (row) => row.accountId)).toEqual([OTHER]);
        expect(HashMap.toEntries(world.groups.owners())).toEqual([["g-own", TOMBSTONE]]);
      }),
  );

  it.effect("changes nothing when run again", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* seed(world);
      yield* world.erasure().erase(GONE);
      const before = snapshot(world);
      const rows = Array.map(world.chains, (chain) => chain.rows().length);
      const again = yield* world.erasure().erase(GONE);
      expect(again).toMatchObject({ complete: true, changed: {}, purged: [] });
      expect(snapshot(world)).toEqual(before);
      expect(Array.map(world.chains, (chain) => chain.rows().length)).toEqual(rows);
    }),
  );

  it.effect("keeps a node redacted when another account writes after the redacting version", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const ids = yield* seed(world);
      yield* world.erasure().erase(GONE);
      yield* world.ops.comments.update({
        id: ids.comment,
        patch: { body: "moderated" },
        actorId: Option.some(OTHER),
      });
      const rows = world.commentChain.rows().length;
      const again = yield* world.erasure().erase(GONE);
      expect(again.changed).toEqual({});
      expect(world.commentChain.rows().length).toBe(rows);
    }),
  );

  it.effect.each([1, 2, 3])(
    "resumes a run cut short every %i batches to the same end state",
    (maxBatches) =>
      Effect.gen(function* () {
        const whole = makeWorld();
        yield* seed(whole);
        yield* whole.erasure({ batchSize: 1 }).erase(GONE);

        const cut = makeWorld();
        yield* seed(cut);
        const erasure = cut.erasure({ batchSize: 1 });
        /** Erase until complete, counting the passes from `count`. */
        const runs = (
          count: number,
        ): Effect.Effect<number, Effect.Error<ReturnType<typeof erasure.erase>>> =>
          Effect.flatMap(erasure.erase(GONE, { maxBatches }), (summary) =>
            summary.complete ? Effect.succeed(count) : runs(count + 1),
          );
        const passes = yield* runs(1);
        expect(passes).toBeGreaterThan(1);
        expect(snapshot(cut)).toEqual(snapshot(whole));
        expect(recordedAccounts(cut)).not.toContain(GONE);
      }),
  );

  describe("memberships at a batch boundary", () => {
    const BATCH = 3;
    it.effect("erases them in bounded batches, invitations counted against the same limit", () =>
      Effect.gen(function* () {
        const world = makeWorld();
        yield* seedMemberships(world);
        const summary = yield* world.erasure({ batchSize: BATCH }).erase(GONE);
        expect(summary.complete).toBe(true);
        expect(summary.changed).toEqual({ memberships: 8 });
        expect(Array.map(world.memberships.rows(), (row) => row.accountId)).toEqual([
          OTHER,
          OTHER,
          OTHER,
          OTHER,
        ]);
        expect(Array.map(world.memberships.pending(), (row) => row.accountId)).toEqual([
          "u-invited-3",
        ]);
        expect(recordedAccounts(world)).not.toContain(GONE);
      }),
    );

    it.effect.each([1, 2])(
      "resumes a run cut short every %i batches to one uninterrupted run's end state",
      (maxBatches) =>
        Effect.gen(function* () {
          const whole = makeWorld();
          yield* seedMemberships(whole);
          yield* whole.erasure({ batchSize: BATCH }).erase(GONE);

          const cut = makeWorld();
          yield* seedMemberships(cut);
          const erasure = cut.erasure({ batchSize: BATCH });
          const first = yield* erasure.erase(GONE, { maxBatches });
          expect(first.complete).toBe(false);
          expect(first.changed).toEqual({ memberships: BATCH * maxBatches });
          /** Erase until complete, counting the passes from `count`. */
          const runs = (
            count: number,
          ): Effect.Effect<number, Effect.Error<ReturnType<typeof erasure.erase>>> =>
            Effect.flatMap(erasure.erase(GONE, { maxBatches }), (summary) =>
              summary.complete ? Effect.succeed(count) : runs(count + 1),
            );
          expect(yield* runs(2)).toBeGreaterThan(1);
          expect(snapshot(cut)).toEqual(snapshot(whole));
          expect(recordedAccounts(cut)).not.toContain(GONE);
        }),
    );
  });

  describe("owned groups at a batch boundary", () => {
    const BATCH = 2;
    const OWNED = ["g-a", "g-b", "g-c", "g-d", "g-e"];
    /** More groups owned by `GONE` than a batch, each with `GONE`'s own membership and `OTHER`'s; and one group `OTHER` owns. */
    const seedGroups = (world: World) =>
      Effect.andThen(
        Effect.forEach(
          OWNED,
          (groupId) =>
            Effect.all(
              [
                world.groups.put(groupId, GONE),
                world.memberships.add({ groupId, accountId: GONE, role: "admin", at: AT }),
                world.memberships.add({ groupId, accountId: OTHER, role: "member", at: AT }),
              ],
              { concurrency: 1, discard: true },
            ),
          { concurrency: 1, discard: true },
        ),
        world.groups.put("g-theirs", OTHER),
      );
    it.effect(
      "reassigns every group to the tombstone account before the memberships go, and its members keep their access",
      () =>
        Effect.gen(function* () {
          const world = makeWorld();
          yield* seedGroups(world);
          const summary = yield* world.erasure({ batchSize: BATCH }).erase(GONE);
          expect(summary.complete).toBe(true);
          expect(summary.changed).toEqual({ groups: OWNED.length, memberships: OWNED.length });
          expect(Array.sort(HashMap.toEntries(world.groups.owners()), byGroupId)).toEqual([
            ...Array.map(OWNED, (groupId) => [groupId, TOMBSTONE]),
            ["g-theirs", OTHER],
          ]);
          const seam = audience(world);
          // The tombstone account owns each group but holds no membership, so it reads nothing.
          const access = yield* Effect.forEach(
            OWNED,
            (groupId) =>
              Effect.all(
                [
                  seam.isMember(OTHER, groupId),
                  seam.isMember(GONE, groupId),
                  seam.isMember(TOMBSTONE, groupId),
                  world.groups.ownerOf(groupId),
                ],
                { concurrency: 1 },
              ),
            { concurrency: 1 },
          );
          expect(access).toEqual(
            Array.map(OWNED, () => [true, false, false, Option.some(TOMBSTONE)]),
          );
          expect(recordedAccounts(world)).not.toContain(GONE);
        }),
    );

    it.effect("changes nothing when run again", () =>
      Effect.gen(function* () {
        const world = makeWorld();
        yield* seedGroups(world);
        yield* world.erasure({ batchSize: BATCH }).erase(GONE);
        const before = snapshot(world);
        const again = yield* world.erasure({ batchSize: BATCH }).erase(GONE);
        expect(again).toMatchObject({ complete: true, changed: {} });
        expect(snapshot(world)).toEqual(before);
      }),
    );

    it.effect.each([1, 2])(
      "resumes a run cut short every %i batches to one uninterrupted run's end state",
      (maxBatches) =>
        Effect.gen(function* () {
          const whole = makeWorld();
          yield* seedGroups(whole);
          yield* whole.erasure({ batchSize: BATCH }).erase(GONE);

          const cut = makeWorld();
          yield* seedGroups(cut);
          const erasure = cut.erasure({ batchSize: BATCH });
          const first = yield* erasure.erase(GONE, { maxBatches });
          expect(first.complete).toBe(false);
          expect(first.changed).toEqual({ groups: BATCH * maxBatches });
          // Cut short mid-reassignment: the account still holds its memberships, and no member lost access.
          expect(yield* audience(cut).isMember(OTHER, "g-a")).toBe(true);
          /** Erase until complete, counting the passes from `count`. */
          const runs = (
            count: number,
          ): Effect.Effect<number, Effect.Error<ReturnType<typeof erasure.erase>>> =>
            Effect.flatMap(erasure.erase(GONE, { maxBatches }), (summary) =>
              summary.complete ? Effect.succeed(count) : runs(count + 1),
            );
          expect(yield* runs(2)).toBeGreaterThan(1);
          expect(snapshot(cut)).toEqual(snapshot(whole));
          expect(recordedAccounts(cut)).not.toContain(GONE);
        }),
    );

    it.effect("runs the application's disposeGroups in the reassignment's place", () =>
      Effect.gen(function* () {
        const world = makeWorld();
        yield* seedGroups(world);
        // An application that deletes the groups instead: each with its memberships, a batch at a time.
        const deleteOwned = (query: {
          readonly accountId: string;
          readonly replacement: string;
          readonly limit: number;
        }) =>
          Effect.gen(function* () {
            const owned = Array.take(
              Array.sort(
                Array.map(
                  Array.filter(
                    HashMap.toEntries(world.groups.owners()),
                    ([, ownerId]) => ownerId === query.accountId,
                  ),
                  ([groupId]) => groupId,
                ),
                Order.String,
              ),
              query.limit,
            );
            yield* Effect.forEach(
              owned,
              (groupId) =>
                Effect.andThen(
                  world.memberships.removeGroup(groupId),
                  world.groups.remove(groupId),
                ),
              { concurrency: 1, discard: true },
            );

            return owned.length;
          });
        const summary = yield* world
          .erasure({ batchSize: BATCH, disposeGroups: deleteOwned })
          .erase(GONE);
        expect(summary.complete).toBe(true);
        expect(summary.changed).toEqual({ groups: OWNED.length });
        expect(HashMap.toEntries(world.groups.owners())).toEqual([["g-theirs", OTHER]]);
        expect(world.memberships.rows()).toEqual([]);
        expect(yield* audience(world).isMember(OTHER, "g-a")).toBe(false);
      }),
    );
  });

  it.effect("refuses before reading anything", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* seed(world);
      const before = snapshot(world);
      const refusal = (viewer: Viewer, accountId: string) =>
        Effect.map(Effect.flip(world.erasure({ viewer }).erase(accountId)), (error) => error._tag);
      expect(yield* refusal(Option.none(), GONE)).toBe("Unauthorized");
      expect(yield* refusal(Option.some({ id: OTHER, role: "user" }), GONE)).toBe("Forbidden");
      expect(yield* refusal(ADMIN, TOMBSTONE)).toBe("TombstoneErasure");
      expect(snapshot(world)).toEqual(before);
    }),
  );

  it.effect("lets an actor the definition allows erase their own account", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* seed(world);
      const summary = yield* world
        .erasure({ viewer: Option.some({ id: GONE, role: "user" }) })
        .erase(GONE);
      expect(summary.complete).toBe(true);
      expect(recordedAccounts(world)).not.toContain(GONE);
    }),
  );

  it.effect("removes a dangling owner record whose chain is gone instead of looping on it", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* world.posts.stampOwner("n-orphan", GONE);
      const summary = yield* world.erasure({ batchSize: 1 }).erase(GONE);
      expect(summary).toMatchObject({ complete: true, purged: [], changed: { "posts.purge": 1 } });
      expect(HashMap.size(world.posts.owners())).toBe(0);
    }),
  );
});
