/**
 * **AI contribution records**: which model did what to which version,
 * locale, field or passage of a node, and whether a person reviewed it, so
 * a site can say exactly where AI was used ("Claude translated this page
 * on 15 December 2026; not yet reviewed").
 *
 * ## Records belong to versions
 *
 * A {@link Contribution} is one act (generated, translated, edited, …) by
 * one agent, written once against the node version it produced and never
 * changed (`VERSION-CHAIN-001`). A review is a separate append-only
 * {@link ContributionReview}. What applies at a later version is computed
 * on read ({@link ContributionOps.at}): a record carries forward while the
 * content it covers is unchanged, is marked `revised` once that content
 * differs, and drops out when a later record covers the same content.
 *
 * ## The agent
 *
 * An {@link AgentRef} is an opaque reference the application resolves (a
 * model entity, a PROV-O software agent) plus a snapshot of the model id
 * and provider, so a record still reads if the entity is removed.
 *
 * ## Disclosure
 *
 * {@link disclosure} rolls a version's records up into the four modes of
 * the IETF AI-Disclosure draft, with the IPTC digital source type where one
 * fits; {@link toJsonLd} serialises them as PROV-O JSON-LD with schema.org's
 * `digitalSourceType`, for a page to embed.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#contributions.
 *
 * @copyright Thomas Foster
 * @module pulpit/contributions
 * @since 0.4.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { nowDate } from "./internal/plain-rows.ts";
import {
  diffStates,
  localesOf,
  type ChainState,
  type VersionChain,
  type VersionNotFound,
  type VersionSnapshot,
} from "./VersionChain.ts";

// ── The record ────────────────────────────────────────────────────────

/**
 * What an agent did.
 *
 * @since 0.4.0
 */
export const Activity = Schema.Literals([
  "generated",
  "translated",
  "edited",
  "summarised",
  "transcribed",
  "described",
  "suggested",
  "classified",
]);
/**
 * The {@link Activity} literal union.
 *
 * @since 0.4.0
 */
export type Activity = typeof Activity.Type;

/**
 * The agent's role in the content: `prov:hadRole`.
 *
 * @since 0.4.0
 */
export const Role = Schema.Literals(["author", "translator", "editor"]);
/**
 * The {@link Role} literal union.
 *
 * @since 0.4.0
 */
export type Role = typeof Role.Type;

/**
 * What a record covers: the whole node, one locale, one field (a shared
 * column, or a locale's column when `locale` is given), or a passage of a
 * field by block id or Web Annotation selector.
 *
 * @since 0.4.0
 */
export const Scope = Schema.Union([
  Schema.TaggedStruct("Node", {}),
  Schema.TaggedStruct("Locale", { locale: Schema.String }),
  Schema.TaggedStruct("Field", {
    locale: Schema.optionalKey(Schema.String),
    field: Schema.String,
  }),
  Schema.TaggedStruct("Passage", {
    locale: Schema.optionalKey(Schema.String),
    field: Schema.String,
    block: Schema.optionalKey(Schema.String),
    selector: Schema.optionalKey(Schema.Json),
  }),
]).pipe(Schema.toTaggedUnion("_tag"));
/**
 * The {@link Scope} union.
 *
 * @since 0.4.0
 */
export type Scope = typeof Scope.Type;

/**
 * Who did it: the application's reference (an entity id or IRI it
 * resolves), and a snapshot of the exact model and provider.
 *
 * @since 0.4.0
 */
export const AgentRef = Schema.Struct({
  ref: Schema.String,
  model: Schema.String,
  provider: Schema.String,
});
/**
 * The {@link AgentRef} shape.
 *
 * @since 0.4.0
 */
export type AgentRef = typeof AgentRef.Type;

/**
 * One contribution: an act by an agent against the node version it produced.
 *
 * @since 0.4.0
 */
export const Contribution = Schema.Struct({
  id: Schema.String,
  nodeId: Schema.String,
  version: Schema.BigInt,
  scope: Scope,
  activity: Activity,
  role: Role,
  agent: AgentRef,
  at: Schema.Date,
});
/**
 * The {@link Contribution} shape.
 *
 * @since 0.4.0
 */
export type Contribution = typeof Contribution.Type;

/**
 * A person's verdict on a contribution: kept as written, or revised.
 *
 * @since 0.4.0
 */
export const ReviewOutcome = Schema.Literals(["reviewed", "revised"]);
/**
 * The {@link ReviewOutcome} literal union.
 *
 * @since 0.4.0
 */
export type ReviewOutcome = typeof ReviewOutcome.Type;

/**
 * A person's review of a contribution, appended beside it.
 *
 * @since 0.4.0
 */
export const ContributionReview = Schema.Struct({
  contributionId: Schema.String,
  outcome: ReviewOutcome,
  by: Schema.String,
  at: Schema.Date,
});
/**
 * The {@link ContributionReview} shape.
 *
 * @since 0.4.0
 */
export type ContributionReview = typeof ContributionReview.Type;

// ── The seam ──────────────────────────────────────────────────────────

/**
 * The application's contribution table and its review table. A store:
 * append-only, no policy. `mintId` mints a record's id; `forNode` reads a
 * node's records up to and including `upTo`, with every review of them.
 *
 * @since 0.4.0
 */
export interface ContributionStore<E, R> {
  readonly mintId: Effect.Effect<string, E, R>;
  readonly insert: (contribution: Contribution) => Effect.Effect<void, E, R>;
  readonly review: (review: ContributionReview) => Effect.Effect<void, E, R>;
  readonly forNode: (
    nodeId: string,
    upTo: bigint,
  ) => Effect.Effect<
    {
      readonly contributions: ReadonlyArray<Contribution>;
      readonly reviews: ReadonlyArray<ContributionReview>;
    },
    E,
    R
  >;
}

// ── What applies at a version ─────────────────────────────────────────

/**
 * A record's review state at a version: `unreviewed`, `reviewed` (a person
 * kept it), or `revised` (a person changed it, by a review or by editing
 * the content it covers since). `by` and `at` are known for an explicit
 * review, and none for a revision read off the content.
 *
 * @since 0.4.0
 */
export interface ReviewState {
  readonly state: "unreviewed" | ReviewOutcome;
  readonly by: Option.Option<string>;
  readonly at: Option.Option<Date>;
}

/**
 * A record that applies at a version, with its review state there.
 *
 * @since 0.4.0
 */
export interface Effective {
  readonly contribution: Contribution;
  readonly review: ReviewState;
}

/**
 * Whether `outer` covers everything `inner` does.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { covers } from "@thomasfosterau/pulpit/Contributions";
 *
 * strictEqual(covers({ _tag: "Locale", locale: "fr" }, { _tag: "Field", locale: "fr", field: "title" }), true);
 * strictEqual(covers({ _tag: "Field", field: "title" }, { _tag: "Locale", locale: "fr" }), false);
 * ```
 *
 * @since 0.4.0
 */
export const covers = (outer: Scope, inner: Scope): boolean =>
  Scope.match(outer, {
    Node: () => true,
    Locale: ({ locale }) => !Scope.guards.Node(inner) && inner.locale === locale,
    Field: (field) => isField(inner) && sameField(field, inner),
    Passage: (passage) =>
      Scope.guards.Passage(inner) &&
      sameField(passage, inner) &&
      passage.block === inner.block &&
      Equal.equals(passage.selector, inner.selector),
  });

const isField = Scope.isAnyOf(["Field", "Passage"]);
type FieldScope = Extract<Scope, { readonly field: string }>;
const sameField = (left: FieldScope, right: FieldScope): boolean =>
  left.locale === right.locale && left.field === right.field;

/** A field's (or a passage's field's) content in a snapshot. */
const fieldContent =
  (snapshot: VersionSnapshot) =>
  ({ locale, field }: FieldScope): ChainState =>
    Record.filter(
      locale === undefined ? snapshot.state : (localesOf(snapshot)[locale] ?? {}),
      (_, column) => column === field,
    );

/** The content a scope covers in a snapshot, as a state to diff. */
const contentOf = (scope: Scope, snapshot: VersionSnapshot): ChainState =>
  Scope.match(scope, {
    Node: () => ({
      ...Record.mapKeys(snapshot.state, (column) => `shared:${column}`),
      ...Record.fromEntries(
        Array.flatMap(Record.toEntries(localesOf(snapshot)), ([locale, state]) =>
          Array.map(
            Record.toEntries(state),
            ([column, value]) => [`${locale}:${column}`, value] as const,
          ),
        ),
      ),
    }),
    Locale: ({ locale }) => localesOf(snapshot)[locale] ?? {},
    Field: fieldContent(snapshot),
    Passage: fieldContent(snapshot),
  });

const byVersion = Order.mapInput(Order.BigInt, (current: Contribution) => current.version);
const byReviewTime = Order.mapInput(Order.Date, (result: ContributionReview) => result.at);

/**
 * The records that apply at a version, from a node's records and reviews
 * and a reader for its snapshots. Pure but for the reads: a record covered
 * by a later one is dropped; one whose content differs from what it wrote
 * (or whose version can't be read) is `revised`; the rest carry their
 * latest review, or `unreviewed`.
 *
 * @since 0.4.0
 */
export const effectiveAt = <E, R>(
  version: VersionSnapshot,
  records: {
    readonly contributions: ReadonlyArray<Contribution>;
    readonly reviews: ReadonlyArray<ContributionReview>;
  },
  read: (version: bigint) => Effect.Effect<Option.Option<VersionSnapshot>, E, R>,
): Effect.Effect<ReadonlyArray<Effective>, E, R> => {
  const applicable = Array.sort(
    Array.filter(records.contributions, (contribution) => contribution.version <= version.version),
    byVersion,
  );
  const current = Array.filter(
    applicable,
    (value) =>
      !Array.some(
        applicable,
        (later) => later.version > value.version && covers(later.scope, value.scope),
      ),
  );
  return Effect.forEach(
    current,
    (contribution) =>
      Effect.map(
        contribution.version === version.version
          ? Effect.succeedSome(version)
          : read(contribution.version),
        (then): Effective => {
          const changed = Option.match(then, {
            onNone: () => true,
            onSome: (snapshot) =>
              !Record.isEmptyRecord(
                diffStates(
                  contentOf(contribution.scope, snapshot),
                  contentOf(contribution.scope, version),
                ),
              ),
          });
          if (changed) {
            return {
              contribution,
              review: { state: "revised", by: Option.none(), at: Option.none() },
            };
          }
          const latest = Array.last(
            Array.sort(
              Array.filter(records.reviews, (review) => review.contributionId === contribution.id),
              byReviewTime,
            ),
          );
          return {
            contribution,
            review: Option.match(latest, {
              onNone: (): ReviewState => ({
                state: "unreviewed",
                by: Option.none(),
                at: Option.none(),
              }),
              onSome: (result): ReviewState => ({
                state: result.outcome,
                by: Option.some(result.by),
                at: Option.some(result.at),
              }),
            }),
          };
        },
      ),
    { concurrency: 1 },
  );
};

// ── Disclosure ────────────────────────────────────────────────────────

/**
 * The IETF AI-Disclosure draft's modes: no AI; human content an AI changed;
 * AI content a person reviewed or revised; AI content no person reviewed.
 *
 * @since 0.4.0
 */
export const DisclosureMode = Schema.Literals([
  "none",
  "ai-modified",
  "ai-originated",
  "machine-generated",
]);
/**
 * The {@link DisclosureMode} literal union.
 *
 * @since 0.4.0
 */
export type DisclosureMode = typeof DisclosureMode.Type;

/**
 * A version's roll-up: its mode, and the IPTC digital source type that fits it.
 *
 * @since 0.4.0
 */
export interface Disclosure {
  readonly mode: DisclosureMode;
  readonly digitalSourceType: Option.Option<string>;
}

const IPTC = "http://cv.iptc.org/newscodes/digitalsourcetype/";
const sourceTypes: Record<DisclosureMode, Option.Option<string>> = {
  none: Option.none(),
  "ai-modified": Option.some(`${IPTC}compositeWithTrainedAlgorithmicMedia`),
  "ai-originated": Option.some(`${IPTC}compositeWithTrainedAlgorithmicMedia`),
  "machine-generated": Option.some(`${IPTC}trainedAlgorithmicMedia`),
};

/** Whether a record wrote the whole of what the reader sees. */
const isWhole = (scope: Scope, locale: Option.Option<string>): boolean =>
  Scope.guards.Node(scope) || (Scope.guards.Locale(scope) && Option.contains(locale, scope.locale));

/** Whether a field-level record touches the locale the reader sees. */
const fieldVisible =
  (locale: Option.Option<string>) =>
  (scope: FieldScope): boolean =>
    scope.locale === undefined || Option.contains(locale, scope.locale) || Option.isNone(locale);

/** Whether a record touches what the reader sees. */
const isVisible = (scope: Scope, locale: Option.Option<string>): boolean =>
  Scope.match(scope, {
    Node: () => true,
    Locale: (node) => Option.isNone(locale) || Option.contains(locale, node.locale),
    Field: fieldVisible(locale),
    Passage: fieldVisible(locale),
  });

/**
 * Roll a version's records up into one disclosure. A record that wrote the
 * whole node (or, given `locale`, the whole of that locale, such as a
 * machine translation) makes it `machine-generated` while unreviewed and
 * `ai-originated` once a person reviewed or revised it; any other record
 * makes it `ai-modified`; none, `none`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { disclosure } from "@thomasfosterau/pulpit/Contributions";
 *
 * const translated = {
 *   contribution: {
 *     id: "c1", nodeId: "n1", version: 1n, scope: { _tag: "Locale" as const, locale: "fr" },
 *     activity: "translated" as const, role: "translator" as const,
 *     agent: { ref: "model:opus", model: "claude-opus", provider: "anthropic" }, at: new Date(0),
 *   },
 *   review: { state: "unreviewed" as const, by: Option.none(), at: Option.none() },
 * };
 * strictEqual(disclosure([translated], { locale: "fr" }).mode, "machine-generated");
 * strictEqual(disclosure([translated], { locale: "en" }).mode, "none");
 * ```
 *
 * @since 0.4.0
 */
export const disclosure = (
  records: ReadonlyArray<Effective>,
  options: { readonly locale?: string } = {},
): Disclosure => {
  const locale = Option.fromUndefinedOr(options.locale);
  const visible = Array.filter(records, (record) => isVisible(record.contribution.scope, locale));
  const whole = Array.filter(visible, (effective) => isWhole(effective.contribution.scope, locale));
  const mode: DisclosureMode = Array.some(
    whole,
    (effective) => effective.review.state === "unreviewed",
  )
    ? "machine-generated"
    : Array.isReadonlyArrayNonEmpty(whole)
      ? "ai-originated"
      : Array.isReadonlyArrayNonEmpty(visible)
        ? "ai-modified"
        : "none";
  return { mode, digitalSourceType: sourceTypes[mode] };
};

// ── JSON-LD ───────────────────────────────────────────────────────────

const activityTypes: Record<Activity, string> = {
  generated: "CreateAction",
  translated: "TranslateAction",
  edited: "UpdateAction",
  summarised: "CreateAction",
  transcribed: "CreateAction",
  described: "CreateAction",
  suggested: "SuggestAction",
  classified: "AssessAction",
};

const fieldJson = (scope: FieldScope): Schema.Json =>
  Record.getSomes({
    type: Option.some(Scope.guards.Field(scope) ? "field" : "passage"),
    field: Option.some(scope.field),
    locale: Option.fromUndefinedOr(scope.locale),
    block: Option.fromUndefinedOr(Scope.guards.Passage(scope) ? scope.block : undefined),
    selector: Option.fromUndefinedOr(Scope.guards.Passage(scope) ? scope.selector : undefined),
  });

const scopeJson = (scope: Scope): Schema.Json =>
  Scope.match(scope, {
    Node: () => ({ type: "node" }),
    Locale: ({ locale }) => ({ type: "locale", locale }),
    Field: fieldJson,
    Passage: fieldJson,
  });

/**
 * A version's records as PROV-O JSON-LD for the entity `iri`: one
 * `prov:wasGeneratedBy` activity per record, a qualified association with
 * the `prov:SoftwareAgent` (its reference as `@id`, its model and
 * provider) and its `prov:hadRole`, the review, and schema.org's
 * `digitalSourceType` from {@link disclosure}.
 *
 * @since 0.4.0
 */
export const toJsonLd = (
  iri: string,
  records: ReadonlyArray<Effective>,
  options: { readonly locale?: string } = {},
): Schema.Json => {
  const rolled = disclosure(records, options);
  return {
    "@context": { prov: "http://www.w3.org/ns/prov#", schema: "https://schema.org/" },
    "@id": iri,
    "schema:digitalSourceType": Array.map(Array.fromOption(rolled.digitalSourceType), (type) => ({
      "@id": type,
    })),
    "prov:wasGeneratedBy": Array.map(records, ({ contribution, review }) => ({
      "@type": ["prov:Activity", `schema:${activityTypes[contribution.activity]}`],
      "schema:name": contribution.activity,
      "prov:endedAtTime": contribution.at.toISOString(),
      "schema:about": scopeJson(contribution.scope),
      "prov:qualifiedAssociation": {
        "@type": "prov:Association",
        "prov:agent": {
          "@id": contribution.agent.ref,
          "@type": "prov:SoftwareAgent",
          "schema:name": contribution.agent.model,
          "schema:provider": contribution.agent.provider,
        },
        "prov:hadRole": { "@id": `schema:${contribution.role}` },
      },
      "schema:review": Record.getSomes({
        "schema:name": Option.some(review.state),
        "schema:author": review.by,
        "schema:dateCreated": Option.map(review.at, (at) => at.toISOString()),
      }),
    })),
  };
};

// ── Operations ────────────────────────────────────────────────────────

/**
 * A record to write: everything but the id and time, which the
 * operations mint.
 *
 * @since 0.4.0
 */
export type ContributionInput = Omit<Contribution, "id" | "at">;

/**
 * The operations {@link defineContributions} produces.
 *
 * @since 0.4.0
 */
export interface ContributionOps<E, R> {
  /**
   * Write one record and return it, stamped `at` when given (the time of
   * the act, when it was recorded later, as for an accepted proposal) or
   * else now.
   */
  readonly record: (
    input: ContributionInput & { readonly at?: Date },
  ) => Effect.Effect<Contribution, E, R>;
  /** Append a person's review of a record. */
  readonly review: (input: {
    readonly contributionId: string;
    readonly outcome: ReviewOutcome;
    readonly by: string;
  }) => Effect.Effect<ContributionReview, E, R>;
  /**
   * The records that apply at `(nodeId, version)` ({@link effectiveAt}).
   * Fails with the chain's `VersionNotFound` when that version doesn't exist.
   */
  readonly at: (
    nodeId: string,
    version: bigint,
  ) => Effect.Effect<ReadonlyArray<Effective>, E | VersionNotFound, R>;
}

/**
 * A family's contribution records over its store and its chain (whose
 * `getVersion` is a privileged read, like the translation sweep's: gate the
 * node before serving what this returns).
 *
 * @since 0.4.0
 */
export const defineContributions = <E, R>(definition: {
  readonly store: ContributionStore<E, R>;
  readonly chain: Pick<VersionChain<E, R>, "getVersion">;
}): ContributionOps<E, R> => {
  const { store, chain } = definition;
  return {
    record: Effect.fn("contributions.record")(function* (
      input: ContributionInput & { readonly at?: Date },
    ) {
      const contribution: Contribution = {
        ...input,
        id: yield* store.mintId,
        at: input.at ?? (yield* nowDate),
      };
      yield* store.insert(contribution);

      return contribution;
    }),
    review: Effect.fn("contributions.review")(function* (input) {
      const review: ContributionReview = { ...input, at: yield* nowDate };
      yield* store.review(review);

      return review;
    }),
    at: Effect.fn("contributions.at")(function* (nodeId: string, version: bigint) {
      const snapshot = yield* chain.getVersion(nodeId, version);
      const records = yield* store.forNode(nodeId, version);
      return yield* effectiveAt(snapshot, records, (value) =>
        Effect.catchTag(
          Effect.asSome(chain.getVersion(nodeId, value)),
          "VersionNotFound",
          () => Effect.succeedNone,
        ),
      );
    }),
  };
};
