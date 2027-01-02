/**
 * The filters a leaf's `list` reads under, shared by `./Subtype`'s
 * operations and `./Search`'s public form of them, so neither imports the
 * other's code.
 *
 * @module pulpit/internal/read-scope
 */

import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import {
  ownedListFilter,
  readScopeFor,
  referencePrivacyFilter,
  softDeleteFilter,
  type AreaModerators,
  type LeafAccess,
  type ReadableRule,
} from "../Access.ts";
import { always, and, eq, never, type ListFilter } from "../Filter.ts";
import type { AccessPolicy, FollowerSeam, Viewer } from "../Viewer.ts";
import { knownViewer } from "./delegated-access.ts";

/**
 * The leaf's own read rule for a viewer, or `always` for a leaf without one.
 * Deleted rows are the view-deleted rung's alone, whatever was asked.
 */
export const readableFilter = (
  rule: Option.Option<ReadableRule>,
  policy: AccessPolicy,
  viewer: Viewer,
  includeDeleted: boolean,
): ListFilter =>
  Option.match(rule, {
    onNone: () => always,
    onSome: (admits) =>
      admits(viewer, {
        includeDeleted: includeDeleted && Option.exists(knownViewer(viewer), policy.canViewDeleted),
      }),
  });

/** Whether the viewer's rung reads every head: the view-private rung, or a reference leaf's corpus writers. */
export const readsEveryHead = (access: LeafAccess, policy: AccessPolicy, viewer: Viewer): boolean =>
  Option.exists(
    knownViewer(viewer),
    (account) =>
      policy.canViewPrivate(account) ||
      (access.kind === "reference" && policy.canWriteCorpus(account)),
  );

/** The heads a viewer below the head-reading rungs reads: their own, on an owned leaf. */
export const ownHeadsOf = (access: LeafAccess, viewer: Viewer): ListFilter =>
  access.kind === "owned"
    ? Option.match(knownViewer(viewer), {
        onNone: (): ListFilter => never,
        onSome: (account) => eq(access.ownerColumn, account.id),
      })
    : never;

/** What {@link listScope} reads of a leaf. */
interface ScopedLeaf {
  readonly access: LeafAccess;
  readonly columns: HashSet.HashSet<string>;
  readonly policy: AccessPolicy;
  readonly followers: FollowerSeam<unknown, unknown>;
  /** The leaf's `SubtypeDefinition.readable`, when it declares one. */
  readonly readable?: ReadableRule;
  /** The leaf's `SubtypeDefinition.areaModerators`, when it declares any. */
  readonly areaModerators?: Pick<AreaModerators<unknown, unknown>, "filter">;
}

/** The whole filter a leaf's `list` reads under: `./Search`'s `searchScopeFilter`. */
export const listScope = (
  leaf: ScopedLeaf,
  viewer: Viewer,
  request: { readonly includeDeleted: boolean; readonly where: ListFilter },
): ListFilter => {
  const { access, columns, policy, followers } = leaf;
  const privacy =
    access.kind === "owned"
      ? ownedListFilter(
          access,
          columns,
          readScopeFor(viewer, policy, followers),
          leaf.areaModerators?.filter(viewer),
        )
      : referencePrivacyFilter(viewer, policy, columns, Option.some({ access, followers }));
  return and(
    softDeleteFilter(viewer, policy, request.includeDeleted),
    privacy,
    readableFilter(Option.fromUndefinedOr(leaf.readable), policy, viewer, request.includeDeleted),
    request.where,
  );
};
