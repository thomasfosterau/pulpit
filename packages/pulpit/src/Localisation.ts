/**
 * **A leaf's locale level, and which locale a request reads**: the columns
 * translated per locale ({@link defineLocaleLevel}), and the preference order
 * an `Accept-Language` header asks for. Machine translation and staleness are
 * `./Translation`'s.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/read-model.md#localisation.
 *
 * @copyright Thomas Foster
 * @module pulpit/localisation
 * @since 0.5.0
 */

import * as Array from "effect/Array";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Result from "effect/Result";
import * as String from "effect/String";
import { LOCALE_COLUMN } from "./Filter.ts";
import { SubtypeDeclarationError } from "./internal/declaration-error.ts";
import { canonicalTag, localeChain } from "./internal/locale-tags.ts";
import { qOf } from "./internal/qvalue.ts";

/**
 * The language tags an `Accept-Language` header asks for (RFC 9110 §12.5.4),
 * most preferred first: each range ordered by its `q` weight (1 when
 * absent), ties in the header's own order. A range weighted 0, the wildcard
 * `*`, an empty range and one with a malformed weight are dropped, so a
 * header that names nothing usable asks for nothing. Tags are kept as
 * given: {@link localePreferences} canonicalises them. Absent, nothing.
 * Never throws.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { acceptLanguage } from "@thomasfosterau/pulpit/Localisation";
 *
 * deepStrictEqual(acceptLanguage("fr-CH, fr;q=0.9, en;q=0.8, *;q=0.5"), ["fr-CH", "fr", "en"]);
 * deepStrictEqual(acceptLanguage("en;q=0.2, de"), ["de", "en"]);
 * deepStrictEqual(acceptLanguage(undefined), []);
 * ```
 *
 * @since 0.2.0
 */
// oxlint-disable-next-line effect/prefer-option-over-null -- a request header is present or not, and every HTTP layer hands it over as `string | undefined`; taking that directly saves each caller an `Option` round trip
export const acceptLanguage = (header: string | undefined): ReadonlyArray<string> =>
  header === undefined
    ? []
    : Array.map(
        Array.sort(
          Array.filterMap(Array.map(header.split(","), String.trim), (range, index) =>
            weightedRange(range, index),
          ),
          languageOrder,
        ),
        (weighted) => weighted.tag,
      );

/** One `Accept-Language` range, parsed: its tag, weight and position. */
interface WeightedRange {
  readonly tag: string;
  readonly q: number;
  readonly index: number;
}

const weightedRange = (range: string, index: number) => {
  const [tag = "", ...parameters] = Array.map(range.split(";"), String.trim);
  const qOfValue = qOf(parameters);
  return tag === "" || tag === "*" || !(qOfValue > 0)
    ? Result.failVoid
    : Result.succeed<WeightedRange>({ tag, q: qOfValue, index });
};

const languageOrder = Order.combine(
  Order.mapInput(Order.flip(Order.Number), (range: WeightedRange) => range.q),
  Order.mapInput(Order.Number, (range: WeightedRange) => range.index),
);

/**
 * The locales a localised read tries, in order: each requested tag, each
 * followed by its CLDR ancestors (`en-AU` → `en-001` → `en`, `es-MX` →
 * `es-419` → `es`), then the leaf's default, each tag once. Tags are
 * canonicalised (`en-au` reads `en-AU`), as the write path stores them, and
 * malformed ones dropped. CLDR never crosses scripts: `zh-TW` falls back to
 * `zh-Hant`, not to `zh`, which is Simplified. What
 * `subtypeResourceHandlers` hands `getLocalised` for a request's
 * `Accept-Language`. Never throws.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { localePreferences } from "@thomasfosterau/pulpit/Localisation";
 *
 * deepStrictEqual(localePreferences(["fr-CH", "de"], "en"), ["fr-CH", "fr", "de", "en"]);
 * deepStrictEqual(localePreferences(["es-MX"], "en"), ["es-MX", "es-419", "es", "en"]);
 * deepStrictEqual(localePreferences([], "en"), ["en"]);
 * ```
 *
 * @since 0.2.0
 */
export const localePreferences = (
  requested: ReadonlyArray<string>,
  defaultLocale: string,
): ReadonlyArray<string> =>
  Array.dedupe([
    ...Array.flatMap(requested, localeChain),
    ...Option.toArray(canonicalTag(defaultLocale)),
  ]);

/**
 * A leaf's locale level (model (b)): the columns translated per
 * locale. Every other column of the leaf is shared by all of a node's
 * locales, so one value serves the whole node; history, draft, visibility and
 * publication are the node's, never a locale's. Declared once, beside the
 * leaf's registry entry (flagged `localised`), so the application's view
 * generator and `defineSubtype` (`locales`) read the same value, as a
 * `SearchProjection` is.
 *
 * @since 0.1.0
 */
export interface LocaleLevel {
  /** The translated columns, each once. */
  readonly columns: ReadonlyArray<string>;
}

/**
 * What `SubtypeOps.getLocalised` returns: the locale it fell back to
 * and the resource in that locale.
 *
 * @since 0.1.0
 */
export interface LocalisedResource<Resource> {
  readonly locale: string;
  readonly resource: Resource;
}

/** The names a view keeps for itself: no translated column may take one. */
const RESERVED_COLUMNS = HashSet.make("id", "version", "action", LOCALE_COLUMN);

/**
 * Declare a {@link LocaleLevel}. Throws {@link SubtypeDeclarationError} at
 * import, as a registry violation is, for no column, a column named twice or
 * one the view keeps for itself (`id`, `version`, `action`,
 * {@link LOCALE_COLUMN}); `defineSubtype` checks the columns against
 * the view.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { defineLocaleLevel } from "@thomasfosterau/pulpit/Localisation";
 *
 * const pages = defineLocaleLevel({ columns: ["title", "body", "slug"] });
 * deepStrictEqual(pages.columns, ["title", "body", "slug"]);
 * ```
 *
 * @since 0.1.0
 */
export const defineLocaleLevel = (declaration: {
  readonly columns: ReadonlyArray<string>;
}): LocaleLevel => {
  if (!Array.isReadonlyArrayNonEmpty(declaration.columns)) {
    throw new SubtypeDeclarationError({ message: "locales declares no column" });
  }
  const repeated = Array.findFirst(declaration.columns, (column, index) =>
    declaration.columns.slice(0, index).includes(column),
  );
  if (Option.isSome(repeated)) {
    throw new SubtypeDeclarationError({ message: `locales names '${repeated.value}' twice` });
  }
  const reserved = Array.findFirst(declaration.columns, (column) =>
    HashSet.has(RESERVED_COLUMNS, column),
  );
  if (Option.isSome(reserved)) {
    throw new SubtypeDeclarationError({
      message: `locales names '${reserved.value}', which the view keeps for itself`,
    });
  }
  return { columns: [...declaration.columns] };
};
