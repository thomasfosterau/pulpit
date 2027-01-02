/**
 * A suspended account (`SUSPEND-001`): every write of every capability
 * refuses it, even for an administrator who owns what they are writing, and
 * it reads what it read before.
 *
 * @module tests/suspended
 */

import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { Ladder } from "@thomasfosterau/effect-auth";
import { describe, expect } from "vite-plus/test";
import { ownedAccess } from "../src/Access.ts";
import { defineAreaRoles } from "../src/AreaRoles.ts";
import { defineAudience } from "../src/Audience.ts";
import { defineCollection } from "../src/Collections.ts";
import { defineEdgeOps, type EdgeRow, type EdgeValues } from "../src/Edges.ts";
import { defineAccountErasure } from "../src/Erasure.ts";
import { always } from "../src/Filter.ts";
import { defineModeration, defineReports, type ModerationDeclaration } from "../src/Moderation.ts";
import { defineNotifications } from "../src/Notifications.ts";
import { defineProposals, InvalidProposalPatch } from "../src/Proposals.ts";
import { definePurge } from "../src/Purge.ts";
import { defineReactions, reactionKinds } from "../src/Reactions.ts";
import { defineShareLinks } from "../src/ShareLinks.ts";
import { defineSocial } from "../src/Social.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import { defineTags } from "../src/Tags.ts";
import type { AccessPolicy, Viewer, ViewerAccount } from "../src/Viewer.ts";
import { defineWorkingCopy } from "../src/WorkingCopy.ts";
import { makeInMemoryDelivery, makeInMemoryFollowers, makeInMemoryStores } from "../src/testing.ts";
import { NOW as AT } from "./fixtures.ts";

const none = Option.none();
const page = { limit: 10, offset: 0 };
const all = { ...page, includeDeleted: false, where: always };
const COLUMNS = ["title", "visibility", "moderationState"];
/** Every rung: nothing but the suspension can refuse this account. */
const anyone: AccessPolicy = {
  canViewPrivate: () => true,
  canViewDeleted: () => true,
  canModerate: () => true,
  canWriteCorpus: () => true,
};
const active: ViewerAccount = { id: "ana", role: "admin" };
const suspended: ViewerAccount = { ...active, suspended: true };
const title = (text: string) => ({ title: text });
const area = { type: "groups", id: "g-1" };

const decodeTitle = Schema.decodeUnknownEffect(Schema.Struct({ title: Schema.String }));
const declaration: ModerationDeclaration = {
  moderatedAtColumn: none,
  moderatedByColumn: none,
  column: "moderationState",
  reReviewOn: ["title"],
};

const write = (id: string) => ({
  id: Option.some(id),
  state: { title: id, visibility: "public" },
});

/** Every capability over one set of stores, and one public post of Ana's with something in each. */
const setup = Effect.fnUntraced(function* () {
  const stores = makeInMemoryStores({
    types: {
      posts: { columns: COLUMNS, publishGated: true },
      pages: { columns: COLUMNS },
      terms: { columns: COLUMNS },
    },
    collections: ["albums"],
    edges: {
      links: {
        ends: {
          from: { column: "fromId", type: "pages" },
          to: { column: "toId", type: "pages" },
        },
        uniqueKey: ["fromId", "toId"],
      },
    },
  });
  let account = active;
  const viewer = Effect.sync((): Viewer => Option.some(account));
  const as = (next: ViewerAccount) => {
    account = next;
  };

  const base = {
    access: ownedAccess(),
    viewer,
    policy: anyone,
    followers: makeInMemoryFollowers([]),
    toResource: (row: LeafRow) => row,
  };
  const { posts: postStores, pages: pageStores, terms: termStores } = stores.types;
  const pages = defineSubtype({
    ...base,
    type: "pages",
    chain: pageStores.chain,
    leaves: pageStores.leaves,
  });
  const terms = defineSubtype({
    ...base,
    type: "terms",
    access: { kind: "reference" },
    chain: termStores.chain,
    leaves: termStores.leaves,
  });
  const posts = defineSubtype({
    ...base,
    type: "posts",
    chain: postStores.chain,
    leaves: postStores.view,
    publication: { live: postStores.publication.live, facts: postStores.publication.facts },
  });
  const publication = yield* Effect.fromOption(posts.publication);

  yield* pages.create(write("page-1"));
  yield* pages.create(write("page-2"));
  yield* posts.create(write("post-1"));
  yield* terms.create(write("term-1"));
  yield* publication.publish("post-1");

  const end = (column: string) => ({
    column,
    type: "pages",
    access: pages.access,
    nodes: stores.types.pages.leaves,
  });
  const moderation = defineModeration({ target: pages, declaration, viewer, policy: anyone });
  const leaf = { ops: pages, rows: stores.types.pages.leaves };

  const world = {
    stores,
    as,
    pages,
    posts,
    terms,
    publication,
    moderation,
    reports: defineReports({ target: pages, reports: stores.reports, viewer, policy: anyone }),
    reactions: defineReactions({
      type: "pages",
      kinds: reactionKinds(["like"]),
      target: pages,
      reactions: stores.reactions,
      viewer,
    }),
    social: defineSocial({ store: stores.social, viewer }),
    audience: defineAudience({
      store: stores.memberships,
      groups: { ownerOf: (id) => Effect.succeedSome(id === "g-1" ? active.id : "ben") },
      viewer,
    }),
    roles: defineAreaRoles({
      store: stores.areaRoles,
      ladder: Ladder.make(["moderator", "manager"]),
      manage: "manager",
      administers: () => true,
      exists: () => Effect.succeed(true),
      viewer,
    }),
    notifications: defineNotifications({
      outbox: stores.outbox,
      inbox: stores.inbox,
      preferences: stores.preferences,
      delivery: makeInMemoryDelivery(),
      subjects: {},
      suppression: none,
      defaults: { channels: [], mutedKinds: [] },
      viewer,
    }),
    tags: defineTags({
      leaves: {
        pages: {
          ops: pages,
          leaf: {
            access: pages.access,
            columns: leaf.rows.columns,
            policy: anyone,
            followers: makeInMemoryFollowers([]),
          },
          branch: { count: () => Effect.succeed([]) },
        },
      },
      tags: stores.tags,
      viewer,
      policy: anyone,
    }),
    links: defineShareLinks<
      { readonly pages: LeafRow },
      Effect.Error<ReturnType<typeof pages.authorize>>,
      never
    >({
      leaves: { pages: { ...leaf, hideMetadata: (row: LeafRow) => row } },
      links: stores.shareLinks,
      viewer,
      account: () => Effect.succeedSome(active),
      actAs: (_, effect) => effect,
    }),
    copies: defineWorkingCopy({
      leaf: pages,
      chain: stores.types.pages.chain,
      store: stores.workingCopies,
    }),
    album: defineCollection({
      type: "albums",
      parent: pages,
      members: pages,
      store: stores.collections.albums,
    }),
    edges: defineEdgeOps({
      type: "links",
      ends: { from: end("fromId"), to: end("toId") },
      edges: stores.edges.links,
      viewer,
      policy: anyone,
      followers: makeInMemoryFollowers([]),
      values: (input: EdgeValues) => input,
      toResource: (row: EdgeRow) => row,
      // An application's own gate, which doesn't know about suspension.
      writeGate: () => Effect.void,
    }),
    proposals: defineProposals({
      type: "pages",
      target: pages,
      chain: stores.types.pages.chain,
      ownerOf: stores.types.pages.leaves.ownerOf,
      proposals: stores.proposals,
      viewer,
      policy: anyone,
      canPropose: () => true,
      attributes: ["title"],
      decode: (patch) =>
        Effect.mapError(
          decodeTitle(patch),
          ({ message }) => new InvalidProposalPatch({ type: "pages", reason: message }),
        ),
    }),
    purge: definePurge({
      type: "pages",
      chain: stores.types.pages.chain,
      store: stores.purge,
      viewer,
      canPurge: () => true,
      transact: (effect) => effect,
      cache: { set: () => Effect.void, delete: () => Effect.void },
    }),
    erasure: defineAccountErasure({
      viewer,
      canErase: () => true,
      tombstoneAccountId: "deleted",
      transact: (effect) => effect,
      store: stores.accountErasure,
      purge: stores.purge,
      families: [],
    }),
  };
  const filed = yield* world.reports.file({ targetId: "page-1", reason: "spam", details: none });
  const proposed = yield* world.proposals.submit({
    targetId: "page-1",
    patch: title("Better"),
    rationale: none,
  });
  const shared = yield* world.links.create("pages", "page-1", {
    shows: "content",
    expiresAt: none,
  });

  return { ...world, report: filed.id, proposal: proposed.id, link: shared.link.id };
});
type World = Effect.Success<ReturnType<typeof setup>>;

const SUSPENDED = { _tag: "Forbidden", message: "This account is suspended." };
const pair = { fromId: "page-1", toId: "page-2" };

/** Every write, as a call an administrator who owns everything could make. */
const writes: Readonly<
  Record<string, (world: World) => ReadonlyArray<Effect.Effect<unknown, { readonly _tag: string }>>>
> = {
  "a leaf": ({ pages }: World) => [
    pages.create(write("page-3")),
    pages.update({ id: "page-1", patch: title("New") }),
    pages.delete("page-1"),
    pages.restoreVersion("page-1", 0n),
    pages.authorize("page-1"),
  ],
  "a reference leaf": ({ terms }: World) => [
    terms.create(write("term-2")),
    terms.update({ id: "term-1", patch: title("New") }),
  ],
  publication: ({ publication }: World) => [
    publication.publish("post-1"),
    publication.unpublish("post-1"),
    publication.discardDraft("post-1"),
  ],
  "a working copy": ({ copies }: World) => [
    copies.save("page-1", title("Draft")),
    copies.discard("page-1"),
    copies.commit("page-1"),
  ],
  "a collection": ({ album }: World) => [
    album.append("page-1", "page-2"),
    album.move("page-1", "page-2", 0),
    album.remove("page-1", "page-2"),
    album.setData("page-1", "page-2", none),
    album.resync("page-1"),
  ],
  "an edge": ({ edges }: World) => [
    edges.create(pair),
    edges.closeValidity("edge-1", AT),
    edges.delete("edge-1"),
  ],
  tags: ({ tags }: World) => [
    tags.set("pages", "page-1", ["ferns"]),
    tags.rename("tag-1", "Ferns"),
    tags.merge({ from: "tag-1", into: "tag-2" }),
    tags.delete("tag-1"),
  ],
  proposals: ({ proposals, proposal }: World) => [
    proposals.submit({ targetId: "page-1", patch: title("Better"), rationale: none }),
    proposals.accept(proposal),
    proposals.reject(proposal),
    proposals.withdraw(proposal),
  ],
  "moderation and reports": ({ moderation, reports, report }: World) => [
    moderation.moderate("page-1", "approved"),
    reports.file({ targetId: "page-1", reason: "spam", details: none }),
    reports.resolve(report, "dismissed", none),
  ],
  reactions: ({ reactions }: World) => [
    reactions.react("page-1", "like"),
    reactions.unreact("page-1"),
  ],
  "follows, mutes and blocks": ({ social }: World) => [
    social.follow("ben"),
    social.unfollow("ben"),
    social.approveFollow("ben"),
    social.rejectFollow("ben"),
    social.mute("ben"),
    social.unmute("ben"),
    social.block("ben"),
    social.unblock("ben"),
  ],
  groups: ({ audience }: World) => [
    audience.addMember("g-1", "ben"),
    audience.removeMember("g-1", "ben"),
    audience.setRole("g-1", "ben", "admin"),
    audience.invite("g-1", "ben"),
    audience.revoke("g-1", "ben"),
    audience.removeGroup("g-1"),
    audience.leave("g-2"),
    audience.accept("g-2"),
    audience.decline("g-2"),
  ],
  "area roles": ({ roles }: World) => [
    roles.assign(area, "ben", "moderator"),
    roles.revoke(area, "ben"),
    roles.resign(area),
    roles.removeArea(area),
  ],
  "share links": ({ links, link }: World) => [
    links.create("pages", "page-1", { shows: "content", expiresAt: none }),
    links.setExpiry(link, none),
    links.revoke(link),
  ],
  notifications: ({ notifications }: World) => [
    notifications.markRead(["n-1"]),
    notifications.setPreferences({ channels: [], mutedKinds: [] }),
  ],
  "purge and erasure": ({ purge, erasure }: World) => [purge.purge("page-1"), erasure.erase("ben")],
};

describe("a suspended account", () => {
  it.effect.each(Record.toEntries(writes))("is refused every write to %s", ([, attempts]) =>
    Effect.gen(function* () {
      const world = yield* setup();
      world.as(suspended);
      const failures = yield* Effect.forEach(
        attempts(world),
        Effect.match({ onSuccess: () => "written", onFailure: (refusal) => refusal }),
        { concurrency: 1 },
      );

      expect(failures).toEqual(Array.map(failures, () => expect.objectContaining(SUSPENDED)));
    }),
  );

  it.effect("reads what it read before, behind the write gates too", () =>
    Effect.gen(function* () {
      const world = yield* setup();
      const { pages, publication, copies, proposals, links, audience, roles, social } = world;
      const reads = Effect.all(
        [
          pages.get("page-1"),
          pages.list(all),
          pages.getVersion("page-1", 0n),
          pages.compare("page-1", 0n, 0n),
          publication.facts("post-1"),
          copies.get("page-1"),
          proposals.review(world.proposal),
          proposals.list({ ...page, targetId: none, status: none }),
          world.reports.get(world.report),
          links.list(page),
          links.list({ ...page, target: { type: "pages", id: "page-1" } }),
          audience.members("g-1", page),
          audience.invitations("g-1", page),
          audience.myInvitations(page),
          roles.list(area, page),
          roles.mine(page),
          social.muted(page),
          world.reactions.mine(page),
          world.tags.suggest({ prefix: "", limit: 10 }),
          world.notifications.inbox({ ...page, unreadOnly: false }),
          world.notifications.unreadCount,
          world.notifications.preferences,
        ],
        { concurrency: 1 },
      );
      const before = yield* reads;
      world.as(suspended);

      expect(yield* reads).toEqual(before);
    }),
  );
});
