/**
 * The kernel's access seams against effect-auth's published spelling of the
 * same rules: two implementations of one policy that must never
 * disagree.
 *
 * - The row predicate: `canViewOwned` over a policy and follower seam built
 *   from effect-auth's `Guard` / `IsFollower` agrees with `OwnedAccess.make`'s
 *   `canView` for every visibility × draft × viewer × follows cell.
 * - The read scope: `readScopeFor` agrees with `OwnedAccess`'s `readScope`,
 *   the follower set included.
 * - The serveability policy (`CACHE-AUTH-005`): on the two axes effect-auth's
 *   `OwnedAccess.serveableAxes` names (`visibility`, `draft`),
 *   `isPubliclyServeable` with `owned: true` gives the same answer as
 *   `Cacheability.publiclyServeable`, and on attributes carrying the kernel's
 *   further axes (`moderationState`, `deletedAt`) it is never more lenient.
 *
 * - The bridge: `accessPolicyFromGuards` (the guard kit's ladder) answers
 *   each of the four role axes exactly as the kit's own `decideRole` does,
 *   and fails closed off the ladder; `viewerFromGuards` is the kit's viewer.
 *
 * effect-auth is a required peer of the kernel (option (c)), and
 * the kernel's read predicates, read scope and owned serveability axes now
 * delegate to it (`src/internal/delegated-access.ts`, `./Publication`).
 * These matrices are the parity acceptance tests of that bridge: with an
 * audience seam (`IsMember` / `groups`) as well as without, for the
 * reference reading (`ReferenceAccess`) as well as the owned one, and for the
 * answers delegation changed (an empty id names nobody; the
 * stricter owned serveability axes).
 *
 * @module tests/effect-auth
 */

import {
  Cacheability,
  Guard,
  Ladder,
  OwnedAccess,
  ReferenceAccess,
} from "@thomasfosterau/effect-auth";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { ne, never, noMembers, eq, membersWhere, type MemberSet } from "../src/Filter.ts";
import { referenceRowOf } from "../src/internal/delegated-access.ts";
import { canViewReferenceRow } from "../src/internal/reference-columns.ts";
import { isPubliclyServeable } from "../src/Publication.ts";
import {
  canViewOwned,
  ownedAccess,
  readScopeFor,
  softDeleteFilter,
  type ReadScope,
} from "../src/Access.ts";
import { searchHeadFor } from "../src/Search.ts";
import {
  accessPolicyFromGuards,
  viewerFromGuards,
  type AccessPolicy,
  type FollowerSeam,
  type Viewer,
  type ViewerAccount,
} from "../src/Viewer.ts";

/** gardeneria's ladder and axes, as effect-auth spells them. */
const Roles = Ladder.make(["user", "contributor", "moderator", "admin"]);

class CurrentViewer extends Context.Service<CurrentViewer, Option.Option<ViewerAccount>>()(
  "@pulpit-test/CurrentViewer",
) {}

const guards = Guard.make({ ladder: Roles, viewer: CurrentViewer });
const owned = OwnedAccess.make({ guards, viewPrivate: "moderator" });
const reference = ReferenceAccess.make({ guards, viewPrivate: "moderator" });

/** gardeneria's four axes on that ladder. */
const axes = {
  viewPrivate: "moderator",
  viewDeleted: "moderator",
  moderate: "moderator",
  writeCorpus: "contributor",
} as const;

/** The kernel's `AccessPolicy` from the guards, through the exported helper. */
const policy = accessPolicyFromGuards(guards, axes);

/** The same four questions asked of the guard kit's own role gate, `decideRole`. */
const decided: AccessPolicy = {
  canViewPrivate: (account) => guards.decideRole(Option.some(account), axes.viewPrivate),
  canViewDeleted: (account) => guards.decideRole(Option.some(account), axes.viewDeleted),
  canModerate: (account) => guards.decideRole(Option.some(account), axes.moderate),
  canWriteCorpus: (account) => guards.decideRole(Option.some(account), axes.writeCorpus),
};

/** The kernel's `Viewer`, read from the guards' viewer service. */
const viewerFrom: Effect.Effect<Viewer, never, CurrentViewer> = viewerFromGuards(guards);

const OWNER = "u-owner";
const accounts: ReadonlyArray<readonly [string, Viewer]> = [
  ["anonymous", Option.none()],
  ["owner", Option.some({ id: OWNER, role: "user" })],
  ["stranger", Option.some({ id: "u-stranger", role: "user" })],
  ["contributor", Option.some({ id: "u-contributor", role: "contributor" })],
  ["moderator", Option.some({ id: "u-moderator", role: "moderator" })],
  ["an unknown role", Option.some({ id: "u-unknown", role: "superuser" })],
  ["an empty id", Option.some({ id: "", role: "user" })],
  ["an empty-id moderator", Option.some({ id: "", role: "moderator" })],
];

/** One follower seam, read by both sides: effect-auth's `IsFollower` service differs only in how it spells a set. */
const seamFor = (follows: boolean): FollowerSeam<never, never> => ({
  isFollower: (_followerId, ownerId) => Effect.succeed(follows && ownerId === OWNER),
  following: () => membersWhere("follows", eq("follows", follows)),
});

/** effect-auth's spelling of a kernel set: an adapter's query value, or its `nobody` for no members. */
const authSet = (set: MemberSet): OwnedAccess.FollowingSet =>
  Equal.equals(set, noMembers) ? OwnedAccess.nobody : OwnedAccess.subquery(set);

const isFollowerOf = (seam: FollowerSeam<never, never>): OwnedAccess.IsFollower["Service"] => ({
  isFollower: seam.isFollower,
  following: (followerId) => authSet(seam.following(followerId)),
});

const run = <A>(
  effect: Effect.Effect<A, never, CurrentViewer | OwnedAccess.IsFollower>,
  viewer: Viewer,
  seam: FollowerSeam<never, never>,
) =>
  effect.pipe(
    Effect.provideService(CurrentViewer, viewer),
    Effect.provideService(OwnedAccess.IsFollower, isFollowerOf(seam)),
  );

describe("canViewOwned ≡ OwnedAccess.canView", () => {
  const cases = Array.flatMap(accounts, ([name, viewer]) =>
    Array.flatMap(["public", "followers", "private"] as const, (visibility) =>
      Array.flatMap([false, true], (draft) =>
        Array.map([false, true], (follows) => ({
          label: `${name} × ${visibility} × draft ${String(draft)} × follows ${String(follows)}`,
          viewer,
          visibility,
          draft,
          follows,
        })),
      ),
    ),
  );

  it.effect.each(cases)("$label", ({ viewer, visibility, draft, follows }) =>
    Effect.gen(function* () {
      const seam = seamFor(follows);
      const kernel = yield* canViewOwned(viewer, policy, seam, {
        ownerId: OWNER,
        visibility,
        draft,
        unapproved: false,
      });
      expect(kernel).toBe(
        yield* run(owned.canView({ ownerId: Option.some(OWNER), visibility, draft }), viewer, seam),
      );
    }),
  );
});

/**
 * The kernel's read scope as effect-auth spells it. A member scope's `groups`
 * is absent when the follower seam has no audience pair (the kernel's
 * contract, `ReadScope`), where `OwnedAccess.readScope` (0.3.0+) always
 * carries one, `OwnedAccess.nobody` without an `IsMember` service: the same
 * set of rows, so the parity compares them as equal.
 */
const asAuthScope = (scope: ReadScope) =>
  scope.kind === "member"
    ? {
        ...scope,
        following: authSet(scope.following),
        groups: authSet(scope.groups ?? noMembers),
      }
    : scope;

describe("readScopeFor ≡ OwnedAccess.readScope", () => {
  it.effect.each(Array.map(accounts, ([label, viewer]) => ({ label, viewer })))(
    "$label",
    ({ viewer }) =>
      Effect.gen(function* () {
        const seam = seamFor(true);
        const kernel = yield* run(
          Effect.map(viewerFrom, (read) => readScopeFor(read, policy, seam)),
          viewer,
          seam,
        );
        expect(asAuthScope(kernel)).toEqual(yield* run(owned.readScope, viewer, seam));
      }),
  );

  it.effect("fails closed to nobody when no follower seam is provided", () =>
    Effect.gen(function* () {
      const viewer: Viewer = Option.some({ id: "u-stranger", role: "user" });
      const auth = yield* owned.readScope.pipe(Effect.provideService(CurrentViewer, viewer));
      expect(auth).toEqual(
        asAuthScope(
          readScopeFor(viewer, policy, {
            isFollower: () => Effect.succeed(false),
            following: () => noMembers,
          }),
        ),
      );
    }),
  );
});

describe("isPubliclyServeable ≡ Cacheability.publiclyServeable (CACHE-AUTH-005)", () => {
  const authServeable = Cacheability.publiclyServeable(OwnedAccess.serveableAxes);
  /* oxlint-disable effect/prefer-option-over-null -- a cached resource's attributes arrive as JSON: `null`, an explicit `undefined` and an absent key are three inputs the gate must each refuse or admit */
  /** An attribute value, or `ABSENT` for a key the attributes omit. */
  type Cell = string | boolean | null | undefined | typeof ABSENT;
  type Attributes = Record.ReadonlyRecord<string, string | boolean | null | undefined>;
  /* oxlint-enable effect/prefer-option-over-null */
  const ABSENT: unique symbol = Symbol("absent");
  const attributesOf = (entries: ReadonlyArray<readonly [string, Cell]>): Attributes =>
    Array.reduce(entries, Record.empty<string, Attributes[string]>(), (acc, [key, value]) =>
      value === ABSENT ? acc : Record.set(acc, key, value),
    );

  const draftValues: ReadonlyArray<Cell> = [ABSENT, undefined, false, true, null];
  const axisCases = Array.flatMap(
    [ABSENT, undefined, "public", "followers", "private", null] satisfies ReadonlyArray<Cell>,
    (visibility) =>
      Array.map(draftValues, (draft) => ({
        label: `visibility ${String(visibility)} × draft ${String(draft)}`,
        attributes: attributesOf([
          ["visibility", visibility],
          ["draft", draft],
        ]),
      })),
  );

  it.each(axisCases)("$label", ({ attributes }) => {
    expect(isPubliclyServeable({ attributes }, { owned: true })).toBe(authServeable(attributes));
  });

  it("is never more lenient on the kernel's further axes", () => {
    const rows = Array.flatMap(
      [ABSENT, "approved", "pending", null] satisfies ReadonlyArray<Cell>,
      (moderationState) =>
        Array.flatMap(
          [ABSENT, null, "2026-01-01T00:00:00.000Z"] satisfies ReadonlyArray<Cell>,
          (deletedAt) =>
            Array.map(draftValues, (draft) =>
              attributesOf([
                ["visibility", "public"],
                ["draft", draft],
                ["moderationState", moderationState],
                ["deletedAt", deletedAt],
              ]),
            ),
        ),
    );
    const kernelServes = Array.filter(rows, (attributes) =>
      isPubliclyServeable({ attributes }, { owned: true }),
    );
    expect(kernelServes.length).toBeGreaterThan(0);
    expect(Array.filter(kernelServes, (attributes) => !authServeable(attributes))).toEqual([]);
  });
});

describe("accessPolicyFromGuards ≡ the guard kit's decideRole", () => {
  const questions = ["canViewPrivate", "canViewDeleted", "canModerate", "canWriteCorpus"] as const;
  // The policy answers the ladder alone; an empty-id viewer is anonymous
  // before any rung is asked (the read paths' `knownViewer`), so the
  // empty-id accounts are not ladder questions.
  const cases = Array.flatMap(
    Array.filterMap(accounts, ([name, viewer]) =>
      Option.match(
        Option.filter(viewer, (account) => account.id !== ""),
        {
          onNone: () => Result.failVoid,
          onSome: (account) => Result.succeed({ name, account }),
        },
      ),
    ),
    ({ name, account }) =>
      Array.map(questions, (question) => ({ label: `${name} × ${question}`, account, question })),
  );

  it.each(cases)("$label", ({ account, question }) => {
    expect(policy[question](account)).toBe(decided[question](account));
  });

  it("fails closed for a role outside the ladder", () => {
    const outsider = { id: "u-outsider", role: "superuser" };
    expect(Array.map(questions, (question) => policy[question](outsider))).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});

/**
 * The audience seam: the kernel's `FollowerSeam` with its
 * `isMember` / `groups` pair, and the same answers as effect-auth's
 * `IsFollower` and `IsMember` services.
 */
const GROUP = "g-club";
const audienceFor = (follows: boolean, member: boolean) => {
  const following = membersWhere("follows", eq("follows", follows));
  const groups = membersWhere("memberships", eq("member", member));
  const isFollower = (_followerId: string, ownerId: string) =>
    Effect.succeed(follows && ownerId === OWNER);
  const isMember = (_accountId: string, groupId: string) =>
    Effect.succeed(member && groupId === GROUP);
  return {
    kernel: {
      isFollower,
      following: () => following,
      isMember,
      groups: () => groups,
    } satisfies FollowerSeam<never, never>,
    follower: { isFollower, following: () => authSet(following) },
    member: { isMember, groupsOf: () => authSet(groups) },
  };
};

const runWithAudience = <A>(
  effect: Effect.Effect<A, never, CurrentViewer | OwnedAccess.IsFollower | OwnedAccess.IsMember>,
  viewer: Viewer,
  audience: ReturnType<typeof audienceFor>,
) =>
  effect.pipe(
    Effect.provideService(CurrentViewer, viewer),
    Effect.provideService(OwnedAccess.IsFollower, audience.follower),
    Effect.provideService(OwnedAccess.IsMember, audience.member),
  );

const audiences = Array.flatMap([false, true], (follows) =>
  Array.map([false, true], (member) => ({ follows, member })),
);

describe("canViewOwned ≡ OwnedAccess.canView, with an audience seam", () => {
  const cases = Array.flatMap(accounts, ([name, viewer]) =>
    Array.flatMap(["public", "followers", "group", "private"] as const, (visibility) =>
      Array.flatMap([false, true], (published) =>
        Array.flatMap(
          [Option.none<string>(), Option.some(GROUP), Option.some("g-other")],
          (group) =>
            Array.map(audiences, ({ follows, member }) => ({
              label: `${name} × ${visibility} × published ${String(published)} × group ${Option.getOrElse(group, () => "none")} × follows ${String(follows)} × member ${String(member)}`,
              viewer,
              visibility,
              published,
              group,
              follows,
              member,
            })),
        ),
      ),
    ),
  );

  it.effect.each(cases)("$label", ({ viewer, visibility, published, group, follows, member }) =>
    Effect.gen(function* () {
      const audience = audienceFor(follows, member);
      const facts = { ownerId: OWNER, visibility, draft: !published, unapproved: false };
      const kernel = yield* canViewOwned(
        viewer,
        policy,
        audience.kernel,
        Option.match(group, { onNone: () => facts, onSome: (groupId) => ({ ...facts, groupId }) }),
      );
      const auth = yield* runWithAudience(
        owned.canView({
          ownerId: Option.some(OWNER),
          visibility,
          draft: !published,
          unapproved: false,
          ...Option.match(group, { onNone: () => ({}), onSome: (groupId) => ({ groupId }) }),
        }),
        viewer,
        audience,
      );
      expect(kernel).toBe(auth);
    }),
  );

  it.effect.each([false, true])("reads unapproved %s as effect-auth does", (unapproved) =>
    Effect.gen(function* () {
      const audience = audienceFor(true, true);
      const viewer: Viewer = Option.some({ id: "u-stranger", role: "user" });
      const row = { ownerId: OWNER, visibility: "group", draft: false, groupId: GROUP } as const;
      expect(yield* canViewOwned(viewer, policy, audience.kernel, { ...row, unapproved })).toBe(
        yield* runWithAudience(
          owned.canView({ ...row, ownerId: Option.some(OWNER), unapproved }),
          viewer,
          audience,
        ),
      );
    }),
  );
});

describe("readScopeFor ≡ OwnedAccess.readScope ≡ ReferenceAccess.readScope, with an audience seam", () => {
  it.effect.each(Array.map(accounts, ([label, viewer]) => ({ label, viewer })))(
    "$label",
    ({ viewer }) =>
      Effect.gen(function* () {
        const audience = audienceFor(true, true);
        const kernel = readScopeFor(viewer, policy, audience.kernel);
        const auth = yield* runWithAudience(owned.readScope, viewer, audience);
        expect(asAuthScope(kernel)).toEqual(auth);
        expect(yield* runWithAudience(reference.readScope, viewer, audience)).toEqual(auth);
      }),
  );
});

describe("canViewReferenceRow ≡ ReferenceAccess.canView", () => {
  const FOLLOWED = OWNER;
  const access = { followersOfColumn: "followersOf", groupColumn: "groupId" };
  const scoped = HashSet.make("visibility", "followersOf", "groupId");
  const unscoped = HashSet.make("followersOf", "groupId");
  const visibilities = ["public", "followers", "group", "private", null, "secret"] as const;
  const cases = Array.flatMap(accounts, ([name, viewer]) =>
    Array.flatMap(visibilities, (visibility) =>
      Array.flatMap([FOLLOWED, "u-stranger", ""], (followersOf) =>
        Array.flatMap(audiences, ({ follows, member }) =>
          Array.map([true, false], (hasAxis) => ({
            label: `${name} × ${String(visibility)} × followers-of "${followersOf}" × axis ${String(hasAxis)} × follows ${String(follows)} × member ${String(member)}`,
            viewer,
            visibility,
            followersOf,
            hasAxis,
            follows,
            member,
          })),
        ),
      ),
    ),
  );

  it.effect.each(cases)("$label", ({ viewer, visibility, followersOf, hasAxis, follows, member }) =>
    Effect.gen(function* () {
      const audience = audienceFor(follows, member);
      const kernel = yield* canViewReferenceRow(
        access,
        hasAxis ? scoped : unscoped,
        viewer,
        policy,
        audience.kernel,
        {
          visibility,
          followersOf,
          groupId: GROUP,
        },
      );
      // The row as effect-auth reads it: no axis on a view without the column; a
      // value outside the enum (NULL included) is `private`; `""` names nobody.
      const row: ReferenceAccess.ReferenceRow = hasAxis
        ? {
            visibility: visibility === null || visibility === "secret" ? "private" : visibility,
            groupId: GROUP,
            ...Option.match(
              Option.filter(Option.fromUndefinedOr(followersOf), (id) => id !== ""),
              { onNone: () => ({}), onSome: (id) => ({ followersOf: id }) },
            ),
          }
        : {};
      expect(kernel).toBe(yield* runWithAudience(reference.canView(row), viewer, audience));
    }),
  );
});

describe("a NULL visibility reaches effect-auth as private, never as no axis (PUB-009)", () => {
  const anonymous: Viewer = Option.none();
  const nullVisibility = Option.some<null>(null);

  it("the bridge reads it as `private`", () => {
    expect(
      referenceRowOf({
        visibility: nullVisibility,
        followersOf: Option.none(),
        groupId: Option.none(),
      }),
    ).toEqual({ visibility: "private", followersOf: undefined, groupId: undefined });
  });

  it.effect("so the anonymous viewer never reads the row, where an absent axis would show it", () =>
    Effect.gen(function* () {
      const seam = seamFor(false);
      expect(
        yield* canViewReferenceRow({}, HashSet.make("visibility"), anonymous, policy, seam, {
          visibility: null,
        }),
      ).toBe(false);
      // The fail-open the bridge must never produce: an omitted axis is unscoped.
      expect(yield* run(reference.canView({}), anonymous, seam)).toBe(true);
    }),
  );
});
const ownedRowFacts = (ownerId: string, visibility: "followers" | "private") => ({
  ownerId,
  visibility,
  draft: false,
  unapproved: false,
});

describe("an empty id names nobody", () => {
  const seam: FollowerSeam<never, never> = {
    isFollower: () => Effect.succeed(true),
    following: () => noMembers,
  };
  const emptyId: Viewer = Option.some({ id: "", role: "user" });
  const emptyModerator: Viewer = Option.some({ id: "", role: "moderator" });
  const stranger: Viewer = Option.some({ id: "u-stranger", role: "user" });
  const view = (viewer: Viewer, row: ReturnType<typeof ownedRowFacts>) =>
    canViewOwned(viewer, policy, seam, row);

  it.effect("an empty-id viewer reads as anonymous", () =>
    Effect.gen(function* () {
      expect(readScopeFor(emptyId, policy, seam)).toEqual({ kind: "public" });
      expect(readScopeFor(emptyModerator, policy, seam)).toEqual({ kind: "public" });
      expect(yield* view(emptyId, ownedRowFacts("", "private"))).toBe(false);
      expect(yield* view(emptyModerator, ownedRowFacts(OWNER, "private"))).toBe(false);
    }),
  );

  it.effect("an empty owner is nobody's, and never reaches the follower seam", () =>
    Effect.gen(function* () {
      expect(yield* view(stranger, ownedRowFacts("", "followers"))).toBe(false);
      expect(
        yield* view(
          Option.some({ id: "u-moderator", role: "moderator" }),
          ownedRowFacts("", "private"),
        ),
      ).toBe(true);
    }),
  );

  it("no rung outside the predicates admits an empty-id viewer", () => {
    expect(softDeleteFilter(emptyModerator, policy, true)).toEqual(ne("action", "delete"));
    expect(searchHeadFor({ access: ownedAccess(), policy }, emptyModerator)).toEqual(never);
    expect(searchHeadFor({ access: ownedAccess(), policy }, emptyId)).toEqual(never);
  });

  it.effect("an empty followers-of account names nobody", () =>
    Effect.gen(function* () {
      expect(
        yield* canViewReferenceRow(
          { followersOfColumn: "followersOf" },
          HashSet.make("visibility", "followersOf"),
          emptyId,
          policy,
          seam,
          { visibility: "followers", followersOf: "" },
        ),
      ).toBe(false);
    }),
  );
});

describe("the owned serveability axes are effect-auth's (CACHE-AUTH-005)", () => {
  const serve = Cacheability.publiclyServeable(OwnedAccess.serveableAxes);
  const tightened = [
    { label: "unapproved: true", attributes: { visibility: "public", unapproved: true } },
    { label: "unapproved: null", attributes: { visibility: "public", unapproved: null } },
    { label: "deletedAt: undefined", attributes: { visibility: "public", deletedAt: undefined } },
  ];

  it.each(tightened)("refuses $label, as effect-auth does", ({ attributes }) => {
    expect(isPubliclyServeable({ attributes }, { owned: true })).toBe(false);
    expect(serve(attributes)).toBe(false);
  });

  it("still serves a public, published, approved, live row", () => {
    const attributes = {
      visibility: "public",
      draft: false,
      unapproved: false,
      moderationState: "approved",
    };
    expect(isPubliclyServeable({ attributes }, { owned: true })).toBe(true);
    expect(serve(attributes)).toBe(true);
  });
});
