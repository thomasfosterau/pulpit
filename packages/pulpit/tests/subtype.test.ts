/**
 * The subtype factory's access semantics against the in-memory seams.
 *
 * - The row predicate: gardeneria's `packages/database/tests/guards.test.ts`
 *   (`canViewOwnedE`, the follower seam) plus the draft axis.
 * - The list filter: that it NEVER disagrees with the row predicate — every
 *   row of the visibility × draft × owner matrix, for every viewer, with and
 *   without a draft column. The apps assert this with integration tests
 *   against a real database; here it is exhaustive.
 * - The reference two-state predicate: website's
 *   `apps/api/tests/list-visibility-filters.test.ts` matrix.
 * - The gates: `requireOwnerOrRole`, the create / write split, a missing
 *   owner failing `NotFound`.
 * - The factory end to end: gardeneria's `owned-target-visibility.test.ts`
 *   matrix (a private target refuses a stranger as `NotFound`, accepts its
 *   owner and a moderator; a public one accepts a stranger), and the
 *   handlers' cache write-through (website's `versionRestoreCommand`).
 * - The factory's reads never disagree (`SEC-AUTH-ENUM-001`): `get` and
 *   `getMany` serve exactly the rows `list` does, for every row state ×
 *   viewer, out-of-enum visibility and a `null` or absent draft included
 *, and an owner column holding no string read as no owner
 *.
 * - A reference leaf's write and history operations answer every row ×
 *   caller × operation as that caller's `get` implies, and a refused one
 *   writes nothing.
 * - A reference leaf's `followers` rows, read through its declared
 *   `followersOfColumn`: the list arm's shape, and `get` /
 *   `getMany` / `list` and the write and history gates agreeing for every
 *   visibility × curator × tombstone × viewer, the named curator reading
 *   its own `followers` rows (never its `private` ones), and a non-string
 *   curator matching no viewer and never reaching the follower seam.
 * - The list order: one and two keys in each direction, `NULL`s
 *   last in both, the `id` tiebreak across page boundaries, code-point
 *   strings, dates, an undeclared column refused before the store is read,
 *   and membership and the total unchanged under every order × viewer.
 *
 * @module tests/subtype
 */

import { beforeAll, it } from "@effect/vitest";
import { assert, describe, expect } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import { FlatQuery, Group, Resource } from "@thomasfosterau/effect-jsonapi";
import type { Visibility } from "../src/Content.ts";
import {
  always,
  and,
  eq,
  evaluate,
  isIn,
  MAX_PAGE_LIMIT,
  membersWhere,
  memberValues,
  ne,
  never,
  noMembers,
  or,
  pageWindow,
  type ListFilter,
} from "../src/Filter.ts";
import {
  canViewOwned,
  ownedAccess,
  ownedListFilter,
  readScopeFor,
  referencePrivacyFilter,
  requireCreator,
  requireWriter,
  softDeleteFilter,
  type LeafAccess,
  type ReadableRule,
} from "../src/Access.ts";
import type { ResourceCacheSeam } from "../src/Cache.ts";
import {
  composeHooks,
  noHooks,
  WriteRejected,
  type AfterWriteHook,
  type BeforeWriteHook,
} from "../src/Hooks.ts";
import {
  defineSearchProjection,
  hydrateSearchHits,
  searchScopeFilter,
  type SearchField,
} from "../src/Search.ts";
import {
  defineSubtype,
  InvalidListOrder,
  SubtypeDeclarationError,
  versionEtag,
  versionMeta,
  type LeafRow,
  type ListOrder,
  type ListRequest,
  type SubtypeDefinition,
  type SubtypeOps,
  type VersionedResource,
} from "../src/Subtype.ts";
import {
  cacheWriteThrough,
  subtypeHandlers,
  subtypeResourceHandlers,
  type CommittedWrite,
} from "../src/SubtypeHandlers.ts";
import {
  followersOrNobody,
  nobodyFollows,
  type AccessPolicy,
  type FollowerSeam,
  type Viewer,
  type ViewerAccount,
} from "../src/Viewer.ts";
import {
  defineVersionChain,
  VersionNotFound,
  type ChainPatch,
  type ChainState,
  type ColumnValue,
  type Precondition,
} from "../src/VersionChain.ts";
import { audienceSeam } from "../src/Audience.ts";
import { isPubliclyServeable } from "../src/Publication.ts";
import {
  makeInMemoryVersionChain,
  makeInMemoryFollowers,
  makeInMemoryMembershipStore,
  makeInMemoryLeafStore,
  makeInMemoryPublication,
  makeInMemoryResourceCache,
} from "../src/testing.ts";
import {
  ABSENT,
  admin,
  contributor,
  follower,
  gardeneriaPolicy,
  member,
  moderator,
  NOW,
  otherMember,
  showValue,
  websitePolicy,
} from "./fixtures.ts";

/** The resource a handler write's writer read back, failing the test when it can't. */
const readBack = <Resource>(write: CommittedWrite<Resource>): Resource =>
  Option.match(write.resource, {
    onNone: () => expect.fail(`the writer can't read ${write.id} back`),
    onSome: (resource) => resource,
  });

/** A view's column set, with the `id`, `version` and `action` every view carries. */
const viewOf = (...columns: ReadonlyArray<string>): HashSet.HashSet<string> =>
  HashSet.make("id", "version", "action", ...columns);

const tagOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);

    return Exit.isFailure(exit)
      ? Option.map(Exit.findErrorOption(exit), (error) => error._tag)
      : Option.none();
  });

const as = (account: ViewerAccount): Viewer => Option.some(account);
const anonymous: Viewer = Option.none();

/** `follower` follows `member`; nobody else follows anybody. */
const follows = makeInMemoryFollowers([[follower.id, [member.id]]]);
const nobody = nobodyFollows;
const viewRow = (
  visibility: Visibility,
  viewer: Viewer,
  options: {
    readonly draft?: boolean;
    readonly unapproved?: boolean;
    readonly followers?: typeof follows;
  } = {},
) =>
  canViewOwned(viewer, gardeneriaPolicy, options.followers ?? follows, {
    ownerId: member.id,
    visibility,
    draft: options.draft ?? false,
    unapproved: options.unapproved ?? false,
  });

// ── The row predicate ─────────────────────────────────────────────────

describe("canViewOwned (the owned-material read predicate)", () => {
  it.effect("public: everyone, anonymous included", () =>
    Effect.gen(function* () {
      expect(yield* viewRow("public", anonymous)).toBe(true);
      expect(yield* viewRow("public", as(otherMember))).toBe(true);
    }),
  );

  it.effect("private: the owner and moderator+, nobody else", () =>
    Effect.gen(function* () {
      expect(yield* viewRow("private", as(member))).toBe(true);
      expect(yield* viewRow("private", as(moderator))).toBe(true);
      expect(yield* viewRow("private", as(admin))).toBe(true);
      expect(yield* viewRow("private", as(otherMember))).toBe(false);
      expect(yield* viewRow("private", as(contributor))).toBe(false);
      expect(yield* viewRow("private", anonymous)).toBe(false);
    }),
  );

  it.effect("followers: the owner, moderator+, and the owner's followers via the seam", () =>
    Effect.gen(function* () {
      expect(yield* viewRow("followers", as(member))).toBe(true);
      expect(yield* viewRow("followers", as(moderator))).toBe(true);
      expect(yield* viewRow("followers", as(follower))).toBe(true);
      expect(yield* viewRow("followers", as(contributor))).toBe(false);
      expect(yield* viewRow("followers", anonymous)).toBe(false);
    }),
  );

  it.effect("followers: fails closed under the nobody-follows seam", () =>
    Effect.gen(function* () {
      expect(yield* viewRow("followers", as(follower), { followers: nobody })).toBe(false);
    }),
  );

  it.effect("private never consults the follower seam", () =>
    Effect.gen(function* () {
      const everyoneFollows = {
        isFollower: () => Effect.succeed(true),
        following: () => noMembers,
      };
      expect(yield* viewRow("private", as(otherMember), { followers: everyoneFollows })).toBe(
        false,
      );
    }),
  );

  it.effect("a draft narrows even public to the owner and moderator+", () =>
    Effect.gen(function* () {
      expect(yield* viewRow("public", anonymous, { draft: true })).toBe(false);
      expect(yield* viewRow("public", as(otherMember), { draft: true })).toBe(false);
      expect(yield* viewRow("followers", as(follower), { draft: true })).toBe(false);
      expect(yield* viewRow("public", as(member), { draft: true })).toBe(true);
      expect(yield* viewRow("private", as(moderator), { draft: true })).toBe(true);
    }),
  );

  it.effect("an unapproved row narrows even public to the owner and moderator+", () =>
    Effect.gen(function* () {
      expect(yield* viewRow("public", anonymous, { unapproved: true })).toBe(false);
      expect(yield* viewRow("public", as(otherMember), { unapproved: true })).toBe(false);
      expect(yield* viewRow("followers", as(follower), { unapproved: true })).toBe(false);
      expect(yield* viewRow("public", as(member), { unapproved: true })).toBe(true);
      expect(yield* viewRow("private", as(moderator), { unapproved: true })).toBe(true);
    }),
  );
});

describe("readScopeFor", () => {
  it("anonymous reads public, a member reads their scope, the rung reads all", () => {
    expect(readScopeFor(anonymous, gardeneriaPolicy, follows)).toEqual({ kind: "public" });
    expect(readScopeFor(as(follower), gardeneriaPolicy, follows)).toEqual({
      kind: "member",
      userId: follower.id,
      following: memberValues([member.id]),
    });
    expect(readScopeFor(as(moderator), gardeneriaPolicy, follows)).toEqual({ kind: "all" });
    // The rung is the policy's: website's admin-only axis puts a moderator in `member`.
    expect(readScopeFor(as(moderator), websitePolicy, follows).kind).toBe("member");
  });

  it.effect("carries the member's groups when the seam answers them", () =>
    Effect.gen(function* () {
      const memberships = makeInMemoryMembershipStore();
      yield* memberships.add({ groupId: "g-1", accountId: follower.id, role: "member", at: NOW });
      expect(
        readScopeFor(as(follower), gardeneriaPolicy, { ...follows, ...audienceSeam(memberships) }),
      ).toEqual({
        kind: "member",
        userId: follower.id,
        following: memberValues([member.id]),
        groups: memberValues(["g-1"]),
      });
    }),
  );
});

// ── The list filter never disagrees with the row predicate ───────────

describe("ownedListFilter ≡ canViewOwned", () => {
  const viewers: ReadonlyArray<readonly [string, Viewer]> = [
    ["anonymous", anonymous],
    ["the owner", as(member)],
    ["a follower", as(follower)],
    ["a stranger", as(otherMember)],
    ["a contributor", as(contributor)],
    ["a moderator", as(moderator)],
  ];
  // `moderationState` covers every state, a NULL and a value outside the enum (fail closed).
  const states: ReadonlyArray<ColumnValue> = ["pending", "approved", "rejected", null, "Approved"];
  const rows: ReadonlyArray<
    LeafRow & {
      readonly visibility: Visibility;
      readonly draft: boolean;
      readonly ownerId: string;
      readonly moderationState: ColumnValue;
    }
  > = Array.flatMap(["public", "followers", "private"] as const, (visibility) =>
    Array.flatMap([false, true], (draft) =>
      Array.flatMap(states, (moderationState) =>
        Array.map([member.id, otherMember.id], (ownerId) => ({
          id: `${visibility}-${draft}-${showValue(moderationState)}-${ownerId}`,
          version: 0n,
          action: "create" as const,
          visibility,
          draft,
          moderationState,
          ownerId,
        })),
      ),
    ),
  );
  const columns = viewOf("ownerId", "visibility", "draft", "moderationState");
  const cases = Array.flatMap([true, false], (withDraft) =>
    Array.flatMap([true, false], (withModeration) =>
      Array.map(viewers, ([name, viewer]) => ({
        label: `${withDraft ? "with" : "without"} a draft column, ${withModeration ? "with" : "without"} a moderation column, for ${name}`,
        withDraft,
        withModeration,
        viewer,
      })),
    ),
  );

  it.effect.each(cases)("$label", ({ withDraft, withModeration, viewer }) =>
    Effect.gen(function* () {
      const access = ownedAccess({ draft: withDraft, moderation: withModeration });
      const filter = ownedListFilter(
        access,
        columns,
        readScopeFor(viewer, gardeneriaPolicy, follows),
      );
      const listed = Array.map(rows, (row) => [
        row.id,
        evaluate(filter, row, {
          now: NOW,
        }),
      ]);
      const seen = yield* Effect.forEach(
        rows,
        (row) =>
          Effect.map(
            canViewOwned(viewer, gardeneriaPolicy, follows, {
              ownerId: row.ownerId,
              visibility: row.visibility,
              // A leaf without the axis reads every row as not-a-draft.
              draft: withDraft && row.draft,
              // …and every row as approved; with it, only exactly `approved` is.
              unapproved: withModeration && row.moderationState !== "approved",
            }),
            (visible) => [row.id, visible],
          ),
        { concurrency: 1 },
      );
      expect(listed).toEqual(seen);
    }),
  );

  it("reads an absent or false draft option as no draft column", () => {
    expect(ownedAccess({})).toEqual(ownedAccess());
    expect(ownedAccess({ draft: false }).draftColumn).toEqual(Option.none());
  });

  it("declares the moderation column only when asked, by its conventional name", () => {
    expect(ownedAccess({}).moderationColumn).toEqual(Option.none());
    expect(ownedAccess({ moderation: true }).moderationColumn).toEqual(
      Option.some("moderationState"),
    );
  });

  it("fails closed when a declared moderation column is missing from the view", () => {
    const filter = ownedListFilter(
      ownedAccess({ moderation: true }),
      viewOf("ownerId", "visibility"),
      { kind: "all" },
    );
    expect(filter).toEqual(never);
  });

  it("fails closed when the declaration names a column the view lacks", () => {
    const filter = ownedListFilter(ownedAccess({ draft: true }), viewOf("ownerId", "visibility"), {
      kind: "all",
    });
    expect(filter).toEqual(never);
  });
});
const inline = (showDeleted: boolean, showPrivate: boolean) =>
  and(
    showDeleted ? always : ne("action", "delete"),
    showPrivate ? always : eq("visibility", "public"),
  );

// ── The reference two-state predicate (website's matrix) ─────────────

describe("the reference list predicates", () => {
  const view = viewOf("visibility");
  const reader: ViewerAccount = { id: "u1", role: "user" };
  const filters = (viewer: Viewer, includeDeleted: boolean, columns = view) =>
    and(
      softDeleteFilter(viewer, websitePolicy, includeDeleted),
      referencePrivacyFilter(viewer, websitePolicy, columns),
    );
  it("an anonymous viewer and a non-admin get both filters", () => {
    expect(filters(anonymous, false)).toEqual(inline(false, false));
    expect(filters(as(reader), false)).toEqual(inline(false, false));
  });

  it("an admin who did not ask for deleted rows still gets the soft-delete filter", () => {
    expect(filters(as(admin), false)).toEqual(inline(false, true));
  });

  it("an admin who asked for deleted rows gets neither filter", () => {
    expect(filters(as(admin), true)).toEqual(always);
  });

  it("`includeDeleted` alone does nothing without the rung, and never relaxes privacy", () => {
    expect(filters(as(reader), true)).toEqual(filters(as(reader), false));
    expect(filters(anonymous, true)).toEqual(inline(false, false));
  });

  it("a view with no visibility column rides no privacy axis", () => {
    expect(filters(anonymous, false, viewOf())).toEqual(ne("action", "delete"));
  });

  describe("the followers arm", () => {
    const curated = viewOf("visibility", "curatorId");
    const declared: Extract<LeafAccess, { kind: "reference" }> = {
      kind: "reference",
      followersOfColumn: "curatorId",
    };
    const privacy = (
      viewer: Viewer,
      columns: HashSet.HashSet<string> = curated,
      access: Option.Option<Extract<LeafAccess, { kind: "reference" }>> = Option.some(declared),
    ) =>
      referencePrivacyFilter(
        viewer,
        websitePolicy,
        columns,
        Option.map(access, (leaf) => ({ access: leaf, followers: follows })),
      );

    it("a signed-in viewer also lists the followers rows whose column names them or an account they follow", () => {
      expect(privacy(as(follower))).toEqual(
        or(
          eq("visibility", "public"),
          and(
            eq("visibility", "followers"),
            or(eq("curatorId", follower.id), isIn("curatorId", follows.following(follower.id))),
          ),
        ),
      );
    });

    it("the anonymous list only public rows, and the rung everything", () => {
      expect(privacy(anonymous)).toEqual(eq("visibility", "public"));
      expect(privacy(as(admin))).toEqual(always);
    });

    it("no arm without a declared column the view carries, or without the seam", () => {
      expect(privacy(as(follower), viewOf("visibility"))).toEqual(eq("visibility", "public"));
      expect(privacy(as(follower), curated, Option.some({ kind: "reference" }))).toEqual(
        eq("visibility", "public"),
      );
      expect(privacy(as(follower), curated, Option.some({ kind: "reference" }))).toEqual(
        eq("visibility", "public"),
      );
      // No follower seam: a member lists as the anonymous do.
      expect(privacy(as(follower), curated, Option.none())).toEqual(eq("visibility", "public"));
    });

    it("a view with no visibility column still rides no privacy axis", () => {
      expect(privacy(anonymous, viewOf("curatorId"))).toEqual(always);
    });
  });
});
const ownedBy = (owner: Option.Option<string>) => Effect.succeed(owner);

// ── The gates ─────────────────────────────────────────────────────────

describe("the write gates", () => {
  const reference: LeafAccess = { kind: "reference" };
  const owned = ownedAccess();
  const row = { type: "gardens", id: "g1" };
  it.effect("create: reference data needs the corpus rung, an owned leaf any account", () =>
    Effect.gen(function* () {
      expect(yield* tagOf(requireCreator(reference, anonymous, gardeneriaPolicy))).toEqual(
        Option.some("Unauthorized"),
      );
      expect(yield* tagOf(requireCreator(reference, as(member), gardeneriaPolicy))).toEqual(
        Option.some("Forbidden"),
      );
      expect(yield* tagOf(requireCreator(reference, as(contributor), gardeneriaPolicy))).toEqual(
        Option.none(),
      );
      expect(yield* tagOf(requireCreator(owned, anonymous, gardeneriaPolicy))).toEqual(
        Option.some("Unauthorized"),
      );
      expect(yield* tagOf(requireCreator(owned, as(member), gardeneriaPolicy))).toEqual(
        Option.none(),
      );
    }),
  );
  const gate = (viewer: Viewer) =>
    tagOf(requireWriter(owned, viewer, gardeneriaPolicy, row, ownedBy(Option.some(member.id))));

  it.effect(
    "an owned write admits the owner whatever their rung, and moderator+ on anyone's row",
    () =>
      Effect.gen(function* () {
        expect(yield* gate(as(member))).toEqual(Option.none());
        expect(yield* gate(as(moderator))).toEqual(Option.none());
        expect(yield* gate(as(admin))).toEqual(Option.none());
        // Another member below the rung: Forbidden, not NotFound. The gate never reads visibility, so it
        // deliberately confirms any owned row with an owner record, hidden or not (docs/SECURITY.md →
        // "Existence disclosure by the write gates").
        expect(yield* gate(as(otherMember))).toEqual(Option.some("Forbidden"));
        expect(yield* gate(as(contributor))).toEqual(Option.some("Forbidden"));
        expect(yield* gate(anonymous)).toEqual(Option.some("Unauthorized"));
      }),
  );

  it.effect("a missing owner on an owned leaf is NotFound, never an open gate", () =>
    Effect.gen(function* () {
      expect(
        yield* tagOf(
          requireWriter(owned, as(moderator), gardeneriaPolicy, row, ownedBy(Option.none())),
        ),
      ).toEqual(Option.some("NodeNotFound"));
    }),
  );

  it.effect("a reference write needs the corpus rung and never loads an owner", () =>
    Effect.gen(function* () {
      const noOwnerLookup = Effect.die("the reference gate must not load an owner");
      expect(
        yield* tagOf(
          requireWriter(reference, as(contributor), gardeneriaPolicy, row, noOwnerLookup),
        ),
      ).toEqual(Option.none());
      expect(
        yield* tagOf(requireWriter(reference, as(member), gardeneriaPolicy, row, noOwnerLookup)),
      ).toEqual(Option.some("Forbidden"));
    }),
  );
});

// ── The factory end to end ────────────────────────────────────────────

const ownedPosts = (audience: FollowerSeam<never, never> = follows) => {
  const chain = makeInMemoryVersionChain("posts");
  const leaves = makeInMemoryLeafStore(chain, {
    columns: ["title", "visibility", "draft"],
    now: NOW,
  });
  let viewer: Viewer = anonymous;
  /** Every version the operations read, logged before it yields: a history read past a refusing gate shows here. */
  const snapshots: Array<readonly [string, bigint]> = [];
  const ops = defineSubtype({
    type: "posts",
    access: ownedAccess({ draft: true }),
    chain: {
      ...chain,
      getVersion: (id, version) =>
        Effect.suspend(() => {
          snapshots.push([id, version]);
          return chain.getVersion(id, version);
        }),
    },
    leaves,
    // Yields first, as a real session lookup does: a history read forked
    // beside the gate would then run before the gate refuses.
    viewer: Effect.andThen(
      Effect.yieldNow,
      Effect.sync(() => viewer),
    ),
    policy: gardeneriaPolicy,
    followers: audience,
    toResource: (row: LeafRow) => ({
      id: row.id,
      title: row["title"],
      visibility: row["visibility"],
    }),
  });
  const actAs = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = who;
      return effect;
    });
  const post = (visibility: Visibility, owner: ViewerAccount = member) =>
    Effect.gen(function* () {
      const written = yield* actAs(
        as(owner),
        ops.create({ id: Option.none(), state: { title: "A post", visibility, draft: false } }),
      );

      return written.id;
    });
  return { chain, leaves, ops, actAs, post, snapshots };
};

describe("defineSubtype — an owned leaf", () => {
  it.effect("create stamps the creating account as owner, and records it as the actor", () =>
    Effect.gen(function* () {
      const { chain, leaves, post } = ownedPosts();
      const id = yield* post("public");
      expect(HashMap.get(leaves.owners(), id)).toEqual(Option.some(member.id));
      expect(chain.rows()[0]?.actorId).toEqual(Option.some(member.id));
    }),
  );

  it.effect(
    "a private target refuses a stranger and the anonymous as NotFound, never Forbidden",
    () =>
      Effect.gen(function* () {
        const { ops, actAs, post } = ownedPosts();
        const id = yield* post("private");
        expect(yield* tagOf(actAs(as(otherMember), ops.get(id)))).toEqual(
          Option.some("NodeNotFound"),
        );
        expect(yield* tagOf(actAs(anonymous, ops.get(id)))).toEqual(Option.some("NodeNotFound"));
      }),
  );

  it.effect("the same target still reads for whoever may see it", () =>
    Effect.gen(function* () {
      const { ops, actAs, post } = ownedPosts();
      const hidden = yield* post("private");
      const open = yield* post("public");
      expect(yield* tagOf(actAs(as(member), ops.get(hidden)))).toEqual(Option.none());
      expect(yield* tagOf(actAs(as(moderator), ops.get(hidden)))).toEqual(Option.none());
      expect(yield* tagOf(actAs(as(otherMember), ops.get(open)))).toEqual(Option.none());
    }),
  );

  it.effect(
    "a stranger cannot write; the owner can; a flip to private hides the row from the stranger",
    () =>
      Effect.gen(function* () {
        const { ops, actAs, post } = ownedPosts();
        const id = yield* post("public");
        expect(
          yield* tagOf(actAs(as(otherMember), ops.update({ id, patch: { title: "x" } }))),
        ).toEqual(Option.some("Forbidden"));
        yield* actAs(as(member), ops.update({ id, patch: { visibility: "private" } }));
        expect(yield* tagOf(actAs(as(otherMember), ops.get(id)))).toEqual(
          Option.some("NodeNotFound"),
        );
      }),
  );

  it.effect("a tombstone is hidden from all but the view-deleted rung", () =>
    Effect.gen(function* () {
      const { ops, actAs, post } = ownedPosts();
      const id = yield* post("public");
      yield* actAs(as(member), ops.delete(id));
      expect(yield* tagOf(actAs(as(member), ops.get(id)))).toEqual(Option.some("NodeNotFound"));
      expect(yield* tagOf(actAs(as(moderator), ops.get(id)))).toEqual(Option.none());
    }),
  );

  it.effect("list and getMany apply the same facts as get", () =>
    Effect.gen(function* () {
      const { ops, actAs, post } = ownedPosts();
      const open = yield* post("public");
      const followersOnly = yield* post("followers");
      const hidden = yield* post("private");
      const listed = (who: Viewer, includeDeleted = false) =>
        Effect.gen(function* () {
          return (yield* actAs(
            who,
            ops.list({ limit: 50, offset: 0, includeDeleted, where: always }),
          )).rows.map((row) => row.id);
        });
      expect(yield* listed(anonymous)).toEqual([open]);
      const sorted = Array.sortBy(Order.String);
      expect(sorted(yield* listed(as(follower)))).toEqual(sorted([open, followersOnly]));
      expect(sorted(yield* listed(as(member)))).toEqual(sorted([open, followersOnly, hidden]));
      const many = yield* actAs(
        as(otherMember),
        ops.getMany([open, followersOnly, hidden, "missing"]),
      );
      expect([...HashMap.keys(many)]).toEqual([open]);
      // A tombstone lists only when the rung asked for it.
      yield* actAs(as(member), ops.delete(open));
      expect(yield* listed(anonymous)).toEqual([]);
      expect(yield* listed(as(moderator))).not.toContain(open);
      expect(yield* listed(as(moderator), true)).toContain(open);
    }),
  );

  it.effect("getMany memoises follower lookups per viewer and owner within one read", () =>
    Effect.gen(function* () {
      const lookups: Array<readonly [string, string]> = [];
      const audience: FollowerSeam<never, never> = {
        ...follows,
        isFollower: (followerId, ownerId) =>
          Effect.suspend(() => {
            lookups.push([followerId, ownerId]);
            return follows.isFollower(followerId, ownerId);
          }),
      };
      const { ops, actAs, post } = ownedPosts(audience);
      const own = yield* Effect.forEach([0, 1], () => post("followers"), { concurrency: 1 });
      const other = yield* Effect.forEach([0, 1], () => post("followers", otherMember), {
        concurrency: 1,
      });
      const ids = [...own, ...other];
      const read = () => actAs(as(follower), ops.getMany(ids));
      const first = yield* read();
      expect(Array.sort([...HashMap.keys(first)], Order.String)).toEqual(
        Array.sort(own, Order.String),
      );
      expect(lookups).toHaveLength(2);
      expect(lookups).toContainEqual([follower.id, member.id]);
      expect(lookups).toContainEqual([follower.id, otherMember.id]);
      const second = yield* read();
      expect(HashMap.size(second)).toBe(2);
      expect(lookups).toHaveLength(4);
    }),
  );

  it.effect("a moderated leaf shows an unapproved row only to its owner and moderator+", () =>
    Effect.gen(function* () {
      const chain = makeInMemoryVersionChain("comments");
      const leaves = makeInMemoryLeafStore(chain, {
        columns: ["title", "visibility", "moderationState"],
        now: NOW,
      });
      let viewer: Viewer = anonymous;
      const ops = defineSubtype({
        type: "comments",
        access: ownedAccess({ moderation: true }),
        chain,
        leaves,
        viewer: Effect.sync(() => viewer),
        policy: gardeneriaPolicy,
        followers: follows,
        toResource: (row: LeafRow) => row.id,
      });
      const actAs = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
        Effect.suspend(() => {
          viewer = who;
          return effect;
        });
      const create = (moderationState: string) =>
        Effect.map(
          actAs(
            as(member),
            ops.create({
              id: Option.none(),
              state: { title: "t", visibility: "public", moderationState },
            }),
          ),
          (written) => written.id,
        );
      const approved = yield* create("approved");
      const pending = yield* create("pending");
      const rejected = yield* create("rejected");
      const listed = (who: Viewer) =>
        Effect.gen(function* () {
          return Array.sort(
            (yield* actAs(
              who,
              ops.list({ limit: 50, offset: 0, includeDeleted: false, where: always }),
            )).rows,
            Order.String,
          );
        });
      const all = Array.sort([approved, pending, rejected], Order.String);
      expect(yield* listed(anonymous)).toEqual([approved]);
      expect(yield* listed(as(otherMember))).toEqual([approved]);
      expect(yield* listed(as(member))).toEqual(all);
      expect(yield* listed(as(moderator))).toEqual(all);
      expect(yield* tagOf(actAs(anonymous, ops.get(pending)))).toEqual(Option.some("NodeNotFound"));
      expect(yield* tagOf(actAs(as(otherMember), ops.get(rejected)))).toEqual(
        Option.some("NodeNotFound"),
      );
      expect(yield* tagOf(actAs(as(member), ops.get(pending)))).toEqual(Option.none());
      expect(yield* tagOf(actAs(as(moderator), ops.get(rejected)))).toEqual(Option.none());
      const many = yield* actAs(as(otherMember), ops.getMany([approved, pending, rejected]));
      expect([...HashMap.keys(many)]).toEqual([approved]);
    }),
  );

  it("pageWindow clamps finite inputs and defaults every non-finite input (SEC-INPUT-003)", () => {
    expect(pageWindow({ limit: 1.9, offset: -2.9 })).toEqual({ limit: 1, offset: 0 });
    expect(pageWindow({ limit: MAX_PAGE_LIMIT + 1, offset: 2.9 })).toEqual({
      limit: MAX_PAGE_LIMIT,
      offset: 2,
    });
    Array.forEach([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY], (value) => {
      expect(pageWindow({ limit: value, offset: 0 })).toEqual({
        limit: MAX_PAGE_LIMIT,
        offset: 0,
      });
      expect(pageWindow({ limit: 1, offset: value })).toEqual({ limit: 1, offset: 0 });
    });
  });

  it.effect("list clamps the page to the cap and reports the unpaged total", () =>
    Effect.gen(function* () {
      const { ops, actAs, post } = ownedPosts();
      yield* post("public");
      yield* post("public");
      const page = yield* actAs(
        anonymous,
        ops.list({ limit: 1, offset: 0, includeDeleted: false, where: always }),
      );
      expect(page.rows).toHaveLength(1);
      expect(page.total).toBe(2);
      const huge = yield* actAs(
        anonymous,
        ops.list({ limit: 1e9, offset: -5, includeDeleted: false, where: always }),
      );
      expect(huge.rows).toHaveLength(2);
      yield* Effect.forEach(
        [Number.NaN, Number.POSITIVE_INFINITY],
        (value) =>
          Effect.map(
            actAs(
              anonymous,
              ops.list({ limit: value, offset: value, includeDeleted: false, where: always }),
            ),
            (nonFinite) => {
              expect(nonFinite.rows).toHaveLength(2);
              expect(nonFinite.total).toBe(2);
            },
          ),
        { concurrency: 1, discard: true },
      );
    }),
  );

  it.effect("list can omit the total and report whether another row exists", () =>
    Effect.gen(function* () {
      const { ops, actAs, post } = ownedPosts();
      yield* post("public");
      yield* post("public");
      const read = (offset: number) =>
        actAs(
          anonymous,
          ops.list({ limit: 1, offset, total: false, includeDeleted: false, where: always }),
        );
      const first = yield* read(0);
      expect(first.rows).toHaveLength(1);
      expect(first.more).toBe(true);
      expect(first.total).toBeUndefined();
      const last = yield* read(1);
      expect(last.rows).toHaveLength(1);
      expect(last.more).toBe(false);
      expect(last.total).toBeUndefined();
      expect(yield* read(2)).toEqual({ rows: [], more: false });
    }),
  );

  it.effect("the version history is gated like a write, and a restore appends", () =>
    Effect.gen(function* () {
      const { chain, ops, actAs, post } = ownedPosts();
      const id = yield* post("public");
      yield* actAs(as(member), ops.update({ id, patch: { title: "Second" } }));
      expect(yield* tagOf(actAs(as(otherMember), ops.getVersion(id, 0n)))).toEqual(
        Option.some("Forbidden"),
      );
      const snapshot = yield* actAs(as(member), ops.getVersion(id, 0n));
      expect(snapshot.state["title"]).toBe("A post");
      const restored = yield* actAs(as(moderator), ops.restoreVersion(id, 0n));
      expect(restored.version).toBe(2n);
      expect(chain.rows()[2]?.actorId).toEqual(Option.some(moderator.id));
    }),
  );

  it.effect(
    "the write and history gates confirm existence: a stranger gets Forbidden on every hidden row, the anonymous Unauthorized",
    () =>
      Effect.gen(function* () {
        const { ops, actAs, post, snapshots } = ownedPosts();
        const draft = yield* actAs(
          as(member),
          ops.create({
            id: Option.none(),
            state: { title: "A draft", visibility: "public", draft: true },
          }),
        );
        const tombstone = yield* post("public");
        yield* actAs(as(member), ops.delete(tombstone));
        const hidden = [yield* post("private"), yield* post("followers"), draft.id, tombstone];
        const gated = (
          id: string,
        ): ReadonlyArray<Effect.Effect<unknown, { readonly _tag: string }>> => [
          ops.update({ id, patch: { title: "x" } }),
          ops.restore({ id, patch: {} }),
          ops.delete(id),
          ops.getVersion(id, 0n),
          ops.restoreVersion(id, 0n),
          // A version no row has, on either side: the gate answers before the chain could.
          ops.getVersion(id, 99n),
          ops.compare(id, 0n, 0n),
          ops.compare(id, 99n, 0n),
          ops.compare(id, 0n, 99n),
        ];
        /** The failure tag `who` gets from `effect`, as an Effect so the probes run in sequence. */
        const tag = <A, E extends { readonly _tag: string }>(
          who: Viewer,
          effect: Effect.Effect<A, E>,
        ) =>
          Effect.map(Effect.exit(actAs(who, effect)), (exit) =>
            Exit.isFailure(exit)
              ? Option.map(Exit.findErrorOption(exit), (error) => error._tag)
              : Option.none(),
          );
        // The reads hide each row from the stranger (SEC-AUTH-ENUM-001) …
        expect(
          yield* Effect.forEach(hidden, (id) => tag(as(otherMember), ops.get(id)), {
            concurrency: 1,
          }),
        ).toEqual(Array.map(hidden, () => Option.some("NodeNotFound")));
        // … but the write and history gates disclose that it exists, while the
        // anonymous get the same answer as for a missing id.
        const cases = Array.flatMap([...hidden, "missing"], (id) =>
          Array.map(gated(id), (op) => [id, op] as const),
        );
        const readBefore = snapshots.length;
        const observed = yield* Effect.forEach(
          cases,
          ([id, op]) =>
            Effect.map(
              Effect.all(
                { stranger: tag(as(otherMember), op), anonymous: tag(anonymous, op) },
                { concurrency: 1 },
              ),
              (answers) => ({ id, ...answers }),
            ),
          // One probe at a time: `actAs` sets a shared viewer.
          { concurrency: 1 },
        );
        expect(observed).toEqual(
          Array.map(cases, ([id]) => ({
            id,
            stranger: Option.some(id === "missing" ? "NodeNotFound" : "Forbidden"),
            anonymous: Option.some("Unauthorized"),
          })),
        );
        // No refused history read reached a version.
        expect(snapshots.slice(readBefore)).toEqual([]);
      }),
  );

  it.effect("an empty-id viewer is anonymous at every write gate, whatever its role", () =>
    Effect.gen(function* () {
      const { ops, actAs, post } = ownedPosts();
      const id = yield* post("public");
      const emptyIds = [as({ id: "", role: member.role }), as({ id: "", role: moderator.role })];
      const writes: ReadonlyArray<Effect.Effect<unknown, { readonly _tag: string }>> = [
        ops.create({ id: Option.none(), state: { title: "x", visibility: "public" } }),
        ops.update({ id, patch: { title: "x" } }),
        ops.restore({ id, patch: {} }),
        ops.delete(id),
        ops.getVersion(id, 0n),
        ops.restoreVersion(id, 0n),
      ];
      const observed = yield* Effect.forEach(
        Array.flatMap(emptyIds, (who) => Array.map(writes, (op) => actAs(who, op))),
        (op) =>
          Effect.map(Effect.exit(op), (exit) =>
            Exit.isFailure(exit)
              ? Option.map(Exit.findErrorOption(exit), (error) => error._tag)
              : Option.none(),
          ),
        { concurrency: 1 },
      );
      expect(observed).toEqual(Array.map(observed, () => Option.some("Unauthorized")));
      expect(observed).toHaveLength(emptyIds.length * writes.length);
    }),
  );

  describe("compare: getVersion's gate, then the chain's compare", () => {
    /** A version no row has. */
    const ABSENT_VERSION = 99n;
    const pairs: ReadonlyArray<readonly [bigint, bigint]> = [
      [0n, 0n],
      [0n, 1n],
      [1n, 0n],
      [0n, ABSENT_VERSION],
      [ABSENT_VERSION, 1n],
      [ABSENT_VERSION, ABSENT_VERSION + 1n],
    ];
    const viewers: ReadonlyArray<readonly [string, Viewer]> = [
      ["anonymous", anonymous],
      ["the owner", as(member)],
      ["a stranger", as(otherMember)],
      ["the owner's follower", as(follower)],
      ["a contributor", as(contributor)],
      ["a moderator", as(moderator)],
      ["an admin", as(admin)],
    ];
    /** An owned leaf with a row per state, each at head 1, plus a missing id and an ownerless row. */
    const seeded = () =>
      Effect.gen(function* () {
        const leaf = ownedPosts();
        const { ops, actAs, post, leaves } = leaf;
        const edited = (id: string) =>
          Effect.gen(function* () {
            yield* actAs(as(member), ops.update({ id, patch: { title: "Second", draft: null } }));

            return id;
          });
        const draft = (yield* actAs(
          as(member),
          ops.create({
            id: Option.none(),
            state: { title: "A draft", visibility: "public", draft: true },
          }),
        )).id;
        const tombstone = yield* post("private");
        yield* actAs(as(member), ops.delete(tombstone));
        const ownerless = yield* edited(yield* post("public"));
        leaves.dropOwner(ownerless);
        const privateId = yield* edited(yield* post("private"));
        const rows: ReadonlyArray<readonly [string, string]> = [
          ["public", yield* edited(yield* post("public"))],
          ["private", privateId],
          ["followers", yield* edited(yield* post("followers"))],
          ["draft", yield* edited(draft)],
          ["tombstoned private", tombstone],
          ["ownerless", ownerless],
          ["missing", "missing"],
        ];

        return { ...leaf, rows, privateId };
      });
    it.effect(
      "answers every row × caller × version pair as getVersion(from) then getVersion(to) would, reading nothing past a refusing gate",
      () =>
        Effect.gen(function* () {
          const { ops, actAs, rows, snapshots } = yield* seeded();
          const cases = Array.flatMap(rows, ([label, id]) =>
            Array.flatMap(viewers, ([viewerName, viewer]) =>
              Array.map(pairs, ([from, to]) => ({ label, id, viewerName, viewer, from, to })),
            ),
          );
          const observed = yield* Effect.forEach(
            cases,
            ({ label, id, viewerName, viewer, from, to }) =>
              Effect.gen(function* () {
                const fromAnswer = yield* actAs(viewer, Effect.result(ops.getVersion(id, from)));
                const toAnswer = yield* actAs(viewer, Effect.result(ops.getVersion(id, to)));
                const readBefore = snapshots.length;
                const answer = yield* actAs(viewer, Effect.result(ops.compare(id, from, to)));

                const read = snapshots.slice(readBefore);
                const implied = Result.isFailure(fromAnswer)
                  ? Result.fail(fromAnswer.failure)
                  : Result.isFailure(toAnswer)
                    ? Result.fail(toAnswer.failure)
                    : Result.succeed({
                        from: fromAnswer.success,
                        to: toAnswer.success,
                      });
                return { label, viewerName, from, to, answer, implied, read };
              }),
            // One probe at a time: `actAs` sets a shared viewer.
            { concurrency: 1 },
          );
          // The failure itself (tag and fields), or the two snapshots `getVersion` serves.
          expect(
            observed.map(({ answer, implied: _, read: __, ...where }) => ({
              ...where,
              answer: Result.map(answer, ({ from, to }) => ({ from, to })),
            })),
          ).toEqual(
            observed.map(({ answer: _, implied, read: __, ...where }) => ({
              ...where,
              answer: implied,
            })),
          );
          // A compare the gate refuses reads no version.
          expect(
            observed.filter(
              ({ answer, read }) =>
                Result.isFailure(answer) &&
                answer.failure._tag !== "VersionNotFound" &&
                Array.isReadonlyArrayNonEmpty(read),
            ),
          ).toEqual([]);
          // Not vacuous: every answer occurs, and each where the gate puts it.
          const tags = (label: string, viewerName: string) =>
            observed
              .filter((probe) => probe.label === label && probe.viewerName === viewerName)
              .map(({ answer }) =>
                Result.isFailure(answer)
                  ? answer.failure._tag
                  : Record.keys(answer.success.changes),
              );
          const admitted = [
            [],
            ["title", "draft"],
            ["title", "draft"],
            "VersionNotFound",
            "VersionNotFound",
            "VersionNotFound",
          ];
          expect(tags("private", "the owner")).toEqual(admitted);
          expect(tags("tombstoned private", "a moderator")).toEqual([
            [],
            [],
            [],
            "VersionNotFound",
            "VersionNotFound",
            "VersionNotFound",
          ]);
          expect(tags("public", "a stranger")).toEqual(Array.map(pairs, () => "Forbidden"));
          expect(tags("draft", "the owner's follower")).toEqual(
            Array.map(pairs, () => "Forbidden"),
          );
          expect(tags("followers", "anonymous")).toEqual(Array.map(pairs, () => "Unauthorized"));
          expect(tags("ownerless", "an admin")).toEqual(Array.map(pairs, () => "NodeNotFound"));
          expect(tags("missing", "the owner")).toEqual(Array.map(pairs, () => "NodeNotFound"));
        }),
    );

    it.effect(
      "delegates to the chain's compare: the same comparison, and VersionNotFound naming the absent version, from first",
      () =>
        Effect.gen(function* () {
          const { chain, ops, actAs, privateId: id } = yield* seeded();
          const direct = defineVersionChain("posts", chain);
          const admitted = pairs.slice(0, 3);
          expect(
            yield* Effect.forEach(
              admitted,
              ([from, to]) => actAs(as(member), ops.compare(id, from, to)),
              {
                concurrency: 1,
              },
            ),
          ).toEqual(
            yield* Effect.forEach(admitted, ([from, to]) => direct.compare(id, from, to), {
              concurrency: 1,
            }),
          );
          const forward = yield* actAs(as(moderator), ops.compare(id, 0n, 1n));
          expect(forward.from.version).toBe(0n);
          expect(forward.to.version).toBe(1n);
          expect(forward.changes).toEqual({
            title: { _tag: "changed", before: "A post", after: "Second" },
            draft: { _tag: "changed", before: false, after: null },
          });
          const missingVersion = (from: bigint, to: bigint) =>
            Effect.flip(actAs(as(member), ops.compare(id, from, to)));
          expect(yield* missingVersion(0n, ABSENT_VERSION)).toEqual(
            new VersionNotFound({ type: "posts", id, version: ABSENT_VERSION }),
          );
          expect(yield* missingVersion(ABSENT_VERSION, 0n)).toEqual(
            new VersionNotFound({ type: "posts", id, version: ABSENT_VERSION }),
          );
          expect(yield* missingVersion(ABSENT_VERSION + 1n, ABSENT_VERSION)).toEqual(
            new VersionNotFound({ type: "posts", id, version: ABSENT_VERSION + 1n }),
          );
        }),
    );
  });
});

class RelationshipDown extends Schema.TaggedError<
  RelationshipDown,
  { readonly brand: unique symbol }
>()("RelationshipDown", {}) {}

const outageLeaf = (
  access: LeafAccess,
  columns: ReadonlyArray<string>,
  followers: FollowerSeam<RelationshipDown, never>,
) => {
  const chain = makeInMemoryVersionChain("posts");
  const leaves = makeInMemoryLeafStore(chain, { columns, now: NOW });
  let viewer: Viewer = as(member);
  const ops = defineSubtype({
    type: "posts",
    access,
    chain,
    leaves,
    viewer: Effect.sync(() => viewer),
    policy: gardeneriaPolicy,
    followers,
    toResource: (row: LeafRow) => ({ id: row.id }),
  });
  return {
    ops,
    create: (state: ChainState) => ops.create({ id: Option.none(), state }),
    actAs: <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
      Effect.suspend(() => {
        viewer = who;
        return effect;
      }),
  };
};

describe("defineSubtype — relationship seam failures", () => {
  it.effect("get fails with the follower store error, not NodeNotFound", () =>
    Effect.gen(function* () {
      const error = new RelationshipDown();
      const leaf = outageLeaf(ownedAccess({ draft: true }), ["title", "visibility", "draft"], {
        isFollower: () => Effect.fail(error),
        following: () => noMembers,
      });
      const { id } = yield* leaf.create({
        title: "A post",
        visibility: "followers",
        draft: false,
      });
      const failure = yield* Effect.flip(leaf.actAs(as(follower), leaf.ops.get(id)));
      expect(failure).toBe(error);
    }),
  );

  it.effect("get fails with the membership store error, not NodeNotFound", () =>
    Effect.gen(function* () {
      const error = new RelationshipDown();
      const leaf = outageLeaf(
        ownedAccess({ draft: true, group: true }),
        ["title", "visibility", "draft", "groupId"],
        {
          ...follows,
          isMember: () => Effect.fail(error),
          groups: () => memberValues(["g-1"]),
        },
      );
      const { id } = yield* leaf.create({
        title: "A post",
        visibility: "group",
        draft: false,
        groupId: "g-1",
      });
      const failure = yield* Effect.flip(leaf.actAs(as(follower), leaf.ops.get(id)));
      expect(failure).toBe(error);
    }),
  );

  it.effect("followersOrNobody is the explicit fail-closed fallback", () =>
    Effect.gen(function* () {
      const error = new RelationshipDown();
      const seam = followersOrNobody({
        isFollower: () => Effect.fail(error),
        following: () => memberValues(["owner"]),
        isMember: () => Effect.fail(error),
        groups: () => memberValues(["group"]),
      });
      expect(yield* seam.isFollower("fan", "owner")).toBe(false);
      const isMember = seam.isMember;
      assert.isDefined(isMember);
      expect(yield* isMember("fan", "group")).toBe(false);
      expect(seam.following("fan")).toEqual(memberValues(["owner"]));
      expect(seam.groups?.("fan")).toEqual(memberValues(["group"]));
    }),
  );
});

/** An owned post at head 1, written by its owner. */
const atHeadOne = () =>
  Effect.gen(function* () {
    const context = ownedPosts();
    const id = yield* context.post("public");
    yield* context.actAs(as(member), context.ops.update({ id, patch: { title: "Second" } }));

    return { ...context, id };
  });

describe("defineSubtype — the expected-version precondition", () => {
  type Ops = ReturnType<typeof ownedPosts>["ops"];
  type Write = (
    ops: Ops,
    id: string,
    precondition: Precondition,
  ) => Effect.Effect<{ readonly version: bigint }, { readonly _tag: string }>;

  const writes: ReadonlyArray<readonly [string, Write]> = [
    [
      "update",
      (ops, id, precondition) => ops.update({ id, patch: { title: "Third" }, ...precondition }),
    ],
    [
      "restore",
      (ops, id, precondition) => ops.restore({ id, patch: { title: "Third" }, ...precondition }),
    ],
    ["delete", (ops, id, precondition) => ops.delete(id, precondition)],
    ["restoreVersion", (ops, id, precondition) => ops.restoreVersion(id, 0n, precondition)],
  ];

  describe.each(writes)("%s", (_name, write) => {
    it.effect("writes when the expected version is the head", () =>
      Effect.gen(function* () {
        const { chain, ops, actAs, id } = yield* atHeadOne();
        const written = yield* actAs(as(member), write(ops, id, { expectedVersion: 1n }));
        expect(written.version).toBe(2n);
        expect(chain.rows()).toHaveLength(3);
      }),
    );

    it.effect("writes nothing on a stale version, failing StaleVersion with the head", () =>
      Effect.gen(function* () {
        const { chain, ops, actAs, id } = yield* atHeadOne();
        const before = chain.rows();
        const exit = yield* Effect.exit(actAs(as(member), write(ops, id, { expectedVersion: 0n })));
        expect(Option.getOrUndefined(Exit.findErrorOption(exit))).toMatchObject({
          _tag: "StaleVersion",
          type: "posts",
          id,
          expected: 0n,
          current: 1n,
        });
        expect(chain.rows()).toEqual(before);
      }),
    );

    it.effect("without one, writes over whatever the head is", () =>
      Effect.gen(function* () {
        const { chain, ops, actAs, id } = yield* atHeadOne();
        const written = yield* actAs(as(member), write(ops, id, {}));
        expect(written.version).toBe(2n);
        expect(chain.rows()).toHaveLength(3);
      }),
    );

    it.effect("gates first: a caller who may not write learns Forbidden, never the head", () =>
      Effect.gen(function* () {
        const { chain, ops, actAs, id } = yield* atHeadOne();
        expect(
          yield* tagOf(actAs(as(otherMember), write(ops, id, { expectedVersion: 0n }))),
        ).toEqual(Option.some("Forbidden"));
        expect(chain.rows()).toHaveLength(2);
      }),
    );
  });

  it.effect("the handlers thread it through, and a stale write neither caches nor evicts", () =>
    Effect.gen(function* () {
      const { ops, actAs, id } = yield* atHeadOne();
      const cached = MutableHashMap.make<Array<readonly [string, unknown]>>([id, "cached"]);
      const handlers = subtypeHandlers(ops, {
        inTransaction: Effect.succeed(false),
        transact: (effect) => effect,
        cache: Option.some({
          set: (key, resource) => Effect.sync(() => void MutableHashMap.set(cached, key, resource)),
          delete: (key) => Effect.sync(() => void MutableHashMap.remove(cached, key)),
        }),
      });
      const stale = { expectedVersion: 0n };
      expect(
        yield* tagOf(actAs(as(member), handlers.update({ id, patch: { title: "x" }, ...stale }))),
      ).toEqual(Option.some("StaleVersion"));
      expect(yield* tagOf(actAs(as(member), handlers.delete(id, stale)))).toEqual(
        Option.some("StaleVersion"),
      );
      expect(
        yield* tagOf(actAs(as(member), handlers.restoreVersion({ id, version: 0n, ...stale }))),
      ).toEqual(Option.some("StaleVersion"));
      expect(MutableHashMap.get(cached, id)).toEqual(Option.some("cached"));
      const updated = yield* actAs(
        as(member),
        handlers.update({ id, patch: { title: "Third" }, expectedVersion: 1n }),
      );
      expect(MutableHashMap.get(cached, id)).toEqual(updated.resource);
      yield* actAs(as(member), handlers.restoreVersion({ id, version: 0n, expectedVersion: 2n }));
      yield* actAs(as(member), handlers.delete(id, { expectedVersion: 3n }));
      expect(MutableHashMap.has(cached, id)).toBe(false);
    }),
  );
});

describe("defineSubtype — a reference leaf", () => {
  it.effect("writes at the corpus rung; reads are public", () =>
    Effect.gen(function* () {
      const chain = makeInMemoryVersionChain("taxa");
      const leaves = makeInMemoryLeafStore(chain, { columns: ["name"], now: NOW });
      let viewer: Viewer = as(member);
      const ops = defineSubtype({
        type: "taxa",
        access: { kind: "reference" },
        chain,
        leaves,
        viewer: Effect.sync(() => viewer),
        policy: gardeneriaPolicy,
        followers: nobody,
        toResource: (row: LeafRow) => ({ id: row.id }),
      });
      expect(yield* tagOf(ops.create({ id: Option.none(), state: { name: "Quercus" } }))).toEqual(
        Option.some("Forbidden"),
      );
      viewer = as(contributor);
      const { id } = yield* ops.create({ id: Option.none(), state: { name: "Quercus" } });
      expect(HashMap.size(leaves.owners())).toBe(0);
      viewer = anonymous;
      expect(yield* tagOf(ops.get(id))).toEqual(Option.none());
    }),
  );
});
const asc = (column: string): ListOrder => ({ column, direction: "asc" });

const desc = (column: string): ListOrder => ({ column, direction: "desc" });

const byText = (ids: ReadonlyArray<string>) => Array.sort(ids, Order.String);

/** A request whose `orderBy` is `value`, as an unchecked caller might send it. */
const unchecked = (value: Schema.Json) => {
  const order: Pick<ListRequest, "orderBy"> = { orderBy: [] };
  Reflect.set(order, "orderBy", value);
  return order;
};
const isoDate = (iso: string) => DateTime.toDate(DateTime.makeUnsafe(iso));

// ── List ordering ────────────────────────────────────────

/** One seeded node: its caller-chosen id, its state and whether it is tombstoned. */
interface OrderSeed {
  readonly id: string;
  readonly state: ChainState;
  readonly deleted: boolean;
}
const orderSeed = (id: string, state: ChainState, deleted = false): OrderSeed => ({
  id,
  state,
  deleted,
});

describe("defineSubtype — list ordering", () => {
  type Keys = ReadonlyArray<ListOrder>;
  /** Who lists, whether they asked for tombstones, and the page window. */
  interface Ask {
    readonly who: Viewer;
    readonly includeDeleted: boolean;
    readonly limit: number;
    readonly offset: number;
  }
  const everything: Ask = { who: anonymous, includeDeleted: false, limit: 100, offset: 0 }; /**
   * A reference leaf with a `visibility` column (`public` unless a seed
   * says otherwise), seeded straight through the chain with caller-chosen
   * ids so the `id` tiebreak is checkable, a log of every query the store
   * receives and a count of the viewer's reads. `sortable` is the leaf's
   * allow-list, forwarded as given (`undefined` included).
   */
  const ranked = (
    seeds: ReadonlyArray<OrderSeed>,
    leaf: Pick<SubtypeDefinition<LeafRow, LeafRow, never, never>, "sortable"> = {},
  ) =>
    Effect.gen(function* () {
      const chain = makeInMemoryVersionChain("taxa");
      const store = makeInMemoryLeafStore(chain, {
        columns: ["title", "rank", "publishedAt", "visibility"],
        now: NOW,
      });
      const queries: Array<Parameters<typeof store.list>[0]> = [];
      let viewer: Viewer = anonymous;
      let viewerReads = 0;
      const ops = defineSubtype({
        ...leaf,
        type: "taxa",
        access: { kind: "reference" },
        chain,
        leaves: {
          ...store,
          list: (query) =>
            Effect.suspend(() => {
              queries.push(query);
              return store.list(query);
            }),
        },
        viewer: Effect.sync(() => {
          viewerReads += 1;
          return viewer;
        }),
        policy: gardeneriaPolicy,
        followers: nobody,
        toResource: (row: LeafRow) => row,
      });
      const versions = defineVersionChain("taxa", chain);
      yield* Effect.forEach(
        seeds,
        ({ id, state, deleted }) =>
          Effect.andThen(
            versions.create({
              id: Option.some(id),
              state: { visibility: "public", ...state },
              actorId: Option.none(),
            }),
            deleted ? versions.delete(id, Option.none()) : Effect.void,
          ),
        { concurrency: 1, discard: true },
      );

      /** One page, as `ask.who`; `order` carries `orderBy`, or leaves it out. */
      const page = (order: Pick<ListRequest, "orderBy">, ask: Ask = everything) =>
        Effect.suspend(() => {
          viewer = ask.who;
          return ops.list({
            limit: ask.limit,
            offset: ask.offset,
            includeDeleted: ask.includeDeleted,
            where: always,
            ...order,
          });
        });
      const ids = (orderBy: Keys, who: Viewer = anonymous) =>
        Effect.map(page({ orderBy }, { ...everything, who }), (listed) =>
          listed.rows.map((row) => row.id),
        );
      return { page, ids, queries, viewerReads: () => viewerReads };
    });

  it.effect("keeps the default order, id ascending, when the order is absent, null or empty", () =>
    Effect.gen(function* () {
      const { page, queries } = yield* ranked([
        orderSeed("c", { rank: 1 }),
        orderSeed("a", { rank: 3 }),
        orderSeed("b", { rank: 2 }),
      ]);
      // `null`, as an unchecked caller might send it, is the same as absent.
      const nullOrder: Pick<ListRequest, "orderBy"> = {};
      Reflect.set(nullOrder, "orderBy", null);
      const listed = yield* Effect.all([page({}), page(nullOrder), page({ orderBy: [] })], {
        concurrency: 1,
      });
      expect(listed.map((each) => each.rows.map((row) => row.id))).toEqual([
        ["a", "b", "c"],
        ["a", "b", "c"],
        ["a", "b", "c"],
      ]);
      expect(queries.map((query) => query.orderBy)).toEqual([[], [], []]);
    }),
  );

  it.effect("orders by one key in either direction, NULL and absent last in both", () =>
    Effect.gen(function* () {
      const { ids } = yield* ranked([
        orderSeed("a", { rank: 2 }),
        orderSeed("b", { rank: null }),
        orderSeed("c", { rank: 10 }),
        orderSeed("d", {}),
        orderSeed("e", { rank: -1 }),
      ]);
      // Numerically (10 after 2), not as text; NULL and absent tie, so `id` orders them.
      expect(yield* ids([asc("rank")])).toEqual(["e", "a", "c", "b", "d"]);
      expect(yield* ids([desc("rank")])).toEqual(["c", "a", "e", "b", "d"]);
    }),
  );

  it.effect(
    "sorts NaN after every number, as PostgreSQL's float8 does, and false before true",
    () =>
      Effect.gen(function* () {
        const { ids } = yield* ranked([
          orderSeed("a", { rank: Number.NaN, title: true }),
          orderSeed("b", { rank: Number.POSITIVE_INFINITY, title: false }),
          orderSeed("c", { rank: null, title: null }),
          orderSeed("d", { rank: Number.NEGATIVE_INFINITY, title: true }),
          orderSeed("e", { rank: Number.NaN, title: false }),
        ]);
        expect(yield* ids([asc("rank")])).toEqual(["d", "b", "a", "e", "c"]);
        expect(yield* ids([desc("rank")])).toEqual(["a", "e", "b", "d", "c"]);
        expect(yield* ids([asc("title")])).toEqual(["b", "e", "a", "d", "c"]);
        expect(yield* ids([desc("title")])).toEqual(["a", "d", "b", "e", "c"]);
      }),
  );

  it.effect("orders by two keys, the second breaking the first's ties, then id", () =>
    Effect.gen(function* () {
      const { ids } = yield* ranked([
        orderSeed("a", { title: "Oak", rank: 1 }),
        orderSeed("b", { title: "Ash", rank: 1 }),
        orderSeed("c", { title: "Oak", rank: 2 }),
        orderSeed("d", { title: "Ash", rank: 1 }),
        orderSeed("e", { title: null, rank: 2 }),
      ]);
      expect(yield* ids([asc("title"), desc("rank")])).toEqual(["b", "d", "c", "a", "e"]);
      expect(yield* ids([desc("title"), asc("rank")])).toEqual(["a", "c", "b", "d", "e"]);
      expect(yield* ids([desc("rank"), asc("title")])).toEqual(["c", "e", "b", "d", "a"]);
    }),
  );

  it.effect(
    'compares strings by code point, as COLLATE "C" does, astral characters after the BMP',
    () =>
      Effect.gen(function* () {
        const { ids } = yield* ranked([
          orderSeed("a", { title: "\u{1F600}" }),
          orderSeed("b", { title: "�" }),
          orderSeed("c", { title: "a" }),
          orderSeed("d", { title: "B" }),
          orderSeed("e", { title: "" }),
        ]);
        // UTF-16's `<` would put U+1F600 (a surrogate pair from U+D83D) before U+FFFD.
        expect(yield* ids([asc("title")])).toEqual(["e", "d", "c", "b", "a"]);
        expect(yield* ids([desc("title")])).toEqual(["a", "b", "c", "d", "e"]);
      }),
  );

  it.effect("compares dates by instant", () =>
    Effect.gen(function* () {
      const { ids } = yield* ranked([
        orderSeed("a", { publishedAt: isoDate("2026-01-02T00:00:00.000Z") }),
        orderSeed("b", { publishedAt: isoDate("2025-12-31T23:59:59.999Z") }),
        orderSeed("c", { publishedAt: null }),
        orderSeed("d", { publishedAt: isoDate("2026-01-02T00:00:00.001Z") }),
      ]);
      expect(yield* ids([asc("publishedAt")])).toEqual(["b", "a", "d", "c"]);
      expect(yield* ids([desc("publishedAt")])).toEqual(["d", "a", "b", "c"]);
    }),
  );

  it.effect("closes every order with id, so pages never skip or repeat a row across a tie", () =>
    Effect.gen(function* () {
      const order = ["h", "c", "f", "a", "g", "b", "e", "d", "i"];
      const { page, ids } = yield* ranked(
        Array.map(order, (id, index) =>
          orderSeed(id, { rank: index % 3 === 0 ? null : index % 2, title: "same" }),
        ),
      );
      const offsets = Array.makeBy(Math.ceil(order.length / 2), (index) => index * 2);
      const orders: ReadonlyArray<Keys> = [
        [],
        [asc("rank")],
        [desc("rank")],
        [asc("title"), desc("rank")],
      ];
      const paged = yield* Effect.forEach(
        orders,
        (orderBy) =>
          Effect.all(
            {
              whole: page({ orderBy }),
              pages: Effect.forEach(
                offsets,
                (offset) => page({ orderBy }, { ...everything, limit: 2, offset }),
                { concurrency: 1 },
              ),
            },
            { concurrency: 1 },
          ),
        { concurrency: 1 },
      );
      expect(paged).toHaveLength(orders.length);
      Array.forEach(paged, ({ whole, pages }) => {
        const stitched = Array.flatMap(pages, (each) => each.rows.map((row) => row.id));
        expect(stitched).toEqual(whole.rows.map((row) => row.id));
        expect(Array.dedupe(stitched)).toHaveLength(order.length);
        expect(Array.map(pages, (each) => each.total)).toEqual(
          Array.map(offsets, () => order.length),
        );
      });
      // Within a tie, id ascending: every row has the same title.
      expect(yield* ids([asc("title")])).toEqual(byText(order));
    }),
  );

  it.effect("refuses a column the view does not declare, before the store is read", () =>
    Effect.gen(function* () {
      const { page, queries } = yield* ranked([orderSeed("a", { rank: 1, secret: "x" })]);
      // A direction outside the type, as an unchecked caller might send it.
      const sideways = asc("rank");
      Reflect.set(sideways, "direction", "sideways");
      const refused = yield* Effect.forEach(
        [[asc("secret")], [asc("rank"), desc("rank; DROP TABLE taxa")], [sideways]],
        (orderBy) => Effect.flip(page({ orderBy })),
        { concurrency: 1 },
      );
      expect(refused).toEqual([
        new InvalidListOrder({ type: "taxa", column: "secret" }),
        new InvalidListOrder({ type: "taxa", column: "rank; DROP TABLE taxa" }),
        new InvalidListOrder({ type: "taxa", column: "rank" }),
      ]);
      expect(queries).toEqual([]);
    }),
  );

  it.effect("hands the store each column once, rebuilt to its column and direction", () =>
    Effect.gen(function* () {
      const { ids, queries } = yield* ranked([orderSeed("a", { rank: 1 })]);
      const extra = { ...desc("rank"), raw: "DESC NULLS FIRST" };
      yield* ids([extra, asc("title"), asc("rank"), desc("title")]);
      expect(queries.map((query) => query.orderBy)).toEqual([[desc("rank"), asc("title")]]);
    }),
  );

  it.effect("compares bigints by value, past a double's precision", () =>
    Effect.gen(function* () {
      const big = 2n ** 64n;
      const { ids } = yield* ranked([
        orderSeed("a", { rank: big + 1n }),
        orderSeed("b", { rank: big }),
        orderSeed("c", { rank: null }),
        orderSeed("d", { rank: 0n }),
        orderSeed("e", { rank: -1n }),
      ]);
      // As doubles, 2^64 and 2^64 + 1 tie, and `id` would put `a` first.
      expect(yield* ids([asc("rank")])).toEqual(["e", "d", "b", "a", "c"]);
      expect(yield* ids([desc("rank")])).toEqual(["a", "b", "d", "e", "c"]);
    }),
  );

  it.effect('closes the order with id by code point, as uuid or a COLLATE "C" text id sorts', () =>
    Effect.gen(function* () {
      const { ids } = yield* ranked([
        orderSeed("\u{1F600}", { title: "same" }),
        orderSeed("�", { title: "same" }),
        orderSeed("z", { title: "same" }),
      ]);
      // UTF-16's `<` would put U+1F600 (a surrogate pair from U+D83D) before U+FFFD.
      const expected = ["z", "�", "\u{1F600}"];
      expect(yield* ids([])).toEqual(expected);
      expect(yield* ids([asc("title")])).toEqual(expected);
    }),
  );

  it.effect("checks the order before the viewer is read", () =>
    Effect.gen(function* () {
      const { page, queries, viewerReads } = yield* ranked([orderSeed("a", { rank: 1 })]);
      const refused = yield* Effect.flip(page({ orderBy: [asc("secret")] }));
      expect(refused).toEqual(new InvalidListOrder({ type: "taxa", column: "secret" }));
      expect(viewerReads()).toBe(0);
      expect(queries).toEqual([]);
      yield* page({ orderBy: [asc("rank")] });
      expect(viewerReads()).toBe(1);
    }),
  );

  it.effect("refuses an order not shaped as one with InvalidListOrder, never a defect", () =>
    Effect.gen(function* () {
      const { page, queries, viewerReads } = yield* ranked([orderSeed("a", { title: "Oak" })]);
      const refused = yield* Effect.forEach(
        [
          [{ column: 42, direction: "asc" }],
          // A sortable column with no direction: refused, never defaulted to `asc`.
          [{ column: "title" }],
          [null],
          ["title"],
          "title",
          { column: "title", direction: "asc" },
          42,
        ],
        (orderBy) => Effect.flip(page(unchecked(orderBy))),
        { concurrency: 1 },
      );
      expect(refused).toEqual([
        new InvalidListOrder({ type: "taxa", column: "" }),
        new InvalidListOrder({ type: "taxa", column: "title" }),
        new InvalidListOrder({ type: "taxa", column: "" }),
        new InvalidListOrder({ type: "taxa", column: "" }),
        new InvalidListOrder({ type: "taxa", column: "" }),
        // An object where an array belongs: the caller's own column, still refused.
        new InvalidListOrder({ type: "taxa", column: "title" }),
        new InvalidListOrder({ type: "taxa", column: "" }),
      ]);
      expect(queries).toEqual([]);
      expect(viewerReads()).toBe(0);
    }),
  );

  it.effect(
    "sorts only by a declared sortable allow-list, refusing a declared column outside it",
    () =>
      Effect.gen(function* () {
        const seeds = [
          orderSeed("a", { title: "Oak", rank: 2 }),
          orderSeed("b", { title: "Ash", rank: 1 }),
          orderSeed("c", { title: "Elm", rank: 3 }),
        ];
        const { ids, page, queries, viewerReads } = yield* ranked(seeds, {
          sortable: ["title", "id"],
        });
        expect(yield* ids([asc("title")])).toEqual(["b", "c", "a"]);
        expect(yield* ids([desc("id")])).toEqual(["c", "b", "a"]);
        const refused = yield* Effect.forEach(
          [[asc("rank")], [asc("title"), desc("visibility")], [asc("secret")]],
          (orderBy) => Effect.flip(page({ orderBy })),
          { concurrency: 1 },
        );
        expect(refused).toEqual([
          new InvalidListOrder({ type: "taxa", column: "rank" }),
          new InvalidListOrder({ type: "taxa", column: "visibility" }),
          new InvalidListOrder({ type: "taxa", column: "secret" }),
        ]);
        // Only the two admitted orders reached the viewer and the store.
        expect(viewerReads()).toBe(2);
        expect(queries.map((query) => query.orderBy)).toEqual([[asc("title")], [desc("id")]]);
      }),
  );

  it.effect(
    "throws SubtypeDeclarationError when a sortable entry is not a column of the view",
    () =>
      Effect.gen(function* () {
        const refused = yield* Effect.exit(ranked([], { sortable: ["title", "secret"] }));
        const defect = Exit.isFailure(refused) ? Cause.squash(refused.cause) : undefined;
        expect(defect).toBeInstanceOf(SubtypeDeclarationError);
        expect(String(defect)).toContain(
          "taxa: sortable names 'secret', which is not a column of the view",
        );
        // An empty list is a valid declaration: nothing but the default order.
        const { page } = yield* ranked([orderSeed("a", {})], { sortable: [] });
        expect(yield* Effect.flip(page({ orderBy: [asc("id")] }))).toEqual(
          new InvalidListOrder({ type: "taxa", column: "id" }),
        );
        expect((yield* page({})).rows.map((row) => row.id)).toEqual(["a"]);
      }),
  );

  it.effect("without a sortable list, every declared view column sorts", () =>
    Effect.gen(function* () {
      const columns = ["id", "action", "ownerId", "title", "rank", "publishedAt", "visibility"];
      const listed = yield* Effect.all(
        Array.map([{}, {}], (leaf) =>
          Effect.gen(function* () {
            const { page, queries } = yield* ranked([orderSeed("a", { rank: 1 })], leaf);
            yield* Effect.forEach(columns, (column) => page({ orderBy: [desc(column)] }), {
              concurrency: 1,
            });

            return queries.map((query) => query.orderBy);
          }),
        ),
        { concurrency: "unbounded" },
      );
      expect(listed).toEqual([
        Array.map(columns, (column) => [desc(column)]),
        Array.map(columns, (column) => [desc(column)]),
      ]);
    }),
  );

  it.effect(
    "never changes membership or the total: the privacy, soft-delete and where filters apply as before (SEC-AUTH-ENUM-001)",
    () =>
      Effect.gen(function* () {
        const { page, ids } = yield* ranked([
          orderSeed("a", { rank: 3, title: "Oak", visibility: "public" }),
          orderSeed("b", { rank: 1, title: "Ash", visibility: "private" }),
          orderSeed("c", { rank: null, title: "Elm", visibility: "public" }),
          orderSeed("d", { rank: 2, title: "Yew", visibility: "public" }, true),
          orderSeed("e", { rank: 0, title: "Fir", visibility: "followers" }),
          orderSeed("f", { rank: 4, title: "Box", visibility: "public" }),
        ]);
        const orders: ReadonlyArray<Keys> = [
          [],
          [asc("rank")],
          [desc("rank")],
          [asc("title")],
          [desc("visibility"), asc("rank")],
          [asc("id")],
          [desc("id")],
        ];
        const cases = [
          { who: anonymous, includeDeleted: false, members: ["a", "c", "f"] },
          { who: as(member), includeDeleted: true, members: ["a", "c", "f"] },
          { who: as(moderator), includeDeleted: false, members: ["a", "b", "c", "e", "f"] },
          { who: as(moderator), includeDeleted: true, members: ["a", "b", "c", "d", "e", "f"] },
        ];
        const seen = yield* Effect.forEach(
          cases,
          ({ who, includeDeleted }) =>
            Effect.forEach(
              orders,
              (orderBy) =>
                Effect.all(
                  {
                    all: page({ orderBy }, { ...everything, who, includeDeleted }),
                    // A one-row page reports the same unpaged total.
                    one: page({ orderBy }, { who, includeDeleted, limit: 1, offset: 1 }),
                  },
                  { concurrency: 1 },
                ),
              { concurrency: 1 },
            ),
          { concurrency: 1 },
        );
        expect(
          seen.map((byOrder) =>
            byOrder.map(({ all, one }) => [
              byText(all.rows.map((row) => row.id)),
              all.total,
              one.total,
            ]),
          ),
        ).toEqual(
          cases.map(({ members }) => orders.map(() => [members, members.length, members.length])),
        );
        // The anonymous reader's order sorts only what it may see: the hidden ranks 0–2 leave no gap to probe.
        expect(yield* ids([asc("rank")])).toEqual(["a", "f", "c"]);
      }),
  );

  it.effect(
    "orders inside the caller's own where, and on an owned leaf inside the read scope",
    () =>
      Effect.gen(function* () {
        const { ops, actAs, post } = ownedPosts();
        const open = yield* post("public");
        const hidden = yield* post("private");
        const theirs = yield* post("public", otherMember);
        const listed = (who: Viewer, orderBy: Keys, where: ListFilter = always) =>
          Effect.map(
            actAs(who, ops.list({ limit: 50, offset: 0, includeDeleted: false, where, orderBy })),
            ({ rows, total }) => ({ ids: byText(rows.map((row) => row.id)), total }),
          );
        const orders: ReadonlyArray<Keys> = [
          [asc("ownerId")],
          [desc("ownerId")],
          [desc("visibility")],
        ];
        const seen = yield* Effect.forEach(
          orders,
          (orderBy) =>
            Effect.all(
              [
                listed(anonymous, orderBy),
                listed(as(member), orderBy),
                listed(as(member), orderBy, eq("visibility", "private")),
              ],
              { concurrency: 1 },
            ),
          { concurrency: 1 },
        );
        expect(seen).toEqual(
          Array.map(orders, () => [
            { ids: byText([open, theirs]), total: 2 },
            { ids: byText([open, hidden, theirs]), total: 3 },
            { ids: [hidden], total: 1 },
          ]),
        );
        const ordered = yield* actAs(
          as(member),
          ops.list({
            limit: 50,
            offset: 0,
            includeDeleted: false,
            where: always,
            orderBy: [desc("ownerId")],
          }),
        );
        // `u-other` sorts after `u-member`; the member's two rows tie, so `id` orders them.
        expect(ordered.rows.map((row) => row.id)).toEqual([theirs, ...byText([open, hidden])]);
      }),
  );
});

// ── get ≡ list, end to end, over every row state ─────────────────────

type Seeded = ColumnValue | typeof ABSENT;

/**
 * One seeded node: its creating account (and so its owner), its state, and
 * whether it is tombstoned. An `unstamped` node loses the factory's owner
 * stamp after it is seeded, so its owner column is whatever its state
 * carries under `ownerId` (no key when absent).
 */
interface Seed {
  readonly owner: ViewerAccount;
  readonly state: { readonly [column: string]: Seeded };
  readonly deleted: boolean;
  readonly unstamped?: boolean;
}

/** What one viewer's three reads answer for one seeded row. */
interface RowReads {
  readonly row: string;
  readonly listed: boolean;
  /** `get`'s error tag; none when the row reads. */
  readonly got: Option.Option<string>;
  readonly many: boolean;
  /** Under `searchScopeFilter`, read straight from the store. */
  readonly searched: boolean;
  /** Kept by `hydrateSearchHits`, given every seeded id as a hit. */
  readonly hydrated: boolean;
}

/** A seeded column for a test name: a string quoted, so `"false"` never reads as `false`. */
const showColumn = (seed: Seed, column: string): string =>
  Option.match(Record.get(seed.state, column), {
    onNone: () => "absent",
    onSome: (value) =>
      value === ABSENT ? "absent" : Predicate.isString(value) ? `"${value}"` : showValue(value),
  });

const labelOf = (seed: Seed): string =>
  `visibility ${showColumn(seed, "visibility")}, draft ${showColumn(seed, "draft")}, owner ${seed.unstamped === true ? showColumn(seed, "ownerId") : seed.owner.id}${Record.has(seed.state, "curatorId") ? `, curator ${showColumn(seed, "curatorId")}` : ""}${Record.has(seed.state, "groupId") ? `, group ${showColumn(seed, "groupId")}` : ""}${seed.deleted ? ", deleted" : ""}`;

/** A leaf over the in-memory seams, seeded through the factory's own `create` and `delete`. */
const seededLeaf = (
  access: LeafAccess,
  columns: ReadonlyArray<string>,
  policy: AccessPolicy,
  seeds: ReadonlyArray<Seed>,
  followers: FollowerSeam<never, never> = follows,
) => {
  const chain = makeInMemoryVersionChain("leaves");
  const leaves = makeInMemoryLeafStore(chain, { columns, now: NOW });
  let viewer: Viewer = anonymous;
  const ops = defineSubtype({
    type: "leaves",
    access,
    chain,
    leaves,
    viewer: Effect.sync(() => viewer),
    policy,
    followers,
    toResource: (row: LeafRow) => ({ id: row.id }),
  });
  const actAs = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = who;
      return effect;
    });
  const seeding = Effect.forEach(
    seeds,
    (seed) =>
      actAs(
        as(seed.owner),
        ops.create({
          id: Option.none(),
          state: Record.filterMap(seed.state, (value) =>
            value === ABSENT ? Result.failVoid : Result.succeed(value),
          ),
        }),
      ).pipe(
        Effect.tap(({ id }) =>
          seed.deleted ? actAs(as(seed.owner), ops.delete(id)) : Effect.void,
        ),
        Effect.tap(({ id }) =>
          Effect.sync(() => {
            if (seed.unstamped === true) leaves.dropOwner(id);
          }),
        ),
        Effect.map(({ id }) => id),
      ),
    // One at a time: `actAs` swaps the one viewer the leaf reads.
    { concurrency: 1 },
  );
  /** Every seeded row as one viewer's reads answer it; `list` asks for tombstones, which `get` shows the rung. */
  const reads = (who: Viewer, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const page = yield* actAs(
        who,
        ops.list({ limit: 1000, offset: 0, includeDeleted: true, where: always }),
      );
      const listed = HashSet.fromIterable(page.rows.map((row) => row.id));
      const many = yield* actAs(who, ops.getMany(ids));
      // The search scope over the store itself: no factory gate in between.
      const scoped = yield* leaves.list({
        where: searchScopeFilter({ access, columns: leaves.columns, policy, followers }, who, {
          includeDeleted: true,
          where: always,
        }),
        orderBy: [],
        limit: 1000,
        offset: 0,
      });
      const searched = HashSet.fromIterable(scoped.rows.map((row) => row.id));
      // A poisoned index: every seeded id is a hit, hidden ones included.
      const hydrated = yield* actAs(
        who,
        hydrateSearchHits(
          ops,
          ids.map((id) => ({ id })),
        ),
      );
      const kept = HashSet.fromIterable(hydrated.map(({ hit }) => hit.id));
      return yield* Effect.forEach(
        Array.zip(seeds, ids),
        ([seed, id]) =>
          actAs(who, ops.get(id)).pipe(
            Effect.match({
              onFailure: (error) => Option.some(error._tag),
              onSuccess: () => Option.none<string>(),
            }),
            Effect.map((got): RowReads => ({
              row: labelOf(seed),
              listed: HashSet.has(listed, id),
              got,
              many: HashMap.has(many, id),
              searched: HashSet.has(searched, id),
              hydrated: HashSet.has(kept, id),
            })),
          ),
        { concurrency: 1 },
      );
    });
  return Effect.map(seeding, (ids) => ({ reads: (who: Viewer) => reads(who, ids) }));
};

/** Every read agrees with `list`: a listed row reads, and an unlisted one is `NodeNotFound`. */
const expectAgreement = (reads: ReadonlyArray<RowReads>) =>
  expect(reads).toEqual(
    reads.map((read) => ({
      ...read,
      got: read.listed ? Option.none() : Option.some("NodeNotFound"),
      many: read.listed,
      searched: read.listed,
      hydrated: read.listed,
    })),
  );

/** Each row as `[listed, read by get]`. */
const shownTo = (leaf: Effect.Success<ReturnType<typeof seededLeaf>>, who: Viewer) =>
  Effect.gen(function* () {
    return (yield* leaf.reads(who)).map((read) => [read.listed, Option.isNone(read.got)] as const);
  });

/** The labels of the rows `list` showed. */
const listedRows = (reads: ReadonlyArray<RowReads>) =>
  reads.filter((read) => read.listed).map((read) => read.row);

const matrixViewers: ReadonlyArray<readonly [string, Viewer]> = [
  ["anonymous", anonymous],
  ["the owner", as(member)],
  ["a follower", as(follower)],
  ["a stranger", as(otherMember)],
  ["a contributor", as(contributor)],
  ["a moderator", as(moderator)],
  ["an admin", as(admin)],
];
const matrixPolicies: ReadonlyArray<readonly [string, AccessPolicy]> = [
  ["gardeneria", gardeneriaPolicy],
  ["website", websitePolicy],
];
/** The enum, a value outside it, `null`, and no key at all. */
const visibilities: ReadonlyArray<Seeded> = [
  "public",
  "followers",
  "private",
  "friends",
  null,
  ABSENT,
];
/** The two booleans, `null`, a stringly `"false"`, and no key at all. */
const drafts: ReadonlyArray<Seeded> = [false, true, null, "false", ABSENT];

/** Every variant × policy × viewer, as `it.each` rows. */
const matrix = <Variant extends object>(variants: ReadonlyArray<Variant>) =>
  Array.flatMap(variants, (variant) =>
    Array.flatMap(matrixPolicies, ([policyName, policy]) =>
      Array.map(matrixViewers, ([viewerName, viewer]) => ({
        ...variant,
        policyName,
        policy,
        viewerName,
        viewer,
      })),
    ),
  );

describe("defineSubtype — get / getMany never serve a row list hides (SEC-AUTH-ENUM-001)", () => {
  const hidden = [false, false] as const;
  const shown = [true, true] as const;

  it.effect("a reference row at `followers` or out of the enum is public to neither read", () =>
    Effect.gen(function* () {
      const leaf = yield* seededLeaf({ kind: "reference" }, ["visibility"], gardeneriaPolicy, [
        { owner: contributor, state: { visibility: "followers" }, deleted: false },
        { owner: contributor, state: { visibility: "friends" }, deleted: false },
      ]);
      const strangers = [anonymous, as(member), as(follower), as(contributor)];
      expect(
        yield* Effect.forEach(strangers, (who) => shownTo(leaf, who), { concurrency: "unbounded" }),
      ).toEqual(strangers.map(() => [hidden, hidden]));
      expect(yield* shownTo(leaf, as(moderator))).toEqual([shown, shown]);
    }),
  );

  it.effect("an owned row whose draft is `null` or absent is a draft to both reads", () =>
    Effect.gen(function* () {
      const leaf = yield* seededLeaf(
        ownedAccess({ draft: true }),
        ["visibility", "draft"],
        gardeneriaPolicy,
        [
          { owner: member, state: { visibility: "public", draft: null }, deleted: false },
          { owner: member, state: { visibility: "public" }, deleted: false },
        ],
      );
      const strangers = [anonymous, as(follower), as(otherMember), as(contributor)];
      expect(
        yield* Effect.forEach(strangers, (who) => shownTo(leaf, who), { concurrency: "unbounded" }),
      ).toEqual(strangers.map(() => [hidden, hidden]));
      const privileged = [as(member), as(moderator)];
      expect(
        yield* Effect.forEach(privileged, (who) => shownTo(leaf, who), {
          concurrency: "unbounded",
        }),
      ).toEqual(privileged.map(() => [shown, shown]));
    }),
  );

  describe("an owned leaf: visibility × draft × owner × tombstone, for every viewer", () => {
    const seeds: ReadonlyArray<Seed> = Array.flatMap(visibilities, (visibility) =>
      Array.flatMap(drafts, (draft) =>
        Array.flatMap([member, otherMember], (owner) =>
          Array.map([false, true], (deleted) => ({
            owner,
            state: { title: "t", visibility, draft },
            deleted,
          })),
        ),
      ),
    );

    it.effect(
      "is not vacuous: the anonymous read only the live, public, explicitly published rows",
      () =>
        Effect.gen(function* () {
          const leaf = yield* seededLeaf(
            ownedAccess({ draft: true }),
            ["title", "visibility", "draft"],
            gardeneriaPolicy,
            seeds,
          );
          const open = seeds
            .filter(
              (seed) =>
                seed.state["visibility"] === "public" &&
                seed.state["draft"] === false &&
                !seed.deleted,
            )
            .map(labelOf);
          expect(open).toHaveLength(2);
          expect(listedRows(yield* leaf.reads(anonymous))).toEqual(open);
          expect(listedRows(yield* leaf.reads(as(moderator)))).toEqual(seeds.map(labelOf));
        }),
    );

    it.effect.each(
      matrix([
        {
          variant: "with a draft column",
          access: ownedAccess({ draft: true }),
          columns: ["title", "visibility", "draft"],
        },
        {
          variant: "without a draft column",
          access: ownedAccess(),
          columns: ["title", "visibility", "draft"],
        },
      ]),
    )("$variant, $policyName policy, for $viewerName", ({ access, columns, policy, viewer }) =>
      Effect.gen(function* () {
        const leaf = yield* seededLeaf(access, columns, policy, seeds);
        expectAgreement(yield* leaf.reads(viewer));
      }),
    );

    // The declaration names a column the view lacks: the list fails closed, so
    // must the row — no read shows anything, whoever asks.
    it.effect.each(
      matrix([
        {
          variant: "declaring a draft column the view lacks",
          access: ownedAccess({ draft: true }),
          columns: ["title", "visibility"],
        },
        {
          variant: "over a view without its visibility column",
          access: ownedAccess(),
          columns: ["title"],
        },
        {
          variant: "declaring an owner column the view lacks",
          access: { ...ownedAccess({ draft: true }), ownerColumn: "authorId" },
          columns: ["title", "visibility", "draft"],
        },
      ]),
    )(
      "$variant reads nothing, $policyName policy, for $viewerName",
      ({ access, columns, policy, viewer }) =>
        Effect.gen(function* () {
          const leaf = yield* seededLeaf(access, columns, policy, seeds);
          const reads = yield* leaf.reads(viewer);
          expectAgreement(reads);
          expect(
            reads.filter((read) => read.listed || read.many || Option.isNone(read.got)),
          ).toEqual([]);
        }),
    );
  });

  describe("a reference leaf: visibility × tombstone, for every viewer", () => {
    const seeds: ReadonlyArray<Seed> = Array.flatMap(visibilities, (visibility) =>
      Array.map([false, true], (deleted) => ({
        owner: admin,
        state: { name: "n", visibility },
        deleted,
      })),
    );

    it.effect("is not vacuous: the anonymous read only the live, exactly public row", () =>
      Effect.gen(function* () {
        const leaf = yield* seededLeaf(
          { kind: "reference" },
          ["name", "visibility"],
          gardeneriaPolicy,
          seeds,
        );
        const open = seeds
          .filter((seed) => seed.state["visibility"] === "public" && !seed.deleted)
          .map(labelOf);
        expect(open).toHaveLength(1);
        expect(listedRows(yield* leaf.reads(anonymous))).toEqual(open);
        expect(listedRows(yield* leaf.reads(as(moderator)))).toEqual(seeds.map(labelOf));
      }),
    );

    it.effect.each(
      matrix([
        { variant: "with a visibility column", columns: ["name", "visibility"] },
        { variant: "over a view without a visibility column", columns: ["name"] },
      ]),
    )("$variant, $policyName policy, for $viewerName", ({ columns, policy, viewer }) =>
      Effect.gen(function* () {
        const leaf = yield* seededLeaf({ kind: "reference" }, columns, policy, seeds);
        expectAgreement(yield* leaf.reads(viewer));
      }),
    );
  });

  describe("a reference leaf with a followers column: visibility × curator × tombstone, for every viewer", () => {
    const curated: Extract<LeafAccess, { kind: "reference" }> = {
      kind: "reference",
      followersOfColumn: "curatorId",
    };
    /** `member` is followed by `follower`; the rest name nobody anyone follows, or no account at all. */
    const curators: ReadonlyArray<Seeded> = [member.id, otherMember.id, null, ABSENT, 42];
    const seeds: ReadonlyArray<Seed> = Array.flatMap(visibilities, (visibility) =>
      Array.flatMap(curators, (curatorId) =>
        Array.map([false, true], (deleted) => ({
          owner: admin,
          state: { name: "n", visibility, curatorId },
          deleted,
        })),
      ),
    );
    const live = seeds.filter((seed) => !seed.deleted);
    const publicRows = live.filter((seed) => seed.state["visibility"] === "public").map(labelOf);

    it.effect(
      "is not vacuous: the named account and its follower read its live followers rows, and nobody else below the rung does",
      () =>
        Effect.gen(function* () {
          const leaf = yield* seededLeaf(
            curated,
            ["name", "visibility", "curatorId"],
            gardeneriaPolicy,
            seeds,
          );
          expect(listedRows(yield* leaf.reads(as(follower)))).toEqual(
            live
              .filter(
                (seed) =>
                  seed.state["visibility"] === "public" ||
                  (seed.state["visibility"] === "followers" &&
                    seed.state["curatorId"] === member.id),
              )
              .map(labelOf),
          );
          // Each account the column names reads its own followers rows, never its private ones.
          const named = [member, otherMember];
          expect(
            yield* Effect.forEach(
              named,
              (account) =>
                Effect.gen(function* () {
                  return listedRows(yield* leaf.reads(as(account)));
                }),
              { concurrency: "unbounded" },
            ),
          ).toEqual(
            named.map((account) =>
              live
                .filter(
                  (seed) =>
                    seed.state["visibility"] === "public" ||
                    (seed.state["visibility"] === "followers" &&
                      seed.state["curatorId"] === account.id),
                )
                .map(labelOf),
            ),
          );
          const strangers = [anonymous, as(contributor)];
          expect(
            yield* Effect.forEach(
              strangers,
              (viewer) =>
                Effect.gen(function* () {
                  return listedRows(yield* leaf.reads(viewer));
                }),
              { concurrency: "unbounded" },
            ),
          ).toEqual(strangers.map(() => publicRows));
          expect(listedRows(yield* leaf.reads(as(moderator)))).toEqual(seeds.map(labelOf));
        }),
    );

    it.effect(
      "the named account reads its own followers row, not its private row, without following anybody",
      () =>
        Effect.gen(function* () {
          const leaf = yield* seededLeaf(
            curated,
            ["name", "visibility", "curatorId"],
            gardeneriaPolicy,
            Array.map(["followers", "private"] as const, (visibility) => ({
              owner: admin,
              state: { name: "n", visibility, curatorId: otherMember.id },
              deleted: false,
            })),
            nobody,
          );
          const reads = yield* leaf.reads(as(otherMember));
          expectAgreement(reads);
          expect(yield* shownTo(leaf, as(otherMember))).toEqual([
            [true, true],
            [false, false],
          ]);
          expect(yield* shownTo(leaf, as(member))).toEqual([
            [false, false],
            [false, false],
          ]);
        }),
    );

    it.effect("a declared column the view lacks opens no followers row, fail closed", () =>
      Effect.gen(function* () {
        const leaf = yield* seededLeaf(curated, ["name", "visibility"], gardeneriaPolicy, seeds);
        const reads = yield* leaf.reads(as(follower));
        expectAgreement(reads);
        expect(listedRows(reads)).toEqual(publicRows);
      }),
    );

    it.effect("asks the follower seam only about a string", () =>
      Effect.gen(function* () {
        const asked: Array<unknown> = [];
        const recording: FollowerSeam<never, never> = {
          isFollower: (followerId, ownerId) =>
            Effect.sync(() => {
              asked.push(ownerId);
              return followerId === follower.id && ownerId === member.id;
            }),
          following: follows.following,
        };
        const leaf = yield* seededLeaf(
          curated,
          ["name", "visibility", "curatorId"],
          gardeneriaPolicy,
          seeds,
          recording,
        );
        expectAgreement(yield* leaf.reads(as(follower)));
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.filter((ownerId) => !Predicate.isString(ownerId))).toEqual([]);
      }),
    );

    it.effect.each(
      matrix([
        {
          variant: "declaring a column the view carries",
          access: curated,
          columns: ["name", "visibility", "curatorId"],
        },
        {
          variant: "declaring a column the view lacks",
          access: curated,
          columns: ["name", "visibility"],
        },
        {
          variant: "declaring none",
          access: { kind: "reference" } as const,
          columns: ["name", "visibility", "curatorId"],
        },
        {
          variant: "over a view without a visibility column",
          access: curated,
          columns: ["name", "curatorId"],
        },
      ]),
    )("$variant, $policyName policy, for $viewerName", ({ access, columns, policy, viewer }) =>
      Effect.gen(function* () {
        const leaf = yield* seededLeaf(access, columns, policy, seeds);
        expectAgreement(yield* leaf.reads(viewer));
      }),
    );
  });
});

describe("defineSubtype — a `group` row reads to its group's members", () => {
  /** `follower` belongs to `g-1`; nobody belongs to anything else. */
  const memberships = makeInMemoryMembershipStore();
  beforeAll(() =>
    memberships.add({ groupId: "g-1", accountId: follower.id, role: "member", at: NOW }),
  );
  const audience: FollowerSeam<never, never> = {
    ...follows,
    ...audienceSeam(memberships),
  };
  /** A group, another, `null` (a deleted group, its column cleared), a non-string, no key at all. */
  const groupIds: ReadonlyArray<Seeded> = ["g-1", "g-2", null, 7, ABSENT];
  const groupVisibilities: ReadonlyArray<Seeded> = ["public", "group", "private"];
  const ownedSeeds: ReadonlyArray<Seed> = Array.flatMap(groupVisibilities, (visibility) =>
    Array.flatMap([false, true], (draft) =>
      Array.flatMap(groupIds, (groupId) =>
        Array.flatMap([member, otherMember], (owner) =>
          Array.map([false, true], (deleted): Seed => ({
            owner,
            state: { title: "t", visibility, draft, groupId },
            deleted,
          })),
        ),
      ),
    ),
  );
  const referenceSeeds: ReadonlyArray<Seed> = Array.flatMap(groupVisibilities, (visibility) =>
    Array.flatMap(groupIds, (groupId) =>
      Array.map([false, true], (deleted): Seed => ({
        // The admin reads every row, so the seeding `delete` passes the read gate.
        owner: admin,
        state: { visibility, groupId },
        deleted,
      })),
    ),
  );
  const ownedColumns = ["title", "visibility", "draft", "groupId"];
  const referenceAccess: LeafAccess = { kind: "reference", groupColumn: "groupId" };
  const viewersWithMember = [...matrixViewers, ["a group member", as(follower)] as const];
  const cases = Array.flatMap(
    [
      {
        variant: "an owned leaf, with the audience seam",
        access: ownedAccess({ draft: true, group: true }),
        columns: ownedColumns,
        seeds: ownedSeeds,
        seam: audience,
      },
      {
        variant: "an owned leaf, without the audience seam",
        access: ownedAccess({ draft: true, group: true }),
        columns: ownedColumns,
        seeds: ownedSeeds,
        seam: follows,
      },
      {
        variant: "an owned leaf declaring a group column the view lacks",
        access: ownedAccess({ draft: true, group: true }),
        columns: ["title", "visibility", "draft"],
        seeds: ownedSeeds,
        seam: audience,
      },
      {
        variant: "an owned leaf declaring no group column",
        access: ownedAccess({ draft: true }),
        columns: ownedColumns,
        seeds: ownedSeeds,
        seam: audience,
      },
      {
        variant: "a reference leaf, with the audience seam",
        access: referenceAccess,
        columns: ["visibility", "groupId"],
        seeds: referenceSeeds,
        seam: audience,
      },
      {
        variant: "a reference leaf declaring a group column the view lacks",
        access: referenceAccess,
        columns: ["visibility"],
        seeds: referenceSeeds,
        seam: audience,
      },
    ],
    (variant) =>
      Array.flatMap(matrixPolicies, ([policyName, policy]) =>
        Array.map(viewersWithMember, ([viewerName, viewer]) => ({
          ...variant,
          policyName,
          policy,
          viewerName,
          viewer,
        })),
      ),
  );

  it.effect.each(cases)(
    "$variant, $policyName policy, for $viewerName",
    ({ access, columns, seeds, seam, policy, viewer }) =>
      Effect.gen(function* () {
        const leaf = yield* seededLeaf(access, columns, policy, seeds, seam);
        expectAgreement(yield* leaf.reads(viewer));
      }),
  );

  const isOpenGroupRow = (seed: Seed) =>
    seed.state["visibility"] === "group" && seed.state["groupId"] === "g-1";

  it.effect(
    "is not vacuous: on an owned leaf the member reads exactly the live, published rows public or shared with their group",
    () =>
      Effect.gen(function* () {
        const leaf = yield* seededLeaf(
          ownedAccess({ draft: true, group: true }),
          ownedColumns,
          gardeneriaPolicy,
          ownedSeeds,
          audience,
        );
        const open = ownedSeeds
          .filter(
            (seed) =>
              !seed.deleted &&
              seed.state["draft"] === false &&
              (seed.state["visibility"] === "public" || isOpenGroupRow(seed)),
          )
          .map(labelOf);
        expect(open.filter((label) => label.includes('group "g-1"'))).toHaveLength(4);
        expect(listedRows(yield* leaf.reads(as(follower)))).toEqual(open);
        // A stranger reads no `group` row; the owner reads all of their own, a
        // deleted group's included (`private` to them).
        expect(
          listedRows(yield* leaf.reads(as(otherMember))).filter((label) =>
            label.startsWith('visibility "group"'),
          ),
        ).toEqual(
          ownedSeeds
            .filter(
              (seed) =>
                seed.owner === otherMember && !seed.deleted && seed.state["visibility"] === "group",
            )
            .map(labelOf),
        );
      }),
  );

  it.effect(
    "is not vacuous: on a reference leaf the member reads the group rows of their group, a stranger none",
    () =>
      Effect.gen(function* () {
        const leaf = yield* seededLeaf(
          referenceAccess,
          ["visibility", "groupId"],
          gardeneriaPolicy,
          referenceSeeds,
          audience,
        );
        const live = referenceSeeds.filter((seed) => !seed.deleted);
        expect(listedRows(yield* leaf.reads(as(follower)))).toEqual(
          live
            .filter((seed) => seed.state["visibility"] === "public" || isOpenGroupRow(seed))
            .map(labelOf),
        );
        expect(listedRows(yield* leaf.reads(as(otherMember)))).toEqual(
          live.filter((seed) => seed.state["visibility"] === "public").map(labelOf),
        );
      }),
  );

  it("a group row is never cache-serveable (CACHE-AUTH-005)", () => {
    expect(
      isPubliclyServeable(
        { attributes: { visibility: "group", draft: false, groupId: "g-1" } },
        { owned: true },
      ),
    ).toBe(false);
  });

  it("declares the group column only when asked, by its conventional name", () => {
    expect(ownedAccess({ group: false })).toEqual(ownedAccess());
    expect(ownedAccess({ group: true }).groupColumn).toBe("groupId");
  });

  it("renders the reference group arm only for a column the view carries", () => {
    const scope = readScopeFor(as(follower), gardeneriaPolicy, audience);
    expect(
      referencePrivacyFilter(
        as(follower),
        gardeneriaPolicy,
        viewOf("visibility", "groupId"),
        Option.some({ access: { kind: "reference", groupColumn: "groupId" }, followers: audience }),
      ),
    ).toEqual(
      or(
        eq("visibility", "public"),
        and(eq("visibility", "group"), isIn("groupId", memberValues(["g-1"]))),
      ),
    );
    expect(scope.kind).toBe("member");
    expect(
      referencePrivacyFilter(
        as(follower),
        gardeneriaPolicy,
        viewOf("visibility"),
        Option.some({ access: { kind: "reference", groupColumn: "groupId" }, followers: audience }),
      ),
    ).toEqual(eq("visibility", "public"));
  });
});
const invite = (memberships: ReturnType<typeof makeInMemoryMembershipStore>) =>
  memberships.invite({
    groupId: "g-1",
    accountId: follower.id,
    role: "admin",
    invitedBy: member.id,
    at: NOW,
  });

const sharedWithG1 = (labels: ReadonlyArray<string>) =>
  labels.filter((label) => label.includes('visibility "group"') && label.includes('"g-1"'));

describe("defineSubtype — a pending group invitation reads nothing a `group` row exposes", () => {
  const groupSeeds: ReadonlyArray<Seed> = Array.flatMap(
    ["public", "group", "private"],
    (visibility) =>
      Array.map(["g-1", "g-2"], (groupId): Seed => ({
        owner: member,
        state: { title: "t", visibility, draft: false, groupId },
        deleted: false,
      })),
  );
  const columns = ["title", "visibility", "draft", "groupId"];
  it.effect(
    "hidden to the pending invitee in get, getMany and list; open once accepted; hidden after leaving or a revoke",
    () =>
      Effect.gen(function* () {
        const memberships = makeInMemoryMembershipStore();
        const seam: FollowerSeam<never, never> = {
          ...follows,
          ...audienceSeam(memberships),
        };
        const leaf = yield* seededLeaf(
          ownedAccess({ draft: true, group: true }),
          columns,
          gardeneriaPolicy,
          groupSeeds,
          seam,
        );
        const readsAs = () =>
          Effect.gen(function* () {
            const reads = yield* leaf.reads(as(follower));

            expectAgreement(reads);
            return sharedWithG1(listedRows(reads));
          });
        yield* invite(memberships);
        expect(yield* readsAs()).toEqual([]);
        yield* memberships.accept("g-1", follower.id, NOW);
        expect(yield* readsAs()).toHaveLength(1);
        yield* memberships.remove("g-1", follower.id);
        expect(yield* readsAs()).toEqual([]);
        yield* invite(memberships);
        yield* memberships.removeInvitation("g-1", follower.id);
        expect(yield* readsAs()).toEqual([]);
      }),
  );
});

describe("defineSubtype — an owner column holding no string is no owner", () => {
  /** Accounts whose ids are what `String` makes of a `NULL`, an absent key and `42`. */
  const nullId: ViewerAccount = { id: "null", role: "user" };
  const undefinedId: ViewerAccount = { id: "undefined", role: "user" };
  const fortyTwo: ViewerAccount = { id: "42", role: "user" };
  /** A seam under which each of them follows all of those ids, recording what it is asked. */
  const strings = [nullId.id, undefinedId.id, fortyTwo.id];
  const asked: Array<string> = [];
  const fans: FollowerSeam<never, never> = {
    isFollower: (followerId, ownerId) =>
      Effect.sync(() => {
        asked.push(ownerId);
        return strings.includes(followerId) && strings.includes(ownerId);
      }),
    following: (followerId) => memberValues(strings.includes(followerId) ? strings : []),
  };

  const owners: ReadonlyArray<Seeded> = [null, ABSENT, 42];
  const seeds: ReadonlyArray<Seed> = Array.flatMap(owners, (ownerId) =>
    Array.flatMap(["public", "followers", "private"] as const, (visibility) =>
      Array.map([false, true], (draft) => ({
        owner: member,
        state: { title: "t", visibility, draft, ownerId },
        deleted: false,
        unstamped: true,
      })),
    ),
  );
  /** The one row each viewer may see: public, published, whoever owns it. */
  const open = seeds
    .filter((seed) => seed.state["visibility"] === "public" && seed.state["draft"] === false)
    .map(labelOf);

  const viewers: ReadonlyArray<readonly [string, Viewer]> = [
    ["anonymous", anonymous],
    ['an account whose id is "null"', as(nullId)],
    ['an account whose id is "undefined"', as(undefinedId)],
    ['an account whose id is "42"', as(fortyTwo)],
    ["a member", as(member)],
  ];

  it.effect.each(
    Array.flatMap(matrixPolicies, ([policyName, policy]) =>
      Array.map(viewers, ([viewerName, viewer]) => ({ policyName, policy, viewerName, viewer })),
    ),
  )(
    "matches no viewer and asks no follower, $policyName policy, for $viewerName",
    ({ policy, viewer }) =>
      Effect.gen(function* () {
        asked.length = 0;
        const leaf = yield* seededLeaf(
          ownedAccess({ draft: true }),
          ["title", "visibility", "draft"],
          policy,
          seeds,
          fans,
        );
        const reads = yield* leaf.reads(viewer);
        expectAgreement(reads);
        expect(listedRows(reads)).toEqual(open);
        expect(asked).toEqual([]);
      }),
  );

  describe("a reference leaf's followers column holding no string names nobody", () => {
    const curated: Extract<LeafAccess, { kind: "reference" }> = {
      kind: "reference",
      followersOfColumn: "curatorId",
    };
    const referenceSeeds: ReadonlyArray<Seed> = Array.flatMap(owners, (curatorId) =>
      Array.map(["public", "followers", "private"] as const, (visibility) => ({
        owner: admin,
        state: { name: "n", visibility, curatorId },
        deleted: false,
      })),
    );
    const publicRows = referenceSeeds
      .filter((seed) => seed.state["visibility"] === "public")
      .map(labelOf);
    const seams: ReadonlyArray<readonly [string, FollowerSeam<never, never>]> = [
      ["each follows the coerced ids", fans],
      ["nobody follows anybody", nobody],
    ];

    it.effect.each(
      Array.flatMap(seams, ([seamName, seam]) =>
        Array.map(viewers, ([viewerName, viewer]) => ({ seamName, seam, viewerName, viewer })),
      ),
    )("matches no viewer and asks no follower, $seamName, for $viewerName", ({ seam, viewer }) =>
      Effect.gen(function* () {
        asked.length = 0;
        const leaf = yield* seededLeaf(
          curated,
          ["name", "visibility", "curatorId"],
          gardeneriaPolicy,
          referenceSeeds,
          seam,
        );
        const reads = yield* leaf.reads(viewer);
        expectAgreement(reads);
        expect(listedRows(reads)).toEqual(publicRows);
        expect(asked).toEqual([]);
      }),
    );

    it.effect(
      'is not vacuous: a followers column holding the string "null" is that account\'s',
      () =>
        Effect.gen(function* () {
          const leaf = yield* seededLeaf(
            curated,
            ["name", "visibility", "curatorId"],
            gardeneriaPolicy,
            [
              {
                owner: admin,
                state: { name: "n", visibility: "followers", curatorId: "null" },
                deleted: false,
              },
            ],
            nobody,
          );
          expect(yield* shownTo(leaf, as(nullId))).toEqual([[true, true]]);
          expect(yield* shownTo(leaf, as(undefinedId))).toEqual([[false, false]]);
        }),
    );
  });

  it.effect("still shows every row to the view-private rung", () =>
    Effect.gen(function* () {
      const leaf = yield* seededLeaf(
        ownedAccess({ draft: true }),
        ["title", "visibility", "draft"],
        gardeneriaPolicy,
        seeds,
        fans,
      );
      const reads = yield* leaf.reads(as(moderator));
      expectAgreement(reads);
      expect(listedRows(reads)).toEqual(seeds.map(labelOf));
    }),
  );

  it.effect('is not vacuous: an owner column holding the string "null" is that account\'s', () =>
    Effect.gen(function* () {
      asked.length = 0;
      const leaf = yield* seededLeaf(
        ownedAccess({ draft: true }),
        ["title", "visibility", "draft"],
        gardeneriaPolicy,
        [
          {
            owner: member,
            state: { title: "t", visibility: "private", draft: true, ownerId: "null" },
            deleted: false,
            unstamped: true,
          },
          {
            owner: member,
            state: { title: "t", visibility: "followers", draft: false, ownerId: "null" },
            deleted: false,
            unstamped: true,
          },
        ],
        fans,
      );
      expect(yield* shownTo(leaf, as(nullId))).toEqual([
        [true, true],
        [true, true],
      ]);
      // `"42"` follows `"null"`: the seam is asked, and its answer is the read's.
      expect(yield* shownTo(leaf, as(fortyTwo))).toEqual([
        [false, false],
        [true, true],
      ]);
      expect(asked).toContain("null");
    }),
  );
});
const roleIn =
  (...roles: ReadonlyArray<string>) =>
  (account: ViewerAccount) =>
    roles.includes(account.role);

const failureTag = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.match(effect, {
    onFailure: (error) => Option.some(error._tag),
    onSuccess: () => Option.none<string>(),
  });

// ── A reference row's write and history gates answer as `get` does ────

describe("defineSubtype — a reference leaf's write and history gates answer a hidden row as get does", () => {
  /** Roles that split the view rungs apart: each corpus writer holds at most one of them. */
  const curator: ViewerAccount = { id: "u-curator", role: "curator" };
  const archivist: ViewerAccount = {
    id: "u-archivist",
    role: "archivist",
  }; /** The corpus rung without, with view-private only, with view-deleted only, and with both. */
  const splitPolicy: AccessPolicy = {
    canWriteCorpus: roleIn("contributor", "curator", "archivist", "moderator", "admin"),
    canViewPrivate: roleIn("curator", "moderator", "admin"),
    canViewDeleted: roleIn("archivist", "moderator", "admin"),
    canModerate: roleIn("moderator", "admin"),
  };
  const policies: ReadonlyArray<readonly [string, AccessPolicy]> = [
    ["split", splitPolicy],
    ...matrixPolicies,
  ];
  const viewers: ReadonlyArray<readonly [string, Viewer]> = [
    ["anonymous", anonymous],
    ["a member below the corpus rung", as(member)],
    ["a contributor (corpus rung, no view rung)", as(contributor)],
    ["a curator (corpus rung, view-private)", as(curator)],
    ["an archivist (corpus rung, view-deleted)", as(archivist)],
    ["a moderator", as(moderator)],
    ["an admin", as(admin)],
  ];

  /** One reference row: its label, state and whether it is tombstoned. */
  interface RefSeed {
    readonly label: string;
    readonly state: { readonly [column: string]: ColumnValue };
    readonly deleted: boolean;
  }
  const seeds: ReadonlyArray<RefSeed> = [
    { label: "public", state: { name: "n", visibility: "public" }, deleted: false },
    { label: "private", state: { name: "n", visibility: "private" }, deleted: false },
    { label: "followers", state: { name: "n", visibility: "followers" }, deleted: false },
    {
      label: "followers of the member",
      state: { name: "n", visibility: "followers", curatorId: member.id },
      deleted: false,
    },
    {
      label: "followers of another",
      state: { name: "n", visibility: "followers", curatorId: otherMember.id },
      deleted: false,
    },
    {
      label: "private, curated by the member",
      state: { name: "n", visibility: "private", curatorId: member.id },
      deleted: false,
    },
    {
      label: "tombstoned followers of the member",
      state: { name: "n", visibility: "followers", curatorId: member.id },
      deleted: true,
    },
    { label: "out of the enum", state: { name: "n", visibility: "friends" }, deleted: false },
    { label: "null visibility", state: { name: "n", visibility: null }, deleted: false },
    {
      label: "public draft",
      state: { name: "n", visibility: "public", draft: true },
      deleted: false,
    },
    { label: "tombstoned public", state: { name: "n", visibility: "public" }, deleted: true },
    { label: "tombstoned private", state: { name: "n", visibility: "private" }, deleted: true },
  ];

  /**
   * Every gated operation. The history reads run twice: at version `0n`,
   * which every seeded row has, and at {@link ABSENT_VERSION}, which none
   * has, so a chain lookup that ran before the gate would answer a hidden
   * row `VersionNotFound` where a missing id answers `NodeNotFound`.
   * `compare` runs with the absent version on either side.
   */
  const operations = [
    "update",
    "restore",
    "delete",
    "getVersion",
    "restoreVersion",
    "compare",
    "getVersion absent",
    "restoreVersion absent",
    "compare absent from",
    "compare absent to",
  ] as const;
  type Operation = (typeof operations)[number];
  /** A version no seeded row reaches. */
  const ABSENT_VERSION = 99n;
  const absentVersion = (operation: Operation) =>
    operation === "getVersion absent" ||
    operation === "restoreVersion absent" ||
    operation === "compare absent from" ||
    operation === "compare absent to";
  /** The operations that write nothing: a refusal they answer can only be the gate's. */
  const historyReads = HashSet.make<ReadonlyArray<Operation>>(
    "getVersion",
    "compare",
    "getVersion absent",
    "compare absent from",
    "compare absent to",
  );

  /** A leaf declaring the followers column the `curatorId` seeds fill. */
  const curated: Extract<LeafAccess, { kind: "reference" }> = {
    kind: "reference",
    followersOfColumn: "curatorId",
  };
  /** The corpus writer without a view rung follows `member`: the followers arm is its only way in. */
  const corpusFollowers = makeInMemoryFollowers([[contributor.id, [member.id]]]);

  /** A fresh reference leaf seeded (by an admin) with every row, plus a missing id. */
  const referenceLeaf = (
    policy: AccessPolicy,
    columns: ReadonlyArray<string>,
    access: Extract<LeafAccess, { kind: "reference" }>,
  ) => {
    const chain = makeInMemoryVersionChain("terms");
    const leaves = makeInMemoryLeafStore(chain, { columns, now: NOW });
    let viewer: Viewer = anonymous;
    /** How many versions the operations have read: a history read past a refusing gate shows here. */
    let snapshotReads = 0;
    const ops = defineSubtype({
      type: "terms",
      access,
      chain: {
        ...chain,
        getVersion: (id, version) =>
          Effect.suspend(() => {
            snapshotReads += 1;
            return chain.getVersion(id, version);
          }),
      },
      leaves,
      // Yields first, as a real session lookup does: a history read forked
      // beside the gate would then run before the gate refuses.
      viewer: Effect.andThen(
        Effect.yieldNow,
        Effect.sync(() => viewer),
      ),
      policy,
      followers: corpusFollowers,
      toResource: (row: LeafRow) => ({ id: row.id, name: row["name"] }),
    });
    const actAs = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
      Effect.suspend(() => {
        viewer = who;
        return effect;
      });
    const seeding = Effect.forEach(
      seeds,
      (seed) =>
        actAs(as(admin), ops.create({ id: Option.none(), state: seed.state })).pipe(
          Effect.tap(({ id }) => (seed.deleted ? actAs(as(admin), ops.delete(id)) : Effect.void)),
          Effect.map(({ id }) => [seed.label, id] as const),
        ),
      { concurrency: 1 },
    );
    return Effect.map(seeding, (ids) => ({
      chain,
      ops,
      actAs,
      snapshotReads: () => snapshotReads,
      ids: [...ids, ["missing", "missing"] as const],
    }));
  };

  type Leaf = Effect.Success<ReturnType<typeof referenceLeaf>>;

  const invoke = (
    leaf: Leaf,
    operation: Operation,
    id: string,
  ): Effect.Effect<unknown, { readonly _tag: string }> =>
    Match.value(operation).pipe(
      Match.when("update", () => leaf.ops.update({ id, patch: { name: "rewritten" } })),
      Match.when("restore", () => leaf.ops.restore({ id, patch: { name: "revived" } })),
      Match.when("delete", () => leaf.ops.delete(id)),
      Match.when("getVersion", () => leaf.ops.getVersion(id, 0n)),
      Match.when("restoreVersion", () => leaf.ops.restoreVersion(id, 0n)),
      Match.when("compare", () => leaf.ops.compare(id, 0n, 0n)),
      Match.when("getVersion absent", () => leaf.ops.getVersion(id, ABSENT_VERSION)),
      Match.when("restoreVersion absent", () => leaf.ops.restoreVersion(id, ABSENT_VERSION)),
      Match.when("compare absent from", () => leaf.ops.compare(id, ABSENT_VERSION, 0n)),
      Match.when("compare absent to", () => leaf.ops.compare(id, 0n, ABSENT_VERSION)),
      Match.exhaustive,
    );
  /**
   * What `get` implies for `operation` on a row: the gate's answer for a
   * caller below the rung, `get`'s `NodeNotFound` for a row it hides, and
   * otherwise the chain's own answer (only `update` refuses a tombstone,
   * and a history read at an absent version is `VersionNotFound` only for a
   * row `get` serves).
   */
  const implied = (
    viewer: Viewer,
    policy: AccessPolicy,
    got: Option.Option<string>,
    operation: Operation,
    tombstoned: boolean,
  ): Option.Option<string> =>
    Option.match(viewer, {
      onNone: () => Option.some("Unauthorized"),
      onSome: (account) => {
        if (!policy.canWriteCorpus(account)) return Option.some("Forbidden");
        if (Option.isSome(got)) return got;
        if (absentVersion(operation)) return Option.some("VersionNotFound");
        return operation === "update" && tombstoned ? Option.some("NodeNotFound") : Option.none();
      },
    });

  /** Every row × operation as one viewer gets it: `get`'s answer, the operation's, and whether the chain grew. */
  const probe = (
    policy: AccessPolicy,
    columns: ReadonlyArray<string>,
    viewer: Viewer,
    access: Extract<LeafAccess, { kind: "reference" }> = { kind: "reference" },
  ) =>
    Effect.forEach(
      Array.flatMap(operations, (operation) =>
        Array.map([...seeds.map((seed) => seed.label), "missing"], (label) => ({
          operation,
          label,
        })),
      ),
      ({ operation, label }) =>
        Effect.gen(function* () {
          // A fresh leaf per probe: a write that lands changes the row.
          const leaf = yield* referenceLeaf(policy, columns, access);
          const id = yield* Option.match(
            Array.findFirst(leaf.ids, ([seeded]) => seeded === label),
            {
              onNone: () => Effect.die(`no seeded row labelled ${label}`),
              onSome: ([, seededId]) => Effect.succeed(seededId),
            },
          );
          const got = yield* leaf.actAs(viewer, failureTag(leaf.ops.get(id)));
          const before = leaf.chain.rows().length;
          const readBefore = leaf.snapshotReads();
          const answer = yield* leaf.actAs(viewer, failureTag(invoke(leaf, operation, id)));

          const tombstoned = seeds.some((seed) => seed.label === label && seed.deleted);
          return {
            operation,
            label,
            answer,
            implied: implied(viewer, policy, got, operation, tombstoned),
            wrote: leaf.chain.rows().length > before,
            read: leaf.snapshotReads() > readBefore,
            got,
          };
        }),
      { concurrency: 1 },
    );

  const columnVariants: ReadonlyArray<
    readonly [string, ReadonlyArray<string>, Extract<LeafAccess, { kind: "reference" }>]
  > = [
    [
      "with a visibility column",
      ["name", "visibility", "draft", "curatorId"],
      { kind: "reference" },
    ],
    [
      "over a view without a visibility column",
      ["name", "draft", "curatorId"],
      { kind: "reference" },
    ],
    ["declaring a followers column", ["name", "visibility", "draft", "curatorId"], curated],
    ["declaring a followers column the view lacks", ["name", "visibility", "draft"], curated],
  ];

  it.effect.each(
    Array.flatMap(columnVariants, ([variant, columns, access]) =>
      Array.flatMap(policies, ([policyName, policy]) =>
        Array.map(viewers, ([viewerName, viewer]) => ({
          variant,
          columns,
          access,
          policyName,
          policy,
          viewerName,
          viewer,
        })),
      ),
    ),
  )("$variant, $policyName policy, for $viewerName", ({ columns, access, policy, viewer }) =>
    Effect.gen(function* () {
      const results = yield* probe(policy, columns, viewer, access);
      expect(results.map(({ operation, label, answer }) => ({ operation, label, answer }))).toEqual(
        results.map(({ operation, label, implied: expected }) => ({
          operation,
          label,
          answer: expected,
        })),
      );
      // A refused operation writes nothing.
      expect(results.filter((result) => Option.isSome(result.answer) && result.wrote)).toEqual([]);
      // A history read the gate refuses reads no version.
      expect(
        results.filter(
          (result) =>
            HashSet.has(historyReads, result.operation) &&
            Option.exists(result.answer, (tag) => tag !== "VersionNotFound") &&
            result.read,
        ),
      ).toEqual([]);
    }),
  );

  const splitAnswers = (who: ViewerAccount) =>
    Effect.gen(function* () {
      return Record.fromEntries(
        (yield* probe(splitPolicy, ["name", "visibility", "draft"], as(who))).map(
          (result) => [`${result.operation} ${result.label}`, result.answer] as const,
        ),
      );
    });

  it.effect(
    "is not vacuous: a corpus writer without the view rungs reaches no hidden row, and the rungs restore access",
    () =>
      Effect.gen(function* () {
        const hiddenFromContributor = HashSet.make(
          "private",
          "followers",
          "followers of the member",
          "followers of another",
          "private, curated by the member",
          "tombstoned followers of the member",
          "out of the enum",
          "null visibility",
          "tombstoned public",
          "tombstoned private",
          "missing",
        );
        // Every operation on every row: only the two rows `get` serves it reach the chain.
        expect(yield* splitAnswers(contributor)).toEqual(
          Record.fromEntries(
            Array.flatMap(operations, (operation) =>
              Array.map([...seeds.map((seed) => seed.label), "missing"], (label) => [
                `${operation} ${label}`,
                HashSet.has(hiddenFromContributor, label)
                  ? Option.some("NodeNotFound")
                  : absentVersion(operation)
                    ? Option.some("VersionNotFound")
                    : Option.none(),
              ]),
            ),
          ),
        );
        // view-private opens the live private rows, but no tombstone …
        const curatorAnswers = yield* splitAnswers(curator);
        expect(curatorAnswers["getVersion private"]).toEqual(Option.none());
        expect(curatorAnswers["update private"]).toEqual(Option.none());
        expect(curatorAnswers["restore tombstoned public"]).toEqual(Option.some("NodeNotFound"));
        expect(curatorAnswers["getVersion tombstoned private"]).toEqual(
          Option.some("NodeNotFound"),
        );
        // … view-deleted opens the public tombstone, but not a private one …
        const archivistAnswers = yield* splitAnswers(archivist);
        expect(archivistAnswers["restore tombstoned public"]).toEqual(Option.none());
        expect(archivistAnswers["delete tombstoned public"]).toEqual(Option.none());
        expect(archivistAnswers["getVersion tombstoned public"]).toEqual(Option.none());
        expect(archivistAnswers["restore tombstoned private"]).toEqual(Option.some("NodeNotFound"));
        expect(archivistAnswers["getVersion private"]).toEqual(Option.some("NodeNotFound"));
        // … and a moderator, holding both, reaches every existing row.
        const moderatorAnswers = yield* splitAnswers(moderator);
        expect(moderatorAnswers["restore tombstoned private"]).toEqual(Option.none());
        expect(moderatorAnswers["getVersion tombstoned private"]).toEqual(Option.none());
        expect(moderatorAnswers["restoreVersion private"]).toEqual(Option.none());
        expect(moderatorAnswers["getVersion missing"]).toEqual(Option.some("NodeNotFound"));
        // An absent version is no oracle: hidden and missing rows answer alike.
        expect(curatorAnswers["getVersion absent tombstoned public"]).toEqual(
          Option.some("NodeNotFound"),
        );
        expect(curatorAnswers["restoreVersion absent private"]).toEqual(
          Option.some("VersionNotFound"),
        );
        expect(archivistAnswers["restoreVersion absent private"]).toEqual(
          Option.some("NodeNotFound"),
        );
        expect(archivistAnswers["getVersion absent missing"]).toEqual(Option.some("NodeNotFound"));
        expect(moderatorAnswers["getVersion absent tombstoned private"]).toEqual(
          Option.some("VersionNotFound"),
        );
        // compare answers each row as getVersion does, whichever side is absent.
        expect(curatorAnswers["compare private"]).toEqual(Option.none());
        expect(curatorAnswers["compare absent from private"]).toEqual(
          Option.some("VersionNotFound"),
        );
        expect(curatorAnswers["compare absent to tombstoned public"]).toEqual(
          Option.some("NodeNotFound"),
        );
        expect(archivistAnswers["compare absent from private"]).toEqual(
          Option.some("NodeNotFound"),
        );
        expect(archivistAnswers["compare tombstoned public"]).toEqual(Option.none());
        expect(moderatorAnswers["compare absent to tombstoned private"]).toEqual(
          Option.some("VersionNotFound"),
        );
        expect(moderatorAnswers["compare absent from missing"]).toEqual(
          Option.some("NodeNotFound"),
        );
      }),
  );

  it.effect(
    "is not vacuous: a declared followers column opens its followers rows to a following corpus writer, and nothing else",
    () =>
      Effect.gen(function* () {
        const answers = (who: ViewerAccount) =>
          Effect.gen(function* () {
            return Record.fromEntries(
              (yield* probe(
                splitPolicy,
                ["name", "visibility", "draft", "curatorId"],
                as(who),
                curated,
              )).map((result) => [`${result.operation} ${result.label}`, result.answer] as const),
            );
          });
        const contributorAnswers = yield* answers(contributor);
        const rowsByAnswer = [
          ["followers of the member", Option.none()],
          ["followers of another", Option.some("NodeNotFound")],
          ["followers", Option.some("NodeNotFound")],
          ["private, curated by the member", Option.some("NodeNotFound")],
          ["tombstoned followers of the member", Option.some("NodeNotFound")],
        ] as const;
        const gated = [
          "update",
          "restore",
          "delete",
          "getVersion",
          "restoreVersion",
          "compare",
        ] as const;
        const pairs = Array.flatMap(gated, (operation) =>
          Array.map(rowsByAnswer, ([label, answer]) => [`${operation} ${label}`, answer] as const),
        );
        expect(pairs.map(([key]) => [key, contributorAnswers[key]])).toEqual(pairs);
        // The account the column names, below the corpus rung, still meets the rung first.
        const memberAnswers = yield* answers(member);
        expect(memberAnswers["update followers of the member"]).toEqual(Option.some("Forbidden"));
        // The same writer without the declaration is shut out.
        const undeclared = Record.fromEntries(
          (yield* probe(
            splitPolicy,
            ["name", "visibility", "draft", "curatorId"],
            as(contributor),
          )).map((result) => [`${result.operation} ${result.label}`, result.answer] as const),
        );
        expect(undeclared["update followers of the member"]).toEqual(Option.some("NodeNotFound"));
      }),
  );
});

describe("subtypeHandlers — the handlers seam", () => {
  it.effect(
    "writes every mutation through the cache inside the write boundary, and evicts on delete",
    () =>
      Effect.gen(function* () {
        const { ops, actAs, post } = ownedPosts();
        const cached = MutableHashMap.empty<string, unknown>();
        const log: Array<string> = [];
        const handlers = subtypeHandlers(ops, {
          inTransaction: Effect.succeed(false),
          transact: (effect) =>
            Effect.andThen(
              Effect.sync(() => log.push("transact")),
              effect,
            ),
          cache: Option.some({
            set: (id, resource) => Effect.sync(() => void MutableHashMap.set(cached, id, resource)),
            delete: (id) => Effect.sync(() => void MutableHashMap.remove(cached, id)),
          }),
        });
        const id = yield* post("public");
        const updated = yield* actAs(
          as(member),
          handlers.update({ id, patch: { title: "Cached" } }),
        );
        expect(readBack(updated)).toMatchObject({ id, title: "Cached" });
        expect(MutableHashMap.get(cached, id)).toEqual(updated.resource);
        const restored = yield* actAs(as(member), handlers.restoreVersion({ id, version: 0n }));
        expect(Option.getOrUndefined(MutableHashMap.get(cached, id))).toMatchObject({
          title: "A post",
        });
        expect(MutableHashMap.get(cached, id)).toEqual(restored.resource);
        yield* actAs(as(member), handlers.delete(id));
        expect(MutableHashMap.has(cached, id)).toBe(false);
        expect(log).toEqual(["transact", "transact", "transact"]);
      }),
  );
});
const interrupted = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return Exit.hasInterrupts(yield* Effect.exit(effect));
  });

describe("subtypeHandlers — a write that hides the row from its own writer evicts the cached resource", () => {
  /** A store failure the re-read can hit after the write committed. */
  class StoreDown extends Schema.TaggedError<StoreDown, { readonly brand: unique symbol }>()(
    "StoreDown",
    {},
  ) {}

  /**
   * A cache step held open: it signals `entered`, then waits for `release`
   * before it touches the cache.
   */
  interface Block {
    readonly on: "set" | "delete";
    readonly entered: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  }

  /** The faults {@link cachedReference} can inject into the next write. */
  interface Faults {
    interruptAfterWrite: boolean;
    retry: boolean;
    reRead: Option.Option<Effect.Effect<never, StoreDown>>;
    block: Option.Option<Block>;
  }

  /**
   * A reference leaf with a `visibility` column, cached, written by a
   * corpus writer below the view-private rung: once a write leaves the row
   * `private`, that writer's re-read fails `NodeNotFound`, and the cache
   * must not go on serving the superseded public resource
   * (`CACHE-AUTH-005`). `faults` makes the boundary interrupt after the
   * chain write or retry it, the re-read fail, or the next cache step of
   * one kind block, from the next write on.
   */
  const cachedReference = () => {
    const chain = makeInMemoryVersionChain("taxa");
    const leaves = makeInMemoryLeafStore(chain, { columns: ["name", "visibility"], now: NOW });
    let viewer: Viewer = as(admin);
    const base = defineSubtype({
      type: "taxa",
      access: { kind: "reference" },
      chain,
      leaves,
      viewer: Effect.sync(() => viewer),
      policy: gardeneriaPolicy,
      followers: nobody,
      toResource: (row: LeafRow) => ({ id: row.id, attributes: { visibility: row["visibility"] } }),
    });
    const faults: Faults = {
      interruptAfterWrite: false,
      retry: false,
      reRead: Option.none(),
      block: Option.none(),
    };
    const ops = {
      ...base,
      get: (id: string) => Option.getOrElse(faults.reRead, () => base.get(id)),
    };
    const actAs = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
      Effect.suspend(() => {
        viewer = who;
        return effect;
      });
    const cached = MutableHashMap.empty<string, unknown>();
    /** Hold the first cache step of this kind open, if one is to block. */
    const blocked = (on: Block["on"]) =>
      Effect.suspend(() => {
        const block = Option.filter(faults.block, (other) => other.on === on);
        if (Option.isNone(block)) return Effect.void;
        faults.block = Option.none();
        return Effect.andThen(
          Deferred.succeed(block.value.entered, undefined),
          Deferred.await(block.value.release),
        );
      });
    const handlers = subtypeHandlers(ops, {
      // An interrupt landing after the chain write ran, before the boundary
      // returned: the write may have committed.
      // A retrying boundary runs the effect twice, as if its first attempt
      // had rolled back (the in-memory store can't roll back, so the first
      // attempt's write stands, and stands in for a racing writer's).
      inTransaction: Effect.succeed(false),
      transact: (effect) =>
        Effect.suspend(() =>
          faults.interruptAfterWrite
            ? Effect.tap(effect, () => Effect.interrupt)
            : faults.retry
              ? Effect.andThen(Effect.exit(effect), effect)
              : effect,
        ),
      cache: Option.some({
        // The cache's serveability policy: a non-serveable resource evicts.
        set: (key, resource) =>
          Effect.andThen(
            blocked("set"),
            Effect.sync(() =>
              isPubliclyServeable(resource)
                ? void MutableHashMap.set(cached, key, resource)
                : void MutableHashMap.remove(cached, key),
            ),
          ),
        delete: (key) =>
          Effect.andThen(
            blocked("delete"),
            Effect.sync(() => void MutableHashMap.remove(cached, key)),
          ),
      }),
    });
    /** A public row the contributor created, cached by the write-through. */
    const publicRow = () =>
      Effect.gen(function* () {
        const { id } = yield* actAs(
          as(contributor),
          handlers.create({ id: Option.none(), state: { name: "Quercus", visibility: "public" } }),
        );

        expect(MutableHashMap.has(cached, id)).toBe(true);
        return id;
      });
    return { chain, handlers, actAs, cached, faults, publicRow };
  };

  it.effect("update: a corpus writer flipping a public row private", () =>
    Effect.gen(function* () {
      const { chain, handlers, actAs, cached } = cachedReference();
      const { id } = yield* actAs(
        as(contributor),
        handlers.create({ id: Option.none(), state: { name: "Quercus", visibility: "public" } }),
      );
      expect(MutableHashMap.has(cached, id)).toBe(true);
      // The writer gets the committed write, without the resource it can no
      // longer read, not a 404 for a write that committed.
      expect(
        yield* actAs(as(contributor), handlers.update({ id, patch: { visibility: "private" } })),
      ).toEqual({ id, version: 1n, resource: Option.none() });
      expect(chain.rows()).toHaveLength(2);
      expect(MutableHashMap.has(cached, id)).toBe(false);
    }),
  );

  it.effect(
    "create: a corpus writer creating a private row gets the committed write, and nothing is cached",
    () =>
      Effect.gen(function* () {
        const { chain, handlers, actAs, cached } = cachedReference();
        const created = yield* actAs(
          as(contributor),
          handlers.create({
            id: Option.some("t-1"),
            state: { name: "Quercus", visibility: "private" },
          }),
        );
        expect(created).toEqual({ id: "t-1", version: 0n, resource: Option.none() });
        expect(chain.rows()).toHaveLength(1);
        expect(MutableHashMap.has(cached, "t-1")).toBe(false);
      }),
  );

  it.effect("restoreVersion: a corpus writer restoring a private version", () =>
    Effect.gen(function* () {
      const { chain, handlers, actAs, cached } = cachedReference();
      const { id } = yield* actAs(
        as(admin),
        handlers.create({ id: Option.none(), state: { name: "Quercus", visibility: "private" } }),
      );
      expect(MutableHashMap.has(cached, id)).toBe(false);
      yield* actAs(as(admin), handlers.update({ id, patch: { visibility: "public" } }));
      expect(MutableHashMap.has(cached, id)).toBe(true);
      expect(yield* actAs(as(contributor), handlers.restoreVersion({ id, version: 0n }))).toEqual({
        id,
        version: 2n,
        resource: Option.none(),
      });
      expect(chain.rows()).toHaveLength(3);
      expect(MutableHashMap.has(cached, id)).toBe(false);
    }),
  );

  it.effect("a re-read the writer can still make writes the resource through as before", () =>
    Effect.gen(function* () {
      const { handlers, actAs, cached } = cachedReference();
      const { id } = yield* actAs(
        as(moderator),
        handlers.create({ id: Option.none(), state: { name: "Quercus", visibility: "public" } }),
      );
      const hidden = yield* actAs(
        as(moderator),
        handlers.update({ id, patch: { visibility: "private" } }),
      );
      expect(readBack(hidden)).toMatchObject({ id, attributes: { visibility: "private" } });
      expect(MutableHashMap.has(cached, id)).toBe(false);
      const shown = yield* actAs(
        as(moderator),
        handlers.update({ id, patch: { visibility: "public" } }),
      );
      expect(MutableHashMap.get(cached, id)).toEqual(shown.resource);
    }),
  );

  it.effect("an interrupt after the chain write still evicts, on update and on delete", () =>
    Effect.gen(function* () {
      const { chain, handlers, actAs, cached, faults, publicRow } = cachedReference();
      const updated = yield* publicRow();
      const deleted = yield* publicRow();
      faults.interruptAfterWrite = true;
      expect(
        yield* interrupted(
          actAs(
            as(contributor),
            handlers.update({ id: updated, patch: { name: "Quercus robur" } }),
          ),
        ),
      ).toBe(true);
      expect(yield* interrupted(actAs(as(contributor), handlers.delete(deleted)))).toBe(true);
      expect(chain.rows()).toHaveLength(4);
      expect(MutableHashMap.has(cached, updated)).toBe(false);
      expect(MutableHashMap.has(cached, deleted)).toBe(false);
    }),
  );

  it.effect("an interrupt during the cache step can't skip it, on update and on delete", () =>
    Effect.gen(function* () {
      const { chain, handlers, actAs, cached, faults, publicRow } = cachedReference();
      const updated = yield* publicRow();
      const renamed = yield* publicRow();
      const deleted = yield* publicRow();
      // Hold the handler's cache step open, interrupt the handler while it
      // waits there, then let the step go on: the interrupt must wait for it.
      const interruptedDuring = <A, E>(on: Block["on"], handler: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          faults.block = Option.some({ on, entered, release });
          const fiber = yield* Effect.forkChild(handler);
          yield* Deferred.await(entered);
          const interrupter = yield* Effect.forkChild(Fiber.interrupt(fiber));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(interrupter);
        });
      // The public can't read the now-private row, so its superseded resource
      // is evicted, though the moderator can still read it.
      yield* interruptedDuring(
        "delete",
        actAs(as(moderator), handlers.update({ id: updated, patch: { visibility: "private" } })),
      );
      MutableHashMap.remove(cached, renamed);
      yield* interruptedDuring(
        "set",
        actAs(as(contributor), handlers.update({ id: renamed, patch: { name: "Quercus robur" } })),
      );
      yield* interruptedDuring("delete", actAs(as(contributor), handlers.delete(deleted)));
      expect(chain.rows()).toHaveLength(6);
      expect(MutableHashMap.has(cached, renamed)).toBe(true);
      expect(MutableHashMap.has(cached, updated)).toBe(false);
      expect(MutableHashMap.has(cached, deleted)).toBe(false);
    }),
  );

  it.effect("a write the gate refuses never evicts, interrupt or not", () =>
    Effect.gen(function* () {
      const { chain, handlers, actAs, cached, faults, publicRow } = cachedReference();
      const id = yield* publicRow();
      const refused = (interruptAfterWrite: boolean) =>
        Effect.gen(function* () {
          faults.interruptAfterWrite = interruptAfterWrite;
          expect(
            yield* tagOf(actAs(anonymous, handlers.update({ id, patch: { name: "Vandal" } }))),
          ).toEqual(Option.some("Unauthorized"));
          expect(yield* tagOf(actAs(anonymous, handlers.delete(id)))).toEqual(
            Option.some("Unauthorized"),
          );
          // A signed-in caller below the corpus-write rung.
          expect(
            yield* tagOf(actAs(as(member), handlers.update({ id, patch: { name: "Vandal" } }))),
          ).toEqual(Option.some("Forbidden"));
          expect(yield* tagOf(actAs(as(member), handlers.delete(id)))).toEqual(
            Option.some("Forbidden"),
          );
        });
      yield* refused(false);
      yield* refused(true);
      expect(chain.rows()).toHaveLength(1);
      expect(MutableHashMap.has(cached, id)).toBe(true);
    }),
  );

  it.effect("a write whose retried attempt the precondition refuses never evicts", () =>
    Effect.gen(function* () {
      const { chain, handlers, actAs, cached, faults, publicRow } = cachedReference();
      const id = yield* publicRow();
      const before = MutableHashMap.get(cached, id);
      faults.retry = true;
      // The first attempt writes (and, in a real store, rolls back); the
      // retry finds the head moved and fails the precondition.
      expect(
        yield* tagOf(
          actAs(
            as(contributor),
            handlers.update({ id, patch: { name: "Quercus robur" }, expectedVersion: 0n }),
          ),
        ),
      ).toEqual(Option.some("StaleVersion"));
      expect(
        yield* tagOf(
          actAs(as(contributor), handlers.restoreVersion({ id, version: 0n, expectedVersion: 1n })),
        ),
      ).toEqual(Option.some("StaleVersion"));
      expect(chain.rows()).toHaveLength(3);
      expect(MutableHashMap.get(cached, id)).toEqual(before);
    }),
  );

  it.effect("any re-read failure evicts, and the re-read's own failure propagates", () =>
    Effect.gen(function* () {
      const { chain, handlers, actAs, cached, faults, publicRow } = cachedReference();
      const failed = yield* publicRow();
      faults.reRead = Option.some(Effect.fail(new StoreDown()));
      expect(
        yield* tagOf(
          actAs(as(contributor), handlers.update({ id: failed, patch: { name: "Quercus robur" } })),
        ),
      ).toEqual(Option.some("StoreDown"));
      expect(MutableHashMap.has(cached, failed)).toBe(false);

      faults.reRead = Option.none();
      const died = yield* publicRow();
      faults.reRead = Option.some(Effect.die("store gone"));
      const exit = yield* Effect.exit(
        actAs(as(contributor), handlers.restoreVersion({ id: died, version: 0n })),
      );
      expect(Exit.hasDies(exit)).toBe(true);
      expect(MutableHashMap.has(cached, died)).toBe(false);
      expect(chain.rows()).toHaveLength(4);
    }),
  );
});
const titleOfPatch = (patch: ChainPatch) =>
  Option.liftPredicate(patch["title"], Predicate.isString);
const slugOf = (patch: ChainPatch): ChainPatch =>
  Option.match(titleOfPatch(patch), {
    onNone: () => patch,
    onSome: (value) => ({ ...patch, slug: value.toLowerCase() }),
  });

describe("lifecycle hooks — before and after every write", () => {
  /** One hook's sight of a write, as the tests record it. */
  type Seen = readonly [hook: string, action: string, detail: string];
  /** The leaf's resource. */
  interface Post {
    readonly id: string;
    readonly title: ColumnValue;
    readonly slug: ColumnValue;
  }

  const hooked = (options: {
    readonly before?: ReadonlyArray<BeforeWriteHook<never, never>>;
    readonly after?: ReadonlyArray<AfterWriteHook<Post, never, never>>;
    readonly afterFailure?: "log" | "defect";
  }) => {
    const chain = makeInMemoryVersionChain("posts");
    const leaves = makeInMemoryLeafStore(chain, {
      columns: ["title", "slug", "visibility", "draft"],
      now: NOW,
    });
    const viewer: Viewer = as(member);
    const lifecycle = { before: options.before ?? [], after: options.after ?? [] };
    const ops = defineSubtype<LeafRow, Post, never, never>({
      type: "posts",
      access: ownedAccess({ draft: true }),
      chain,
      leaves,
      viewer: Effect.succeed(viewer),
      policy: gardeneriaPolicy,
      followers: follows,
      toResource: (row) => ({
        id: row.id,
        title: row["title"] ?? null,
        slug: row["slug"] ?? null,
      }),
      hooks: Effect.succeed(
        options.afterFailure === undefined
          ? lifecycle
          : { ...lifecycle, afterFailure: options.afterFailure },
      ),
    });
    const cached = MutableHashMap.empty<string, Post>();
    const handlers = subtypeHandlers(ops, {
      inTransaction: Effect.succeed(false),
      transact: (effect) => effect,
      cache: Option.some({
        set: (id, resource) => Effect.sync(() => void MutableHashMap.set(cached, id, resource)),
        delete: (id) => Effect.sync(() => void MutableHashMap.remove(cached, id)),
      }),
    });
    return { chain, ops, handlers, cached };
  };

  const recordBefore = (seen: Array<Seen>, name: string): BeforeWriteHook<never, never> => ({
    name,
    run: (event) =>
      Effect.sync(() => {
        seen.push([name, event.action, `${event.type}:${Option.isSome(event.prior)}`]);
        return event.patch;
      }),
  });

  const recordAfter = (seen: Array<Seen>, name: string): AfterWriteHook<Post, never, never> => ({
    name,
    run: (event) =>
      Effect.sync(() => {
        seen.push([name, event.action, `${event.write.version}:${Option.isSome(event.resource)}`]);
      }),
  });

  const state = { title: "A post", slug: null, visibility: "public", draft: false } as const;

  it.effect("every write operation emits, before and after, in the hooks' order", () =>
    Effect.gen(function* () {
      const seen: Array<Seen> = [];
      const { handlers } = hooked({
        before: [recordBefore(seen, "b1"), recordBefore(seen, "b2")],
        after: [recordAfter(seen, "a1"), recordAfter(seen, "a2")],
      });
      const { id } = yield* handlers.create({ id: Option.none(), state });
      yield* handlers.update({ id, patch: { title: "Edited" } });
      yield* handlers.delete(id);
      yield* handlers.restore({ id, patch: {} });
      yield* handlers.restoreVersion({ id, version: 0n });
      expect(seen).toEqual([
        ["b1", "create", "posts:false"],
        ["b2", "create", "posts:false"],
        ["a1", "create", "0:true"],
        ["a2", "create", "0:true"],
        ["b1", "update", "posts:true"],
        ["b2", "update", "posts:true"],
        ["a1", "update", "1:true"],
        ["a2", "update", "1:true"],
        ["b1", "delete", "posts:true"],
        ["b2", "delete", "posts:true"],
        ["a1", "delete", "2:false"],
        ["a2", "delete", "2:false"],
        ["b1", "restore", "posts:true"],
        ["b2", "restore", "posts:true"],
        ["a1", "restore", "3:true"],
        ["a2", "restore", "3:true"],
        ["b1", "restoreVersion", "posts:true"],
        ["b2", "restoreVersion", "posts:true"],
        ["a1", "restoreVersion", "4:true"],
        ["a2", "restoreVersion", "4:true"],
      ]);
    }),
  );

  it.effect("an already tombstoned node's delete writes nothing and emits nothing", () =>
    Effect.gen(function* () {
      const seen: Array<Seen> = [];
      const { handlers } = hooked({
        before: [recordBefore(seen, "b")],
        after: [recordAfter(seen, "a")],
      });
      const { id } = yield* handlers.create({ id: Option.none(), state });
      yield* handlers.delete(id);
      seen.length = 0;
      yield* handlers.delete(id);
      expect(seen).toEqual([]);
    }),
  );

  it.effect("a before hook transforms the patch: each hook sees the previous one's", () =>
    Effect.gen(function* () {
      const shout: BeforeWriteHook<never, never> = {
        name: "shout",
        run: (event) =>
          Effect.succeed(
            Option.match(titleOfPatch(event.patch), {
              onNone: () => event.patch,
              onSome: (value) => ({ ...event.patch, title: value.toUpperCase() }),
            }),
          ),
      };
      const slug: BeforeWriteHook<never, never> = {
        name: "slug",
        run: (event) => Effect.succeed(slugOf(event.patch)),
      };
      const { chain, ops } = hooked({ before: [shout, slug] });
      const { id } = yield* ops.create({ id: Option.none(), state });
      yield* ops.update({ id, patch: { title: "Edited" } });
      expect(chain.rows().map((row) => [row.state["title"], row.state["slug"]])).toEqual([
        ["A POST", "a post"],
        ["EDITED", "edited"],
      ]);
    }),
  );

  it.effect(
    "a before hook that fails rolls the write back: nothing is appended, nothing emitted after",
    () =>
      Effect.gen(function* () {
        const seen: Array<Seen> = [];
        const refuse: BeforeWriteHook<never, never> = {
          name: "refuse",
          run: (event) =>
            event.action === "create"
              ? Effect.succeed(event.patch)
              : Effect.fail(
                  new WriteRejected({
                    type: event.type,
                    id: event.id,
                    action: event.action,
                    reason: "no",
                  }),
                ),
        };
        const { chain, handlers, cached } = hooked({
          before: [refuse, recordBefore(seen, "later")],
          after: [recordAfter(seen, "a")],
        });
        const { id } = yield* handlers.create({ id: Option.none(), state });
        seen.length = 0;
        const cachedBefore = MutableHashMap.get(cached, id);
        const refused = yield* Effect.all(
          [
            tagOf(handlers.update({ id, patch: { title: "x" } })),
            tagOf(handlers.delete(id)),
            tagOf(handlers.restore({ id, patch: {} })),
            tagOf(handlers.restoreVersion({ id, version: 0n })),
          ],
          { concurrency: "unbounded" },
        );
        expect(refused).toEqual(Array.replicate(Option.some("WriteRejected"), 4));
        expect(chain.rows()).toHaveLength(1);
        expect(seen).toEqual([]);
        expect(MutableHashMap.get(cached, id)).toEqual(cachedBefore);
      }),
  );

  it.effect("a before hook runs after the gate: a refused caller never reaches it", () =>
    Effect.gen(function* () {
      const seen: Array<Seen> = [];
      const chain = makeInMemoryVersionChain("pages");
      const leaves = makeInMemoryLeafStore(chain, { columns: ["title"], now: NOW });
      const ops = defineSubtype<LeafRow, unknown, never, never>({
        type: "pages",
        access: { kind: "reference" },
        chain,
        leaves,
        viewer: Effect.succeed(as(member)),
        policy: gardeneriaPolicy,
        followers: follows,
        toResource: (row) => row,
        hooks: Effect.succeed({ before: [recordBefore(seen, "b")], after: [] }),
      });
      expect(yield* tagOf(ops.create({ id: Option.none(), state: { title: "t" } }))).toEqual(
        Option.some("Forbidden"),
      );
      expect(seen).toEqual([]);
    }),
  );

  it.effect("an after hook that fails doesn't fail the write, and the next one still runs", () =>
    Effect.gen(function* () {
      const seen: Array<Seen> = [];
      const broken: AfterWriteHook<Post, never, never> = {
        name: "broken",
        run: () => Effect.die("webhook down"),
      };
      const { chain, handlers, cached } = hooked({
        after: [broken, recordAfter(seen, "next")],
      });
      const created = yield* handlers.create({ id: Option.none(), state });
      expect(chain.rows()).toHaveLength(1);
      expect(seen).toEqual([["next", "create", "0:true"]]);
      // The cache write-through is the first after hook, and still ran.
      expect(MutableHashMap.get(cached, created.id)).toEqual(created.resource);
    }),
  );

  it.effect(
    "under afterFailure: defect, an after hook's failure is a defect after the commit",
    () =>
      Effect.gen(function* () {
        const broken: AfterWriteHook<Post, never, never> = {
          name: "broken",
          run: () => Effect.die("webhook down"),
        };
        const { chain, handlers } = hooked({ after: [broken], afterFailure: "defect" });
        const exit = yield* Effect.exit(handlers.create({ id: Option.none(), state }));
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
        expect(chain.rows()).toHaveLength(1);
      }),
  );

  it.effect(
    "a leaf without hooks reads no version for restoreVersion: the port's own restoreVersion does",
    () =>
      Effect.gen(function* () {
        const chain = makeInMemoryVersionChain("pages");
        const snapshots: Array<bigint> = [];
        const leaves = makeInMemoryLeafStore(chain, { columns: ["title"], now: NOW });
        const ops = defineSubtype<LeafRow, unknown, never, never>({
          type: "pages",
          access: { kind: "reference" },
          chain: {
            ...chain,
            getVersion: (id, version) =>
              Effect.suspend(() => {
                snapshots.push(version);
                return chain.getVersion(id, version);
              }),
          },
          leaves,
          viewer: Effect.succeed(as(admin)),
          policy: gardeneriaPolicy,
          followers: follows,
          toResource: (row) => row,
        });
        const { id } = yield* ops.create({ id: Option.none(), state: { title: "t" } });
        yield* ops.update({ id, patch: { title: "u" } });
        snapshots.length = 0;
        yield* ops.restoreVersion(id, 0n);
        expect(snapshots).toEqual([]);
        expect(chain.rows().at(-1)?.state).toEqual({ title: "t" });
      }),
  );

  it("composeHooks concatenates in order, and the first given afterFailure wins", () => {
    const seen: Array<Seen> = [];
    const composed = composeHooks<Post, never, never>(
      { before: [recordBefore(seen, "x")], after: [] },
      {
        before: [recordBefore(seen, "y")],
        after: [recordAfter(seen, "z")],
        afterFailure: "defect",
      },
      noHooks(),
      { before: [], after: [], afterFailure: "log" },
    );
    expect(composed.before.map((hook) => hook.name)).toEqual(["x", "y"]);
    expect(composed.after.map((hook) => hook.name)).toEqual(["z"]);
    expect(composed.afterFailure).toBe("defect");
    expect(composeHooks().afterFailure).toBeUndefined();
  });

  it.effect("cacheWriteThrough sets a re-read resource and evicts on none", () =>
    Effect.gen(function* () {
      const cached = MutableHashMap.empty<string, unknown>();
      const hook = cacheWriteThrough<unknown, never>({
        set: (id, resource) => Effect.sync(() => void MutableHashMap.set(cached, id, resource)),
        delete: (id) => Effect.sync(() => void MutableHashMap.remove(cached, id)),
      });
      const event = {
        type: "posts",
        action: "update",
        write: { id: "p", version: 1n },
        publication: Option.none(),
      } as const;
      yield* hook.run({ ...event, resource: Option.some("r") });
      expect(MutableHashMap.get(cached, "p")).toEqual(Option.some("r"));
      yield* hook.run({ ...event, resource: Option.none() });
      expect(MutableHashMap.has(cached, "p")).toBe(false);
    }),
  );
});
const versionedLeaf = () => {
  const chain = makeInMemoryVersionChain("posts");
  const leaves = makeInMemoryLeafStore(chain, { columns: ["title", "visibility"], now: NOW });
  let viewer: Viewer = anonymous;
  const ops = defineSubtype({
    type: "posts",
    access: ownedAccess({ draft: false }),
    chain,
    leaves,
    viewer: Effect.sync(() => viewer),
    policy: gardeneriaPolicy,
    followers: follows,
    toResource: (row: LeafRow) => ({ type: "posts", id: row.id, meta: versionMeta(row) }),
  });
  const handlers = subtypeHandlers(ops, {
    inTransaction: Effect.succeed(false),
    transact: (effect) => effect,
    cache: Option.none(),
  });
  const actAs = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = who;
      return effect;
    });
  return { ops, handlers, actAs };
};

describe("the head version on the wire", () => {
  it.effect(
    "projects the head version: a mapper stamps it as meta.version, and it moves with each write",
    () =>
      Effect.gen(function* () {
        const { ops, handlers, actAs } = versionedLeaf();
        const created = yield* actAs(
          as(member),
          handlers.create({ id: Option.none(), state: { title: "A", visibility: "public" } }),
        );
        expect(readBack(created).meta).toEqual({ version: "0" });
        const updated = yield* actAs(
          as(member),
          handlers.update({ id: created.id, patch: { title: "B" } }),
        );
        expect(readBack(updated).meta).toEqual({ version: "1" });
        expect((yield* actAs(anonymous, ops.get(created.id))).meta).toEqual({ version: "1" });
        const { rows } = yield* actAs(
          anonymous,
          ops.list({ limit: 10, offset: 0, includeDeleted: false, where: always }),
        );
        expect(rows.map((row) => row.meta)).toEqual([{ version: "1" }]);
      }),
  );

  it.effect(
    "round-trips the ETag as the update's expected version: the head writes, a superseded tag is StaleVersion",
    () =>
      Effect.gen(function* () {
        const { handlers, actAs } = versionedLeaf();
        const created = yield* actAs(
          as(member),
          handlers.create({ id: Option.none(), state: { title: "A", visibility: "public" } }),
        );
        const read = versionEtag(readBack(created));
        expect(read).toEqual(Option.some('"0"'));
        // An If-Match echoes the tag; its value is the expected version.
        const expectedVersion = BigInt(Option.getOrElse(read, () => "").slice(1, -1));
        const updated = yield* actAs(
          as(member),
          handlers.update({ id: created.id, patch: { title: "B" }, expectedVersion }),
        );
        expect(versionEtag(readBack(updated))).toEqual(Option.some('"1"'));
        expect(
          yield* tagOf(
            actAs(
              as(member),
              handlers.update({ id: created.id, patch: { title: "C" }, expectedVersion }),
            ),
          ),
        ).toEqual(Option.some("StaleVersion"));
      }),
  );

  it.effect(
    "discloses no version of a hidden row (SEC-AUTH-ENUM-001): get is NodeNotFound and list omits it",
    () =>
      Effect.gen(function* () {
        const { ops, handlers, actAs } = versionedLeaf();
        const hidden = yield* actAs(
          as(member),
          handlers.create({ id: Option.none(), state: { title: "A", visibility: "private" } }),
        );
        expect(yield* tagOf(actAs(as(otherMember), ops.get(hidden.id)))).toEqual(
          Option.some("NodeNotFound"),
        );
        const { rows, total } = yield* actAs(
          as(otherMember),
          ops.list({ limit: 10, offset: 0, includeDeleted: false, where: always }),
        );
        expect([rows, total]).toEqual([[], 0]);
      }),
  );

  it("tags only a decimal meta.version", () => {
    expect(versionEtag({ meta: { version: "12" } })).toEqual(Option.some('"12"'));
    const unstamped: ReadonlyArray<VersionedResource> = [
      { meta: undefined },
      { meta: {} },
      { meta: { version: 3 } },
      { meta: { version: 3n } },
      { meta: { version: "03" } },
      { meta: { version: "-1" } },
      { meta: { version: "1.5" } },
      { meta: { version: '1"' } },
      { meta: { version: "" } },
    ];
    expect(unstamped.map(versionEtag)).toEqual(unstamped.map(() => Option.none()));
  });

  it("stamps the version as a decimal string", () => {
    expect(versionMeta({ version: 0n })).toEqual({ version: "0" });
    expect(versionMeta({ version: 9_007_199_254_740_993n })).toEqual({
      version: "9007199254740993",
    });
  });
});

describe("subtypeResourceHandlers — effect-jsonapi's ResourceHandlers", () => {
  const Post = Resource.make("posts", {
    attributes: { title: Schema.String, visibility: Schema.String },
  });
  const CreatePost = Schema.Struct({ title: Schema.String, visibility: Schema.String });
  const UpdatePost = Schema.Struct({
    id: Schema.String,
    title: Schema.optionalKey(Schema.String),
    visibility: Schema.optionalKey(Schema.String),
  });
  const { listQuery } = Group.flat({
    resource: Post,
    list: FlatQuery.listInput({ maxLimit: 100 }),
    create: CreatePost,
    update: UpdatePost,
    hiddenWrites: true,
  });
  /**
   * The posts leaf behind effect-jsonapi's handlers: owned by default, or a
   * reference leaf with a `visibility` column, whose corpus writer below the
   * view-private rung can't read a `private` row back.
   */
  const jsonapiLeaf = (access: LeafAccess = ownedAccess({ draft: false })) => {
    const chain = makeInMemoryVersionChain("posts");
    const leaves = makeInMemoryLeafStore(chain, { columns: ["title", "visibility"], now: NOW });
    let viewer: Viewer = as(member);
    const ops = defineSubtype({
      type: "posts",
      access,
      chain,
      leaves,
      viewer: Effect.sync(() => viewer),
      policy: gardeneriaPolicy,
      followers: follows,
      toResource: (row: LeafRow) => ({
        type: "posts",
        id: row.id,
        attributes: { title: row["title"], visibility: row["visibility"] },
      }),
    });
    const cached = MutableHashMap.empty<string, unknown>();
    const record = subtypeHandlers(ops, {
      inTransaction: Effect.succeed(false),
      transact: (effect) => effect,
      cache: Option.some({
        set: (id, resource) => Effect.sync(() => void MutableHashMap.set(cached, id, resource)),
        delete: (id) => Effect.sync(() => void MutableHashMap.remove(cached, id)),
      }),
    });
    const resourceHandlers = subtypeResourceHandlers(record, {
      type: "posts",
      segment: "posts",
      listQuery,
      linkBase: Effect.succeed("https://example.test"),
      listRequest: (query) => ({
        limit: query.limit,
        offset: query.offset,
        includeDeleted: false,
        where: always,
      }),
      createInput: (payload: typeof CreatePost.Type) => ({
        id: Option.none(),
        state: { title: payload.title, visibility: payload.visibility },
      }),
      updateInput: ({ id, title, visibility }: typeof UpdatePost.Type) => ({
        id,
        patch: { title, visibility },
      }),
    });
    // Serve them as effect-jsonapi's `HttpApiBuilder` does: with the request in context.
    const serverRequest = HttpServerRequest.fromWeb(new Request("https://example.test/posts"));
    const serve = <A, E>(effect: Effect.Effect<A, E, HttpServerRequest.HttpServerRequest>) =>
      Effect.provideService(effect, HttpServerRequest.HttpServerRequest, serverRequest);
    const handlers = {
      ...resourceHandlers,
      get: (request: Parameters<typeof resourceHandlers.get>[0]) =>
        serve(resourceHandlers.get(request)),
      list: (request: Parameters<typeof resourceHandlers.list>[0]) =>
        serve(resourceHandlers.list(request)),
      create: (request: Parameters<typeof resourceHandlers.create>[0]) =>
        serve(resourceHandlers.create(request)),
      update: (request: Parameters<typeof resourceHandlers.update>[0]) =>
        serve(resourceHandlers.update(request)),
      delete: (request: Parameters<typeof resourceHandlers.delete>[0]) =>
        serve(resourceHandlers.delete(request)),
    };
    const actAs = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
      Effect.suspend(() => {
        viewer = who;
        return effect;
      });
    return { handlers, cached, actAs };
  };

  it.effect(
    "serves the five endpoints through the record, which keeps the cache write-through",
    () =>
      Effect.gen(function* () {
        const { handlers, cached } = jsonapiLeaf();
        const created = yield* handlers.create({
          payload: { title: "Hello", visibility: "public" },
        });
        const id = created.data.id;
        expect(created.data).toHaveProperty("attributes", { title: "Hello", visibility: "public" });
        expect(MutableHashMap.get(cached, id)).toEqual(
          Option.some({ type: "posts", id, attributes: { title: "Hello", visibility: "public" } }),
        );
        const updated = yield* handlers.update({ params: { id }, payload: { id, title: "Again" } });
        expect(updated.data).toHaveProperty("attributes.title", "Again");
        expect((yield* handlers.get({ params: { id } })).data.attributes.title).toBe("Again");
        const list = yield* handlers.list({ query: { offset: 0, limit: 10 } });
        expect([list.data.map((post) => post.id), list.meta.totalCount]).toEqual([[id], 1]);
        yield* handlers.delete({ params: { id } });
        expect(MutableHashMap.has(cached, id)).toBe(false);
        expect(yield* tagOf(handlers.get({ params: { id } }))).toEqual(Option.some("NodeNotFound"));
      }),
  );

  it.effect("refuses an update whose payload id is not the route's, before any write", () =>
    Effect.gen(function* () {
      const { handlers } = jsonapiLeaf();
      const created = yield* handlers.create({ payload: { title: "Hello", visibility: "public" } });
      const id = created.data.id;
      expect(
        yield* tagOf(handlers.update({ params: { id }, payload: { id: "other", title: "x" } })),
      ).toEqual(Option.some("Conflict"));
      expect((yield* handlers.get({ params: { id } })).data.attributes.title).toBe("Hello");
    }),
  );

  it.effect(
    "answers a write hidden from its writer with the committed identifier, not a 404, and evicts",
    () =>
      Effect.gen(function* () {
        const { handlers, cached, actAs } = jsonapiLeaf({ kind: "reference" });
        // A corpus writer below the view-private rung creating a private row:
        // the create committed, so it answers the row's identifier and version.
        const created = yield* actAs(
          as(contributor),
          handlers.create({ payload: { title: "Draft", visibility: "private" } }),
        );
        expect(created.data).toEqual({
          type: "posts",
          id: created.data.id,
          meta: { version: "0" },
        });
        expect(MutableHashMap.has(cached, created.data.id)).toBe(false);
        // The same writer flipping a cached public row private: the stale public
        // resource is evicted, and the update answers the committed version.
        const shown = yield* actAs(
          as(contributor),
          handlers.create({ payload: { title: "Quercus", visibility: "public" } }),
        );
        const id = shown.data.id;
        expect(MutableHashMap.has(cached, id)).toBe(true);
        const hidden = yield* actAs(
          as(contributor),
          handlers.update({ params: { id }, payload: { id, visibility: "private" } }),
        );
        expect(hidden).toEqual({
          data: { type: "posts", id, meta: { version: "1" } },
          jsonapi: { version: "1.1" },
        });
        expect(MutableHashMap.has(cached, id)).toBe(false);
        // A reader who still can read it gets the full resource from `get`.
        expect((yield* actAs(as(admin), handlers.get({ params: { id } }))).data.attributes).toEqual(
          { title: "Quercus", visibility: "private" },
        );
      }),
  );

  it.effect(
    "keeps the read rule (SEC-AUTH-ENUM-001): a hidden row is NodeNotFound and left out of the page and its total",
    () =>
      Effect.gen(function* () {
        const { handlers, actAs } = jsonapiLeaf();
        const hidden = yield* handlers.create({
          payload: { title: "Mine", visibility: "private" },
        });
        expect(
          yield* tagOf(actAs(as(otherMember), handlers.get({ params: { id: hidden.data.id } }))),
        ).toEqual(Option.some("NodeNotFound"));
        const list = yield* actAs(
          as(otherMember),
          handlers.list({ query: { offset: 0, limit: 10 } }),
        );
        expect([list.data, list.meta.totalCount]).toEqual([[], 0]);
        expect(
          yield* tagOf(
            actAs(
              as(otherMember),
              handlers.update({
                params: { id: hidden.data.id },
                payload: { id: hidden.data.id, title: "x" },
              }),
            ),
          ),
        ).toEqual(Option.some("Forbidden"));
      }),
  );
});
const searchLeaf = (search?: Parameters<typeof defineSubtype>[0]["search"]) => {
  const chain = makeInMemoryVersionChain("posts");
  const leaves = makeInMemoryLeafStore(chain, {
    columns: ["title", "visibility", "language"],
    now: NOW,
  });
  let viewer: Viewer = as(member);
  const leaf = {
    type: "posts",
    access: ownedAccess(),
    chain,
    leaves,
    viewer: Effect.sync(() => viewer),
    policy: gardeneriaPolicy,
    followers: follows,
    toResource: (row: LeafRow) => ({ id: row.id, title: row["title"] }),
  };
  const ops = defineSubtype(search === undefined ? leaf : { ...leaf, search });
  const actAs = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = who;
      return effect;
    });
  return { ops, actAs };
};

/** A field weighed `E`, as an unchecked JavaScript caller passes it; the type admits only A–D. */
const weighedOutside = () => {
  const field: SearchField = { column: "title", weight: "A" };
  Reflect.set(field, "weight", "E");
  return field;
};

describe("search: the projection and gated hydration", () => {
  it("declares the indexed columns, their weights and the language column", () => {
    expect(
      defineSearchProjection({
        fields: [
          { column: "title", weight: "A" },
          { column: "body", weight: "D" },
        ],
        languageColumn: "language",
      }),
    ).toEqual({
      fields: [
        { column: "title", weight: "A" },
        { column: "body", weight: "D" },
      ],
      languageColumn: Option.some("language"),
    });
    expect(defineSearchProjection({ fields: [{ column: "title", weight: "B" }] })).toEqual({
      fields: [{ column: "title", weight: "B" }],
      languageColumn: Option.none(),
    });
  });
  it.each([
    ["no field", { fields: [] }, "search declares no field"],
    [
      "a column twice",
      {
        fields: [
          { column: "title", weight: "A" },
          { column: "title", weight: "B" },
        ],
      },
      "search names 'title' twice",
    ],
    ["a weight outside A–D", { fields: [weighedOutside()] }, "search weighs 'title' outside A–D"],
  ] as const)("throws SubtypeDeclarationError for %s", (_, declaration, message) => {
    expect(() => defineSearchProjection(declaration)).toThrow(
      new SubtypeDeclarationError({ message }),
    );
  });

  it("defineSubtype throws for a projection naming a column the view lacks, the language column included", () => {
    expect(() =>
      searchLeaf(defineSearchProjection({ fields: [{ column: "body", weight: "A" }] })),
    ).toThrow(
      new SubtypeDeclarationError({
        message: "search names 'body', which is not a column of the view",
      }),
    );
    expect(() =>
      searchLeaf(
        defineSearchProjection({
          fields: [{ column: "title", weight: "A" }],
          languageColumn: "lang",
        }),
      ),
    ).toThrow(
      new SubtypeDeclarationError({
        message: "search names 'lang', which is not a column of the view",
      }),
    );
    expect(() =>
      searchLeaf(
        defineSearchProjection({
          fields: [{ column: "title", weight: "A" }],
          languageColumn: "language",
        }),
      ),
    ).not.toThrow();
  });

  it.effect(
    "hydrates in rank order, drops a hidden or missing hit, and keeps a repeated id's first rank",
    () =>
      Effect.gen(function* () {
        const { ops, actAs } = searchLeaf();
        const create = (title: string, visibility: Visibility) =>
          Effect.map(
            actAs(as(member), ops.create({ id: Option.none(), state: { title, visibility } })),
            ({ id }) => id,
          );
        const first = yield* create("first", "public");
        const hidden = yield* create("hidden", "private");
        const second = yield* create("second", "public");
        const hits = [
          { id: second, score: 0.9 },
          { id: hidden, score: 0.8 },
          { id: "missing", score: 0.7 },
          { id: first, score: 0.6 },
          { id: second, score: 0.1 },
        ];
        const hydrated = yield* actAs(as(otherMember), hydrateSearchHits(ops, hits));
        expect(hydrated).toEqual([
          { hit: { id: second, score: 0.9 }, resource: { id: second, title: "second" } },
          { hit: { id: first, score: 0.6 }, resource: { id: first, title: "first" } },
        ]);
        // The owner reads its own private row.
        expect(
          (yield* actAs(as(member), hydrateSearchHits(ops, hits))).map(({ hit }) => hit.id),
        ).toEqual([second, hidden, first]);
        expect(yield* hydrateSearchHits(ops, [])).toEqual([]);
      }),
  );
});

describe("the resource cache's compare-on-set", () => {
  interface Post {
    readonly id: string;
    readonly title: ColumnValue;
    readonly visibility: ColumnValue;
  }
  const racingLeaf = () => {
    const chain = makeInMemoryVersionChain("posts");
    const leaves = makeInMemoryLeafStore(chain, { columns: ["title", "visibility"], now: NOW });
    const ops = defineSubtype({
      type: "posts",
      access: ownedAccess({ draft: false }),
      chain,
      leaves,
      // Both writers are the owner, so the one viewer never changes under a fiber.
      viewer: Effect.succeed(as(member)),
      policy: gardeneriaPolicy,
      followers: follows,
      toResource: (row: LeafRow): Post => ({
        id: row.id,
        title: row["title"] ?? null,
        visibility: row["visibility"] ?? null,
      }),
    });
    const cache = makeInMemoryResourceCache((post: Post) => post.visibility === "public");
    return { ops, cache };
  };

  /** Handlers whose `inTransaction` reads an outer-transaction depth a test sets. */
  const nestableHandlers = (
    ops: SubtypeOps<Post, never, never>,
    cache: ResourceCacheSeam<Post, never>,
  ) => {
    let depth = 0;
    const handlers = subtypeHandlers(ops, {
      inTransaction: Effect.sync(() => depth > 0),
      transact: (effect) => effect,
      cache: Option.some(cache),
    });
    // An outer transaction around `effect` that rolls back once it has run.
    const rolledBack = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.ensuring(
        Effect.andThen(
          Effect.suspend(() => {
            depth += 1;
            return effect;
          }),
          Effect.fail("rolled back" as const),
        ),
        Effect.sync(() => {
          depth -= 1;
        }),
      );
    return { handlers, rolledBack };
  };

  it.effect(
    "a write nested in an outer transaction caches nothing, so the outer rollback leaves no cached entry",
    () =>
      Effect.gen(function* () {
        const { ops, cache } = racingLeaf();
        const { handlers, rolledBack } = nestableHandlers(ops, cache);
        const outcome = yield* Effect.gen(function* () {
          const created = yield* handlers.create({
            id: Option.none(),
            state: { title: "v0", visibility: "public" },
          });
          const committed = cache.get(created.id);
          const rollback = yield* Effect.flip(
            rolledBack(handlers.update({ id: created.id, patch: { title: "v1" } })),
          );
          const afterRollback = [cache.get(created.id), cache.versionOf(created.id)];
          const nestedCreate = yield* Effect.flip(
            rolledBack(
              handlers.create({
                id: Option.some("nested"),
                state: { title: "n", visibility: "public" },
              }),
            ),
          );
          // Outside any outer transaction, the next write writes through again.
          const next = yield* handlers.update({ id: created.id, patch: { title: "v2" } });

          return {
            committed,
            rollback,
            afterRollback,
            nested: cache.get("nested"),
            nestedCreate,
            next,
          };
        });
        expect(outcome.committed).toEqual(Option.some(expect.objectContaining({ title: "v0" })));
        expect(outcome.rollback).toBe("rolled back");
        expect(outcome.afterRollback).toEqual([Option.none(), Option.some(1n)]);
        expect([outcome.nestedCreate, outcome.nested]).toEqual(["rolled back", Option.none()]);
        expect(cache.get(outcome.next.id)).toEqual(outcome.next.resource);
      }),
  );

  it.effect("a delete nested in an outer transaction evicts as any delete does", () =>
    Effect.gen(function* () {
      const { ops, cache } = racingLeaf();
      const { handlers, rolledBack } = nestableHandlers(ops, cache);
      const id = yield* Effect.map(
        handlers.create({ id: Option.none(), state: { title: "v0", visibility: "public" } }),
        (post) => post.id,
      );
      yield* Effect.exit(rolledBack(handlers.delete(id)));
      expect([cache.get(id), cache.versionOf(id)]).toEqual([Option.none(), Option.some(1n)]);
    }),
  );

  it.effect(
    "a racing writer's late write-through of a public version never lands over a later hiding write's eviction",
    () =>
      Effect.gen(function* () {
        const { ops, cache } = racingLeaf();
        yield* Effect.gen(function* () {
          const arrived = yield* Deferred.make<Post>();
          const release = yield* Deferred.make<void>();
          // Writer A's write-through waits, holding the public resource it re-read.
          const held = subtypeHandlers(ops, {
            inTransaction: Effect.succeed(false),
            transact: (effect) => effect,
            cache: Option.some({
              set: (id, resource, version) =>
                Effect.andThen(
                  Effect.andThen(Deferred.succeed(arrived, resource), Deferred.await(release)),
                  cache.set(id, resource, version),
                ),
              delete: cache.delete,
            }),
          });
          const direct = subtypeHandlers(ops, {
            inTransaction: Effect.succeed(false),
            transact: (effect) => effect,
            cache: Option.some(cache),
          });
          const created = yield* direct.create({
            id: Option.none(),
            state: { title: "v0", visibility: "public" },
          });
          expect(cache.get(created.id)).toEqual(created.resource);
          const writerA = yield* Effect.forkChild(
            held.update({ id: created.id, patch: { title: "v1" } }),
          );
          const stale = yield* Deferred.await(arrived);
          expect(stale).toEqual({ id: created.id, title: "v1", visibility: "public" });
          // Writer B commits v2 private; its write-through refuses and evicts at 2.
          yield* direct.update({ id: created.id, patch: { visibility: "private" } });
          expect(cache.get(created.id)).toEqual(Option.none());
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(writerA);
          // A's set of v1 came in below the eviction: nothing public is cached.
          expect([cache.get(created.id), cache.versionOf(created.id)]).toEqual([
            Option.none(),
            Option.some(2n),
          ]);
        });
      }),
  );

  it.effect(
    "a read-through fill that read before a hiding write never re-caches the stale public resource",
    () =>
      Effect.gen(function* () {
        const { ops, cache } = racingLeaf();
        const handlers = subtypeHandlers(ops, {
          inTransaction: Effect.succeed(false),
          transact: (effect) => effect,
          cache: Option.some(cache),
        });
        const written = yield* ops.create({
          id: Option.none(),
          state: { title: "v0", visibility: "public" },
        });
        // The fill reads v0, public, and is about to set it.
        const read = yield* ops.get(written.id);
        // The hiding write commits first and evicts at its version.
        yield* handlers.update({ id: written.id, patch: { visibility: "private" } });
        yield* cache.set(written.id, read, written.version);
        expect([cache.get(written.id), cache.versionOf(written.id)]).toEqual([
          Option.none(),
          Option.some(1n),
        ]);
      }),
  );

  it.effect(
    "keeps the highest version either call gave it: a set below is a no-op, at or above it lands",
    () =>
      Effect.gen(function* () {
        const cache = makeInMemoryResourceCache((resource: string) => resource !== "hidden");
        yield* cache.set("a", "v2", 2n);
        yield* cache.set("a", "v1", 1n);
        expect(cache.get("a")).toEqual(Option.some("v2"));
        yield* cache.set("a", "v2 again", 2n);
        expect(cache.get("a")).toEqual(Option.some("v2 again"));
        yield* cache.delete("a", 1n);
        expect(cache.get("a")).toEqual(Option.some("v2 again"));
        yield* cache.delete("a", 3n);
        yield* cache.set("a", "v2", 2n);
        expect([cache.get("a"), cache.versionOf("a")]).toEqual([Option.none(), Option.some(3n)]);
        yield* cache.set("a", "hidden", 4n);
        expect([cache.get("a"), cache.versionOf("a")]).toEqual([Option.none(), Option.some(4n)]);
        yield* cache.set("a", "v5", 5n);
        expect(cache.get("a")).toEqual(Option.some("v5"));
        expect(cache.versionOf("b")).toEqual(Option.none());
      }),
  );

  it.effect("evicts a failed re-read at the version the write landed at", () =>
    Effect.gen(function* () {
      const { ops, cache } = racingLeaf();
      const handlers = subtypeHandlers(
        { ...ops, get: () => Effect.die("the re-read failed") },
        {
          inTransaction: Effect.succeed(false),
          transact: (effect) => effect,
          cache: Option.some(cache),
        },
      );
      const written = yield* ops.create({
        id: Option.none(),
        state: { title: "v0", visibility: "public" },
      });
      yield* cache.set(written.id, yield* ops.get(written.id), 0n);
      yield* Effect.exit(handlers.update({ id: written.id, patch: { title: "v1" } }));
      expect([cache.get(written.id), cache.versionOf(written.id)]).toEqual([
        Option.none(),
        Option.some(1n),
      ]);
    }),
  );
});
/** The publication operations a gated leaf has; failing the test on one that hasn't. */
const present = <A>(operations: Option.Option<A>): A =>
  Option.match(operations, {
    onNone: () => expect.fail("a publish-gated leaf has publication operations"),
    onSome: (value) => value,
  });

const atClock = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.andThen(TestClock.setTime(NOW.getTime()), effect);

const hour = (count: number) =>
  DateTime.toDate(DateTime.makeUnsafe(NOW.getTime() + count * 3_600_000));

describe("defineSubtype — the live pointer", () => {
  /** The leaf's resource. */
  interface Post {
    readonly id: string;
    readonly version: bigint;
    readonly title: ColumnValue;
    readonly draft: ColumnValue;
  }
  /** A publish-gated owned leaf over the in-memory seams, with a preview grant a test sets. */
  const gatedPosts = (options: { readonly withCache?: boolean } = {}) => {
    const chain = makeInMemoryVersionChain("posts");
    const heads = makeInMemoryLeafStore(chain, { columns: ["title", "visibility", "draft"] });
    const publication = makeInMemoryPublication({ chain, leaves: heads });
    let viewer: Viewer = anonymous;
    let grant = Option.none<string>();
    const ops = defineSubtype({
      type: "posts",
      access: ownedAccess({ draft: true }),
      chain,
      leaves: publication.leaves,
      viewer: Effect.sync(() => viewer),
      policy: gardeneriaPolicy,
      followers: follows,
      toResource: (row: LeafRow): Post => ({
        id: row.id,
        version: row.version,
        title: row["title"] ?? null,
        draft: row["draft"] ?? null,
      }),
      publication: {
        live: publication.live,
        facts: publication.facts,
        preview: Effect.sync(() => grant),
      },
    });
    const cache = makeInMemoryResourceCache((post: Post) => post.draft === false);
    const handlers = subtypeHandlers(ops, {
      inTransaction: Effect.succeed(false),
      transact: (effect) => effect,
      cache: options.withCache === true ? Option.some(cache) : Option.none(),
    });
    const actAs = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
      Effect.suspend(() => {
        viewer = who;
        return effect;
      });
    const preview = (id: Option.Option<string>) => {
      grant = id;
    };
    const publicationOps = present(ops.publication);
    return { chain, publication, ops, handlers, cache, actAs, preview, publicationOps };
  };
  const titleSeen = <E>(effect: Effect.Effect<Post, E>) =>
    Effect.map(Effect.option(effect), (found) => Option.map(found, (resource) => resource.title));

  it.effect("a reader never sees an unpublished head; the owner and the rung do", () =>
    Effect.gen(function* () {
      const { ops, actAs, publicationOps } = gatedPosts();
      const seen = yield* atClock(
        Effect.gen(function* () {
          const { id } = yield* actAs(
            as(member),
            ops.create({
              id: Option.none(),
              state: { title: "v0", visibility: "public", draft: false },
            }),
          );
          const listed = (who: Viewer) =>
            Effect.map(
              actAs(who, ops.list({ limit: 10, offset: 0, includeDeleted: false, where: always })),
              (page) => page.rows.map((row) => row.title),
            );
          const before = {
            anonymous: yield* titleSeen(actAs(anonymous, ops.get(id))),
            stranger: yield* titleSeen(actAs(as(otherMember), ops.get(id))),
            owner: yield* titleSeen(actAs(as(member), ops.get(id))),
            rung: yield* titleSeen(actAs(as(moderator), ops.get(id))),
            strangerList: yield* listed(as(otherMember)),
            ownerList: yield* listed(as(member)),
          };
          yield* actAs(as(member), publicationOps.publish(id));
          yield* actAs(as(member), ops.update({ id, patch: { title: "v1" } }));
          const after = {
            anonymous: yield* titleSeen(actAs(anonymous, ops.get(id))),
            owner: yield* titleSeen(actAs(as(member), ops.get(id))),
            rung: yield* titleSeen(actAs(as(moderator), ops.get(id))),
            strangerList: yield* listed(as(otherMember)),
            ownerList: yield* listed(as(member)),
            many: [...HashMap.values(yield* actAs(anonymous, ops.getMany([id])))],
            public: yield* ops.publicResource(id),
            versions: {
              anonymous: (yield* actAs(anonymous, ops.get(id))).version,
              owner: (yield* actAs(as(member), ops.get(id))).version,
            },
          };

          return { before, after };
        }),
      );
      expect(seen.before).toEqual({
        anonymous: Option.none(),
        stranger: Option.none(),
        owner: Option.some("v0"),
        rung: Option.some("v0"),
        strangerList: [],
        ownerList: ["v0"],
      });
      expect(seen.after).toMatchObject({
        anonymous: Option.some("v0"),
        owner: Option.some("v1"),
        rung: Option.some("v1"),
        strangerList: ["v0"],
        ownerList: ["v1"],
        many: [{ title: "v0", version: 0n, draft: false }],
        versions: { anonymous: 0n, owner: 1n },
      });
      expect(Option.map(seen.after.public, (resource) => resource.title)).toEqual(
        Option.some("v0"),
      );
    }),
  );

  it.effect("on a gated leaf, draft means no live version", () =>
    Effect.gen(function* () {
      const { ops, actAs, publicationOps } = gatedPosts();
      const draftStates = yield* atClock(
        Effect.gen(function* () {
          const { id } = yield* actAs(
            as(member),
            ops.create({
              id: Option.none(),
              state: { title: "t", visibility: "public", draft: false },
            }),
          );
          const draftOf = Effect.map(actAs(as(member), ops.get(id)), (resource) => resource.draft);
          const before = yield* draftOf;
          yield* actAs(as(member), publicationOps.publish(id));
          const published = yield* draftOf;
          yield* actAs(as(member), publicationOps.unpublish(id));

          return [before, published, yield* draftOf];
        }),
      );
      expect(draftStates).toEqual([true, false, true]);
    }),
  );

  it.effect("a scheduled version becomes visible at its stamp, with no write", () =>
    Effect.gen(function* () {
      const { ops, actAs, publicationOps, chain } = gatedPosts();
      const seen = yield* atClock(
        Effect.gen(function* () {
          const { id } = yield* actAs(
            as(member),
            ops.create({
              id: Option.none(),
              state: { title: "v0", visibility: "public", draft: false },
            }),
          );
          yield* actAs(as(member), publicationOps.publish(id));
          yield* actAs(as(member), ops.update({ id, patch: { title: "v1" } }));
          const at = DateTime.toDate(DateTime.makeUnsafe(NOW.getTime() + 60_000));
          yield* actAs(as(member), publicationOps.publish(id, { version: 1n, at }));
          const early = yield* titleSeen(actAs(anonymous, ops.get(id)));
          const rows = chain.rows().length;
          yield* TestClock.adjust("1 minute");
          const due = yield* titleSeen(actAs(anonymous, ops.get(id)));

          return { early, due, wrote: chain.rows().length - rows };
        }),
      );
      expect(seen).toEqual({ early: Option.some("v0"), due: Option.some("v1"), wrote: 0 });
    }),
  );

  it.effect(
    "scheduled reads the pending schedule per node, in one batch, for the head readers alone",
    () =>
      Effect.gen(function* () {
        const { ops, actAs, publicationOps, handlers } = gatedPosts();
        const seen = yield* atClock(
          Effect.gen(function* () {
            const create = (visibility: string) =>
              actAs(
                as(member),
                ops.create({ id: Option.none(), state: { title: "t", visibility, draft: false } }),
              ).pipe(Effect.map(({ id }) => id));
            const [soon, later, cancelled, unscheduled, tombstoned] = [
              yield* create("public"),
              yield* create("public"),
              yield* create("public"),
              yield* create("public"),
              yield* create("public"),
            ];
            const schedule = (id: string, at: Date) =>
              actAs(as(member), publicationOps.publish(id, { at }));
            yield* schedule(soon, hour(1));
            // Rescheduled: the latest record is the pending one.
            yield* schedule(later, hour(2));
            yield* schedule(later, hour(3));
            // Cancelled: an unpublish recorded after the schedule overtakes it.
            yield* schedule(cancelled, hour(1));
            yield* actAs(as(member), publicationOps.unpublish(cancelled));
            yield* schedule(tombstoned, hour(1));
            yield* actAs(as(member), ops.delete(tombstoned));
            const everyone = [soon, later, cancelled, unscheduled, tombstoned, "unknown"];
            const atOf = (who: Viewer) =>
              Effect.map(actAs(who, publicationOps.scheduled(everyone)), (found) =>
                Array.map(everyone, (id) =>
                  Option.getOrNull(Option.map(HashMap.get(found, id), (fact) => fact.at.getTime())),
                ),
              );
            const owner = yield* atOf(as(member));
            const rung = yield* atOf(as(moderator));
            const stranger = yield* atOf(as(otherMember));
            const reader = yield* atOf(anonymous);
            const wrapped = yield* actAs(
              as(member),
              present(handlers.publication).scheduled([soon]),
            );
            yield* TestClock.adjust("90 minutes");
            const arrived = yield* atOf(as(member));

            return { owner, rung, stranger, reader, wrapped: HashMap.size(wrapped), arrived };
          }),
        );
        const [one, , , , ,] = [hour(1).getTime()];
        expect(seen.owner).toEqual([one, hour(3).getTime(), null, null, null, null]);
        expect(seen.rung).toEqual(seen.owner);
        // Below the head-reading rungs a schedule is not disclosed.
        expect(seen.stranger).toEqual([null, null, null, null, null, null]);
        expect(seen.reader).toEqual([null, null, null, null, null, null]);
        expect(seen.wrapped).toBe(1);
        // The first schedule has arrived and is live, not pending; the other is still ahead.
        expect(seen.arrived).toEqual([null, hour(3).getTime(), null, null, null, null]);
      }),
  );

  it.effect("discardDraft appends the live version's state and never rewrites", () =>
    Effect.gen(function* () {
      const { ops, actAs, publicationOps, chain } = gatedPosts();
      const result = yield* atClock(
        Effect.gen(function* () {
          const { id } = yield* actAs(
            as(member),
            ops.create({
              id: Option.none(),
              state: { title: "v0", visibility: "public", draft: false },
            }),
          );
          const noLive = yield* Effect.flip(actAs(as(member), publicationOps.discardDraft(id)));
          yield* actAs(as(member), publicationOps.publish(id));
          const unchanged = yield* actAs(as(member), publicationOps.discardDraft(id));
          yield* actAs(as(member), ops.update({ id, patch: { title: "draft" } }));
          const before = chain.rows().map((row) => row.state["title"]);
          const written = yield* actAs(as(member), publicationOps.discardDraft(id));

          return { noLive: noLive._tag, unchanged, before, written, id };
        }),
      );
      expect(result.noLive).toBe("NotPublished");
      expect(result.unchanged).toEqual({ id: result.id, version: 0n });
      expect(result.before).toEqual(["v0", "draft"]);
      expect(result.written).toEqual({ id: result.id, version: 2n });
      expect(chain.rows().map((row) => row.state["title"])).toEqual(["v0", "draft", "v0"]);
    }),
  );

  it.effect("a preview grant widens get for exactly one node", () =>
    Effect.gen(function* () {
      const { ops, actAs, preview } = gatedPosts();
      const seen = yield* atClock(
        Effect.gen(function* () {
          const create = (title: string) =>
            actAs(
              as(member),
              ops.create({
                id: Option.none(),
                state: { title, visibility: "private", draft: false },
              }),
            );
          const firstId = (yield* create("a")).id;
          const secondId = (yield* create("b")).id;
          preview(Option.some(firstId));
          const granted = yield* titleSeen(actAs(anonymous, ops.get(firstId)));
          const other = yield* titleSeen(actAs(anonymous, ops.get(secondId)));
          const listed = yield* actAs(
            anonymous,
            ops.list({ limit: 10, offset: 0, includeDeleted: false, where: always }),
          );
          yield* actAs(as(member), ops.delete(firstId));
          const tombstone = yield* titleSeen(actAs(anonymous, ops.get(firstId)));

          return { granted, other, listed: listed.total, tombstone };
        }),
      );
      expect(seen).toEqual({
        granted: Option.some("a"),
        other: Option.none(),
        listed: 0,
        tombstone: Option.none(),
      });
    }),
  );

  it.effect(
    "publish and unpublish are gated like a write, record facts and fire their events; the cache only holds the live resource",
    () =>
      Effect.gen(function* () {
        const { ops, actAs, handlers, cache, publication } = gatedPosts({ withCache: true });
        const outcome = yield* atClock(
          Effect.gen(function* () {
            const { id } = yield* actAs(
              as(member),
              ops.create({
                id: Option.none(),
                state: { title: "v0", visibility: "public", draft: false },
              }),
            );
            const publishing = present(handlers.publication);
            const refused = yield* Effect.flip(actAs(as(otherMember), publishing.publish(id)));
            const missingVersion = yield* Effect.flip(
              actAs(as(member), publishing.publish(id, { version: 7n })),
            );
            yield* actAs(as(member), handlers.update({ id, patch: { title: "head" } }));
            const cachedBefore = cache.get(id);
            yield* actAs(as(member), publishing.publish(id, { version: 0n }));
            const cachedLive = cache.get(id);
            yield* actAs(as(member), handlers.update({ id, patch: { title: "head 2" } }));
            const cachedAfterEdit = cache.get(id);
            // Publishing the newer head (2) lands: a publication event is stamped at the
            // head, so the cache's compare-on-set orders it after the edits.
            yield* actAs(as(member), publishing.publish(id));
            const cachedRepublished = cache.get(id);
            yield* actAs(as(member), publishing.unpublish(id));
            const facts = yield* actAs(as(member), publishing.facts(id));

            return {
              refused: refused._tag,
              missingVersion: missingVersion._tag,
              cachedBefore,
              cachedLive,
              cachedAfterEdit,
              cachedRepublished,
              cachedAfterUnpublish: [cache.get(id), cache.versionOf(id)],
              facts: facts.map((fact) => Option.getOrNull(fact.version)),
              recorded: publication.recorded().length,
            };
          }),
        );
        expect(outcome.refused).toBe("Forbidden");
        expect(outcome.missingVersion).toBe("VersionNotFound");
        // Never the head: nothing live yet, then the live v0 through every head edit, then gone.
        expect(outcome.cachedBefore).toEqual(Option.none());
        expect(outcome.cachedLive).toEqual(Option.some(expect.objectContaining({ title: "v0" })));
        expect(outcome.cachedAfterEdit).toEqual(
          Option.some(expect.objectContaining({ title: "v0" })),
        );
        expect(outcome.cachedRepublished).toEqual(
          Option.some(expect.objectContaining({ title: "head 2", version: 2n })),
        );
        expect(outcome.cachedAfterUnpublish).toEqual([Option.none(), Option.some(2n)]);
        expect(outcome.facts).toEqual([0n, 2n, null]);
        expect(outcome.recorded).toBe(3);
      }),
  );

  /**
   * A publish whose cache write-through is held until released, and an
   * unpublish on the same head, through one leaf: the race the cache seam must survive. `serialised` runs each handler call under one per-node lock, the
   * serialisation docs/seams.md asks the application for.
   */
  const publicationRace = (serialised: boolean) =>
    Effect.gen(function* () {
      const { ops, cache, actAs } = gatedPosts();
      const arrived = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const held = subtypeHandlers(ops, {
        inTransaction: Effect.succeed(false),
        transact: (effect) => effect,
        cache: Option.some({
          set: (id, resource, version) =>
            Effect.andThen(
              Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(release)),
              cache.set(id, resource, version),
            ),
          delete: cache.delete,
        }),
      });
      const direct = subtypeHandlers(ops, {
        inTransaction: Effect.succeed(false),
        transact: (effect) => effect,
        cache: Option.some(cache),
      });
      const lock = yield* Semaphore.make(1);
      const perNode = <A, E>(effect: Effect.Effect<A, E>) =>
        serialised ? Semaphore.withPermit(lock, effect) : effect;
      const { id } = yield* actAs(
        as(member),
        ops.create({
          id: Option.none(),
          state: { title: "v0", visibility: "public", draft: false },
        }),
      );
      // The publish commits, reads the live resource and holds its write-through.
      const publishing = yield* Effect.forkChild(
        actAs(as(member), perNode(present(held.publication).publish(id))),
      );
      yield* Deferred.await(arrived);
      // The unpublish on the same head: queued behind the lock, or racing past it.
      const unpublishing = yield* Effect.forkChild(
        actAs(as(member), perNode(present(direct.publication).unpublish(id))),
      );
      if (!serialised) yield* Fiber.join(unpublishing);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(publishing);
      if (serialised) yield* Fiber.join(unpublishing);
      const live = yield* actAs(anonymous, Effect.option(ops.get(id)));

      return { live, cached: cache.get(id), version: cache.versionOf(id) };
    });

  it.effect(
    "a publish and an unpublish on one head, serialised per node, leave the cache as the live state",
    () =>
      Effect.gen(function* () {
        const outcome = yield* atClock(publicationRace(true));
        // The unpublish ran after the publish's write-through: nothing live, nothing cached.
        expect(outcome.live).toEqual(Option.none());
        expect([outcome.cached, outcome.version]).toEqual([Option.none(), Option.some(0n)]);
      }),
  );

  it.effect(
    "unserialised, the publish's late write-through re-caches past the unpublish: the accepted gap",
    () =>
      Effect.gen(function* () {
        const outcome = yield* atClock(publicationRace(false));
        // Both stamp the same head, so compare-on-set admits the late `set`. The
        // docs/seams.md makes serialising publication per node the store's job.
        expect(outcome.live).toEqual(Option.none());
        expect(outcome.cached).toEqual(Option.some(expect.objectContaining({ title: "v0" })));
      }),
  );

  it.effect("a before hook can refuse a publish, and is shown the head", () =>
    Effect.gen(function* () {
      const chain = makeInMemoryVersionChain("posts");
      const heads = makeInMemoryLeafStore(chain, { columns: ["title", "visibility", "draft"] });
      const publication = makeInMemoryPublication({ chain, leaves: heads });
      const shown: Array<string> = [];
      const ops = defineSubtype<LeafRow, LeafRow, never, never>({
        type: "posts",
        access: ownedAccess({ draft: true }),
        chain,
        leaves: publication.leaves,
        viewer: Effect.succeed(as(member)),
        policy: gardeneriaPolicy,
        followers: follows,
        toResource: (row) => row,
        publication: { live: publication.live, facts: publication.facts },
        hooks: Effect.succeed({
          before: [
            {
              name: "approval",
              run: (event) => {
                shown.push(
                  `${event.action}:${Option.map(event.prior, (prior) => prior.version).pipe(Option.getOrNull)}`,
                );
                return event.action === "publish"
                  ? Effect.fail(
                      new WriteRejected({
                        type: event.type,
                        id: event.id,
                        action: event.action,
                        reason: "unapproved",
                      }),
                    )
                  : Effect.succeed(event.patch);
              },
            },
          ],
          after: [],
        }),
      });
      const tag = yield* atClock(
        Effect.gen(function* () {
          const { id } = yield* ops.create({
            id: Option.none(),
            state: { title: "t", visibility: "public", draft: false },
          });

          return (yield* Effect.flip(present(ops.publication).publish(id)))._tag;
        }),
      );
      expect(tag).toBe("WriteRejected");
      expect(shown).toEqual(["create:null", "publish:0"]);
      expect(publication.recorded()).toEqual([]);
    }),
  );

  it("a leaf without the live pointer has no publication operations, and reads its head as before", () => {
    const { ops } = ownedPosts();
    expect(Option.isNone(ops.publication)).toBe(true);
  });
});

/** The parents {@link parentedPosts} hang under: a deleted one hides its children. */
const LIVE_PARENTS = membersWhere("parents", eq("deleted", false));

/** Children of a live parent, for every viewer but one shown deleted rows. */
const underLiveParent: ReadableRule = (_viewer, { includeDeleted }) =>
  includeDeleted ? always : isIn("parentId", LIVE_PARENTS);

/** A resource that names the hidden link only to a signed-in viewer. */
const toParented = (row: LeafRow, viewer: Viewer) => ({
  id: row.id,
  title: row["title"] ?? null,
  link: Option.isSome(viewer) ? "private" : null,
});

/**
 * A leaf whose rows read only while their parent is live. `distinctReads`
 * counts the store's `distinct` calls, the read a rule costs; `log` is what
 * the lock, the head reads, and the appended step did, in order.
 */
const parentedPosts = (
  options: {
    readonly access?: LeafAccess;
    readonly gated?: boolean;
    readonly readable?: ReadableRule;
    readonly appended?: Effect.Effect<void, WriteRejected>;
  } = {},
) => {
  const access = options.access ?? ownedAccess();
  const parents = MutableHashMap.make(["p-live", false], ["p-gone", true]);
  const log: Array<string> = [];
  const chain = makeInMemoryVersionChain("posts");
  const store = makeInMemoryLeafStore(chain, {
    columns: ["title", "visibility", "draft", "parentId"],
    relations: {
      parents: {
        key: "id",
        rows: () => Array.map(Array.fromIterable(parents), ([id, deleted]) => ({ id, deleted })),
      },
    },
  });
  const publication = makeInMemoryPublication({ chain, leaves: store });
  let distinctReads = 0;
  const heads = options.gated === true ? publication.leaves : store;
  let viewer: Viewer = anonymous;
  let grant = Option.none<string>();
  const ops = defineSubtype({
    type: "posts",
    access,
    chain: {
      ...chain,
      head: (id: string) =>
        Effect.andThen(
          Effect.sync(() => log.push("head")),
          chain.head(id),
        ),
    },
    leaves: {
      ...heads,
      distinct: (query) =>
        Effect.suspend(() => {
          distinctReads += 1;
          return heads.distinct(query);
        }),
    },
    viewer: Effect.sync(() => viewer),
    policy: gardeneriaPolicy,
    followers: follows,
    toResource: toParented,
    readable: options.readable ?? underLiveParent,
    lock: (id) => Effect.sync(() => void log.push(`lock ${id}`)),
    appended: ({ action, version }) =>
      Effect.andThen(
        Effect.sync(() => log.push(`${action} ${version}`)),
        options.appended ?? Effect.void,
      ),
    ...(options.gated === true && {
      publication: {
        live: publication.live,
        facts: publication.facts,
        preview: Effect.sync(() => grant),
      },
    }),
  });
  const actAs = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      viewer = who;
      return effect;
    });
  /** A public post under a parent, written by its owner (an admin, on a reference leaf). */
  const post = (id: string, parentId: string) =>
    actAs(
      as(access.kind === "owned" ? member : admin),
      ops.create({
        id: Option.some(id),
        state: { title: id, visibility: "public", draft: false, parentId },
      }),
    );
  const setParentDeleted = (id: string, deleted: boolean) => {
    MutableHashMap.set(parents, id, deleted);
  };
  const preview = (id: string) => {
    grant = Option.some(id);
  };
  const started = () => {
    log.length = 0;
  };
  return {
    ops,
    actAs,
    post,
    setParentDeleted,
    preview,
    log,
    started,
    reads: () => distinctReads,
    store,
  };
};

const allRows = (includeDeleted = false): ListRequest => ({
  limit: 10,
  offset: 0,
  includeDeleted,
  where: always,
});

describe("defineSubtype — a leaf's own read rule (`readable`)", () => {
  it.effect("hides the same row from every read, the owner's included (SEC-AUTH-ENUM-001)", () =>
    Effect.gen(function* () {
      const { ops, actAs, post, store } = parentedPosts();
      yield* post("a", "p-live");
      yield* post("b", "p-gone");
      yield* Effect.forEach(
        [anonymous, as(otherMember), as(member)],
        Effect.fnUntraced(function* (who) {
          const read = actAs(who, ops.getMany(["a", "b"]));
          expect([...HashMap.keys(yield* read)]).toEqual(["a"]);
          expect((yield* actAs(who, ops.get("a"))).id).toBe("a");
          expect(yield* tagOf(actAs(who, ops.get("b")))).toEqual(Option.some("NodeNotFound"));
          expect(yield* actAs(who, ops.list(allRows()))).toMatchObject({
            rows: [{ id: "a" }],
            total: 1,
          });
        }),
        { concurrency: 1 },
      );
      expect(Option.isNone(yield* ops.publicResource("b"))).toBe(true);
      expect(Option.isSome(yield* ops.publicResource("a"))).toBe(true);
      const scope = {
        access: ownedAccess(),
        columns: store.columns,
        policy: gardeneriaPolicy,
        followers: follows,
      };
      const searched = (extra: { readonly readable?: ReadableRule }) =>
        store.list({
          where: searchScopeFilter({ ...scope, ...extra }, anonymous, allRows()),
          orderBy: [],
          limit: 10,
          offset: 0,
        });
      expect(
        Array.map((yield* searched({ readable: underLiveParent })).rows, (row) => row.id),
      ).toEqual(["a"]);
      expect((yield* searched({})).rows).toHaveLength(2);
    }),
  );

  it.effect("follows the parent, with no write to the row", () =>
    Effect.gen(function* () {
      const { ops, actAs, post, setParentDeleted } = parentedPosts();
      yield* post("a", "p-live");
      setParentDeleted("p-live", true);
      expect(yield* tagOf(actAs(anonymous, ops.get("a")))).toEqual(Option.some("NodeNotFound"));
      expect(
        yield* actAs(anonymous, ops.owners({ includeDeleted: false, limit: 10, offset: 0 })),
      ).toMatchObject({ rows: [] });
      setParentDeleted("p-live", false);
      expect((yield* actAs(anonymous, ops.get("a"))).id).toBe("a");
      expect(
        yield* actAs(anonymous, ops.owners({ includeDeleted: false, limit: 10, offset: 0 })),
      ).toMatchObject({ rows: [member.id] });
    }),
  );

  it.effect("tells the rule deleted rows are shown only on the view-deleted rung", () =>
    Effect.gen(function* () {
      const { ops, actAs, post } = parentedPosts();
      yield* post("b", "p-gone");
      expect(yield* actAs(as(moderator), ops.list(allRows()))).toMatchObject({ rows: [] });
      expect(yield* actAs(as(moderator), ops.list(allRows(true)))).toMatchObject({
        rows: [{ id: "b" }],
      });
      expect((yield* actAs(as(moderator), ops.get("b"))).id).toBe("b");
      expect(yield* actAs(as(member), ops.list(allRows(true)))).toMatchObject({ rows: [] });
    }),
  );

  it.effect("costs a read by id one query, and none where it narrows nothing", () =>
    Effect.gen(function* () {
      const { ops, actAs, post, reads } = parentedPosts();
      yield* post("a", "p-live");
      yield* post("c", "p-live");
      const before = reads();
      yield* actAs(as(moderator), ops.getMany(["a", "c"]));
      expect(reads() - before).toBe(0);
      yield* actAs(anonymous, ops.getMany(["a", "c"]));
      expect(reads() - before).toBe(1);
    }),
  );

  it.effect("a hidden reference row refuses its writes as `get` does", () =>
    Effect.gen(function* () {
      const { ops, actAs, post, log, started } = parentedPosts({ access: { kind: "reference" } });
      yield* post("b", "p-gone");
      started();
      expect(
        yield* tagOf(actAs(as(contributor), ops.update({ id: "b", patch: { title: "x" } }))),
      ).toEqual(Option.some("NodeNotFound"));
      expect(log).toEqual([]);
    }),
  );

  it.effect("narrows live rows on a gated leaf, and a preview grant bypasses it", () =>
    atClock(
      Effect.gen(function* () {
        const { ops, actAs, post, preview } = parentedPosts({
          access: ownedAccess({ draft: true }),
          gated: true,
        });
        yield* post("a", "p-live");
        yield* post("b", "p-gone");
        const { publish, scheduled } = present(ops.publication);
        yield* actAs(as(member), publish("a"));
        yield* actAs(as(member), publish("b", { at: hour(1) }));
        // The member's scheduled post hangs under a deleted parent.
        expect(HashMap.size(yield* actAs(as(member), scheduled(["a", "b"])))).toBe(0);
        yield* TestClock.setTime(hour(2).getTime());
        expect([...HashMap.keys(yield* actAs(anonymous, ops.getMany(["a", "b"])))]).toEqual(["a"]);
        expect(yield* actAs(anonymous, ops.list(allRows()))).toMatchObject({
          rows: [{ id: "a" }],
        });
        preview("b");
        expect((yield* actAs(anonymous, ops.get("b"))).id).toBe("b");
      }),
    ),
  );
});

describe("defineSubtype — a resource shaped for its viewer", () => {
  it.effect("reads are shaped for the reader, and the cache holds the anonymous shape", () =>
    Effect.gen(function* () {
      const { ops, actAs, post } = parentedPosts();
      yield* post("a", "p-live");
      expect((yield* actAs(as(member), ops.get("a"))).link).toBe("private");
      expect((yield* actAs(anonymous, ops.get("a"))).link).toBeNull();
      const cached = MutableHashMap.empty<string, unknown>();
      const handlers = subtypeHandlers(ops, {
        inTransaction: Effect.succeed(false),
        transact: (effect) => effect,
        cache: Option.some({
          set: (id, resource) => Effect.sync(() => void MutableHashMap.set(cached, id, resource)),
          delete: (id) => Effect.sync(() => void MutableHashMap.remove(cached, id)),
        }),
      });
      const written = yield* actAs(
        as(member),
        handlers.update({ id: "a", patch: { title: "again" } }),
      );
      expect(readBack(written)).toEqual({ id: "a", title: "again", link: "private" });
      // CACHE-AUTH-005: what a public cache serves is what the public reads.
      expect(MutableHashMap.get(cached, "a")).toEqual(
        Option.some({ id: "a", title: "again", link: null }),
      );
    }),
  );
});

describe("defineSubtype — `lock` and `appended`", () => {
  it.effect("locks after the gate and before the head, then records the version", () =>
    Effect.gen(function* () {
      const { ops, actAs, post, log, started } = parentedPosts();
      yield* post("a", "p-live");
      expect(log).toEqual(["create 0"]);
      started();
      yield* actAs(as(member), ops.update({ id: "a", patch: { title: "v1" } }));
      expect(log[0]).toBe("lock a");
      expect(Array.last(log)).toEqual(Option.some("update 1"));
      const steps = Effect.fnUntraced(function* <A, E>(write: Effect.Effect<A, E>) {
        started();
        yield* actAs(as(member), write);

        return Array.filter(log, (step) => step !== "head");
      });
      expect(yield* steps(ops.delete("a"))).toEqual(["lock a", "delete 2"]);
      // Deleting a deleted node appends nothing.
      expect(yield* steps(ops.delete("a"))).toEqual(["lock a"]);
      expect(yield* steps(ops.restore({ id: "a", patch: {} }))).toEqual(["lock a", "restore 3"]);
      expect(yield* steps(ops.restoreVersion("a", 0n))).toEqual(["lock a", "restoreVersion 4"]);
    }),
  );

  it.effect("a refused caller neither locks nor records", () =>
    Effect.gen(function* () {
      const { ops, actAs, post, log, started } = parentedPosts();
      yield* post("a", "p-live");
      started();
      expect(
        yield* tagOf(actAs(as(otherMember), ops.update({ id: "a", patch: { title: "x" } }))),
      ).toEqual(Option.some("Forbidden"));
      expect(yield* tagOf(actAs(anonymous, ops.delete("a")))).toEqual(Option.some("Unauthorized"));
      expect(log).toEqual([]);
    }),
  );

  it.effect("the publication operations lock; only a discarded draft records a version", () =>
    atClock(
      Effect.gen(function* () {
        const { ops, actAs, post, log, started } = parentedPosts({
          access: ownedAccess({ draft: true }),
          gated: true,
        });
        yield* post("a", "p-live");
        const { publish, unpublish, discardDraft } = present(ops.publication);
        const steps = Effect.fnUntraced(function* <A, E>(write: Effect.Effect<A, E>) {
          started();
          yield* actAs(as(member), write);

          return Array.filter(log, (step) => step !== "head");
        });
        expect(yield* steps(publish("a"))).toEqual(["lock a"]);
        // The head is already live, so there is nothing to discard.
        expect(yield* steps(discardDraft("a"))).toEqual(["lock a"]);
        yield* actAs(as(member), ops.update({ id: "a", patch: { title: "v1" } }));
        expect(yield* steps(discardDraft("a"))).toEqual(["lock a", "restoreVersion 2"]);
        expect(yield* steps(unpublish("a"))).toEqual(["lock a"]);
      }),
    ),
  );

  it.effect("a failure recording the version fails the write", () =>
    Effect.gen(function* () {
      const { post } = parentedPosts({
        appended: Effect.fail(
          new WriteRejected({ type: "posts", id: "a", action: "create", reason: "snapshot" }),
        ),
      });
      expect(yield* tagOf(post("a", "p-live"))).toEqual(Option.some("WriteRejected"));
    }),
  );
});
