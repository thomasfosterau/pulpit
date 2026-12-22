/**
 * A typed leaf's locales, between the chain's locale states and effect-domain's
 * `Localisation`: the base locale's text is the type's declared fields, and
 * every other locale is a facet with its own revision and lineage.
 *
 * @internal
 */
import { Errors, FieldRole, Locale, type Type } from "@thomasfosterau/effect-domain";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Eq from "effect/Equal";
import * as Option from "effect/Option";
import * as R from "effect/Record";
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
  return R.map(
    R.filter(type.fields, (_, field) => Arr.contains(Locale.translatable(type), field)),
    (schema, field) => Schema.Struct({ [field]: schema }),
  );
}

/** Whether an original locale: one no other was the source of. */
const isOriginal = ({ lineage }: Asked): boolean => Option.isNone(lineage);

/** A localisation's facets, by any string rather than a known tag. */
const facetsOf = ({ facets }: Locale.Localisation): Readonly<Record<string, Locale.Facet>> =>
  R.fromEntries(R.toEntries(facets));

/** How often each of a localisation's locales has changed, the base first. */
const revisionsOf = ({ base, revision, facets }: Locale.Localisation) => ({
  [base]: revision,
  ...R.map(facets, (facet) => facet.revision),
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
  const reserved = Arr.findFirst(LINEAGE_COLUMNS, (column) => Arr.contains(translatable, column));
  if (Option.isSome(reserved)) {
    throw new Errors.DeclarationError({
      type: type.name,
      message: `${type.name}.${reserved.value} can't be translatable: a locale's lineage is kept in that column`,
    });
  }
  const isTranslatable = (field: string): boolean => Arr.contains(translatable, field);
  const codecs = fieldCodecs(type);
  const encoders = R.map(codecs, (codec) => Schema.encodeSync(codec));
  const decoders = R.map(codecs, (codec) =>
    Schema.decodeUnknownEffect(codec, { onExcessProperty: "error" }),
  );

  const encodeFacet = (fields: FieldRole.Values): ChainState =>
    R.reduce(fields, {}, (state: ChainState, value, field) => {
      const encoded = Option.map(R.get(encoders, field), (encode) => encode({ [field]: value }));
      return { ...state, ...Option.getOrElse(Option.filter(encoded, isColumns), () => ({})) };
    });

  const decodeFacet = ({ tag, text }: Asked) =>
    Effect.reduce(
      R.toEntries(text),
      (): FieldRole.Values => ({}),
      (fields, [field, value]) =>
        Option.match(R.get(decoders, field), {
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
    [localisation.base]: R.filter(columns, (_, field) => isTranslatable(field)),
    ...R.map(localisation.facets, ({ fields }) => encodeFacet(fields)),
  });

  const read = (localisation: Locale.Localisation, columns: ChainState) => ({
    locales: R.map(texts(localisation, columns), (text, tag) => ({
      ...text,
      ...Option.match(
        Option.flatMap(R.get(facetsOf(localisation), tag), ({ lineage }) => lineage),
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
    const unknown = Arr.findFirst(
      R.keys(columns),
      (column) => !isTranslatable(column) && !Arr.contains<string>(LINEAGE_COLUMNS, column),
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
      text: R.filter(columns, (_, column) => isTranslatable(column)),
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
    if (Option.isSome(current) && !R.isEmptyRecord(input.adopted)) {
      const fields = Arr.join(R.keys(input.adopted), ", ");
      return yield* Effect.fail(invalid(`${fields}: written in a locale once the node has one`));
    }
    const asked = yield* Effect.forEach(
      R.toEntries(input.locales),
      ([locale, columns]) => parse(locale, columns),
      { concurrency: 1 },
    );
    const kept = Option.filter(current, () => Option.isNone(restored));
    const base = Arr.findFirst(
      asked,
      (each) =>
        isOriginal(each) &&
        Option.exists(kept, ({ localisation }) => localisation.base === each.tag),
    ).pipe(
      Option.orElse(() => Arr.findFirst(asked, isOriginal)),
      Option.orElse(() => Arr.head(asked)),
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
      Arr.reduce(R.values<string, Locale.Facet>(held.facets), 0, (start, { lineage }) =>
        Option.match(lineage, {
          onNone: () => start,
          onSome: ({ source, sourceRevision }) =>
            source === tag ? Math.max(start, sourceRevision + 1) : start,
        }),
      );
    const restoredRevision = (tag: string) =>
      Option.flatMap(restored, (revisions) => R.get(revisions, tag));
    const baseText = { ...input.adopted, ...base.value.text };
    const revisions: LocaleRevisions = R.fromEntries(
      Arr.map(asked, ({ tag, text }) => {
        const next = tag === base.value.tag ? baseText : text;
        const counted = Option.match(R.get<string, number>(held.revisions, tag), {
          onNone: () => startOf(tag),
          onSome: (revision) =>
            Eq.equals(R.get<string, ChainState>(held.texts, tag), Option.some(next))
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
    const revisionOf = (tag: string): number => Option.getOrElse(R.get(revisions, tag), () => 0);
    /** A restored lineage that was current counts from its source's revision here. */
    const recount = (lineage: Locale.Lineage): Locale.Lineage =>
      Option.exists(
        restoredRevision(lineage.source),
        (revision) => lineage.sourceRevision >= revision,
      )
        ? { ...lineage, sourceRevision: revisionOf(lineage.source) }
        : lineage;

    const facets = yield* Effect.forEach(
      Arr.filter(asked, ({ tag }) => tag !== base.value.tag),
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
      facets: R.fromEntries(facets),
    };
    return { columns: baseText, localisation };
  });

  return { isTranslatable, isLocalised: Arr.isReadonlyArrayNonEmpty(translatable), read, write };
};
