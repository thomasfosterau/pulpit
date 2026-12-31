/**
 * A typed leaf's locales, between the chain's locale states and effect-domain's
 * `Localisation`: the base locale's text is the type's declared fields, and
 * every other locale is a facet with its own revision and lineage.
 *
 * @internal
 */
import { Errors, FieldRole, Locale, type Type } from "@thomasfosterau/effect-domain";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { ChainState, LocaleStates } from "../VersionChain.ts";
import { LINEAGE_COLUMNS, lineageIn, lineageState, setsLineage } from "./lineage.ts";

/** How often each locale's text has changed, by tag. */
type LocaleRevisions = Readonly<Record<string, number>>;

/** One locale as a write asks for it. */
interface Asked {
  readonly tag: Locale.Tag;
  /** Its translatable columns, encoded. */
  readonly text: ChainState;
  readonly lineage: Option.Option<Locale.Lineage>;
}

/** A codec per translatable field, of a struct holding that field alone, so an absent one stays absent. */
function fieldCodecs(
  type: Type.Any,
): Readonly<Record<string, Schema.Codec<FieldRole.Values, unknown>>>;
function fieldCodecs(type: Type.Any): Readonly<Record<string, Schema.Top>> {
  return Record.map(
    Record.filter(type.fields, (_, field) => Array.contains(Locale.translatable(type), field)),
    (schema, field) => Schema.Struct({ [field]: schema }),
  );
}

/** Whether an original locale: one no other was the source of. */
const isOriginal = ({ lineage }: Asked): boolean => Option.isNone(lineage);

/** A localisation's facets, by any string rather than a known tag. */
const facetsOf = ({ facets }: Locale.Localisation): Readonly<Record<string, Locale.Facet>> =>
  Record.fromEntries(Record.toEntries(facets));

/** How often each of a localisation's locales has changed, the base first. */
const revisionsOf = ({ base, revision, facets }: Locale.Localisation) => ({
  [base]: revision,
  ...Record.map(facets, (facet) => facet.revision),
});

/** What {@link localesOfType} reads and writes the locales of `type` through. */
export const localesOfType = <E>(
  type: Type.Any,
  options: {
    /** Whether an encoded value is a row of columns. */
    readonly isColumns: (value: unknown) => value is ChainState;
    readonly invalid: (message: string) => E;
  },
) => {
  const { isColumns, invalid } = options;
  const translatable = Locale.translatable(type);
  const reserved = Array.findFirst(LINEAGE_COLUMNS, (column) =>
    Array.contains(translatable, column),
  );
  if (Option.isSome(reserved)) {
    throw new Errors.DeclarationError({
      type: type.name,
      message: `${type.name}.${reserved.value} can't be translatable: a locale's lineage is kept in that column`,
    });
  }
  const isTranslatable = (field: string): boolean => Array.contains(translatable, field);
  const codecs = fieldCodecs(type);
  const encoders = Record.map(codecs, (codec) => Schema.encodeSync(codec));
  const decoders = Record.map(codecs, (codec) =>
    Schema.decodeUnknownEffect(codec, { onExcessProperty: "error" }),
  );

  const encodeFacet = (fields: FieldRole.Values): ChainState =>
    Record.reduce(fields, {}, (state: ChainState, value, field) => {
      const encoded = Option.map(Record.get(encoders, field), (encode) =>
        encode({ [field]: value }),
      );
      return { ...state, ...Option.getOrElse(Option.filter(encoded, isColumns), () => ({})) };
    });

  const decodeFacet = ({ tag, text }: Asked) =>
    Effect.reduce(
      Record.toEntries(text),
      (): FieldRole.Values => ({}),
      (fields, [field, value]) =>
        Option.match(Record.get(decoders, field), {
          onNone: () => Effect.succeed(fields),
          onSome: (decode) =>
            Effect.mapBoth(decode({ [field]: value }), {
              onFailure: (error) => invalid(`${tag}: ${error.message}`),
              onSuccess: (decoded) => ({ ...fields, ...decoded }),
            }),
        }),
    );

  /** Each locale's text, the base first, given the instance's own columns, encoded. */
  const texts = (localisation: Locale.Localisation, columns: ChainState): LocaleStates => ({
    [localisation.base]: Record.filter(columns, (_, field) => isTranslatable(field)),
    ...Record.map(localisation.facets, ({ fields }) => encodeFacet(fields)),
  });

  const read = (localisation: Locale.Localisation, columns: ChainState) => ({
    locales: Record.map(texts(localisation, columns), (text, tag) => ({
      ...text,
      ...Option.match(
        Option.flatMap(Record.get(facetsOf(localisation), tag), ({ lineage }) => lineage),
        { onNone: () => ({}), onSome: lineageState },
      ),
    })),
    revisions: revisionsOf(localisation),
  });

  const parse = Effect.fnUntraced(function* (locale: string, columns: ChainState) {
    const tag = Option.filter(Locale.parse(locale), (canonical) => canonical === locale);
    if (Option.isNone(tag)) {
      return yield* Effect.fail(invalid(`'${locale}' is not a canonical language tag`));
    }
    const unknown = Array.findFirst(
      Record.keys(columns),
      (column) => !isTranslatable(column) && !Array.contains<string>(LINEAGE_COLUMNS, column),
    );
    if (Option.isSome(unknown)) {
      return yield* Effect.fail(invalid(`${type.name}.${unknown.value} is not translatable`));
    }
    const lineage = lineageIn(columns);
    if (Option.isNone(lineage) && setsLineage(columns)) {
      return yield* Effect.fail(invalid(`${locale} has an incomplete or malformed lineage`));
    }
    if (Option.exists(lineage, ({ source }) => source === tag.value)) {
      return yield* Effect.fail(invalid(`${locale} can't be derived from itself`));
    }

    return {
      tag: tag.value,
      text: Record.filter(columns, (_, column) => isTranslatable(column)),
      lineage,
    };
  });

  /**
   * The localisation holding `locales` (one at least), and the columns of its
   * base locale. A locale's revision moves on only when its text changes.
   *
   * The base stays the base while it is carried as an original; otherwise the
   * first original takes over, or the first locale when every one is derived,
   * and the base has no lineage. `adopted` is the text the instance held
   * before it had a locale, which becomes the base's.
   *
   * `restored` gives the revisions a past version's lineage counts in: a
   * locale current there is current again, whatever its source counts to now.
   */
  const write = Effect.fnUntraced(function* (input: {
    readonly locales: LocaleStates;
    readonly adopted: ChainState;
    readonly restored: Option.Option<LocaleRevisions>;
    readonly current: Option.Option<{
      readonly localisation: Locale.Localisation;
      readonly columns: ChainState;
    }>;
  }) {
    const { current, restored } = input;
    if (Option.isSome(current) && !Record.isEmptyRecord(input.adopted)) {
      const fields = Array.join(Record.keys(input.adopted), ", ");
      return yield* Effect.fail(invalid(`${fields}: written in a locale once the node has one`));
    }
    const asked = yield* Effect.forEach(
      Record.toEntries(input.locales),
      ([locale, columns]) => parse(locale, columns),
      { concurrency: 1 },
    );
    const kept = Option.filter(current, () => Option.isNone(restored));
    const base = Array.findFirst(
      asked,
      (each) =>
        isOriginal(each) &&
        Option.exists(kept, ({ localisation }) => localisation.base === each.tag),
    ).pipe(
      Option.orElse(() => Array.findFirst(asked, isOriginal)),
      Option.orElse(() => Array.head(asked)),
    );
    if (Option.isNone(base)) return yield* Effect.fail(invalid("no locale is given"));

    const held = Option.match(current, {
      onNone: () => ({ texts: {}, revisions: {}, facets: {} }),
      onSome: ({ localisation, columns }) => ({
        texts: texts(localisation, columns),
        revisions: revisionsOf(localisation),
        facets: facetsOf(localisation),
      }),
    });
    /** Where a locale new to the node starts: past any revision a translation of it was made from. */
    const startOf = (tag: string): number =>
      Array.reduce(Record.values<string, Locale.Facet>(held.facets), 0, (start, { lineage }) =>
        Option.match(lineage, {
          onNone: () => start,
          onSome: ({ source, sourceRevision }) =>
            source === tag ? Math.max(start, sourceRevision + 1) : start,
        }),
      );
    const restoredRevision = (tag: string) =>
      Option.flatMap(restored, (revisions) => Record.get(revisions, tag));
    const baseText = { ...input.adopted, ...base.value.text };
    const revisions: LocaleRevisions = Record.fromEntries(
      Array.map(asked, ({ tag, text }) => {
        const next = tag === base.value.tag ? baseText : text;
        const counted = Option.match(Record.get<string, number>(held.revisions, tag), {
          onNone: () => startOf(tag),
          onSome: (revision) =>
            Equal.equals(Record.get<string, ChainState>(held.texts, tag), Option.some(next))
              ? revision
              : revision + 1,
        });
        return [
          tag,
          Math.max(
            counted,
            Option.getOrElse(restoredRevision(tag), () => 0),
          ),
        ];
      }),
    );
    const revisionOf = (tag: string): number =>
      Option.getOrElse(Record.get(revisions, tag), () => 0);
    /** A restored lineage that was current counts from its source's revision here. */
    const recount = (lineage: Locale.Lineage): Locale.Lineage =>
      Option.exists(
        restoredRevision(lineage.source),
        (revision) => lineage.sourceRevision >= revision,
      )
        ? { ...lineage, sourceRevision: revisionOf(lineage.source) }
        : lineage;

    const facets = yield* Effect.forEach(
      Array.filter(asked, ({ tag }) => tag !== base.value.tag),
      (each) =>
        Effect.map(
          decodeFacet(each),
          (fields) =>
            [
              each.tag,
              {
                fields,
                revision: revisionOf(each.tag),
                lineage: Option.map(each.lineage, recount),
              },
            ] as const,
        ),
      { concurrency: 1 },
    );

    const localisation: Locale.Localisation = {
      base: base.value.tag,
      revision: revisionOf(base.value.tag),
      facets: Record.fromEntries(facets),
    };
    return { columns: baseText, localisation };
  });

  return { isTranslatable, isLocalised: Array.isReadonlyArrayNonEmpty(translatable), read, write };
};
