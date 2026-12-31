/**
 * **Translation lineage and staleness on localised leaves**,
 * and a sweep that keeps machine translations current through effect-l10n's
 * `Translator` service. The behavioural spec is website's machine translation
 * (`packages/jobs/src/translation/`, the `derivedFromId` lineage of
 * `pages.localized_document` and the daily `translation-sweep`).
 *
 * ## Lineage lives in the locale's own state
 *
 * A locale's lineage is three columns of its state, {@link lineageColumns}:
 * the **source locale** it was derived from, the **source revision** it was
 * made from and the **method** (`human` or `machine`). A typed leaf
 * (`./Leaf`) keeps them as the locale's effect-domain `Lineage`; the leaf's
 * `LocaleLevel` lists them beside the translatable columns. They travel
 * through every write path with the text: the `VersionChain` port's `locales`
 * inputs and `getVersion`, a `./Proposals` locale patch, `SubtypeOps.update`,
 * `restoreVersion`. No version is ever rewritten (`VERSION-CHAIN-001/002`):
 * new lineage is a new version. A locale with no lineage is an original:
 * never stale.
 *
 * ## Staleness
 *
 * A typed leaf counts each locale's **revision**, which moves on only when
 * that locale's text changes (`VersionSnapshot.revisions`). A derived locale
 * is **stale** when its source's revision has moved past the one it records.
 * A chain that counts no revisions has no stale locales. A target locale the
 * node lacks while the family's source locale is present is **missing**.
 * {@link TranslationOps.pending} lists both, one keyset page of candidate
 * nodes at a time (`PERF-DB-001`), with at most two chain reads per node.
 *
 * ## A privileged sweep read
 *
 * The sweep reads the chain directly, not through a read gate: it is a
 * server job whose results are never served to a viewer, and its writes go
 * through the leaf's own write path (the hooked `VersionChainOps.update`)
 * or `./Proposals`, so every before hook still runs. **What is eligible to
 * leave for a translation model is the application's**: the
 * {@link TranslationCandidates} seam enumerates the nodes the sweep may
 * read, and is where an application excludes owned or private content it
 * must not send to a third-party model.
 *
 * ## Landing a translation
 *
 * Each family chooses: `direct` writes the translation as a version of the
 * node marked `machine` in its lineage, attributed to a bot actor; `proposal`
 * submits it through `./Proposals` (the application binds a proposals
 * instance whose viewer is the bot), so a person reviews it before it
 * lands. A node's pending pairs land as one write or one proposal.
 *
 * ## Human edits
 *
 * {@link humanLineageHook} is the before hook that marks a person's edit of
 * a derived locale `human` (keeping its source and revision, so it still
 * goes stale when the source moves on).
 *
 * ## Documents
 *
 * A text column goes to the translator as plain text. A column that holds a
 * document is the application's to take apart, so that the model never sees
 * its structure: declare a {@link ColumnTranslator} for it.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#translation.
 *
 * @copyright Thomas Foster
 * @module pulpit/translation
 * @since 0.2.0
 */

import { Locale } from "@thomasfosterau/effect-domain";
import type * as SourceText from "@thomasfosterau/effect-l10n/Translation";
import * as Translator from "@thomasfosterau/effect-l10n/Translator";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import type { AgentRef, ContributionInput, ContributionOps } from "./Contributions.ts";
import { DocumentHash } from "./Documents.ts";
import { LINEAGE_COLUMNS, lineageIn, lineageState } from "./internal/lineage.ts";
import { tagViolation } from "./internal/locale-tags.ts";
import type { AcceptedProposal } from "./Proposals.ts";
import { MAX_PAGE_LIMIT } from "./Filter.ts";
import type { BeforeWriteEvent, BeforeWriteHook } from "./Hooks.ts";
import type { LocaleLevel } from "./Localisation.ts";
import { SubtypeDeclarationError } from "./internal/declaration-error.ts";
import {
  localesOf,
  type ChainPatch,
  type ChainState,
  type ColumnValue,
  type LocalePatch,
  type LocaleStates,
  type UpdateInput,
  type VersionChain,
  type VersionSnapshot,
} from "./VersionChain.ts";

// ── Lineage ───────────────────────────────────────────────────────────

/**
 * How a locale's text came to be: written by a person, or by a model.
 *
 * @since 0.2.0
 */
export const TranslationMethod = Locale.Method;
/**
 * The {@link TranslationMethod} literal union.
 *
 * @since 0.2.0
 */
export type TranslationMethod = Locale.Method;

/**
 * The columns of a locale's state that hold its lineage: the source locale's
 * tag, the revision of the source it was made from, and the
 * {@link TranslationMethod}. List them in the leaf's `LocaleLevel` with the
 * translatable columns. No translatable field may take one of these names.
 *
 * @since 0.5.0
 */
export const lineageColumns = LINEAGE_COLUMNS;

/**
 * Read a locale's lineage off its state. Fails closed to none: a lineage is
 * read only when the source (a language tag), the revision (a whole number)
 * and the method (a known one) are all present and well-formed, so anything
 * else reads as an original locale, which is never stale.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { lineageOf } from "@thomasfosterau/pulpit/Translation";
 *
 * const fr = {
 *   title: "Bonjour",
 *   derivedFrom: "en",
 *   derivedFromRevision: 3,
 *   derivation: "machine",
 * };
 * deepStrictEqual(
 *   lineageOf(fr),
 *   Option.some({ source: "en", sourceRevision: 3, method: "machine" }),
 * );
 * deepStrictEqual(lineageOf({ title: "Hello" }), Option.none());
 * ```
 *
 * @since 0.2.0
 */
export const lineageOf = (state: ChainState): Option.Option<Locale.Lineage> => lineageIn(state);

/**
 * The locale patch columns that record a lineage.
 *
 * @since 0.2.0
 */
export const lineagePatch = (lineage: {
  readonly source: string;
  readonly sourceRevision: number;
  readonly method: TranslationMethod;
}): ChainPatch => lineageState(lineage);

// ── The seams ─────────────────────────────────────────────────────────

/**
 * How one column that isn't plain text is translated, such as a document:
 * given the source locale's value (a `DocumentHash`, or inline JSON), it
 * returns the target locale's. Send each piece of text through `translate`,
 * which asks effect-l10n's `Translator` service and records the model that
 * answered; the document's structure stays here. Not called for a `null`.
 * Its failure `E` stops the sweep, which a re-run resumes.
 *
 * @since 0.5.0
 */
export type ColumnTranslator<E, R> = (input: {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly value: ColumnValue;
  readonly translate: (
    text: string,
    notes?: TranslationNotes,
  ) => Effect.Effect<string, Translator.TranslatorError, Translator.Translator>;
}) => Effect.Effect<ColumnValue, E, R>;

/**
 * What a translator is told about a text besides the text: what it is, and
 * what surrounds it.
 *
 * @since 0.5.0
 */
export type TranslationNotes = Pick<Translator.Request, "description" | "context" | "maxLength">;

/**
 * The nodes a sweep may read, in ascending id order after `after`, at most
 * `limit` of them: the application's query over its localised leaf (and
 * where it leaves out what must never reach a model). A store seam: no
 * policy beyond the application's own eligibility.
 *
 * @since 0.2.0
 */
export interface TranslationCandidates<E, R> {
  readonly nodes: (request: {
    readonly after: Option.Option<string>;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<string>, E, R>;
}

/**
 * How a family lands a translation.
 *
 * - `direct`: one `update` per node through the leaf's hooked
 *   `VersionChainOps.update`, attributed to `actorId` and pinned to the head
 *   the sweep read (`expectedVersion`), so a concurrent edit is a conflict,
 *   never overwritten. With `contributions`, each landed locale also gets a
 *   `./Contributions` record per model that translated some of it
 *   (`translated`, as `translator`, by the `AgentRef` that `agentOf` gives
 *   the model) at the version the update wrote; a locale nothing was sent to
 *   a model for gets none. The record is a second write: run the
 *   sweep in a transaction where both must land together, since a record
 *   that fails after its update reports the node as a conflict.
 * - `proposal`: one `./Proposals` `submit` per node, from an instance whose
 *   viewer is the bot; `agents` names the models that translated each locale,
 *   for the application to keep beside the proposal (`./Proposals` itself
 *   ignores it); `hasPending`, when given, skips a locale that already
 *   has a pending bot proposal, so a re-run doesn't propose it twice. Its
 *   contribution records are written when a person accepts the proposal:
 *   bind {@link recordAcceptedTranslation} as the proposals' `onAccept`.
 *
 * @since 0.2.0
 */
export type TranslationLanding<E, R, LE = unknown> =
  | {
      readonly kind: "direct";
      readonly update: (input: UpdateInput) => Effect.Effect<unknown, LE, R>;
      readonly actorId: Option.Option<string>;
      readonly contributions?: {
        readonly record: (input: ContributionInput) => Effect.Effect<unknown, LE, R>;
        readonly agentOf: (agent: SourceText.Agent) => AgentRef;
      };
    }
  | {
      readonly kind: "proposal";
      readonly submit: (input: {
        readonly targetId: string;
        readonly patch: Schema.Json;
        readonly locales: Schema.Json;
        readonly rationale: Option.Option<string>;
        readonly agents: LocaleAgents;
      }) => Effect.Effect<unknown, LE, R>;
      readonly hasPending?: (id: string, locale: string) => Effect.Effect<boolean, E, R>;
    };

/**
 * The models that translated each locale, one entry per provider and model.
 *
 * @since 0.5.0
 */
export type LocaleAgents = Readonly<Record<string, ReadonlyArray<SourceText.Agent>>>;

/** A proposal's locale patch as locale states; none for any other JSON. */
const decodeLocaleStates = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json)),
);

/**
 * The `onAccept` hook (`./Proposals`) that records a machine translation a
 * person accepted: for each locale of the proposal's locale patch whose
 * lineage says `machine`, one `./Contributions` record (`translated`, as
 * `translator`, by the proposal's agent, dated when it was submitted) at
 * the version the accept wrote, reviewed `reviewed` by the account that
 * accepted it. `agentOf` resolves the proposal to the agent that wrote it
 * (the application knows which model its translation bot ran); none, or a
 * proposal with no machine locale, records nothing.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import { defineContributions } from "@thomasfosterau/pulpit/Contributions";
 * import { makeInMemoryContributionStore } from "@thomasfosterau/pulpit/testing";
 * import { recordAcceptedTranslation } from "@thomasfosterau/pulpit/Translation";
 *
 * const store = makeInMemoryContributionStore();
 * const contributions = defineContributions({
 *   store,
 *   chain: { getVersion: () => Effect.die("unused") },
 * });
 * const onAccept = recordAcceptedTranslation({
 *   contributions,
 *   agentOf: () =>
 *     Effect.succeedSome({ ref: "models/translate-1", model: "translate-1", provider: "example" }),
 * });
 * const submittedAt = new Date(0);
 * Effect.runSync(
 *   onAccept({
 *     proposal: {
 *       id: "p1",
 *       targetId: "n1",
 *       targetType: "posts",
 *       authorId: "bot",
 *       patch: {},
 *       locales: Option.some({
 *         fr: { title: "Bonjour", derivedFrom: "en", derivedFromRevision: 0, derivation: "machine" },
 *       }),
 *       rationale: Option.some("machine translation"),
 *       baseVersion: 0n,
 *       status: "pending",
 *       submittedAt,
 *       decidedAt: Option.none(),
 *       decidedBy: Option.none(),
 *       decisionNote: Option.none(),
 *       appliedVersion: Option.none(),
 *     },
 *     version: 1n,
 *     reviewerId: "editor",
 *   }),
 * );
 * deepStrictEqual(
 *   store.contributions().map((c) => [c.scope, c.version, c.at]),
 *   [[{ _tag: "Locale", locale: "fr" }, 1n, submittedAt]],
 * );
 * deepStrictEqual(store.reviews().map((r) => [r.outcome, r.by]), [["reviewed", "editor"]]);
 * ```
 *
 * @since 0.4.0
 */
export const recordAcceptedTranslation =
  <E, R>(options: {
    readonly contributions: Pick<ContributionOps<E, R>, "record" | "review">;
    readonly agentOf: (
      proposal: AcceptedProposal["proposal"],
    ) => Effect.Effect<Option.Option<AgentRef>, E, R>;
  }) =>
  (accepted: AcceptedProposal): Effect.Effect<void, E, R> => {
    const { proposal, version, reviewerId } = accepted;
    const machine = Array.filterMap(
      Record.toEntries(
        Option.getOrElse(
          Option.flatMap(proposal.locales, decodeLocaleStates),
          (): Readonly<Record<string, ChainState>> => ({}),
        ),
      ),
      ([locale, state]) =>
        Option.exists(lineageOf(state), (found) => found.method === "machine")
          ? Result.succeed(locale)
          : Result.failVoid,
    );
    if (Array.isReadonlyArrayEmpty(machine)) return Effect.void;
    return Effect.flatMap(options.agentOf(proposal), (agent) =>
      Option.match(agent, {
        onNone: () => Effect.void,
        onSome: (found) =>
          Effect.forEach(
            machine,
            (locale) =>
              Effect.flatMap(
                options.contributions.record({
                  nodeId: proposal.targetId,
                  version,
                  scope: { _tag: "Locale", locale },
                  activity: "translated",
                  role: "translator",
                  agent: found,
                  at: proposal.submittedAt,
                }),
                (contribution) =>
                  options.contributions.review({
                    contributionId: contribution.id,
                    outcome: "reviewed",
                    by: reviewerId,
                  }),
              ),
            { concurrency: 1, discard: true },
          ),
      }),
    );
  };

// ── The declaration ───────────────────────────────────────────────────

/**
 * A localised family's translation declaration.
 *
 * @since 0.2.0
 */
export interface TranslationDeclaration {
  /** The leaf's wire type, for the conflict entries. */
  readonly type: string;
  /** The translatable columns: the leaf's locale-level columns minus {@link lineageColumns}. */
  readonly columns: LocaleLevel["columns"];
  /** The locale missing targets are translated from (the family's default), a canonical BCP 47 tag. */
  readonly sourceLocale: string;
  /** The locales the family keeps a translation in, canonical BCP 47 tags; a node lacking one has a `missing` pair. */
  readonly targets: ReadonlyArray<string>;
}

/**
 * One locale the sweep would translate.
 *
 * @since 0.2.0
 */
export interface TranslationPair {
  readonly id: string;
  readonly locale: string;
  /** The locale it is translated from. */
  readonly source: string;
  /** `stale`: its source moved on since it was derived; `missing`: a target the node lacks. */
  readonly reason: "stale" | "missing";
  /** The head the pair was read at, which a direct landing expects to find. */
  readonly headVersion: bigint;
  /** The source locale's revision there, which a translation records in its lineage. */
  readonly sourceRevision: number;
}

/**
 * A page request: at most `limit` candidate nodes (clamped to `[1, MAX_PAGE_LIMIT]`) after `after`.
 *
 * @since 0.2.0
 */
export interface TranslationPageRequest {
  readonly after: Option.Option<string>;
  readonly limit: number;
}

/**
 * One page of {@link TranslationOps.pending}: the pairs found and the
 * cursor after the last node read (none once the candidates ran out).
 *
 * @since 0.2.0
 */
export interface PendingPage {
  readonly pairs: ReadonlyArray<TranslationPair>;
  readonly next: Option.Option<string>;
}

/**
 * A node the sweep read but did not land: a concurrent edit (`CONFLICT`),
 * a landing that failed (`REJECTED`, its error's `_tag` when it has one),
 * or a value that isn't plain text in a column with no
 * {@link ColumnTranslator} (`UNTRANSLATABLE_COLUMN`; nothing of the node was
 * sent to the translator).
 *
 * @since 0.2.0
 */
export interface SweepConflict {
  readonly id: string;
  readonly locales: ReadonlyArray<string>;
  readonly reason: string;
}

/**
 * What one {@link TranslationOps.sweep} page did.
 *
 * @since 0.2.0
 */
export interface SweepSummary {
  /** The pairs translated and landed (written, or proposed). */
  readonly landed: ReadonlyArray<TranslationPair>;
  /** Pairs skipped because a bot proposal for them is already pending. */
  readonly skipped: ReadonlyArray<TranslationPair>;
  readonly conflicts: ReadonlyArray<SweepConflict>;
  readonly next: Option.Option<string>;
}

/**
 * The operations {@link defineTranslation} produces.
 *
 * @since 0.2.0
 */
export interface TranslationOps<E, R> {
  /** The stale and missing pairs among one page of candidate nodes. Fails only with the seams' `E`. */
  readonly pending: (request: TranslationPageRequest) => Effect.Effect<PendingPage, E, R>;
  /**
   * Translate and land one page's pending pairs, a node at a time. A
   * landing failure is a {@link SweepConflict}, never a failed page; the
   * translator's or a seam's `E` fails it, and a re-run from the same
   * cursor resumes.
   */
  readonly sweep: (
    request: TranslationPageRequest,
  ) => Effect.Effect<SweepSummary, E | Translator.TranslatorError, R | Translator.Translator>;
}

/** A node's translated locales, and the models that wrote each. */
interface Translated {
  readonly patch: LocalePatch;
  readonly agents: LocaleAgents;
}

/** Whether a column's value is something only a {@link ColumnTranslator} can translate. */
const needsColumnTranslator = (value: ColumnValue): boolean =>
  value !== null && (!Predicate.isString(value) || isDocumentHash(value));

const isDocumentHash = Schema.is(DocumentHash);

const sameAgent = (left: SourceText.Agent, right: SourceText.Agent): boolean =>
  left.provider === right.provider && left.model === right.model;

/** Refuse a declaration whose locales the write path would refuse. */
const checkLocales = (declaration: TranslationDeclaration): void => {
  const violation = Array.findFirst(
    [declaration.sourceLocale, ...declaration.targets],
    tagViolation,
  );
  if (Option.isSome(violation)) {
    throw new SubtypeDeclarationError({
      message: `defineTranslation("${declaration.type}"): ${violation.value}`,
    });
  }
};

/**
 * A family's translation sweep over its chain (`head` and `getVersion`, the
 * privileged sweep read), its candidates and its landing. The sweep asks
 * effect-l10n's `Translator` service, so one provider serves an
 * application's messages and its content. Text columns are sent as plain
 * text; `documents` says how to translate the others. Throws
 * `SubtypeDeclarationError` for a locale that isn't a canonical BCP 47 tag.
 *
 * @since 0.2.0
 */
export const defineTranslation = <E, R, LE>(
  definition: TranslationDeclaration & {
    readonly chain: Pick<VersionChain<E, R>, "head" | "getVersion">;
    readonly candidates: TranslationCandidates<E, R>;
    readonly landing: TranslationLanding<E, R, LE>;
    /** The columns that aren't plain text, by name. */
    readonly documents?: Readonly<
      Record<string, ColumnTranslator<E | Translator.TranslatorError, R | Translator.Translator>>
    >;
  },
): TranslationOps<E, R> => {
  checkLocales(definition);
  const { type, chain, candidates, landing, sourceLocale, targets } = definition;
  const documents = definition.documents ?? {};
  const translatable = HashSet.fromIterable(definition.columns);
  const pick = (state: ChainState): ChainState =>
    Record.filter(state, (_, column) => HashSet.has(translatable, column));

  /** The node's head snapshot, or none for an unknown or tombstoned node. */
  const headOf = (id: string): Effect.Effect<Option.Option<VersionSnapshot>, E, R> =>
    Effect.flatMap(chain.head(id), (head) =>
      Option.match(
        Option.filter(head, (entry) => entry.action !== "delete"),
        {
          onNone: () => Effect.succeedNone,
          onSome: (entry) =>
            Effect.catchTag(
              Effect.asSome(chain.getVersion(id, entry.version)),
              "VersionNotFound",
              () => Effect.succeedNone,
            ),
        },
      ),
    );

  /** A node's pending pairs, from its head snapshot. */
  const pairsOf = (id: string, head: VersionSnapshot): ReadonlyArray<TranslationPair> => {
    const locales = localesOf(head);
    const pairFrom = (source: string) => ({
      id,
      source,
      headVersion: head.version,
      sourceRevision: Option.getOrElse(Record.get(head.revisions ?? {}, source), () => 0),
    });
    const stale = Array.getSomes(
      Array.map(Record.toEntries(locales), ([locale, state]) =>
        Option.flatMap(lineageOf(state), (lineage): Option.Option<TranslationPair> => {
          const pair = pairFrom(lineage.source);
          return Record.has(locales, lineage.source) && pair.sourceRevision > lineage.sourceRevision
            ? Option.some({ ...pair, locale, reason: "stale" })
            : Option.none();
        }),
      ),
    );
    if (!Record.has(locales, sourceLocale)) return stale;
    const missing = Array.map(
      Array.filter(targets, (locale) => locale !== sourceLocale && !Record.has(locales, locale)),
      (locale): TranslationPair => ({ ...pairFrom(sourceLocale), locale, reason: "missing" }),
    );
    return [...stale, ...missing];
  };

  const page = Effect.fnUntraced(function* (request: TranslationPageRequest) {
    const limit = Math.min(Math.max(Math.trunc(request.limit) || 1, 1), MAX_PAGE_LIMIT);
    const ids = yield* candidates.nodes({ after: request.after, limit });
    const nodes = yield* Effect.forEach(
      ids,
      (id) =>
        Effect.map(headOf(id), (head) => ({
          id,
          head,
          pairs: Option.match(head, {
            onNone: (): ReadonlyArray<TranslationPair> => [],
            onSome: (snapshot) => pairsOf(id, snapshot),
          }),
        })),
      { concurrency: 1 },
    );

    const next = ids.length < limit ? Option.none() : Array.last(ids);
    return { nodes, next };
  });

  /** Translate one pair: its columns in the target locale, and the models that wrote them. */
  const translatePair = Effect.fnUntraced(function* (pair: TranslationPair, source: ChainState) {
    const used = yield* Ref.make<ReadonlyArray<SourceText.Agent>>([]);
    const ask = (text: string, notes?: TranslationNotes) =>
      Translator.translateText({
        ...notes,
        sourceLocale: pair.source,
        targetLocale: pair.locale,
        text,
      }).pipe(
        Effect.tap((draft) =>
          Ref.update(used, (agents) => Array.dedupeWith([...agents, draft.agent], sameAgent)),
        ),
        Effect.map((draft) => draft.text),
      );
    const translateColumn = (
      column: string,
      value: ColumnValue,
    ): Effect.Effect<ColumnValue, E | Translator.TranslatorError, R | Translator.Translator> => {
      if (value === null) return Effect.succeed(value);
      return Option.match(Record.get(documents, column), {
        onSome: (translate) =>
          translate({ id: pair.id, from: pair.source, to: pair.locale, value, translate: ask }),
        onNone: () =>
          Predicate.isString(value) && String.isNonEmpty(String.trim(value))
            ? ask(value, { description: `The "${column}" column of an item of type "${type}"` })
            : Effect.succeed(value),
      });
    };
    const values = yield* Effect.forEach(
      Record.toEntries(source),
      ([column, value]) =>
        Effect.map(translateColumn(column, value), (translated) => [column, translated] as const),
      { concurrency: 1 },
    );

    return { pair, values: Record.fromEntries(values), agents: yield* Ref.get(used) };
  });

  /** Translate a node's pairs into one locale patch, or none when a column can't be translated. */
  const translateNode = Effect.fnUntraced(function* (
    head: VersionSnapshot,
    pairs: ReadonlyArray<TranslationPair>,
  ) {
    const locales = localesOf(head);
    const sources = Array.map(pairs, (pair) => [pair, pick(locales[pair.source] ?? {})] as const);
    const untranslatable = Array.some(sources, ([, source]) =>
      Array.some(
        Record.toEntries(source),
        ([column, value]) => !Record.has(documents, column) && needsColumnTranslator(value),
      ),
    );
    if (untranslatable) return Option.none<Translated>();
    const translated = yield* Effect.forEach(
      sources,
      ([pair, source]) => translatePair(pair, source),
      { concurrency: 1 },
    );

    return Option.some<Translated>({
      patch: Record.fromEntries(
        Array.map(translated, ({ pair, values }) => [
          pair.locale,
          {
            ...values,
            ...lineagePatch({
              source: pair.source,
              sourceRevision: pair.sourceRevision,
              method: "machine",
            }),
          },
        ]),
      ),
      agents: Record.fromEntries(
        Array.map(translated, ({ pair, agents }) => [pair.locale, agents]),
      ),
    });
  });

  /** The landed locales' contribution records, when the direct landing keeps them. */
  const recordLanded = (
    id: string,
    version: bigint,
    agents: LocaleAgents,
  ): Effect.Effect<void, LE, R> => {
    if (landing.kind !== "direct" || landing.contributions === undefined) return Effect.void;
    const { record, agentOf } = landing.contributions;
    return Effect.forEach(
      Array.flatMap(Record.toEntries(agents), ([locale, used]) =>
        Array.map(used, (agent) => ({ locale, agent })),
      ),
      ({ locale, agent }) =>
        record({
          nodeId: id,
          version,
          scope: { _tag: "Locale", locale },
          activity: "translated",
          role: "translator",
          agent: agentOf(agent),
        }),
      { concurrency: 1, discard: true },
    );
  };

  const land = (
    id: string,
    head: VersionSnapshot,
    { patch, agents }: Translated,
  ): Effect.Effect<Option.Option<string>, never, R> => {
    const attempt: Effect.Effect<unknown, LE | Schema.SchemaError, R> =
      landing.kind === "direct"
        ? Effect.andThen(
            landing.update({
              id,
              patch: {},
              locales: patch,
              actorId: landing.actorId,
              expectedVersion: head.version,
            }),
            recordLanded(id, head.version + 1n, agents),
          )
        : // A proposal carries its locale patch as JSON: a value that
          // isn't JSON (a bigint, a `Date`) is refused here, as the proposal's
          // own decode would refuse it.
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)(patch), (locales) =>
            landing.submit({
              targetId: id,
              patch: {},
              locales,
              rationale: Option.some("machine translation"),
              agents,
            }),
          );
    return Effect.match(attempt, {
      onFailure: (error) => {
        const tag: string =
          Predicate.hasProperty(error, "_tag") && Predicate.isString(error._tag)
            ? error._tag
            : "REJECTED";
        return Option.some(
          tag === "StaleVersion" || tag === "VersionConflict" || tag === "NodeNotFound"
            ? "CONFLICT"
            : tag,
        );
      },
      onSuccess: () => Option.none(),
    });
  };

  /** The pairs to land and the ones a pending bot proposal already covers. */
  const pendingOf = (pairs: ReadonlyArray<TranslationPair>) => {
    if (landing.kind !== "proposal" || landing.hasPending === undefined)
      return Effect.succeed([pairs, []] as const);
    const { hasPending } = landing;
    return Effect.map(
      Effect.forEach(
        pairs,
        (pair) =>
          Effect.map(hasPending(pair.id, pair.locale), (covered) => [pair, covered] as const),
        { concurrency: 1 },
      ),
      (checked) =>
        [
          Array.map(
            Array.filter(checked, ([, covered]) => !covered),
            ([pair]) => pair,
          ),
          Array.map(
            Array.filter(checked, ([, covered]) => covered),
            ([pair]) => pair,
          ),
        ] as const,
    );
  };

  return {
    pending: (request) =>
      Effect.map(page(request), ({ nodes, next }) => ({
        pairs: Array.flatMap(nodes, ({ pairs }) => pairs),
        next,
      })),
    sweep: Effect.fn("translation.sweep")(function* (request: TranslationPageRequest) {
      const { nodes, next } = yield* page(request);
      const none: ReadonlyArray<TranslationPair> = [];
      const noConflicts: ReadonlyArray<SweepConflict> = [];
      const outcomes = yield* Effect.forEach(
        nodes,
        ({ id, head, pairs }) =>
          Effect.gen(function* () {
            if (Option.isNone(head) || Array.isReadonlyArrayEmpty(pairs)) {
              return { landed: none, skipped: none, conflicts: noConflicts };
            }
            const [todo, skipped] = yield* pendingOf(pairs);
            if (Array.isReadonlyArrayEmpty(todo))
              return { landed: none, skipped, conflicts: noConflicts };
            const translated = yield* translateNode(head.value, todo);
            const locales = Array.map(todo, (pair) => pair.locale);
            if (Option.isNone(translated)) {
              return {
                landed: none,
                skipped,
                conflicts: [{ id, locales, reason: "UNTRANSLATABLE_COLUMN" }],
              };
            }
            const refused = yield* land(id, head.value, translated.value);

            return Option.match(refused, {
              onNone: () => ({ landed: todo, skipped, conflicts: noConflicts }),
              onSome: (reason) => ({
                landed: none,
                skipped,
                conflicts: [{ id, locales, reason }],
              }),
            });
          }),
        { concurrency: 1 },
      );

      return {
        landed: Array.flatMap(outcomes, (outcome) => outcome.landed),
        skipped: Array.flatMap(outcomes, (outcome) => outcome.skipped),
        conflicts: Array.flatMap(outcomes, (outcome) => outcome.conflicts),
        next,
      };
    }),
  };
};

// ── Human edits ───────────────────────────────────────────────────────

/**
 * A write's locale patch with every person's edit of a derived locale
 * marked `human`: a locale whose patch sets a translatable column but no
 * lineage column, and whose prior state carries a lineage, gets `derivation:
 * human` (its source and revision kept, so it still goes stale when the
 * source moves on). A patch that sets lineage itself (the sweep's own
 * `machine` writes) is left as given. Pure.
 *
 * @since 0.2.0
 */
export const stampHumanLineage = (
  declaration: Pick<TranslationDeclaration, "columns">,
  event: Pick<BeforeWriteEvent, "prior" | "locales">,
): LocalePatch => {
  const translatable = HashSet.fromIterable(declaration.columns);
  const prior = Option.match(event.prior, { onNone: (): LocaleStates => ({}), onSome: localesOf });
  // oxlint-disable-next-line effect/prefer-option-over-null -- a LocalePatch entry is tri-state (`null` drops the locale, `undefined` carries it), and this passes each through unchanged
  return Record.map(event.locales ?? {}, (change, locale): ChainPatch | null | undefined => {
    if (change === null || change === undefined) return change;
    if (Array.some(lineageColumns, (column) => change[column] !== undefined)) return change;
    const edits = Array.some(
      Record.keys(change),
      (column) => HashSet.has(translatable, column) && change[column] !== undefined,
    );
    if (!edits) return change;
    return Option.match(lineageOf(prior[locale] ?? {}), {
      onNone: () => change,
      onSome: (found): ChainPatch =>
        found.method === "human" ? change : { ...change, derivation: "human" },
    });
  });
};

/**
 * {@link stampHumanLineage} as a `./Hooks` before hook: add it to the
 * leaf's `LifecycleHooks.before` so a person's edit of a machine
 * translation is recorded as theirs. Its shared-column pass passes the
 * patch through.
 *
 * @since 0.2.0
 */
export const humanLineageHook = (
  declaration: Pick<TranslationDeclaration, "columns">,
): BeforeWriteHook<never, never> => ({
  name: "translation-lineage",
  run: (event) => Effect.succeed(event.patch),
  locales: (event) => Effect.succeed(stampHumanLineage(declaration, event)),
});
