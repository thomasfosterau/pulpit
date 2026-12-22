/**
 * **Translation lineage and staleness on localised leaves**,
 * and a sweep that keeps machine translations current through effect-l10n's
 * `Translator` service. The behavioural spec is website's machine translation
 * (`packages/jobs/src/translation/`, the `derivedFromId` lineage of
 * `pages.localized_document` and the daily `translation-sweep`).
 *
 * ## Lineage lives in the locale level
 *
 * A locale's lineage is four columns of that locale's own row in the
 * leaf's locale level (`./Subtype`'s `LocaleLevel`), named by the family's
 * {@link LineageColumns}: the **source locale** it was derived from, the
 * **source version** (the node version whose source text it translates), the
 * **source hash** ({@link sourceHashOf} of that text) and the **method**
 * (`human` or `machine`). Because they are ordinary
 * locale columns they travel through every write path unchanged: the
 * `VersionChain` port's `locales` inputs and `getVersion` (so a SQL
 * adapter keeps them on the keyed level's rows, docs/seams.md), a
 * `./Proposals` locale patch, `SubtypeOps.update`, `restoreVersion`. No
 * version is ever rewritten (`VERSION-CHAIN-001/002`): new lineage is a new
 * version. The source version is a decimal **string**, not a `bigint`, so
 * it is valid JSON inside a proposal's locale patch. A locale with no
 * lineage (an absent or malformed column) is an original: never stale.
 *
 * Declare the four columns in the leaf's `LocaleLevel` (they are locale
 * columns) and list only the translatable ones in
 * {@link TranslationDeclaration.columns}.
 *
 * ## Staleness
 *
 * A derived locale is **stale** when its source locale's translatable
 * columns at the node's head no longer hash to the source hash it records.
 * A row with no source hash (written before the column existed) is compared
 * with the source version it records instead, and is stale when that
 * version can no longer be read. A target locale the
 * node lacks while the family's source locale is present is **missing**.
 * {@link TranslationOps.pending} lists both, one keyset page of candidate
 * nodes at a time (`PERF-DB-001`): at most two chain reads per node, plus
 * one per distinct source version among the locales with no source hash.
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
 * a derived locale `human` (keeping its source, version and hash, so it
 * still goes stale when the source moves on).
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

import * as SourceText from "@thomasfosterau/effect-l10n/Translation";
import * as Translator from "@thomasfosterau/effect-l10n/Translator";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { AgentRef, ContributionInput, ContributionOps } from "./Contributions.ts";
import { canonicalText, DocumentHash } from "./Documents.ts";
import { tagViolation } from "./internal/locale-tags.ts";
import type { AcceptedProposal } from "./Proposals.ts";
import {
  MAX_PAGE_LIMIT,
  SubtypeDeclarationError,
  type BeforeWriteEvent,
  type BeforeWriteHook,
  type LocaleLevel,
} from "./Subtype.ts";
import {
  diffStates,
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
export const TranslationMethod = Schema.Literals(["human", "machine"]);
/**
 * The {@link TranslationMethod} literal union.
 *
 * @since 0.2.0
 */
export type TranslationMethod = typeof TranslationMethod.Type;

/**
 * The four locale-level columns a family keeps a locale's lineage in.
 *
 * @since 0.2.0
 */
export interface LineageColumns {
  /** The source locale's tag. */
  readonly source: string;
  /** The node version whose source text was translated, as a decimal string. */
  readonly sourceVersion: string;
  /** {@link sourceHashOf} of the source text that was translated. */
  readonly sourceHash: string;
  /** The {@link TranslationMethod}. */
  readonly method: string;
}

/**
 * The conventional {@link LineageColumns}: `derivedFrom`,
 * `derivedFromVersion`, `derivedFromHash`, `derivation`.
 *
 * @since 0.2.0
 */
export const defaultLineageColumns: LineageColumns = {
  source: "derivedFrom",
  sourceVersion: "derivedFromVersion",
  sourceHash: "derivedFromHash",
  method: "derivation",
};

/**
 * One locale's lineage: the locale, node version and text it was derived from, and how.
 *
 * @since 0.2.0
 */
export interface LocaleLineage {
  readonly source: string;
  readonly sourceVersion: bigint;
  /** None on a row written before source hashes were recorded. */
  readonly sourceHash: Option.Option<string>;
  readonly method: TranslationMethod;
}

const isMethod = Schema.is(TranslationMethod);
const DECIMAL = /^(0|[1-9]\d*)$/;
const SOURCE_HASH = /^[0-9a-f]{8}$/;

/** A column value as JSON: a `bigint` as its decimal digits, a `Date` as its ISO instant. */
const jsonOf = (value: ColumnValue): Schema.Json => {
  if (P.isBigInt(value)) return value.toString();
  return P.isDate(value) ? value.toISOString() : value;
};

/**
 * The hash of the text a translation is made from: effect-l10n's
 * `hashSource` over the canonical JSON of the `columns` a locale's `state`
 * holds, a `null` column counting as absent. It depends on nothing but the
 * text, so it survives a change to how versions are numbered. An application
 * that adds the source hash column to existing rows backfills it with this,
 * from the source locale's state at each row's source version.
 *
 * @example
 * ```ts
 * import { notStrictEqual, strictEqual } from "node:assert";
 * import { sourceHashOf } from "@thomasfosterau/pulpit/Translation";
 *
 * const hash = sourceHashOf(["title", "body"], { title: "Hello" });
 * strictEqual(sourceHashOf(["title", "body"], { title: "Hello", body: null, note: "x" }), hash);
 * notStrictEqual(sourceHashOf(["title", "body"], { title: "Hi" }), hash);
 * ```
 *
 * @since 0.5.0
 */
export const sourceHashOf = (columns: LocaleLevel["columns"], state: ChainState): string =>
  SourceText.hashSource(
    canonicalText(
      R.fromEntries(
        Arr.flatMap(Arr.dedupe(columns), (column) => {
          const value = state[column];
          return value === undefined || value === null ? [] : [[column, jsonOf(value)] as const];
        }),
      ),
    ),
  );

/**
 * Read a locale's lineage off its state. Fails closed to none: a lineage is
 * read only when the source (a string), the version (a decimal string or a
 * `bigint`) and the method (a known one) are present and well-formed, so a
 * malformed row reads as an original locale, which is never stale. A missing
 * or malformed source hash reads as none.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Option from "effect/Option";
 * import { defaultLineageColumns, lineageOf } from "@thomasfosterau/pulpit/Translation";
 *
 * const fr = {
 *   title: "Bonjour",
 *   derivedFrom: "en",
 *   derivedFromVersion: "3",
 *   derivedFromHash: "0a1b2c3d",
 *   derivation: "machine",
 * };
 * deepStrictEqual(
 *   lineageOf(defaultLineageColumns, fr),
 *   Option.some({
 *     source: "en",
 *     sourceVersion: 3n,
 *     sourceHash: Option.some("0a1b2c3d"),
 *     method: "machine",
 *   }),
 * );
 * deepStrictEqual(lineageOf(defaultLineageColumns, { title: "Hello" }), Option.none());
 * ```
 *
 * @since 0.2.0
 */
export const lineageOf = (
  columns: LineageColumns,
  state: ChainState,
): Option.Option<LocaleLineage> => {
  const source = state[columns.source];
  const version = state[columns.sourceVersion];
  const method = state[columns.method];
  if (!P.isString(source) || !isMethod(method)) return Option.none();
  const hash = state[columns.sourceHash];
  const sourceHash =
    P.isString(hash) && SOURCE_HASH.test(hash) ? Option.some(hash) : Option.none<string>();
  if (P.isBigInt(version)) {
    return Option.some({ source, sourceVersion: version, sourceHash, method });
  }
  if (P.isString(version) && DECIMAL.test(version)) {
    return Option.some({ source, sourceVersion: BigInt(version), sourceHash, method });
  }
  return Option.none();
};

/**
 * The locale patch columns that record `lineage` (the version as a decimal
 * string, and no hash as `null`, so an older one is never carried forward).
 *
 * @since 0.2.0
 */
export const lineagePatch = (columns: LineageColumns, lineage: LocaleLineage): ChainPatch => ({
  [columns.source]: lineage.source,
  [columns.sourceVersion]: lineage.sourceVersion.toString(),
  [columns.sourceHash]: Option.getOrNull(lineage.sourceHash),
  [columns.method]: lineage.method,
});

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
 *         fr: { title: "Bonjour", derivedFrom: "en", derivedFromVersion: "0", derivation: "machine" },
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
    /** The lineage columns; omitted, {@link defaultLineageColumns}. */
    readonly lineage?: LineageColumns;
  }) =>
  (accepted: AcceptedProposal): Effect.Effect<void, E, R> => {
    const columns = options.lineage ?? defaultLineageColumns;
    const { proposal, version, reviewerId } = accepted;
    const machine = Arr.filterMap(
      R.toEntries(
        Option.getOrElse(
          Option.flatMap(proposal.locales, decodeLocaleStates),
          (): Readonly<Record<string, ChainState>> => ({}),
        ),
      ),
      ([locale, state]) =>
        Option.exists(lineageOf(columns, state), (found) => found.method === "machine")
          ? Result.succeed(locale)
          : Result.failVoid,
    );
    if (Arr.isReadonlyArrayEmpty(machine)) return Effect.void;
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
  /** The translatable columns: the leaf's locale-level columns minus the lineage ones. */
  readonly columns: LocaleLevel["columns"];
  /** The lineage columns; omitted, {@link defaultLineageColumns}. */
  readonly lineage?: LineageColumns;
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
  /** The head the pair was read at, which a translation records as its source version. */
  readonly headVersion: bigint;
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
  value !== null && (!P.isString(value) || isDocumentHash(value));

const isDocumentHash = Schema.is(DocumentHash);

const sameAgent = (a: SourceText.Agent, b: SourceText.Agent): boolean =>
  a.provider === b.provider && a.model === b.model;

/** Refuse a declaration whose locales the write path would refuse. */
const checkLocales = (declaration: TranslationDeclaration): void => {
  const violation = Arr.findFirst([declaration.sourceLocale, ...declaration.targets], tagViolation);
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
  const lineage = definition.lineage ?? defaultLineageColumns;
  const translatable = HashSet.fromIterable(definition.columns);
  /** The snapshot at `(id, version)`, none when it can't be reconstructed; the chain's own `E` propagates. */
  const readVersion = (id: string, version: bigint) =>
    Effect.catchTag(
      Effect.asSome(chain.getVersion(id, version)),
      "VersionNotFound",
      () => Effect.succeedNone,
    );
  const pick = (state: ChainState): ChainState =>
    R.filter(state, (_, column) => HashSet.has(translatable, column));

  const hashOf = (state: ChainState): string => sourceHashOf(definition.columns, state);

  /** The node's head snapshot, or none for an unknown or tombstoned node. */
  const headOf = (id: string): Effect.Effect<Option.Option<VersionSnapshot>, E, R> =>
    Effect.flatMap(chain.head(id), (head) =>
      Option.match(
        Option.filter(head, (entry) => entry.action !== "delete"),
        {
          onNone: () => Effect.succeedNone,
          onSome: (entry) => readVersion(id, entry.version),
        },
      ),
    );

  /** A node's pending pairs, from its head snapshot. */
  const pairsOf = Effect.fnUntraced(function* (id: string, head: VersionSnapshot) {
    const locales = localesOf(head);
    const derived = Arr.getSomes(
      Arr.map(R.toEntries(locales), ([locale, state]) =>
        Option.match(lineageOf(lineage, state), {
          onNone: () => Option.none(),
          onSome: (found) =>
            found.source === locale || !R.has(locales, found.source)
              ? Option.none()
              : Option.some({ locale, lineage: found }),
        }),
      ),
    );
    const versions = Arr.dedupe(
      Arr.map(
        Arr.filter(derived, ({ lineage: found }) => Option.isNone(found.sourceHash)),
        ({ lineage: found }) => found.sourceVersion,
      ),
    );
    const then = yield* Effect.forEach(
      versions,
      (version) => Effect.map(readVersion(id, version), (snapshot) => [version, snapshot] as const),
      { concurrency: 1 },
    );
    const at = (version: bigint) =>
      Option.flatten(
        Option.map(
          Arr.findFirst(then, ([v]) => v === version),
          ([, snapshot]) => snapshot,
        ),
      );
    const stale = Arr.getSomes(
      Arr.map(derived, ({ locale, lineage: found }) => {
        const now = pick(locales[found.source] ?? {});
        const isStale = Option.match(found.sourceHash, {
          onSome: (hash) => hash !== hashOf(now),
          onNone: () =>
            Option.match(at(found.sourceVersion), {
              onNone: () => true,
              onSome: (snapshot) =>
                !R.isEmptyRecord(diffStates(pick(localesOf(snapshot)[found.source] ?? {}), now)),
            }),
        });
        return isStale
          ? Option.some<TranslationPair>({
              id,
              locale,
              source: found.source,
              reason: "stale",
              headVersion: head.version,
            })
          : Option.none();
      }),
    );
    const missing = R.has(locales, sourceLocale)
      ? Arr.getSomes(
          Arr.map(targets, (locale) =>
            locale === sourceLocale || R.has(locales, locale)
              ? Option.none()
              : Option.some<TranslationPair>({
                  id,
                  locale,
                  source: sourceLocale,
                  reason: "missing",
                  headVersion: head.version,
                }),
          ),
        )
      : [];
    return [...stale, ...missing];
  });

  const page = Effect.fnUntraced(function* (request: TranslationPageRequest) {
    const limit = Math.min(Math.max(Math.trunc(request.limit) || 1, 1), MAX_PAGE_LIMIT);
    const ids = yield* candidates.nodes({ after: request.after, limit });
    const empty: ReadonlyArray<TranslationPair> = [];
    const nodes = yield* Effect.forEach(
      ids,
      (id) =>
        Effect.flatMap(headOf(id), (head) =>
          Option.match(head, {
            onNone: () => Effect.succeed({ id, head, pairs: empty }),
            onSome: (snapshot) =>
              Effect.map(pairsOf(id, snapshot), (pairs) => ({ id, head, pairs })),
          }),
        ),
      { concurrency: 1 },
    );
    const next = ids.length < limit ? Option.none() : Arr.last(ids);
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
          Ref.update(used, (agents) => Arr.dedupeWith([...agents, draft.agent], sameAgent)),
        ),
        Effect.map((draft) => draft.text),
      );
    const translateColumn = (
      column: string,
      value: ColumnValue,
    ): Effect.Effect<ColumnValue, E | Translator.TranslatorError, R | Translator.Translator> => {
      if (value === null) return Effect.succeed(value);
      return Option.match(R.get(documents, column), {
        onSome: (translate) =>
          translate({ id: pair.id, from: pair.source, to: pair.locale, value, translate: ask }),
        onNone: () =>
          P.isString(value) && Str.isNonEmpty(Str.trim(value))
            ? ask(value, { description: `The "${column}" column of an item of type "${type}"` })
            : Effect.succeed(value),
      });
    };
    const values = yield* Effect.forEach(
      R.toEntries(source),
      ([column, value]) =>
        Effect.map(translateColumn(column, value), (translated) => [column, translated] as const),
      { concurrency: 1 },
    );
    return { pair, values: R.fromEntries(values), agents: yield* Ref.get(used) };
  });

  /** Translate a node's pairs into one locale patch, or none when a column can't be translated. */
  const translateNode = Effect.fnUntraced(function* (
    head: VersionSnapshot,
    pairs: ReadonlyArray<TranslationPair>,
  ) {
    const locales = localesOf(head);
    const sources = Arr.map(pairs, (pair) => [pair, pick(locales[pair.source] ?? {})] as const);
    const untranslatable = Arr.some(sources, ([, source]) =>
      Arr.some(
        R.toEntries(source),
        ([column, value]) => !R.has(documents, column) && needsColumnTranslator(value),
      ),
    );
    if (untranslatable) return Option.none<Translated>();
    const translated = yield* Effect.forEach(
      sources,
      ([pair, source]) => translatePair(pair, source),
      { concurrency: 1 },
    );
    return Option.some<Translated>({
      patch: R.fromEntries(
        Arr.map(translated, ({ pair, values }) => [
          pair.locale,
          {
            ...values,
            ...lineagePatch(lineage, {
              source: pair.source,
              sourceVersion: pair.headVersion,
              sourceHash: Option.some(hashOf(locales[pair.source] ?? {})),
              method: "machine",
            }),
          },
        ]),
      ),
      agents: R.fromEntries(Arr.map(translated, ({ pair, agents }) => [pair.locale, agents])),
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
      Arr.flatMap(R.toEntries(agents), ([locale, used]) =>
        Arr.map(used, (agent) => ({ locale, agent })),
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
        : // A proposal carries its locale patch as JSON: the translated values
          // and the string lineage columns decode as such, and anything else
          // (a bigint, a `Date`) is refused here, as the proposal's own decode
          // would refuse it.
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
          P.hasProperty(error, "_tag") && P.isString(error._tag) ? error._tag : "REJECTED";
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
          Arr.map(
            Arr.filter(checked, ([, covered]) => !covered),
            ([pair]) => pair,
          ),
          Arr.map(
            Arr.filter(checked, ([, covered]) => covered),
            ([pair]) => pair,
          ),
        ] as const,
    );
  };

  return {
    pending: (request) =>
      Effect.map(page(request), ({ nodes, next }) => ({
        pairs: Arr.flatMap(nodes, ({ pairs }) => pairs),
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
            if (Option.isNone(head) || Arr.isReadonlyArrayEmpty(pairs)) {
              return { landed: none, skipped: none, conflicts: noConflicts };
            }
            const [todo, skipped] = yield* pendingOf(pairs);
            if (Arr.isReadonlyArrayEmpty(todo))
              return { landed: none, skipped, conflicts: noConflicts };
            const translated = yield* translateNode(head.value, todo);
            const locales = Arr.map(todo, (pair) => pair.locale);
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
        landed: Arr.flatMap(outcomes, (outcome) => outcome.landed),
        skipped: Arr.flatMap(outcomes, (outcome) => outcome.skipped),
        conflicts: Arr.flatMap(outcomes, (outcome) => outcome.conflicts),
        next,
      };
    }),
  };
};

// ── Human edits ───────────────────────────────────────────────────────

/** Whether a locale patch sets any lineage column. */
const setsLineage = (columns: LineageColumns, patch: ChainPatch): boolean =>
  Arr.some(
    [columns.source, columns.sourceVersion, columns.sourceHash, columns.method],
    (column) => patch[column] !== undefined,
  );

/**
 * A write's locale patch with every person's edit of a derived locale
 * marked `human`: a locale whose patch sets a translatable column but no
 * lineage column, and whose prior state carries a lineage, gets `method:
 * human` (its source, version and hash kept, so it still goes stale when
 * the source moves on). A patch that sets lineage itself (the sweep's own
 * `machine` writes) is left as given. Pure.
 *
 * @since 0.2.0
 */
export const stampHumanLineage = (
  declaration: Pick<TranslationDeclaration, "columns" | "lineage">,
  event: Pick<BeforeWriteEvent, "prior" | "locales">,
): LocalePatch => {
  const columns = declaration.lineage ?? defaultLineageColumns;
  const translatable = HashSet.fromIterable(declaration.columns);
  const prior = Option.match(event.prior, { onNone: (): LocaleStates => ({}), onSome: localesOf });
  // oxlint-disable-next-line effect/prefer-option-over-null -- a LocalePatch entry is tri-state (`null` drops the locale, `undefined` carries it), and this passes each through unchanged
  return R.map(event.locales ?? {}, (change, locale): ChainPatch | null | undefined => {
    if (change === null || change === undefined) return change;
    if (setsLineage(columns, change)) return change;
    const edits = Arr.some(
      R.keys(change),
      (column) => HashSet.has(translatable, column) && change[column] !== undefined,
    );
    if (!edits) return change;
    return Option.match(lineageOf(columns, prior[locale] ?? {}), {
      onNone: () => change,
      onSome: (found): ChainPatch =>
        found.method === "human"
          ? change
          : { ...change, [columns.method]: "human" satisfies ColumnValue },
    });
  });
};

/**
 * {@link stampHumanLineage} as a `./Subtype` before hook: add it to the
 * leaf's `LifecycleHooks.before` so a person's edit of a machine
 * translation is recorded as theirs. Its shared-column pass passes the
 * patch through.
 *
 * @since 0.2.0
 */
export const humanLineageHook = (
  declaration: Pick<TranslationDeclaration, "columns" | "lineage">,
): BeforeWriteHook<never, never> => ({
  name: "translation-lineage",
  run: (event) => Effect.succeed(event.patch),
  locales: (event) => Effect.succeed(stampHumanLineage(declaration, event)),
});
