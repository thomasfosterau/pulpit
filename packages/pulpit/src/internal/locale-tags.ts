/**
 * Locale tags as the kernel stores and compares them: canonical BCP 47, by
 * effect-l10n's `Locale`. Stores match a tag exactly, so one spelling is
 * written and one is asked for.
 *
 * @module pulpit/internal/locale-tags
 */

import * as Locale from "@thomasfosterau/effect-l10n/Locale";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

/** The canonical spelling of a tag (`en-au` → `en-AU`), none for a malformed one. */
export const canonicalTag = (tag: string): Option.Option<string> =>
  Result.getSuccess(Locale.fromString(tag));

/**
 * A tag and its CLDR ancestors, nearest first (`en-AU`, `en-001`, `en`);
 * nothing for a malformed tag. The ancestors are the base tag's: an
 * extension (`en-u-ca-buddhist`) says how to format, not which text to read,
 * and `Locale.parentOf` throws on one that its truncation leaves malformed.
 */
export const localeChain = (tag: string): ReadonlyArray<string> =>
  Option.match(canonicalTag(tag), {
    onNone: () => [],
    onSome: (canonical) =>
      Array.dedupe([
        canonical,
        ...Option.match(Result.getSuccess(Locale.fromString(new Intl.Locale(canonical).baseName)), {
          onNone: () => [],
          onSome: (base) => Locale.fallbackChain(base),
        }),
      ]),
  });

/** Why a tag can't be written, or none for a canonical one. */
export const tagViolation = (tag: string): Option.Option<string> => {
  if (tag === "") return Option.some("a locale tag is empty");
  return Option.match(canonicalTag(tag), {
    onNone: () => Option.some(`'${tag}' is not a BCP 47 language tag`),
    onSome: (canonical) =>
      canonical === tag
        ? Option.none()
        : Option.some(`locale '${tag}' is not canonical: write '${canonical}'`),
  });
};
