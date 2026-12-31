/**
 * AI contribution records over the in-memory `VersionChain`.
 *
 * - A record carries forward to later versions while the content it covers
 *   is unchanged, reads `revised` once it differs, and drops out when a
 *   later record covers it.
 * - An explicit review sets the state; the latest one wins.
 * - The disclosure roll-up picks the IETF mode per reader locale.
 * - The translation sweep's direct landing records one `translated`
 *   contribution per landed locale, at the version it wrote.
 * - An accepted bot proposal records its machine locales, reviewed by the
 *   acceptor and dated when submitted.
 *
 * @module tests/contributions
 */

import { it } from "@effect/vitest";
import * as Translator from "@thomasfosterau/effect-l10n/Translator";
import { describe, expect } from "vite-plus/test";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import {
  covers,
  defineContributions,
  disclosure,
  toJsonLd,
  type AgentRef,
  type Effective,
  type Scope,
} from "../src/Contributions.ts";
import { makeInMemoryContributionStore, makeInMemoryVersionChain } from "../src/testing.ts";
import type { ProposalRow } from "../src/Proposals.ts";
import { defineTranslation, recordAcceptedTranslation } from "../src/Translation.ts";
import { defineVersionChain } from "../src/VersionChain.ts";

const agent: AgentRef = { ref: "model:claude", model: "claude-test", provider: "anthropic" };

const fixture = () => {
  const port = makeInMemoryVersionChain("pages");
  const chain = defineVersionChain("pages", port);
  const store = makeInMemoryContributionStore();
  const contributions = defineContributions({ store, chain: port });
  return { port, chain, store, contributions };
};

const states = (records: ReadonlyArray<Effective>) =>
  Array.map(records, ({ contribution, review }) => [contribution.id, review.state] as const);

const passage = (block: string): Scope => ({
  _tag: "Passage",
  locale: "fr",
  field: "body",
  block,
});

const record = (scope: Scope, state: Effective["review"]["state"]): Effective => ({
  contribution: {
    id: "c1",
    nodeId: "n-1",
    version: 0n,
    scope,
    activity: "generated",
    role: "author",
    agent,
    at: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
  },
  review: { state, by: Option.none(), at: Option.none() },
});

describe("covers", () => {
  const node: Scope = { _tag: "Node" };
  const fr: Scope = { _tag: "Locale", locale: "fr" };
  const frTitle: Scope = { _tag: "Field", locale: "fr", field: "title" };

  it.each([
    { outer: node, inner: fr, expected: true },
    { outer: fr, inner: frTitle, expected: true },
    { outer: frTitle, inner: fr, expected: false },
    { outer: { _tag: "Locale", locale: "de" } satisfies Scope, inner: frTitle, expected: false },
    { outer: { _tag: "Field", field: "title" } satisfies Scope, inner: frTitle, expected: false },
    { outer: passage("b1"), inner: passage("b1"), expected: true },
    { outer: passage("b1"), inner: passage("b2"), expected: false },
    {
      outer: { _tag: "Passage", field: "body", selector: { start: 1 } } satisfies Scope,
      inner: { _tag: "Passage", field: "body", selector: { start: 1 } } satisfies Scope,
      expected: true,
    },
  ])("$outer._tag over $inner._tag is $expected", ({ outer, inner, expected }) => {
    expect(covers(outer, inner)).toBe(expected);
  });
});

describe("defineContributions", () => {
  it.effect("carries a record forward until the content it covers changes", () =>
    Effect.gen(function* () {
      const { chain, contributions } = fixture();
      const { id } = yield* chain.create({
        id: Option.some("n-1"),
        state: { slug: "a" },
        locales: { en: { title: "Hello" }, fr: { title: "Bonjour" } },
        actorId: Option.none(),
      });
      yield* contributions.record({
        nodeId: id,
        version: 0n,
        scope: { _tag: "Locale", locale: "fr" },
        activity: "translated",
        role: "translator",
        agent,
      });
      // An edit elsewhere keeps the record as written.
      yield* chain.update({
        id,
        patch: {},
        locales: { en: { title: "Hi" } },
        actorId: Option.none(),
      });
      expect(states(yield* contributions.at(id, 1n))).toEqual([["c1", "unreviewed"]]);
      // A person's edit of the French text revises it.
      yield* chain.update({
        id,
        patch: {},
        locales: { fr: { title: "Salut" } },
        actorId: Option.none(),
      });
      expect(states(yield* contributions.at(id, 2n))).toEqual([["c1", "revised"]]);
      // The version it was recorded at still reads it as written.
      expect(states(yield* contributions.at(id, 0n))).toEqual([["c1", "unreviewed"]]);
    }),
  );

  it.effect("drops a record a later one covers, and the latest review wins", () =>
    Effect.gen(function* () {
      const { chain, contributions } = fixture();
      const { id } = yield* chain.create({
        id: Option.some("n-1"),
        state: { slug: "a" },
        locales: { fr: { title: "Bonjour", body: "Monde" } },
        actorId: Option.none(),
      });
      yield* contributions.record({
        nodeId: id,
        version: 0n,
        scope: { _tag: "Field", locale: "fr", field: "title" },
        activity: "edited",
        role: "editor",
        agent,
      });
      yield* chain.update({
        id,
        patch: {},
        locales: { fr: { title: "Salut", body: "Le monde" } },
        actorId: Option.none(),
      });
      const whole = yield* contributions.record({
        nodeId: id,
        version: 1n,
        scope: { _tag: "Locale", locale: "fr" },
        activity: "translated",
        role: "translator",
        agent,
      });
      yield* contributions.review({ contributionId: whole.id, outcome: "revised", by: "u-1" });
      yield* TestClock.adjust("1 second");
      yield* contributions.review({ contributionId: whole.id, outcome: "reviewed", by: "u-2" });
      const [only, ...rest] = yield* contributions.at(id, 1n);
      expect(rest).toEqual([]);
      expect(only?.contribution.id).toBe(whole.id);
      expect(only?.review.state).toBe("reviewed");
      expect(only?.review.by).toEqual(Option.some("u-2"));
    }),
  );

  it.effect("fails VersionNotFound for a version the chain doesn't have", () =>
    Effect.gen(function* () {
      const { contributions } = fixture();
      const error = yield* Effect.flip(contributions.at("n-missing", 0n));
      expect(error._tag).toBe("VersionNotFound");
    }),
  );
});

describe("disclosure", () => {
  it.each([
    { label: "no records", records: [], locale: undefined, mode: "none" },
    {
      label: "an unreviewed whole node",
      records: [record({ _tag: "Node" }, "unreviewed")],
      locale: undefined,
      mode: "machine-generated",
    },
    {
      label: "a reviewed whole node",
      records: [record({ _tag: "Node" }, "reviewed")],
      locale: undefined,
      mode: "ai-originated",
    },
    {
      label: "one edited field",
      records: [record({ _tag: "Field", field: "title" }, "unreviewed")],
      locale: "en",
      mode: "ai-modified",
    },
    {
      label: "a revised translation, read in its locale",
      records: [record({ _tag: "Locale", locale: "fr" }, "revised")],
      locale: "fr",
      mode: "ai-originated",
    },
    {
      label: "a translation, read in another locale",
      records: [record({ _tag: "Locale", locale: "fr" }, "unreviewed")],
      locale: "en",
      mode: "none",
    },
  ] as const)("$label is $mode", ({ records, locale, mode }) => {
    expect(disclosure(records, locale === undefined ? {} : { locale }).mode).toBe(mode);
  });

  it("names the IPTC source type in the JSON-LD", () => {
    const jsonLd = toJsonLd("https://example.com/n-1", [record({ _tag: "Node" }, "unreviewed")]);
    expect(jsonLd).toMatchObject({
      "@id": "https://example.com/n-1",
      "schema:digitalSourceType": [
        { "@id": "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia" },
      ],
      "prov:wasGeneratedBy": [
        {
          "prov:qualifiedAssociation": {
            "prov:agent": { "@id": "model:claude", "@type": "prov:SoftwareAgent" },
          },
          "schema:review": { "schema:name": "unreviewed" },
        },
      ],
    });
  });
});

describe("the translation sweep", () => {
  it.effect("records one translated contribution per landed locale at the written version", () =>
    Effect.gen(function* () {
      const { port, chain, store, contributions } = fixture();
      yield* chain.create({
        id: Option.some("n-1"),
        state: { slug: "a" },
        locales: { en: { title: "Hello" } },
        actorId: Option.none(),
      });
      const translation = defineTranslation({
        type: "pages",
        columns: ["title"],
        sourceLocale: "en",
        targets: ["en", "fr", "de"],
        chain: port,
        candidates: { nodes: () => Effect.succeed(["n-1"]) },
        landing: {
          kind: "direct",
          update: chain.update,
          actorId: Option.some("u-bot"),
          contributions: { record: contributions.record, agentOf: () => agent },
        },
      });
      yield* translation.sweep({ after: Option.none(), limit: 10 }).pipe(
        Effect.provideService(Translator.Translator, {
          translate: ({ targetLocale, text }) =>
            Effect.succeed({
              text: `${targetLocale}:${text}`,
              agent: { provider: "anthropic", model: "claude-test" },
            }),
        }),
      );
      expect(
        Array.map(store.contributions(), ({ version, scope, activity }) => ({
          version,
          scope,
          activity,
        })),
      ).toEqual([
        { version: 1n, scope: { _tag: "Locale", locale: "fr" }, activity: "translated" },
        { version: 1n, scope: { _tag: "Locale", locale: "de" }, activity: "translated" },
      ]);
      expect(disclosure(yield* contributions.at("n-1", 1n), { locale: "fr" }).mode).toBe(
        "machine-generated",
      );
    }),
  );
});

const submittedAt = DateTime.toDateUtc(DateTime.makeUnsafe(1000));

const proposalOf = (locales: ProposalRow["locales"]): ProposalRow => ({
  id: "p-1",
  targetId: "n-1",
  targetType: "pages",
  authorId: "u-bot",
  patch: {},
  locales,
  rationale: Option.some("machine translation"),
  baseVersion: 0n,
  status: "pending",
  submittedAt,
  decidedAt: Option.none(),
  decidedBy: Option.none(),
  decisionNote: Option.none(),
  appliedVersion: Option.none(),
});

const machine = (title: string) => ({
  title,
  derivedFrom: "en",
  derivedFromRevision: 0,
  derivation: "machine",
});

describe("an accepted translation proposal", () => {
  it.effect("records each machine locale, reviewed by the acceptor, dated when submitted", () =>
    Effect.gen(function* () {
      const { chain, store, contributions } = fixture();
      yield* chain.create({
        id: Option.some("n-1"),
        state: { slug: "a" },
        locales: { en: { title: "Hello" } },
        actorId: Option.none(),
      });
      const fr = machine("Bonjour");
      const de = {
        title: "Hallo",
        derivedFrom: "en",
        derivedFromRevision: 0,
        derivation: "human",
      };
      yield* chain.update({ id: "n-1", patch: {}, locales: { fr, de }, actorId: Option.none() });
      const onAccept = recordAcceptedTranslation({
        contributions,
        agentOf: (proposal) =>
          Effect.succeed(proposal.authorId === "u-bot" ? Option.some(agent) : Option.none()),
      });
      yield* onAccept({
        proposal: proposalOf(Option.some({ fr, de })),
        version: 1n,
        reviewerId: "u-editor",
      });
      expect(
        Array.map(store.contributions(), ({ version, scope, at }) => ({ version, scope, at })),
      ).toEqual([{ version: 1n, scope: { _tag: "Locale", locale: "fr" }, at: submittedAt }]);
      const [only] = yield* contributions.at("n-1", 1n);
      expect(only?.review).toMatchObject({ state: "reviewed", by: Option.some("u-editor") });
      expect(disclosure(yield* contributions.at("n-1", 1n), { locale: "fr" }).mode).toBe(
        "ai-originated",
      );
    }),
  );

  it.effect("records nothing without an agent or a machine locale", () =>
    Effect.gen(function* () {
      const { store, contributions } = fixture();
      const none = recordAcceptedTranslation({
        contributions,
        agentOf: () => Effect.succeedNone,
      });
      yield* none({
        proposal: proposalOf(Option.some({ fr: machine("Bonjour") })),
        version: 1n,
        reviewerId: "u-editor",
      });
      const some = recordAcceptedTranslation({
        contributions,
        agentOf: () => Effect.succeedSome(agent),
      });
      yield* some({ proposal: proposalOf(Option.none()), version: 1n, reviewerId: "u-editor" });
      yield* some({
        proposal: proposalOf(Option.some({ fr: { title: "Bonjour" } })),
        version: 1n,
        reviewerId: "u-editor",
      });
      expect(store.contributions()).toEqual([]);
    }),
  );
});
