/**
 * A locale level's rules, checked by `./Subtype` when a leaf is declared
 * and on every write.
 *
 * @module pulpit/internal/locale-level
 */

import * as Arr from "effect/Array";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as R from "effect/Record";
import type { LeafAccess } from "../Access.ts";
import { LOCALE_COLUMN } from "../Filter.ts";
import type { LocaleLevel } from "../Localisation.ts";
import type { ChainPatch, LocalePatch } from "../VersionChain.ts";
import { SubtypeDeclarationError } from "./declaration-error.ts";
import { tagViolation } from "./locale-tags.ts";

/**
 * The columns a leaf's read gate reads: none of them may be
 * translated, so every locale row carries the node's one owner, visibility,
 * draft and moderation state.
 */
export const accessColumns = (access: LeafAccess): ReadonlyArray<string> =>
  access.kind === "owned"
    ? [
        access.ownerColumn,
        access.visibilityColumn,
        ...Option.toArray(access.draftColumn),
        ...Option.toArray(access.moderationColumn),
      ]
    : ["visibility", ...(access.followersOfColumn === undefined ? [] : [access.followersOfColumn])];

/** The columns a live view stamps on a publish-gated leaf's rows. */
export const PUBLICATION_COLUMNS: ReadonlyArray<string> = ["draft", "publishedAt"];

export const checkLocaleLevel = (
  level: LocaleLevel,
  columns: HashSet.HashSet<string>,
  gated: ReadonlyArray<string>,
) => {
  const gate = Arr.findFirst(level.columns, (column) => gated.includes(column));
  if (Option.isSome(gate)) {
    throw new SubtypeDeclarationError({
      message: `locales names '${gate.value}', which the read gate reads: it must be shared`,
    });
  }
  const undeclared = Arr.findFirst(
    [...level.columns, LOCALE_COLUMN],
    (column) => !HashSet.has(columns, column),
  );
  if (Option.isSome(undeclared)) {
    throw new SubtypeDeclarationError({
      message: `locales names '${undeclared.value}', which is not a column of the view`,
    });
  }
};

/** The keys of a patch that set or clear a value (an `undefined` key carries forward). */
export const writtenKeys = <A>(patch: R.ReadonlyRecord<string, A>): ReadonlyArray<string> =>
  Arr.filter(R.keys(patch), (key) => patch[key] !== undefined);

/**
 * Why a write breaks the locale level, or none: `translated` is the leaf's
 * declared columns (none for a leaf with no locale level).
 */
export const localeViolation = (
  translated: Option.Option<ReadonlyArray<string>>,
  state: ChainPatch,
  locales: LocalePatch,
): Option.Option<string> => {
  const tags = writtenKeys(locales);
  if (Option.isNone(translated)) {
    return Arr.isReadonlyArrayNonEmpty(tags)
      ? Option.some("the leaf declares no locale level")
      : Option.none();
  }
  const isTranslated = (column: string) => translated.value.includes(column);
  const shared = Arr.findFirst(writtenKeys(state), isTranslated);
  if (Option.isSome(shared)) {
    return Option.some(`'${shared.value}' is translated: write it per locale`);
  }
  // Dropping a locale names a tag already stored, whatever its spelling.
  const misspelt = Arr.findFirst(tags, (tag) =>
    locales[tag] === null ? Option.none() : tagViolation(tag),
  );
  if (Option.isSome(misspelt)) return misspelt;
  return Arr.findFirst(tags, (tag) =>
    Option.fromNullishOr(locales[tag]).pipe(
      Option.flatMap((change) =>
        Arr.findFirst(writtenKeys(change), (column) => !isTranslated(column)),
      ),
      Option.map(
        (column) =>
          `locale '${tag}' names '${column}', a shared column: write it once, for every locale`,
      ),
    ),
  );
};
