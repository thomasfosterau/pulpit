/**
 * Mentions as an edge family and the widened reference extractor:
 * `mentionEdgesHook` keeps the node → account family in step with the head's
 * documents inside the write's transaction (new mentions insert, removed ones
 * hard-delete, `EDGE-002`), so "where was I mentioned" is the family's gated
 * `./Edges` list (`EDGE-001`: an unreadable node end is never listed);
 * `DocumentReferencesExtractor` (`{ accounts, nodes }`) widens
 * `MentionExtractor` for backlinks.
 *
 * @module tests/mentions
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { ownedAccess } from "../src/Access.ts";
import { defineEdgeOps, type EdgeEnds, type EdgeRow, type EdgeValues } from "../src/Edges.ts";
import { eq } from "../src/Filter.ts";
import { WriteRejected, type BeforeWriteEvent, type BeforeWriteHook } from "../src/Hooks.ts";
import {
  mentionsOf,
  mentionEdgesHook,
  referencesFromMentions,
  type DocumentReferencesExtractor,
} from "../src/Notifications.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import {
  jsonDocumentReferencesExtractor,
  jsonMentionExtractor,
  makeInMemoryDocumentStore,
  makeInMemoryEdgeStore,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryNodes,
  makeInMemoryVersionChain,
} from "../src/testing.ts";
import type { Viewer } from "../src/Viewer.ts";
import type { ChainState, VersionSnapshot } from "../src/VersionChain.ts";
import { gardeneriaPolicy, member, moderator, NOW, otherMember, textOf } from "./fixtures.ts";

const failureTag = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.match(effect, { onFailure: (error) => error._tag, onSuccess: () => "success" });

const mentionNode = (id: string): Schema.Json => ({ type: "mention", attrs: { id, label: id } });
const nodeRefNode = (id: string): Schema.Json => ({ type: "node-ref", attrs: { id } });

/** Refuses every update, so a write can fail after the mention-edges hook ran. */
const refuseUpdates: BeforeWriteHook<never, never> = {
  name: "refuseUpdates",
  run: (event) =>
    event.action === "update"
      ? Effect.fail(
          new WriteRejected({ type: event.type, id: event.id, action: event.action, reason: "NO" }),
        )
      : Effect.succeed(event.patch),
  locales: (event) => Effect.succeed(event.locales ?? {}),
};

/**
 * A posts leaf with `title` and `body` documents and the `mentionEdgesHook`
 * in its before hooks, the mention edge family's store and its `defineEdgeOps`
 * operations ("where was I mentioned"), and the accounts as an endpoint view.
 */
const mentioning = (extraBefore: ReadonlyArray<BeforeWriteHook<never, never>> = []) => {
  const documents = makeInMemoryDocumentStore<Schema.Json>();
  let reads = 0;
  const chain = makeInMemoryVersionChain("posts");
  const leaves = makeInMemoryLeafStore(chain, {
    columns: ["title", "body", "visibility"],
    now: NOW,
  });
  const accounts = makeInMemoryNodes([]);
  Array.forEach([member, otherMember, moderator], (account) => {
    accounts.put({ id: account.id, version: 0n, action: "create" });
  });
  const ends: EdgeEnds<never, never> = {
    node: { column: "nodeId", type: "posts", access: ownedAccess(), nodes: leaves },
    account: {
      column: "accountId",
      type: "accounts",
      access: { kind: "reference" },
      nodes: accounts,
    },
  };
  const edges = makeInMemoryEdgeStore({ ends, uniqueKey: ["nodeId", "accountId"], now: NOW });
  const hook = mentionEdgesHook({
    fields: ["title", "body"],
    documents: {
      getMany: (hashes) =>
        Effect.suspend(() => {
          reads += 1;
          return documents.getMany(hashes);
        }),
    },
    extract: jsonDocumentReferencesExtractor,
    edges,
    nodeColumn: "nodeId",
    accountColumn: "accountId",
  });
  let viewer: Viewer = Option.none();
  const posts = defineSubtype<LeafRow, LeafRow, never, never>({
    type: "posts",
    access: ownedAccess(),
    chain,
    leaves,
    viewer: Effect.sync(() => viewer),
    policy: gardeneriaPolicy,
    followers: makeInMemoryFollowers([]),
    toResource: (row: LeafRow) => row,
    hooks: Effect.succeed({ before: [hook, ...extraBefore], after: [] }),
  });
  const mentions = defineEdgeOps<EdgeValues, EdgeRow, EdgeRow, never, never>({
    type: "mentions",
    ends,
    edges,
    viewer: Effect.sync(() => viewer),
    policy: gardeneriaPolicy,
    followers: makeInMemoryFollowers([]),
    values: (input: EdgeValues) => input,
    toResource: (row: EdgeRow) => row,
    onConflict: "ignore",
  });
  const as = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = who;
      return effect;
    });
  /** Store a document mentioning `ids` (and referencing `refs`), and return its hash. */
  const doc = (ids: ReadonlyArray<string>, refs: ReadonlyArray<string> = []) =>
    Effect.map(
      documents.put({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [...Array.map(ids, mentionNode), ...Array.map(refs, nodeRefNode)],
          },
        ],
      }),
      (put) => put.hash,
    );
  const write = <A, E>(effect: Effect.Effect<A, E>) => as(Option.some(member), effect);
  const create = (state: ChainState) =>
    Effect.map(
      write(posts.create({ id: Option.none(), state: { visibility: "public", ...state } })),
      (value) => value.id,
    );
  const edgePairs = () =>
    Array.map(
      edges.rows(),
      (row) => `${textOf(row.nodeId ?? null)}->${textOf(row.accountId ?? null)}`,
    );
  /** "Where was `accountId` mentioned": the family's gated list at the account end. */
  const mentionedWhere = (who: Viewer, accountId: string) =>
    Effect.map(
      as(who, mentions.list({ limit: 100, offset: 0, where: eq("accountId", accountId) })),
      (page) =>
        Array.map(
          page.rows,
          (row) => `${textOf(row.nodeId ?? null)}->${textOf(row.accountId ?? null)}`,
        ),
    );
  return {
    hook,
    posts,
    mentions,
    edges,
    doc,
    write,
    create,
    as,
    edgePairs,
    mentionedWhere,
    reads: () => reads,
  };
};

// ── The hook: the family stays in step with the head's documents ──────

describe("mentionEdgesHook: adds and hard-deletes with the head's documents", () => {
  it.effect("a create adds one edge per mentioned account (duplicates dropped)", () =>
    Effect.gen(function* () {
      const { create, doc, edgePairs } = mentioning();
      const id = yield* create({
        body: yield* doc([otherMember.id, otherMember.id, moderator.id]),
      });
      expect(edgePairs()).toEqual([`${id}->${otherMember.id}`, `${id}->${moderator.id}`]);
    }),
  );

  it.effect("node references alone record no mention edge", () =>
    Effect.gen(function* () {
      const { create, doc, edgePairs } = mentioning();
      yield* create({ body: yield* doc([], ["p-9"]) });
      expect(edgePairs()).toEqual([]);
    }),
  );

  it.effect(
    "an edit that keeps a mention changes nothing; one that adds inserts; one that removes hard-deletes",
    () =>
      Effect.gen(function* () {
        const { create, doc, posts, write, edgePairs } = mentioning();
        const id = yield* create({ body: yield* doc([otherMember.id]) });
        expect(edgePairs()).toEqual([`${id}->${otherMember.id}`]);
        yield* write(
          posts.update({ id, patch: { body: yield* doc([otherMember.id, otherMember.id]) } }),
        );
        expect(edgePairs()).toEqual([`${id}->${otherMember.id}`]);
        yield* write(
          posts.update({ id, patch: { body: yield* doc([otherMember.id, moderator.id]) } }),
        );
        expect(edgePairs()).toEqual([`${id}->${otherMember.id}`, `${id}->${moderator.id}`]);
        yield* write(posts.update({ id, patch: { body: yield* doc([moderator.id]) } }));
        // Hard-deleted: the row is gone, not tombstoned.
        expect(edgePairs()).toEqual([`${id}->${moderator.id}`]);
      }),
  );

  it.effect("a mention moved to another field is neither added nor removed", () =>
    Effect.gen(function* () {
      const { create, doc, posts, write, edgePairs } = mentioning();
      const id = yield* create({ title: yield* doc([otherMember.id]), body: yield* doc([]) });
      yield* write(
        posts.update({ id, patch: { title: yield* doc([]), body: yield* doc([otherMember.id]) } }),
      );
      expect(edgePairs()).toEqual([`${id}->${otherMember.id}`]);
    }),
  );

  it.effect("a write that sets no new document reads nothing and writes no edge", () =>
    Effect.gen(function* () {
      const { create, doc, posts, write, edgePairs, reads } = mentioning();
      const body = yield* doc([otherMember.id]);
      const id = yield* create({ body });
      const before = reads();
      yield* write(posts.update({ id, patch: { visibility: "private" } }));
      yield* write(posts.update({ id, patch: { body } }));
      expect(reads()).toBe(before);
      expect(edgePairs()).toEqual([`${id}->${otherMember.id}`]);
    }),
  );

  it.effect("a reference with no stored document mentions nobody", () =>
    Effect.gen(function* () {
      const { create, edgePairs } = mentioning();
      yield* create({ body: "0".repeat(64) });
      expect(edgePairs()).toEqual([]);
    }),
  );

  it.effect(
    "a removed mention restored by restoreVersion re-adds its edge (the diff is over the head)",
    () =>
      Effect.gen(function* () {
        const { create, doc, posts, write, edgePairs } = mentioning();
        const id = yield* create({ body: yield* doc([otherMember.id]) });
        yield* write(posts.update({ id, patch: { body: yield* doc([]) } }));
        expect(edgePairs()).toEqual([]);
        yield* write(posts.restoreVersion(id, 0n));
        expect(edgePairs()).toEqual([`${id}->${otherMember.id}`]);
      }),
  );

  it.effect(
    "a delete carries the documents forward: the edges stay, hidden by the tombstoned end",
    () =>
      Effect.gen(function* () {
        const { create, doc, posts, write, edgePairs } = mentioning();
        const id = yield* create({ body: yield* doc([otherMember.id]) });
        yield* write(posts.delete(id));
        expect(edgePairs()).toEqual([`${id}->${otherMember.id}`]);
        yield* write(posts.restore({ id, patch: {} }));
        expect(edgePairs()).toEqual([`${id}->${otherMember.id}`]);
      }),
  );

  it.effect("a re-asserted mention inserts nothing when the unique key is taken", () =>
    Effect.gen(function* () {
      const { create, doc, posts, write, edges, edgePairs } = mentioning();
      const id = yield* create({ body: yield* doc([]) });
      yield* edges.insert({ nodeId: id, accountId: otherMember.id });
      yield* write(posts.update({ id, patch: { body: yield* doc([otherMember.id]) } }));
      expect(edgePairs()).toEqual([`${id}->${otherMember.id}`]);
    }),
  );

  it.effect(
    "a refused write rolls the family back with it (the hook runs in the write's transaction)",
    () =>
      Effect.gen(function* () {
        const { create, doc, posts, write, edges, edgePairs } = mentioning([refuseUpdates]);
        const id = yield* create({ body: yield* doc([otherMember.id]) });
        const tag = yield* Effect.match(
          edges.transact(write(posts.update({ id, patch: { body: yield* doc([moderator.id]) } }))),
          { onFailure: (error) => error._tag, onSuccess: () => "success" },
        );
        expect(tag).toBe("WriteRejected");
        expect(edgePairs()).toEqual([`${id}->${otherMember.id}`]);
      }),
  );

  it.effect(
    "a localised write diffs across every locale: a moved mention is neither added nor removed",
    () =>
      Effect.gen(function* () {
        const { hook, doc, edgePairs } = mentioning();
        // A create whose English locale mentions "u-other": one edge.
        const en = yield* doc([otherMember.id]);
        const created: BeforeWriteEvent = {
          action: "create",
          type: "posts",
          id: "p-1",
          prior: Option.none(),
          patch: {},
          locales: { en: { body: en } },
          actorId: Option.some(member.id),
          viewer: Option.some(member),
        };
        yield* hook.run(created);
        expect(edgePairs()).toEqual(["p-1->" + otherMember.id]);
        // The same mention moved to French, plus a new one: only the new edge lands.
        const fr = yield* doc([otherMember.id, moderator.id]);
        const prior: VersionSnapshot = {
          version: 0n,
          action: "create",
          timestamp: NOW,
          state: { visibility: "public" },
          changeNote: Option.none(),
          minor: false,
          locales: { en: { body: en } },
        };
        const event: BeforeWriteEvent = {
          action: "update",
          type: "posts",
          id: "p-1",
          prior: Option.some(prior),
          patch: {},
          locales: { en: null, fr: { body: fr }, de: undefined },
          actorId: Option.some(member.id),
          viewer: Option.some(member),
        };
        expect(yield* hook.run(event)).toEqual({});
        expect(yield* hook.locales?.(event) ?? Effect.succeed({})).toEqual(event.locales);
        expect(edgePairs()).toEqual([`p-1->${otherMember.id}`, `p-1->${moderator.id}`]);
      }),
  );
});

// ── The family's gated list: "where was I mentioned" (EDGE-001) ────────

describe("the mention family's list is gated on the node end (EDGE-001)", () => {
  it.effect(
    "an account's mention list shows only the nodes it can read; a hidden end answers EdgeNotFound",
    () =>
      Effect.gen(function* () {
        const { create, doc, mentions, as, mentionedWhere } = mentioning();
        const publicId = yield* create({ body: yield* doc([otherMember.id]) });
        const privateId = yield* create({
          visibility: "private",
          body: yield* doc([otherMember.id, moderator.id]),
        });
        // The mentioned account sees the public mention only.
        expect(yield* mentionedWhere(Option.some(otherMember), otherMember.id)).toEqual([
          `${publicId}->${otherMember.id}`,
        ]);
        expect(yield* mentionedWhere(Option.none(), otherMember.id)).toEqual([
          `${publicId}->${otherMember.id}`,
        ]);
        // The owner and the view-private rung see both.
        expect(yield* mentionedWhere(Option.some(member), otherMember.id)).toEqual([
          `${publicId}->${otherMember.id}`,
          `${privateId}->${otherMember.id}`,
        ]);
        expect(yield* mentionedWhere(Option.some(moderator), otherMember.id)).toEqual([
          `${publicId}->${otherMember.id}`,
          `${privateId}->${otherMember.id}`,
        ]);
        // The private mention answers as a missing one to the account and anonymous.
        const page = yield* as(
          Option.some(member),
          mentions.list({ limit: 100, offset: 0, where: eq("nodeId", privateId) }),
        );
        const hidden = Array.head(page.rows);
        expect(Option.isSome(hidden)).toBe(true);
        if (Option.isNone(hidden)) return;
        expect(yield* failureTag(as(Option.some(otherMember), mentions.get(hidden.value.id)))).toBe(
          "EdgeNotFound",
        );
        expect(yield* failureTag(as(Option.none(), mentions.get(hidden.value.id)))).toBe(
          "EdgeNotFound",
        );
        // A mention on the private node is never listed to the mentioned account.
        expect(yield* mentionedWhere(Option.some(otherMember), moderator.id)).toEqual([]);
      }),
  );

  it.effect("a tombstoned node hides its mention edges below the view-deleted rung", () =>
    Effect.gen(function* () {
      const { create, doc, posts, write, mentionedWhere } = mentioning();
      const id = yield* create({ body: yield* doc([otherMember.id]) });
      expect(yield* mentionedWhere(Option.some(otherMember), otherMember.id)).toEqual([
        `${id}->${otherMember.id}`,
      ]);
      yield* write(posts.delete(id));
      expect(yield* mentionedWhere(Option.some(otherMember), otherMember.id)).toEqual([]);
      expect(yield* mentionedWhere(Option.none(), otherMember.id)).toEqual([]);
      // The view-deleted rung still reads them.
      expect(yield* mentionedWhere(Option.some(moderator), otherMember.id)).toEqual([
        `${id}->${otherMember.id}`,
      ]);
    }),
  );
});

// ── The widened extractor seam ──────────────────────────────────────────

describe("DocumentReferencesExtractor and its adapters", () => {
  it("jsonDocumentReferencesExtractor reads mentions into accounts and node-refs into nodes, at any depth, in document order", () => {
    const document: Schema.Json = {
      type: "doc",
      content: [
        { type: "mention", attrs: { id: "u-1", label: "Ada" } },
        {
          type: "paragraph",
          content: [
            { type: "node-ref", attrs: { id: "p-9" } },
            { type: "mention", attrs: { id: "u-2" } },
          ],
        },
        { type: "node-ref", attrs: { id: 7 } },
        { type: "node-ref" },
        { type: "mention", attrs: ["u-3"] },
        "mention",
        null,
      ],
    };
    expect(jsonDocumentReferencesExtractor(document)).toEqual({
      accounts: ["u-1", "u-2"],
      nodes: ["p-9"],
    });
  });

  it("mentionsOf reads only the accounts half, agreeing with jsonMentionExtractor", () => {
    const document: Schema.Json = [
      { type: "mention", attrs: { id: "u-1" } },
      {
        nested: {
          content: [
            { type: "node-ref", attrs: { id: "p-9" } },
            { type: "mention", attrs: { id: "u-2" } },
          ],
        },
      },
    ];
    const extract: DocumentReferencesExtractor<Schema.Json> = jsonDocumentReferencesExtractor;
    expect(mentionsOf(extract)(document)).toEqual(["u-1", "u-2"]);
    expect(mentionsOf(extract)(document)).toEqual(jsonMentionExtractor(document));
  });

  it("referencesFromMentions wraps a mention extractor with no node references", () => {
    const document: Schema.Json = [{ type: "mention", attrs: { id: "u-1" } }];
    expect(referencesFromMentions(jsonMentionExtractor)(document)).toEqual({
      accounts: ["u-1"],
      nodes: [],
    });
  });
});
