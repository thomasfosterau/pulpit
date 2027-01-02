/**
 * **Area roles** — who holds which role in one part of a site: a forum
 * category's moderators, a group's, a section's editors. The kernel stores
 * the assignments and gates who may change them, so an application needs no
 * code or column of its own for them.
 *
 * ## The model
 *
 * - **An area is a type and an id** ({@link Area}), such as `category` and
 *   `general`. The application owns the thing it names; the kernel stores
 *   only the roles held there.
 * - **The roles are the application's**, least to most privileged, on an
 *   effect-auth ladder of their own. They are separate from the site-wide
 *   role a `ViewerAccount` carries, and neither implies the other. A stored
 *   role that is no longer on the ladder gives no right.
 * - **An account holds at most one role in an area.**
 * - **A manager changes only roles below their own.** An account at the
 *   `manage` rung of an area may give, change and take away the roles below
 *   the one it holds. A site administrator (`administers`) may do so for any
 *   role, which is how an area gets its first manager.
 * - **Erasing an account** (`./Erasure`'s `areaRoles`) deletes the roles it
 *   holds. An area left without a manager is an administrator's to staff.
 *
 * This module answers who holds what. It opens a gate only where an
 * application asks: {@link areaModerators} and {@link targetModerators} give a
 * leaf, its moderation and its reports the moderators of each area.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#arearoles.
 *
 * @copyright Thomas Foster
 * @module pulpit/area-roles
 * @since 0.7.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { Ladder } from "@thomasfosterau/effect-auth";
import type { AreaModeratedLeaf, AreaModerators } from "./Access.ts";
import {
  and,
  eq,
  isIn,
  membersWhere,
  never,
  noMembers,
  or,
  pageWindow,
  type MemberSet,
  type Page,
} from "./Filter.ts";
import { knownViewer, knownViewerOf } from "./internal/delegated-access.ts";
import { nowDate, signedIn as signedInAs, writing } from "./internal/plain-rows.ts";
import { Forbidden, type Unauthorized, type Viewer, type ViewerAccount } from "./Viewer.ts";

// ── Vocabulary ────────────────────────────────────────────────────────

/**
 * One part of a site that roles are held in: what kind of thing it is, and
 * which one. Both are the application's.
 *
 * @since 0.7.0
 */
export interface Area {
  readonly type: string;
  readonly id: string;
}

/**
 * One stored assignment: `accountId` holds `role` in `area`, since `at`.
 *
 * @since 0.7.0
 */
export interface AreaRole {
  readonly area: Area;
  readonly accountId: string;
  /** The stored role. It may have left the application's ladder, and then gives no right. */
  readonly role: string;
  readonly at: Date;
}

// ── Errors ────────────────────────────────────────────────────────────

/**
 * No such area: the wire's 404. Only an administrator is told, since anyone
 * else without a role there gets `Forbidden` whether or not it exists
 * (`SEC-AUTH-ENUM-001`).
 *
 * @since 0.7.0
 */
export class AreaNotFound extends Schema.TaggedError<
  AreaNotFound,
  { readonly brand: unique symbol }
>()("AreaNotFound", { areaType: Schema.String, areaId: Schema.String }) {}

/**
 * The account holds no role in the area: the wire's 404.
 *
 * @since 0.7.0
 */
export class AreaRoleNotFound extends Schema.TaggedError<
  AreaRoleNotFound,
  { readonly brand: unique symbol }
>()("AreaRoleNotFound", {
  areaType: Schema.String,
  areaId: Schema.String,
  accountId: Schema.String,
}) {}

/**
 * Someone else changed the account's role in the area between this write's
 * check and the write, so nothing was written: the wire's 409. Read the role
 * again and retry.
 *
 * @since 0.7.0
 */
export class AreaRoleChanged extends Schema.TaggedError<
  AreaRoleChanged,
  { readonly brand: unique symbol }
>()("AreaRoleChanged", {
  areaType: Schema.String,
  areaId: Schema.String,
  accountId: Schema.String,
}) {}

// ── The seam ──────────────────────────────────────────────────────────

/**
 * A page of assignments to read: one area's, or one account's.
 *
 * @since 0.7.0
 */
export type AreaRoleQuery = (
  | { readonly by: "area"; readonly area: Area }
  | { readonly by: "account"; readonly accountId: string }
) & { readonly limit: number; readonly offset: number; readonly total?: boolean };

/**
 * The assignment table, keyed `(area_type, area_id, account_id)`. A store
 * seam: no policy, never opens a transaction, fails only with its `E`. Each
 * write names the role it expects to replace, so a gate's decision about
 * that role still holds when the write lands. See docs/seams.md.
 *
 * @since 0.7.0
 */
export interface AreaRoleStore<E, R> {
  /** The account's role in the area, or none. */
  readonly roleOf: (area: Area, accountId: string) => Effect.Effect<Option.Option<string>, E, R>;
  /**
   * Write the assignment where the account now holds `from` (none: no role
   * yet); whether a row was written. False when it holds something else.
   */
  readonly assign: (
    assignment: AreaRole,
    from: Option.Option<string>,
  ) => Effect.Effect<boolean, E, R>;
  /** Delete the account's assignment while it still holds `role`; whether a row went. */
  readonly remove: (area: Area, accountId: string, role: string) => Effect.Effect<boolean, E, R>;
  /** One page, oldest first (`at ASC`, then the account id, or the area's type and id), with the unpaged total by default, or `more` with `total: false`. */
  readonly list: (query: AreaRoleQuery) => Effect.Effect<Page<AreaRole>, E, R>;
  /** Delete every assignment in the area; how many rows went. */
  readonly removeArea: (area: Area) => Effect.Effect<number, E, R>;
  /**
   * The ids of the areas of `areaType` where the account holds one of
   * `roles`, for `./Filter`'s `isIn` (a subquery in SQL, never an array).
   */
  readonly areasOf: (
    accountId: string,
    areaType: string,
    roles: ReadonlyArray<string>,
  ) => MemberSet;
  /** Delete at most `limit` of the account's assignments (`PERF-DB-001`); how many rows went. */
  readonly eraseAccount: (accountId: string, limit: number) => Effect.Effect<number, E, R>;
}

// ── The operations ────────────────────────────────────────────────────

/**
 * The area-role family's declaration.
 *
 * @since 0.7.0
 */
export interface AreaRolesDefinition<Rung extends string, E, R> {
  readonly store: AreaRoleStore<E, R>;
  /** The roles an account can hold in an area, least to most privileged (effect-auth's `Ladder.make`). */
  readonly ladder: Ladder.Ladder<Rung>;
  /** The lowest role that may give and take away the roles below its own. */
  readonly manage: NoInfer<Rung> | Ladder.Axis<NoInfer<Rung>>;
  /** Whether a site-wide account may set any role in any area. Fail closed on an unknown site role. */
  readonly administers: (account: ViewerAccount) => boolean;
  /** Whether the application has this area. */
  readonly exists: (area: Area) => Effect.Effect<boolean, E, R>;
  /** The request's viewer. */
  readonly viewer: Effect.Effect<Viewer, never, R>;
}

/**
 * A page request: clamped to `[1, MAX_PAGE_LIMIT]` and an offset `≥ 0`.
 *
 * @since 0.7.0
 */
export interface AreaRolesPageRequest {
  readonly limit: number;
  readonly offset: number;
  /** Omit the exact total and report `more` instead. */
  readonly total?: boolean;
}

/**
 * The operations {@link defineAreaRoles} produces. Each fails `Unauthorized`
 * when anonymous, but for `holds` and `areasWhere`, which answer for the
 * viewer they are given.
 *
 * @since 0.7.0
 */
export interface AreaRolesOps<Rung extends string, E, R> {
  /**
   * Give `accountId` the role in the area, in place of any it holds there.
   * Fails `Forbidden` unless the viewer is an administrator, or manages the
   * area from above both the new role and the current one.
   */
  readonly assign: (
    area: Area,
    accountId: string,
    role: Rung,
  ) => Effect.Effect<
    { readonly changed: boolean },
    Unauthorized | Forbidden | AreaNotFound | AreaRoleChanged | E,
    R
  >;
  /**
   * Take away the account's role in the area; an account with none changes
   * nothing. Gated as `assign` is, by the role the account holds.
   */
  readonly revoke: (
    area: Area,
    accountId: string,
  ) => Effect.Effect<
    { readonly changed: boolean },
    Unauthorized | Forbidden | AreaNotFound | AreaRoleChanged | E,
    R
  >;
  /** Give up the viewer's own role in the area. Fails {@link AreaRoleNotFound} without one. */
  readonly resign: (
    area: Area,
  ) => Effect.Effect<void, Unauthorized | Forbidden | AreaRoleNotFound | AreaRoleChanged | E, R>;
  /** One page of the area's roles, oldest first, for an administrator or anyone with a role there; `Forbidden` to others. */
  readonly list: (
    area: Area,
    request: AreaRolesPageRequest,
  ) => Effect.Effect<Page<AreaRole>, Unauthorized | Forbidden | AreaNotFound | E, R>;
  /** One page of the viewer's own roles, in every area, oldest first. */
  readonly mine: (
    request: AreaRolesPageRequest,
  ) => Effect.Effect<Page<AreaRole>, Unauthorized | E, R>;
  /**
   * The area's deletion: delete every role in it, and answer how many went.
   * For an administrator or a holder of the ladder's top role. Call it in
   * the transaction that deletes the area, or an area made later with the
   * same id starts with the old one's roles.
   */
  readonly removeArea: (
    area: Area,
  ) => Effect.Effect<number, Unauthorized | Forbidden | AreaNotFound | E, R>;
  /** Whether the viewer holds at least `min` in the area. False when anonymous, or for a role off the ladder. */
  readonly holds: (
    viewer: Viewer,
    area: Area,
    min: Rung | Ladder.Axis<Rung>,
  ) => Effect.Effect<boolean, E, R>;
  /** {@link AreaRolesOps.holds} as a set: the ids of the areas of one type where it is true, for a list's `isIn`. */
  readonly areasWhere: (
    viewer: Viewer,
    areaType: string,
    min: Rung | Ladder.Axis<Rung>,
  ) => MemberSet;
}

const named = (area: Area) => ({ areaType: area.type, areaId: area.id });

/**
 * Bind the area-role operations. Every operation that reads or writes an
 * assignment is traced as `areaRoles.<operation>`, and the writes run in the
 * caller's transaction.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Ladder } from "@thomasfosterau/effect-auth";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { defineAreaRoles } from "@thomasfosterau/pulpit/AreaRoles";
 * import { makeInMemoryAreaRoleStore } from "@thomasfosterau/pulpit/testing";
 *
 * const roles = defineAreaRoles({
 *   store: makeInMemoryAreaRoleStore(),
 *   ladder: Ladder.make(["moderator", "owner"]),
 *   manage: "owner",
 *   administers: (account) => account.role === "admin",
 *   exists: () => Effect.succeed(true),
 *   viewer: Effect.succeedSome({ id: "u-1", role: "admin" }),
 * });
 * const general = { type: "category", id: "general" };
 * const moderator = Option.some({ id: "u-2", role: "user" });
 * const program = Effect.gen(function* () {
 *   yield* roles.assign(general, "u-2", "moderator");
 *
 *   return {
 *     here: yield* roles.holds(moderator, general, "moderator"),
 *     elsewhere: yield* roles.holds(moderator, { type: "category", id: "news" }, "moderator"),
 *   };
 * });
 * const { here, elsewhere } = Effect.runSync(program);
 * strictEqual(here, true);
 * strictEqual(elsewhere, false);
 * ```
 *
 * @since 0.7.0
 */
export const defineAreaRoles = <Rung extends string, E, R>(
  definition: AreaRolesDefinition<Rung, E, R>,
): AreaRolesOps<Rung, E, R> => {
  const { store, ladder, administers } = definition;
  const signedIn = signedInAs(knownViewerOf(definition.viewer));
  const writer = writing(knownViewerOf(definition.viewer));
  const top = ladder.rungs.length - 1;

  const existing = (area: Area) =>
    Effect.filterOrFail(
      definition.exists(area),
      (found) => found,
      () => new AreaNotFound(named(area)),
    );

  /**
   * The rank the signed-in viewer acts from in the area: above every role
   * for an administrator, who is told when there is no such area. An area
   * the viewer has no role in reads the same whether or not it exists.
   */
  const standing = Effect.fnUntraced(function* (
    area: Area,
    actor: typeof signedIn | typeof writer = writer,
  ) {
    const account = yield* actor;
    if (administers(account)) {
      yield* existing(area);

      return Number.POSITIVE_INFINITY;
    }

    return Option.match(yield* store.roleOf(area, account.id), {
      onNone: () => -1,
      onSome: ladder.rank,
    });
  });

  const manageRank = ladder.rank(Ladder.minOf(definition.manage));

  /** The role `accountId` holds in the area, if the viewer manages it from above that role and `next`. */
  const managed = Effect.fnUntraced(function* (area: Area, accountId: string, next: number) {
    const rank = yield* standing(area);
    if (rank < manageRank || rank <= next) {
      return yield* new Forbidden({ message: "Only a manager may give a role below their own." });
    }
    const current = yield* store.roleOf(area, accountId);
    if (Option.exists(current, (role) => rank <= ladder.rank(role))) {
      return yield* new Forbidden({ message: "Only a manager may change a role below their own." });
    }

    return current;
  });

  /** Fail {@link AreaRoleChanged} when the write found another role than the gate did. */
  const landed = (area: Area, accountId: string, write: Effect.Effect<boolean, E, R>) =>
    Effect.filterOrFail(
      write,
      (done) => done,
      () => new AreaRoleChanged({ ...named(area), accountId }),
    );

  const assign = Effect.fn("areaRoles.assign")(function* (
    area: Area,
    accountId: string,
    role: Rung,
  ) {
    const current = yield* managed(area, accountId, ladder.rank(role));
    if (Option.contains(current, role)) return { changed: false };
    const at = yield* nowDate;

    return {
      changed: yield* landed(area, accountId, store.assign({ area, accountId, role, at }, current)),
    };
  });

  const revoke = Effect.fn("areaRoles.revoke")(function* (area: Area, accountId: string) {
    const current = yield* managed(area, accountId, -1);
    if (Option.isNone(current)) return { changed: false };

    return {
      changed: yield* landed(area, accountId, store.remove(area, accountId, current.value)),
    };
  });

  const resign = Effect.fn("areaRoles.resign")(function* (area: Area) {
    const account = yield* writer;
    const current = yield* Effect.fromOption(
      yield* store.roleOf(area, account.id),
      () => new AreaRoleNotFound({ ...named(area), accountId: account.id }),
    );
    yield* landed(area, account.id, store.remove(area, account.id, current));
  });

  const list = Effect.fn("areaRoles.list")(function* (area: Area, request: AreaRolesPageRequest) {
    if ((yield* standing(area, signedIn)) < 0) {
      return yield* new Forbidden({ message: "Only those with a role here may list the roles." });
    }

    return yield* store.list({ by: "area", area, ...pageWindow(request) });
  });

  const mine = Effect.fn("areaRoles.mine")(function* (request: AreaRolesPageRequest) {
    const account = yield* signedIn;

    return yield* store.list({ by: "account", accountId: account.id, ...pageWindow(request) });
  });

  const removeArea = Effect.fn("areaRoles.removeArea")(function* (area: Area) {
    if ((yield* standing(area)) < top) {
      return yield* new Forbidden({ message: "Only the area's top role may remove its roles." });
    }

    return yield* store.removeArea(area);
  });

  const holds = Effect.fn("areaRoles.holds")(function* (
    viewer: Viewer,
    area: Area,
    min: Rung | Ladder.Axis<Rung>,
  ) {
    const account = knownViewer(viewer);
    if (Option.isNone(account)) return false;
    const role = yield* store.roleOf(area, account.value.id);

    return ladder.hasAtLeast(
      Option.map(role, (held) => ({ role: held })),
      min,
    );
  });

  return {
    assign,
    revoke,
    resign,
    list,
    mine,
    removeArea,
    holds,
    areasWhere: (viewer, areaType, min) =>
      Option.match(knownViewer(viewer), {
        onNone: () => noMembers,
        onSome: (account) => store.areasOf(account.id, areaType, ladder.atOrAbove(min)),
      }),
  };
};

// ── Moderating an area ────────────────────────────────────────────────

/**
 * The moderators of the area a row names in one of its columns: an
 * {@link AreaModerators} for `defineSubtype`, `moderationHook`,
 * `defineModeration` and `reviewQueueFilter`. A row whose column holds no
 * string is in no area, and the moderate rung alone moderates it.
 *
 * @example
 * ```ts
 * import { deepStrictEqual, strictEqual } from "node:assert";
 * import { Ladder } from "@thomasfosterau/effect-auth";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { areaModerators, defineAreaRoles } from "@thomasfosterau/pulpit/AreaRoles";
 * import { makeInMemoryAreaRoleStore } from "@thomasfosterau/pulpit/testing";
 *
 * const roles = defineAreaRoles({
 *   store: makeInMemoryAreaRoleStore(),
 *   ladder: Ladder.make(["moderator", "owner"]),
 *   manage: "owner",
 *   administers: (account) => account.role === "admin",
 *   exists: () => Effect.succeed(true),
 *   viewer: Effect.succeedSome({ id: "u-1", role: "admin" }),
 * });
 * const moderators = areaModerators({
 *   roles,
 *   areaType: "category",
 *   column: "categoryId",
 *   min: "moderator",
 * });
 * const ben = Option.some({ id: "u-2", role: "user" });
 * const program = Effect.gen(function* () {
 *   yield* roles.assign({ type: "category", id: "general" }, "u-2", "moderator");
 *
 *   return yield* moderators.admits(ben, { categoryId: "general" });
 * });
 * strictEqual(Effect.runSync(program), true);
 * deepStrictEqual(moderators.columns, ["categoryId"]);
 * ```
 *
 * @since 0.7.0
 */
export const areaModerators = <Rung extends string, E, R>(definition: {
  readonly roles: Pick<AreaRolesOps<Rung, E, R>, "holds" | "areasWhere">;
  /** The type of area the column names. */
  readonly areaType: string;
  /** The view column holding the area's id. */
  readonly column: string;
  /** The least role that moderates there. */
  readonly min: Rung | Ladder.Axis<Rung>;
}): AreaModerators<E, R> => {
  const { roles, areaType, column, min } = definition;
  return {
    columns: [column],
    admits: (viewer, row) => {
      const id = row[column];
      return Predicate.isString(id)
        ? roles.holds(viewer, { type: areaType, id }, min)
        : Effect.succeed(false);
    },
    filter: (viewer) => isIn(column, roles.areasWhere(viewer, areaType, min)),
  };
};

/**
 * A leaf that rows hang off, for {@link targetModerators}.
 *
 * @since 0.7.0
 */
export interface ModeratedTarget<E, R> extends AreaModeratedLeaf<E, R> {
  /**
   * The name of a filter relation over the leaf's view, whose members are
   * its ids: in pulpit-pg, `tableRelation(view, "id")` among the `relations`
   * of the store that lists the rows.
   */
  readonly relation: string;
}

/**
 * The moderators of the area a row's target is in, read through its
 * `targetType` and `targetId` columns: for a comment or reply leaf, and for
 * `defineReports`. A target of a type not named here is in no area.
 *
 * The target is read as it is now, so a thread that changes category takes
 * its comments and reports with it. Whether the moderator can read the target
 * is not asked: `defineComments` and `defineReplies` ask that.
 *
 * @since 0.7.0
 */
export const targetModerators = <E, R>(targets: {
  readonly [type: string]: ModeratedTarget<E, R>;
}): AreaModerators<E, R> => ({
  columns: ["targetType", "targetId"],
  admits: (viewer, row) => {
    const { targetType: type, targetId: id } = row;
    // `Record.get` reads own keys only: the type may come off the wire.
    const target = Predicate.isString(type) ? Record.get(targets, type) : Option.none();
    if (Option.isNone(target) || !Predicate.isString(id)) return Effect.succeed(false);
    const { leaves, moderators } = target.value;
    return Effect.flatMap(
      leaves.get(id),
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (found) => moderators.admits(viewer, found),
      }),
    );
  },
  filter: (viewer) =>
    or(
      ...Array.map(Record.toEntries(targets), ([type, { relation, moderators }]) =>
        and(
          eq("targetType", type),
          isIn("targetId", membersWhere(relation, moderators.filter(viewer))),
        ),
      ),
    ),
});

/**
 * Moderators of a row by any of several rules: for a leaf whose thread starts
 * name their area ({@link areaModerators}) and whose replies take it from the
 * thread ({@link targetModerators}).
 *
 * @since 0.7.0
 */
export const anyModerators = <E, R>(
  ...rules: ReadonlyArray<AreaModerators<E, R>>
): AreaModerators<E, R> => ({
  columns: Array.dedupe(Array.flatMap(rules, (rule) => rule.columns)),
  admits: (viewer, row) =>
    Effect.reduce(
      rules,
      () => false,
      (found, rule) => (found ? Effect.succeed(true) : rule.admits(viewer, row)),
    ),
  filter: (viewer) => or(never, ...Array.map(rules, (rule) => rule.filter(viewer))),
});
