/**
 * **A leaf's access, publication, moderation and editorial axes as
 * effect-domain traits** — a type includes the ones its content has, and
 * they give it the columns, the commands that change them, and the leaf's
 * declaration to `./Subtype` ({@link declarationOf}) and `./Moderation`
 * ({@link moderationOf}).
 *
 * The commands record a decision; they do not check who made it. That stays
 * with the operations (`defineSubtype`, `defineModeration`), or with whatever
 * else runs a command.
 *
 * Loads in the browser, beside the types that include these.
 *
 * @copyright Thomas Foster
 * @module pulpit/traits
 * @since 0.5.0
 */

import * as Decision from "@thomasfosterau/effect-domain/Decision";
import * as Errors from "@thomasfosterau/effect-domain/Errors";
import * as Trait from "@thomasfosterau/effect-domain/Trait";
import * as Type from "@thomasfosterau/effect-domain/Type";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { Visibility } from "./Content.ts";
import type { EditorialFacet } from "./Editorial.ts";
import { isTransition, ModerationState } from "./internal/moderation-rules.ts";
import type { ModerationDeclaration } from "./Moderation.ts";
// Type-only, so nothing of effect-auth loads.
// fallow-ignore-next-line policy-violation:pulpit/browser-entries-stay-off-effect-auth
import type { LeafAccess } from "./Access.ts";

/** A column that may hold nothing: `null` in a row, and `null` where a stored row has no such column. */
const clearable = <S extends Schema.Top>(value: S) =>
  Schema.OptionFromNullOr(value).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null)));

// ── Access ────────────────────────────────────────────────────────────

const visibility = Visibility.pipe(
  Schema.withDecodingDefaultKey(Effect.succeed("private" as const)),
);

/**
 * Content an account owns, read as its `visibility` says: `private` unless
 * the write says otherwise. The owner is the node's owner stamp, not a field.
 *
 * @since 0.5.0
 */
export const Owned = Trait.make("Owned", { fields: { visibility } });

/**
 * Reference content with a `visibility`: `private` unless the write says
 * otherwise. A type can't be both this and {@link Owned}; one that is
 * neither is public reference content.
 *
 * @since 0.5.0
 */
export const Visible = Trait.make("Visible", { fields: { visibility } });

/**
 * Content that may be shared with one group, the one `groupId` names, while
 * its `visibility` is `group`.
 *
 * @since 0.5.0
 */
export const Grouped = Trait.make("Grouped", { fields: { groupId: clearable(Schema.String) } });

// ── Publication ───────────────────────────────────────────────────────

/**
 * Publish content: it stops being a draft, and is out from `at`.
 *
 * @since 0.5.0
 */
export class Publish extends Schema.TaggedClass<Publish, { readonly brand: unique symbol }>()(
  "Publish",
  { at: Schema.DateTimeUtc },
) {}

/**
 * Make content a draft again. It keeps the instant it was last published for.
 *
 * @since 0.5.0
 */
export class Unpublish extends Schema.TaggedClass<Unpublish, { readonly brand: unique symbol }>()(
  "Unpublish",
  {},
) {}

/**
 * Owned content that starts as a draft and is published by a version of its
 * own. A leaf that publishes through a live-version log (`defineSubtype`'s
 * `publication`) records it there, and doesn't include this.
 *
 * @since 0.5.0
 */
export const Drafted = Trait.make("Drafted", {
  fields: {
    draft: Schema.Boolean.annotate({ identifier: "Draft" }).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(true)),
    ),
    publishedAt: clearable(Schema.DateTimeUtcFromDate),
  },
})
  .handles(Publish, (instance, { at }) =>
    Effect.succeed(
      Decision.accept(Type.patch(instance, { draft: false, publishedAt: Option.some(at) })),
    ),
  )
  .handles(Unpublish, (instance) =>
    Effect.succeed(
      instance.fields.draft
        ? Decision.unchanged
        : Decision.accept(Type.patch(instance, { draft: true })),
    ),
  );

// ── Moderation ────────────────────────────────────────────────────────

/**
 * Record a moderator's decision, or send content back for review.
 *
 * @since 0.5.0
 */
export class Moderate extends Schema.TaggedClass<Moderate, { readonly brand: unique symbol }>()(
  "Moderate",
  {
    to: ModerationState,
    /** The deciding account's id. */
    by: Schema.String,
    at: Schema.DateTimeUtc,
  },
) {}

/**
 * A decision that leaves the content in the state it already has.
 *
 * @since 0.5.0
 */
export class AlreadyModerated extends Schema.TaggedError<
  AlreadyModerated,
  { readonly brand: unique symbol }
>()("AlreadyModerated", { state: ModerationState }) {}

const Moderated = Trait.make("Moderated", {
  fields: {
    moderationState: ModerationState.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed("pending" as const)),
    ),
    moderatedAt: clearable(Schema.DateTimeUtcFromDate),
    moderatedBy: clearable(Schema.String),
  },
}).handles(Moderate, (instance, { to, by, at }) =>
  isTransition(Option.some(instance.fields.moderationState), to)
    ? Effect.succeed(
        Decision.accept(
          Type.patch(instance, {
            moderationState: to,
            moderatedAt: Option.some(at),
            moderatedBy: Option.some(by),
          }),
        ),
      )
    : Effect.fail(new AlreadyModerated({ state: to })),
);

/**
 * Owned content a moderator reviews. It is created `pending`, and an edit
 * that changes one of the `reReviewOn` fields of approved content sends it
 * back there, however the edit is made: `./Leaf` applies both.
 *
 * @since 0.5.0
 */
export const moderated = (options: {
  /** The fields whose change needs a new review. Empty, an approval survives every edit. */
  readonly reReviewOn: ReadonlyArray<string>;
}) => ({ ...Moderated, reReviewOn: options.reReviewOn });

// ── Editorial ─────────────────────────────────────────────────────────

/**
 * Content with an editorial status, confidence and importance, each empty or
 * one of the facet's values.
 *
 * @since 0.5.0
 */
export const editorial = <
  const Status extends string,
  const Confidence extends string,
  const Importance extends string,
>(
  facet: EditorialFacet<Status, Confidence, Importance>,
) => ({
  ...Trait.make("Editorial", {
    fields: {
      status: clearable(Schema.Literals(facet.status)),
      confidence: clearable(Schema.Literals(facet.confidence)),
      importance: clearable(Schema.Literals(facet.importance)),
    },
  }),
  facet,
});

// ── Declarations ──────────────────────────────────────────────────────

const includes = (type: Type.Any, trait: Trait.Any): boolean =>
  Array.some(type.traits, ({ name }) => name === trait.name);

const isModerated = (
  trait: Trait.Any,
): trait is Trait.Any & { readonly reReviewOn: ReadonlyArray<string> } =>
  trait.name === Moderated.name && Predicate.hasProperty(trait, "reReviewOn");

const isEditorial = (trait: Trait.Any): trait is Trait.Any & { readonly facet: EditorialFacet } =>
  trait.name === "Editorial" && Predicate.hasProperty(trait, "facet");

/**
 * The moderation declaration of a type that includes {@link moderated}, for
 * `moderationHook` and `defineModeration`; `none` for one that doesn't.
 * Throws `DeclarationError` when `reReviewOn` names a field the type lacks.
 *
 * @since 0.5.0
 */
export const moderationOf = (type: Type.Any): Option.Option<ModerationDeclaration> =>
  Option.map(Array.findFirst(type.traits, isModerated), ({ reReviewOn }) => {
    const unknown = Array.findFirst(reReviewOn, (field) => !Record.has(type.fields, field));
    if (Option.isSome(unknown)) {
      throw new Errors.DeclarationError({
        type: type.name,
        message: `reReviewOn names ${unknown.value}, which ${type.name} doesn't declare`,
      });
    }
    return {
      column: "moderationState",
      moderatedAtColumn: Option.some("moderatedAt"),
      moderatedByColumn: Option.some("moderatedBy"),
      reReviewOn,
    };
  });

const accessOf = (type: Type.Any): LeafAccess => {
  const has = (trait: Trait.Any) => includes(type, trait);
  const group = has(Grouped) ? { groupColumn: "groupId" } : {};
  if (has(Owned)) {
    return {
      kind: "owned",
      ownerColumn: "ownerId",
      visibilityColumn: "visibility",
      draftColumn: has(Drafted) ? Option.some("draft") : Option.none(),
      moderationColumn: has(Moderated) ? Option.some("moderationState") : Option.none(),
      ...group,
    };
  }
  const ungated = Array.findFirst([Drafted, Moderated], has);
  if (Option.isSome(ungated)) {
    throw new Errors.DeclarationError({
      type: type.name,
      message: `${ungated.value.name} hides content from all but its owner, so ${type.name} must include Owned`,
    });
  }
  return { kind: "reference", ...group };
};

/**
 * What `type`'s traits say of its leaf, to spread into `defineSubtype`'s
 * definition: its wire type, its access and its editorial facet. A reference
 * leaf whose `followers` rows name an account adds `followersOfColumn` to the
 * access itself.
 *
 * Throws `DeclarationError` for a type that is {@link Drafted} or
 * {@link moderated} but not {@link Owned}, since a reference leaf's reads
 * check neither.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { Type } from "@thomasfosterau/effect-domain";
 * import * as Schema from "effect/Schema";
 * import * as Traits from "@thomasfosterau/pulpit/Traits";
 * import { ownedAccess } from "@thomasfosterau/pulpit/Access";
 *
 * const Comment = Type.make("comments", {
 *   fields: { body: Schema.String },
 *   traits: [Traits.Owned, Traits.moderated({ reReviewOn: ["body"] })],
 * });
 *
 * deepStrictEqual(Traits.declarationOf(Comment), {
 *   type: "comments",
 *   access: ownedAccess({ moderation: true }),
 * });
 * ```
 *
 * @since 0.5.0
 */
export const declarationOf = <T extends Type.Any>(
  type: T,
): {
  readonly type: T["name"];
  readonly access: LeafAccess;
  readonly editorial?: EditorialFacet;
} =>
  Option.match(Array.findFirst(type.traits, isEditorial), {
    onNone: () => ({ type: type.name, access: accessOf(type) }),
    onSome: ({ facet }) => ({ type: type.name, access: accessOf(type), editorial: facet }),
  });
