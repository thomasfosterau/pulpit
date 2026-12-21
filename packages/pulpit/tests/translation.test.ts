/**
 * Translation lineage, staleness and the sweep, over the
 * in-memory `VersionChain`.
 *
 * - Lineage reads fail closed: a malformed column set is an original locale.
 * - `pending` lists missing targets and stale derived locales, and nothing
 *   once the sweep has translated them; a shared-column edit, a dropped
 *   source or a tombstoned node lists nothing; an unreadable source version
 *   reads as stale.
 * - The sweep lands one write per node in `direct` mode, marked `machine`
 *   and attributed to the bot, and one proposal per node in `proposal` mode,
 *   skipping locales a pending bot proposal covers.
 * - A concurrent edit, a refused landing and a column that isn't plain text
 *   are conflict entries, never a failed page; the translator's own failure
 *   stops the page.
 * - Staleness follows the recorded source hash, and the source version only
 *   for a row with no hash.
 * - A document column goes through its own translator; the models that
 *   answered are named per locale.
 * - Paging is keyset on the candidates, with the limit clamped.
 * - A person's edit of a derived locale is stamped `human` and still goes
 *   stale when the source moves on.
 *
 * @module tests/translation
 */

import { layer } from "@effect/vitest";
import * as Translator from "@thomasfosterau/effect-l10n/Translator";
import { describe, expect, test } from "vite-plus/test";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { makeInMemoryVersionChain } from "../src/testing.ts";
import {
  defaultLineageColumns,
  defineTranslation,
  humanLineageHook,
  lineageOf,
  lineagePatch,
  sourceHashOf,
  stampHumanLineage,
  type ColumnTranslator,
  type TranslationCandidates,
  type TranslationLanding,
} from "../src/Translation.ts";
import {
  defineVersionChain,
  StaleVersion,
  type ChainState,
  type UpdateInput,
} from "../src/VersionChain.ts";

const BOT = Option.some("u-bot");
const columns = ["title", "body"] as const;
const declaration = {
  type: "pages",
  columns,
  sourceLocale: "en",
  targets: ["en", "fr", "de"],
} as const;

const agent = { provider: "example", model: "translate-1" };

/** A translator that prefixes each text with its target locale. */
const prefixing = Layer.succeed(Translator.Translator, {
  translate: ({ targetLocale, text }) => Effect.succeed({ text: `${targetLocale}:${text}`, agent }),
});

const helloHash = sourceHashOf(columns, { title: "Hello" });

/** Candidate nodes in ascending id order, keyset-paged. */
const candidatesOf = (ids: () => ReadonlyArray<string>): TranslationCandidates<never, never> => ({
  nodes: ({ after, limit }) =>
    Effect.succeed(
      Arr.take(
        Arr.filter(
          Arr.sort(ids(), (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)),
          (id) => Option.match(after, { onNone: () => true, onSome: (cursor) => id > cursor }),
        ),
        limit,
      ),
    ),
});

const fixture = () => {
  const port = makeInMemoryVersionChain("pages");
  const ops = defineVersionChain("pages", port, {
    beforeAppendLocales: (event) => Effect.succeed(stampHumanLineage(declaration, event)),
  });
  const ids: Array<string> = [];
  const create = (id: string, locales: Record<string, ChainState>) =>
    Effect.tap(
      ops.create({ id: Option.some(id), state: { slug: id }, locales, actorId: Option.none() }),
      () => Effect.sync(() => ids.push(id)),
    );
  const translation = (
    landing: TranslationLanding<never, never>,
    documents: Record<string, ColumnTranslator<never, Translator.Translator>> = {},
  ) =>
    defineTranslation({
      ...declaration,
      chain: port,
      candidates: candidatesOf(() => ids),
      landing,
      documents,
    });
  const direct = (update: (input: UpdateInput) => Effect.Effect<unknown, unknown> = ops.update) =>
    translation({ kind: "direct", update, actorId: BOT });
  const head = (id: string) =>
    Effect.flatMap(port.head(id), (entry) =>
      port.getVersion(
        id,
        Option.match(entry, { onNone: () => -1n, onSome: ({ version }) => version }),
      ),
    );
  return { port, ops, ids, create, translation, direct, head };
};

const titledAt = (millis: number) => ({ title: DateTime.toDate(DateTime.makeUnsafe(millis)) });

/** Translates a document's text, returning everything it was given. */
const documentTranslator: ColumnTranslator<never, Translator.Translator> = ({
  id,
  from,
  to,
  value,
  translate,
}) =>
  Effect.map(Effect.orDie(translate("World", { context: "Hello" })), (text) => ({
    type: "doc",
    text,
    id,
    from,
    to,
    source: Schema.is(Schema.Json)(value) ? value : null,
  }));

const first = { after: Option.none<string>(), limit: 100 };

describe("lineageOf (fails closed)", () => {
  const lineage = {
    derivedFrom: "en",
    derivedFromVersion: "4",
    derivedFromHash: "0a1b2c3d",
    derivation: "machine",
  };
  const read = {
    source: "en",
    sourceVersion: 4n,
    sourceHash: Option.some("0a1b2c3d"),
    method: "machine",
  };
  test("reads a complete lineage, the version from a decimal string or a bigint", () => {
    expect(lineageOf(defaultLineageColumns, lineage)).toEqual(Option.some(read));
    expect(lineageOf(defaultLineageColumns, { ...lineage, derivedFromVersion: 4n })).toEqual(
      Option.some(read),
    );
  });

  test.each([{ hash: undefined }, { hash: null }, { hash: "XYZ" }, { hash: 7 }])(
    "reads a source hash of $hash as none, and the rest of the lineage",
    ({ hash }) => {
      const { derivedFromHash: _, ...unhashed } = lineage;
      const state = hash === undefined ? unhashed : { ...unhashed, derivedFromHash: hash };
      expect(lineageOf(defaultLineageColumns, state)).toEqual(
        Option.some({ ...read, sourceHash: Option.none() }),
      );
    },
  );

  test.each([
    { label: "no columns", state: {} },
    { label: "a non-string source", state: { ...lineage, derivedFrom: 3 } },
    { label: "an unknown method", state: { ...lineage, derivation: "robot" } },
    { label: "a non-decimal version", state: { ...lineage, derivedFromVersion: "4.5" } },
    { label: "a negative version", state: { ...lineage, derivedFromVersion: "-1" } },
    { label: "a numeric version", state: { ...lineage, derivedFromVersion: 4 } },
  ])("reads $label as an original locale", ({ state }) => {
    expect(lineageOf(defaultLineageColumns, state)).toEqual(Option.none());
  });

  test("lineagePatch writes the version as a decimal string, valid JSON", () => {
    const patch = lineagePatch(defaultLineageColumns, {
      source: "en",
      sourceVersion: 12n,
      sourceHash: Option.none(),
      method: "machine",
    });
    expect(patch).toEqual({
      derivedFrom: "en",
      derivedFromVersion: "12",
      derivedFromHash: null,
      derivation: "machine",
    });
    expect(Schema.is(Schema.Json)(patch)).toBe(true);
  });
});

describe("sourceHashOf", () => {
  // Stored in rows: a change to these is a change to every recorded hash.
  test("hashes the canonical JSON of the listed columns, whatever their order", () => {
    const state = { body: { type: "doc", n: 2 }, title: "Hello", at: 5n };
    const hash = sourceHashOf(["title", "body", "at"], state);
    expect(hash).toBe("fd22232d");
    expect(sourceHashOf(["at", "body", "title"], { ...state, slug: "x" })).toBe(hash);
    expect(helloHash).toBe("3e9f611b");
  });

  test("tells a changed, emptied or moved text apart, and a null from nothing never", () => {
    const hashes = [
      sourceHashOf(columns, { title: "Hello" }),
      sourceHashOf(columns, { title: "hello" }),
      sourceHashOf(columns, { title: "" }),
      sourceHashOf(columns, { body: "Hello" }),
      sourceHashOf(columns, {}),
    ];
    expect(Arr.dedupe(hashes)).toHaveLength(hashes.length);
    expect(sourceHashOf(columns, { title: null })).toBe(sourceHashOf(columns, {}));
  });

  test("hashes a date by its instant", () => {
    expect(sourceHashOf(columns, titledAt(0))).toBe(sourceHashOf(columns, titledAt(0)));
    expect(sourceHashOf(columns, titledAt(0))).not.toBe(sourceHashOf(columns, titledAt(1)));
  });
});

describe("the declaration", () => {
  test.each([
    { sourceLocale: "en-au", targets: ["fr"] },
    { sourceLocale: "en", targets: ["fr", "zh-hant"] },
    { sourceLocale: "en", targets: [""] },
    { sourceLocale: "not a tag", targets: [] },
  ])("refuses $sourceLocale → $targets, which no write would accept", (locales) => {
    const { port, ops } = fixture();
    expect(() =>
      defineTranslation({
        ...declaration,
        ...locales,
        chain: port,
        candidates: candidatesOf(() => []),
        landing: { kind: "direct", update: ops.update, actorId: BOT },
      }),
    ).toThrow(/defineTranslation\("pages"\)/);
  });
});

layer(prefixing)("translation", (it) => {
  describe("pending and the direct sweep", () => {
    it.effect(
      "lists the missing targets, lands them in one machine write, and then lists nothing",
      () =>
        Effect.gen(function* () {
          const { create, direct, head, port } = fixture();
          yield* create("n-1", { en: { title: "Hello", body: "World" } });
          const translation = direct();

          const pending = yield* translation.pending(first);
          expect(
            Arr.map(pending.pairs, ({ locale, reason, source }) => ({ locale, reason, source })),
          ).toEqual([
            { locale: "fr", reason: "missing", source: "en" },
            { locale: "de", reason: "missing", source: "en" },
          ]);

          const summary = yield* translation.sweep(first);
          expect(Arr.map(summary.landed, ({ locale }) => locale)).toEqual(["fr", "de"]);
          expect(summary.conflicts).toEqual([]);
          const after = yield* head("n-1");
          expect(after.version).toBe(1n);
          expect(after.locales?.["fr"]).toEqual({
            title: "fr:Hello",
            body: "fr:World",
            derivedFrom: "en",
            derivedFromVersion: "0",
            derivedFromHash: sourceHashOf(columns, { title: "Hello", body: "World" }),
            derivation: "machine",
          });
          expect(Arr.map(port.rows(), (row) => row.actorId)).toEqual([Option.none(), BOT]);
          expect((yield* translation.pending(first)).pairs).toEqual([]);
        }),
    );

    it.effect(
      "goes stale when the source's translatable columns change, and clears on re-translation",
      () =>
        Effect.gen(function* () {
          const { create, direct, ops, head } = fixture();
          yield* create("n-1", { en: { title: "Hello", body: "World" } });
          const translation = direct();
          yield* translation.sweep(first);

          yield* ops.update({
            id: "n-1",
            patch: {},
            locales: { en: { title: "Hi" } },
            actorId: Option.none(),
          });
          const pending = yield* translation.pending(first);
          expect(Arr.map(pending.pairs, ({ locale, reason }) => ({ locale, reason }))).toEqual([
            { locale: "fr", reason: "stale" },
            { locale: "de", reason: "stale" },
          ]);

          yield* translation.sweep(first);
          const after = yield* head("n-1");
          expect(after.locales?.["de"]?.["title"]).toBe("de:Hi");
          expect(after.locales?.["de"]?.["derivedFromVersion"]).toBe("2");
          expect((yield* translation.pending(first)).pairs).toEqual([]);
        }),
    );

    it.effect("isn't stale after an edit outside the source's translatable columns", () =>
      Effect.gen(function* () {
        const { create, direct, ops } = fixture();
        yield* create("n-1", { en: { title: "Hello" } });
        const translation = direct();
        yield* translation.sweep(first);
        yield* ops.update({ id: "n-1", patch: { slug: "renamed" }, actorId: Option.none() });
        expect((yield* translation.pending(first)).pairs).toEqual([]);
      }),
    );

    it.effect("follows the hash where there is one, not the version recorded beside it", () =>
      Effect.gen(function* () {
        const { create, direct } = fixture();
        const derived = { derivedFrom: "en", derivedFromVersion: "99", derivation: "human" };
        yield* create("n-1", {
          en: { title: "Hello" },
          fr: { title: "Bonjour", ...derived, derivedFromHash: helloHash },
          de: { title: "Hallo", ...derived, derivedFromHash: "00000000" },
        });
        const pending = yield* direct().pending(first);
        expect(Arr.map(pending.pairs, ({ locale }) => locale)).toEqual(["de"]);
      }),
    );

    it.effect("is current again once the source text returns to what was translated", () =>
      Effect.gen(function* () {
        const { create, direct, ops } = fixture();
        yield* create("n-1", { en: { title: "Hello" } });
        const translation = direct();
        yield* translation.sweep(first);
        const retitle = (title: string) =>
          ops.update({ id: "n-1", patch: {}, locales: { en: { title } }, actorId: Option.none() });
        yield* retitle("Hi");
        expect((yield* translation.pending(first)).pairs).toHaveLength(2);
        yield* retitle("Hello");
        expect((yield* translation.pending(first)).pairs).toEqual([]);
      }),
    );

    it.effect("compares a row with no hash against its source version", () =>
      Effect.gen(function* () {
        const { create, direct, ops } = fixture();
        yield* create("n-1", {
          en: { title: "Hello" },
          fr: {
            title: "Bonjour",
            derivedFrom: "en",
            derivedFromVersion: "0",
            derivation: "machine",
          },
          de: { title: "Hallo" },
        });
        const translation = direct();
        expect((yield* translation.pending(first)).pairs).toEqual([]);
        yield* ops.update({
          id: "n-1",
          patch: {},
          locales: { en: { title: "Hi" } },
          actorId: Option.none(),
        });
        const pending = yield* translation.pending(first);
        expect(Arr.map(pending.pairs, ({ locale }) => locale)).toEqual(["fr"]);
      }),
    );

    it.effect("reads an unreadable source version as stale", () =>
      Effect.gen(function* () {
        const { create, direct } = fixture();
        yield* create("n-1", {
          en: { title: "Hello" },
          fr: {
            title: "Bonjour",
            derivedFrom: "en",
            derivedFromVersion: "99",
            derivation: "machine",
          },
          de: { title: "Hallo" },
        });
        const pending = yield* direct().pending(first);
        expect(Arr.map(pending.pairs, ({ locale, reason }) => ({ locale, reason }))).toEqual([
          { locale: "fr", reason: "stale" },
        ]);
      }),
    );

    it.effect("lists nothing for a tombstoned node, an original locale or a dropped source", () =>
      Effect.gen(function* () {
        const { create, direct, ops } = fixture();
        yield* create("gone", { en: { title: "Hello" } });
        yield* ops.delete("gone", Option.none());
        yield* create("originals", {
          en: { title: "Hello" },
          fr: { title: "Salut" },
          de: { title: "Hallo" },
        });
        yield* create("orphan", {
          fr: {
            title: "Bonjour",
            derivedFrom: "en",
            derivedFromVersion: "0",
            derivation: "machine",
          },
        });
        expect((yield* direct().pending(first)).pairs).toEqual([]);
      }),
    );
  });

  describe("conflicts", () => {
    it.effect("a concurrent edit is a CONFLICT entry, and nothing is written", () =>
      Effect.gen(function* () {
        const { create, direct, port } = fixture();
        yield* create("n-1", { en: { title: "Hello" } });
        const racing = direct(() =>
          Effect.fail(new StaleVersion({ type: "pages", id: "n-1", expected: 0n, current: 1n })),
        );
        const summary = yield* racing.sweep(first);
        expect(summary.landed).toEqual([]);
        expect(summary.conflicts).toEqual([
          { id: "n-1", locales: ["fr", "de"], reason: "CONFLICT" },
        ]);
        expect(port.rows()).toHaveLength(1);
      }),
    );

    it.effect.each([
      {
        label: "a tagged refusal is its tag",
        error: { _tag: "WriteRejected" },
        reason: "WriteRejected",
      },
      { label: "an untagged one is REJECTED", error: "boom", reason: "REJECTED" },
    ])("$label", ({ error, reason }) =>
      Effect.gen(function* () {
        const { create, direct } = fixture();
        yield* create("n-1", { en: { title: "Hello" } });
        const summary = yield* direct(() => Effect.fail(error)).sweep(first);
        expect(summary.conflicts).toEqual([{ id: "n-1", locales: ["fr", "de"], reason }]);
      }),
    );

    it.effect.each([
      { label: "a document's hash", body: "a".repeat(64) },
      { label: "inline JSON", body: { type: "doc" } },
      { label: "a number", body: 3 },
    ])("$label with no column translator is UNTRANSLATABLE_COLUMN, and is never sent", ({ body }) =>
      Effect.gen(function* () {
        const { create, direct, port } = fixture();
        yield* create("n-1", { en: { title: "Hello", body } });
        const summary = yield* direct()
          .sweep(first)
          .pipe(
            Effect.provideService(Translator.Translator, {
              translate: () => Effect.die("nothing of the node may be sent"),
            }),
          );
        expect(summary.conflicts).toEqual([
          { id: "n-1", locales: ["fr", "de"], reason: "UNTRANSLATABLE_COLUMN" },
        ]);
        expect(port.rows()).toHaveLength(1);
      }),
    );

    it.effect("the translator's own failure stops the page, writing nothing", () =>
      Effect.gen(function* () {
        const { create, direct, port } = fixture();
        yield* create("n-1", { en: { title: "Hello" } });
        const failure = yield* direct()
          .sweep(first)
          .pipe(
            Effect.provideService(Translator.Translator, {
              translate: () => Effect.fail(new Translator.TranslatorError({ details: "down" })),
            }),
            Effect.flip,
          );
        expect(failure._tag).toBe("TranslatorError");
        expect(port.rows()).toHaveLength(1);
      }),
    );
  });

  describe("what is sent to the translator", () => {
    it.effect("each text column as plain text; a null or blank one is copied", () =>
      Effect.gen(function* () {
        const { create, direct, head } = fixture();
        yield* create("nulls", { en: { title: "Hello", body: null }, de: { title: "Hallo" } });
        yield* create("blanks", { en: { title: "Hello", body: " " }, de: { title: "Hallo" } });
        const requests: Array<Translator.Request> = [];
        yield* direct()
          .sweep(first)
          .pipe(
            Effect.provideService(Translator.Translator, {
              translate: (request) =>
                Effect.sync(() => {
                  requests.push(request);
                  return { text: "Bonjour", agent };
                }),
            }),
          );
        const request = {
          sourceLocale: "en",
          targetLocale: "fr",
          text: "Hello",
          format: "text",
          description: 'The "title" column of an item of type "pages"',
        };
        expect(requests).toEqual([request, request]);
        expect((yield* head("nulls")).locales?.["fr"]).toMatchObject({
          title: "Bonjour",
          body: null,
        });
        expect((yield* head("blanks")).locales?.["fr"]).toMatchObject({ body: " " });
      }),
    );

    it.effect("a document column through its own translator, whose models are recorded too", () =>
      Effect.gen(function* () {
        const { create, ops, translation, head } = fixture();
        yield* create("n-1", {
          en: { title: "Hello", body: { type: "doc", text: "World" } },
          de: { title: "Hallo" },
        });
        const recorded: Array<unknown> = [];
        yield* translation(
          {
            kind: "direct",
            update: ops.update,
            actorId: BOT,
            contributions: {
              record: (input) => Effect.sync(() => recorded.push(input.agent)),
              agentOf: ({ provider, model }) => ({ ref: `models/${model}`, provider, model }),
            },
          },
          { body: documentTranslator },
        )
          .sweep(first)
          .pipe(
            Effect.provideService(Translator.Translator, {
              translate: ({ text, context }) =>
                Effect.succeed({
                  text: text.toUpperCase(),
                  agent: { provider: "example", model: context === undefined ? "small" : "large" },
                }),
            }),
          );
        expect((yield* head("n-1")).locales?.["fr"]).toMatchObject({
          title: "HELLO",
          body: {
            type: "doc",
            text: "WORLD",
            id: "n-1",
            from: "en",
            to: "fr",
            source: { type: "doc", text: "World" },
          },
        });
        expect(recorded).toEqual([
          { ref: "models/small", provider: "example", model: "small" },
          { ref: "models/large", provider: "example", model: "large" },
        ]);
      }),
    );

    it.effect("records no contribution for a locale no model wrote any of", () =>
      Effect.gen(function* () {
        const { create, ops, translation } = fixture();
        yield* create("n-1", { en: { title: "" }, de: { title: "Hallo" } });
        const recorded: Array<unknown> = [];
        const summary = yield* translation({
          kind: "direct",
          update: ops.update,
          actorId: BOT,
          contributions: {
            record: (input) => Effect.sync(() => recorded.push(input)),
            agentOf: ({ provider, model }) => ({ ref: model, provider, model }),
          },
        }).sweep(first);
        expect(Arr.map(summary.landed, ({ locale }) => locale)).toEqual(["fr"]);
        expect(recorded).toEqual([]);
      }),
    );
  });

  describe("the proposal sweep", () => {
    it.effect(
      "submits one proposal per node and skips a locale a pending bot proposal covers",
      () =>
        Effect.gen(function* () {
          const { create, translation, port } = fixture();
          yield* create("n-1", { en: { title: "Hello" } });
          const submitted: Array<unknown> = [];
          const summary = yield* translation({
            kind: "proposal",
            submit: (input) => Effect.sync(() => submitted.push(input)),
            hasPending: (_, locale) => Effect.succeed(locale === "fr"),
          }).sweep(first);
          expect(Arr.map(summary.landed, ({ locale }) => locale)).toEqual(["de"]);
          expect(Arr.map(summary.skipped, ({ locale }) => locale)).toEqual(["fr"]);
          expect(submitted).toEqual([
            {
              targetId: "n-1",
              patch: {},
              locales: {
                de: {
                  title: "de:Hello",
                  derivedFrom: "en",
                  derivedFromVersion: "0",
                  derivedFromHash: helloHash,
                  derivation: "machine",
                },
              },
              rationale: Option.some("machine translation"),
              agents: { de: [agent] },
            },
          ]);
          expect(port.rows()).toHaveLength(1);
        }),
    );

    it.effect(
      "proposes every pending locale without a hasPending check, and skips a node with none due",
      () =>
        Effect.gen(function* () {
          const { create, translation } = fixture();
          yield* create("n-1", { en: { title: "Hello" } });
          const proposals = translation({ kind: "proposal", submit: () => Effect.void });
          const summary = yield* proposals.sweep(first);
          expect(Arr.map(summary.landed, ({ locale }) => locale)).toEqual(["fr", "de"]);
          const skipping = translation({
            kind: "proposal",
            submit: () => Effect.void,
            hasPending: () => Effect.succeed(true),
          });
          const all = yield* skipping.sweep(first);
          expect(all.landed).toEqual([]);
          expect(Arr.map(all.skipped, ({ locale }) => locale)).toEqual(["fr", "de"]);
        }),
    );
  });

  describe("paging", () => {
    it.effect("pages the candidates by id, with the cursor after the last node read", () =>
      Effect.gen(function* () {
        const { create, direct } = fixture();
        yield* create("a", { en: { title: "A" } });
        yield* create("b", { en: { title: "B" } });
        yield* create("c", { en: { title: "C" } });
        const translation = direct();
        const one = yield* translation.pending({ after: Option.none(), limit: 2 });
        expect(Arr.dedupe(Arr.map(one.pairs, ({ id }) => id))).toEqual(["a", "b"]);
        expect(one.next).toEqual(Option.some("b"));
        const two = yield* translation.pending({ after: one.next, limit: 2 });
        expect(Arr.dedupe(Arr.map(two.pairs, ({ id }) => id))).toEqual(["c"]);
        expect(two.next).toEqual(Option.none());
      }),
    );

    it.effect.each([0, -3, Number.NaN])("clamps a limit of %s to one node", (limit) =>
      Effect.gen(function* () {
        const { create, direct } = fixture();
        yield* create("a", { en: { title: "A" } });
        yield* create("b", { en: { title: "B" } });
        const page = yield* direct().pending({ after: Option.none(), limit });
        expect(Arr.dedupe(Arr.map(page.pairs, ({ id }) => id))).toEqual(["a"]);
        expect(page.next).toEqual(Option.some("a"));
      }),
    );
  });

  describe("human edits (humanLineageHook)", () => {
    it.effect("stamps a person's edit of a machine translation human, which still goes stale", () =>
      Effect.gen(function* () {
        const { create, direct, ops, head } = fixture();
        yield* create("n-1", { en: { title: "Hello" } });
        const translation = direct();
        yield* translation.sweep(first);
        yield* ops.update({
          id: "n-1",
          patch: {},
          locales: { fr: { title: "Salut" } },
          actorId: Option.none(),
        });
        const after = yield* head("n-1");
        expect(after.locales?.["fr"]).toEqual({
          title: "Salut",
          derivedFrom: "en",
          derivedFromVersion: "0",
          derivedFromHash: helloHash,
          derivation: "human",
        });
        yield* ops.update({
          id: "n-1",
          patch: {},
          locales: { en: { title: "Hi" } },
          actorId: Option.none(),
        });
        const pending = yield* translation.pending(first);
        expect(Arr.map(pending.pairs, ({ locale }) => locale)).toEqual(["fr", "de"]);
      }),
    );

    const prior = Option.some({
      version: 1n,
      action: "update" as const,
      timestamp: DateTime.toDate(DateTime.makeUnsafe(0)),
      state: {},
      changeNote: Option.none(),
      minor: false,
      locales: {
        fr: { title: "Bonjour", derivedFrom: "en", derivedFromVersion: "0", derivation: "machine" },
        en: { title: "Hello" },
      },
    });

    test.each([
      {
        label: "an edit setting lineage is left as given",
        patch: { fr: { title: "X", derivation: "machine" } },
        same: true,
      },
      {
        label: "a non-translatable edit is left as given",
        patch: { fr: { note: "x" } },
        same: true,
      },
      {
        label: "an original locale's edit is left as given",
        patch: { en: { title: "Hi" } },
        same: true,
      },
      { label: "a dropped locale passes through", patch: { fr: null }, same: true },
      { label: "a carried locale passes through", patch: { fr: undefined }, same: true },
      {
        label: "a machine locale's edit is stamped",
        patch: { fr: { title: "Salut" } },
        same: false,
      },
    ])("$label", ({ patch, same }) => {
      const stamped = stampHumanLineage(declaration, { prior, locales: patch });
      expect(stamped).toEqual(same ? patch : { fr: { title: "Salut", derivation: "human" } });
    });

    test("leaves an already-human locale and a create's patch unchanged", () => {
      const human = Option.map(prior, (snapshot) => ({
        ...snapshot,
        locales: { fr: { ...snapshot.locales.fr, derivation: "human" } },
      }));
      expect(
        stampHumanLineage(declaration, { prior: human, locales: { fr: { title: "Y" } } }),
      ).toEqual({
        fr: { title: "Y" },
      });
      expect(stampHumanLineage(declaration, { prior: Option.none() })).toEqual({});
    });

    it.effect("is a subtype before hook that passes the shared patch through", () =>
      Effect.gen(function* () {
        const hook = humanLineageHook(declaration);
        const event = {
          action: "update" as const,
          id: "n-1",
          prior,
          patch: { slug: "s" },
          locales: { fr: { title: "Salut" } },
          actorId: Option.none(),
          type: "pages",
          viewer: Option.none(),
        };
        expect(hook.name).toBe("translation-lineage");
        expect(yield* hook.run(event)).toEqual({ slug: "s" });
        const locales = hook.locales ?? (() => Effect.succeed({}));
        expect(yield* locales(event)).toEqual({
          fr: { title: "Salut", derivation: "human" },
        });
      }),
    );
  });
});
