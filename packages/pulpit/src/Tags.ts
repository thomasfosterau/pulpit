/**
 * **Tags** — free-form labels shared by nodes of any kind, kept beside the
 * version chain like an edge, with one page per tag.
 *
 * ## The model
 *
 * - **A tag is an id, a key and a name.** The key is the normalised name
 *   ({@link tagKey}): two spellings with one key are one tag, and a tag's page
 *   is addressed by it. A tagging joins a node to a tag's **id**, so a rename
 *   or a merge never rewrites a node (`TAG-002`).
 * - **An old key keeps resolving.** A renamed or merged tag leaves its key as
 *   an alias of the surviving tag, so links and later uses of the old name
 *   reach it.
 * - **A tagging is not versioned.** Tagging a node appends no version and runs
 *   no write hook; a restore leaves the tags alone, and a purge removes them.
 * - **A tag is as visible as its nodes** (`TAG-001`). A tag used only on nodes
 *   the viewer can't read is missing to them, and a count covers only the
 *   nodes they can. The corpus-write rung curates the vocabulary, so it reads
 *   every tag, unused ones included.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/structure.md#tags.
 *
 * @copyright Thomas Foster
 * @module pulpit/tags
 * @since 0.6.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import type { AreaModerators, LeafAccess, ReadableRule } from "./Access.ts";
import type * as HashSet from "effect/HashSet";
import { always, MAX_SET_VALUES, pageWindow, type ListFilter, type Page } from "./Filter.ts";
import { knownViewerOf } from "./internal/delegated-access.ts";
import { byCodePoint } from "./internal/list-order.ts";
import { signedIn as signedInAs, writing } from "./internal/plain-rows.ts";
import { searchHeadFor, searchScopeFilter } from "./Search.ts";
import type { SubtypeOps } from "./Subtype.ts";
import type { NodeNotFound } from "./VersionChain.ts";
import {
  Forbidden,
  type AccessPolicy,
  type FollowerSeam,
  type Unauthorized,
  type Viewer,
  type ViewerAccount,
} from "./Viewer.ts";

// ── Vocabulary ────────────────────────────────────────────────────────

/**
 * A tag: its stable id, the key its page is addressed by and the name shown.
 *
 * @since 0.6.0
 */
export interface Tag {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

/**
 * A tag and the number of nodes carrying it that the viewer can read.
 *
 * @since 0.6.0
 */
export interface CountedTag {
  readonly tag: Tag;
  readonly count: number;
}

/**
 * The most tags one node carries.
 *
 * @since 0.6.0
 */
export const MAX_TAGS_PER_NODE = 100;

/**
 * The longest tag name, in UTF-16 code units, after its spaces collapse.
 *
 * @since 0.6.0
 */
export const MAX_TAG_NAME_LENGTH = 100;

/** Runs of white space and control characters, which a name collapses to one space. */
const GAPS = /[\s\p{Cc}]+/gu;

/** A name as it is stored: composed, trimmed, its gaps one space, a leading `#` dropped. */
const tidyName = (name: string): string =>
  String.trim(String.trim(name.normalize("NFC").replace(GAPS, " ")).replace(/^#+/u, ""));

/**
 * The key two spellings of a tag share: the tidied name under Unicode
 * compatibility composition, in lower case, spaces as `-`. Punctuation stays,
 * so `C`, `C++` and `C#` are three tags; percent-encode a key in a URL. A name
 * of nothing but spaces and leading `#`s has the key `""`, which no tag has.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { tagKey } from "@thomasfosterau/pulpit/Tags";
 *
 * strictEqual(tagKey("  #Native   Plants "), "native-plants");
 * strictEqual(tagKey("C#"), "c#");
 * ```
 *
 * @since 0.6.0
 */
export const tagKey = (name: string): string =>
  tidyName(tidyName(name).normalize("NFKC").toLowerCase().normalize("NFKC")).replaceAll(" ", "-");

// ── Errors ────────────────────────────────────────────────────────────

/**
 * Tag names a write refuses: one is blank or longer than
 * {@link MAX_TAG_NAME_LENGTH}, or a node was given more than
 * {@link MAX_TAGS_PER_NODE}.
 *
 * @since 0.6.0
 */
export class InvalidTags extends Schema.TaggedError<
  InvalidTags,
  { readonly brand: unique symbol }
>()("InvalidTags", { reason: Schema.Literals(["blank", "too-long", "too-many"]) }) {}

/**
 * No tag the viewer may see has this key or id. A tag used only on nodes
 * hidden from them answers the same (`TAG-001`).
 *
 * @since 0.6.0
 */
export class TagNotFound extends Schema.TaggedError<
  TagNotFound,
  { readonly brand: unique symbol }
>()("TagNotFound", { tag: Schema.String }) {}

/**
 * A rename to a name whose key another tag holds, or held before it was
 * renamed or merged. Merge the two instead.
 *
 * @since 0.6.0
 */
export class TagTaken extends Schema.TaggedError<TagTaken, { readonly brand: unique symbol }>()(
  "TagTaken",
  { key: Schema.String },
) {}

// ── The store seam ────────────────────────────────────────────────────

/**
 * The application's tag, alias and tagging tables (docs/seams.md →
 * `TagStore`). It persists and applies no policy; the writes run in the
 * caller's transaction.
 *
 * @since 0.6.0
 */
export interface TagStore<E, R> {
  /** The tag with this key, or the one the key is an alias of. */
  readonly byKey: (key: string) => Effect.Effect<Option.Option<Tag>, E, R>;
  readonly byId: (id: string) => Effect.Effect<Option.Option<Tag>, E, R>;
  /**
   * The tag of each name, in order: the one its key names or is an alias of,
   * its stored name unchanged, else a new one. Keys are distinct.
   */
  readonly ensure: (
    names: ReadonlyArray<Pick<Tag, "key" | "name">>,
  ) => Effect.Effect<ReadonlyArray<Tag>, E, R>;
  /** Make the node's tags exactly these. An id that names no tag is skipped. */
  readonly replace: (nodeId: string, tagIds: ReadonlyArray<string>) => Effect.Effect<void, E, R>;
  /** Every tagging of these nodes, in one read, by key within a node. */
  readonly ofNodes: (
    nodeIds: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<{ readonly nodeId: string; readonly tag: Tag }>, E, R>;
  /** One page of every tag whose key starts with `prefix`, used or not, by key. */
  readonly list: (request: {
    readonly prefix: string;
    readonly limit: number;
    readonly offset: number;
  }) => Effect.Effect<ReadonlyArray<Tag>, E, R>;
  /**
   * Rename a tag. A new key leaves the old one as an alias. `taken` when the
   * new key is another tag's, or an alias of one, and nothing is written.
   */
  readonly rename: (tag: Tag) => Effect.Effect<"renamed" | "missing" | "taken", E, R>;
  /**
   * Move every tagging of `from` to `into`, once per node, then drop `from`
   * and leave its key and its aliases as aliases of `into`. False when either
   * is missing, and nothing is written.
   */
  readonly merge: (from: string, into: string) => Effect.Effect<boolean, E, R>;
  /** Drop a tag, its aliases and its taggings; whether there was one. */
  readonly delete: (id: string) => Effect.Effect<boolean, E, R>;
  /**
   * The filter `list` narrows a leaf by to the nodes carrying a tag: a
   * relation over the taggings, which the leaf's store must be given.
   */
  readonly tagged: (tagId: string) => ListFilter;
}

/**
 * What a {@link TagBranch} counts: tags on the rows under `scope`, narrowed to
 * one tag or to keys starting with a prefix.
 *
 * @since 0.6.0
 */
export interface TagBranchRequest {
  /** The leaf's read scope for the viewer (`searchScopeFilter`). */
  readonly scope: ListFilter;
  /** On a publish-gated leaf, the heads the viewer reads (`searchHeadFor`). */
  readonly headFor: ListFilter;
  readonly tagId: Option.Option<string>;
  readonly prefix: string;
}

/**
 * One leaf's tag counts (docs/seams.md → `TagBranch`): in one statement, each
 * tag on at least one row under the request's scope, with the number of nodes.
 * The scope is applied before the count, never to its result (`TAG-001`).
 *
 * @since 0.6.0
 */
export interface TagBranch<E, R> {
  readonly count: (request: TagBranchRequest) => Effect.Effect<ReadonlyArray<CountedTag>, E, R>;
}

// ── The definition ────────────────────────────────────────────────────

/**
 * One kind of node that takes tags.
 *
 * @since 0.6.0
 */
export interface TaggedLeaf<E, R> {
  /** The leaf's operations: its read gate and its write gate. */
  readonly ops: Pick<SubtypeOps<unknown, E, R>, "authorize" | "getMany">;
  /** The leaf's read rules, as its `SubtypeDefinition` declares them. */
  readonly leaf: {
    readonly access: LeafAccess;
    readonly columns: HashSet.HashSet<string>;
    readonly policy: AccessPolicy;
    readonly followers: FollowerSeam<unknown, unknown>;
    readonly readable?: ReadableRule;
    readonly areaModerators?: Pick<AreaModerators<unknown, unknown>, "filter">;
  };
  /** A filter every counted row must pass, beside the read scope. */
  readonly where?: ListFilter;
  readonly branch: TagBranch<E, R>;
}

/**
 * What {@link defineTags} needs: every kind that shares the vocabulary, by the
 * name the operations address it by.
 *
 * @since 0.6.0
 */
export interface TagsDefinition<Kind extends string, E, R> {
  readonly leaves: { readonly [K in Kind]: TaggedLeaf<E, R> };
  readonly tags: TagStore<E, R>;
  readonly viewer: Effect.Effect<Viewer, never, R>;
  readonly policy: AccessPolicy;
}

/**
 * The tag operations {@link defineTags} answers.
 *
 * @since 0.6.0
 */
export interface TagOps<Kind extends string, E, R> {
  /**
   * Make a node's tags exactly `names`, creating the ones that don't exist,
   * behind the leaf's write gate; answers them by key. Names with one key are
   * one tag, and an existing tag keeps its stored name.
   */
  readonly set: (
    kind: Kind,
    nodeId: string,
    names: ReadonlyArray<string>,
  ) => Effect.Effect<
    ReadonlyArray<Tag>,
    InvalidTags | Unauthorized | Forbidden | NodeNotFound | E,
    R
  >;
  /**
   * The tags of every node of `nodeIds` the viewer can read, by key: a
   * readable node has an entry, empty when untagged, and a hidden or missing
   * one has none. More than `MAX_SET_VALUES` distinct ids reads nothing and
   * answers an empty map (`SEC-INPUT-003`).
   */
  readonly ofNodes: (
    kind: Kind,
    nodeIds: ReadonlyArray<string>,
  ) => Effect.Effect<HashMap.HashMap<string, ReadonlyArray<Tag>>, E, R>;
  /**
   * The tag of a page, by key or by a name that has it, with its count. A
   * renamed or merged tag's old key answers the surviving tag, whose `key`
   * then differs from the one asked for: redirect to it.
   */
  readonly get: (key: string) => Effect.Effect<CountedTag, TagNotFound | E, R>;
  /**
   * One page of the tags on nodes the viewer can read, by key or most used
   * first, the limit clamped to `[1, MAX_PAGE_LIMIT]`. Every page counts the
   * whole visible vocabulary, one statement per leaf.
   */
  readonly list: (request: {
    readonly limit: number;
    readonly offset: number;
    readonly orderBy?: "key" | "count";
  }) => Effect.Effect<Page<CountedTag>, E, R>;
  /**
   * The tags whose key starts with what a signed-in editor has typed, by key.
   * The corpus-write rung is offered every tag, anyone else those they see.
   */
  readonly suggest: (request: {
    readonly prefix: string;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<Tag>, Unauthorized | E, R>;
  /** Rename a tag, on the corpus-write rung. Its old key keeps resolving. */
  readonly rename: (
    id: string,
    name: string,
  ) => Effect.Effect<Tag, InvalidTags | TagNotFound | TagTaken | Unauthorized | Forbidden | E, R>;
  /**
   * Merge the tag `from` into `into`, on the corpus-write rung, and answer
   * `into`: every node of either carries it, once, and `from`'s key resolves
   * to it. Merging a tag into itself changes nothing.
   */
  readonly merge: (request: {
    readonly from: string;
    readonly into: string;
  }) => Effect.Effect<Tag, TagNotFound | Unauthorized | Forbidden | E, R>;
  /** Delete a tag and take it off every node, on the corpus-write rung. */
  readonly delete: (
    id: string,
  ) => Effect.Effect<void, TagNotFound | Unauthorized | Forbidden | E, R>;
  /**
   * The filter that narrows a leaf's `list` to the nodes carrying a tag: pass
   * it as the request's `where`, on each kind the page shows.
   */
  readonly tagged: (tagId: string) => ListFilter;
}

const byKey = Order.mapInput(byCodePoint, ({ tag }: CountedTag) => tag.key);
const mostUsed = Order.combine(
  Order.mapInput(Order.flip(Order.Number), ({ count }: CountedTag) => count),
  byKey,
);

/** One name as a stored tag's, or why it is refused. */
const named = (name: string): Effect.Effect<Pick<Tag, "key" | "name">, InvalidTags> => {
  const tidy = tidyName(name);
  const key = tagKey(tidy);
  if (String.isEmpty(key)) return Effect.fail(new InvalidTags({ reason: "blank" }));
  return tidy.length > MAX_TAG_NAME_LENGTH
    ? Effect.fail(new InvalidTags({ reason: "too-long" }))
    : Effect.succeed({ key, name: tidy });
};

/**
 * Bind the tag operations of every kind that shares one vocabulary. Each is
 * traced as `tags.<operation>`, and the writes run in the caller's
 * transaction.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as HashMap from "effect/HashMap";
 * import * as HashSet from "effect/HashSet";
 * import * as Option from "effect/Option";
 * import { defineTags } from "@thomasfosterau/pulpit/Tags";
 * import {
 *   makeInMemoryFollowers,
 *   makeInMemoryTagBranch,
 *   makeInMemoryTagStore,
 * } from "@thomasfosterau/pulpit/testing";
 *
 * const editor = { id: "u-1", role: "editor" };
 * const policy = {
 *   canViewPrivate: () => true,
 *   canViewDeleted: () => false,
 *   canModerate: () => true,
 *   canWriteCorpus: () => true,
 * };
 * const store = makeInMemoryTagStore();
 * const tags = defineTags({
 *   leaves: {
 *     posts: {
 *       // In an application, the leaf's `defineSubtype` operations.
 *       ops: {
 *         authorize: () => Effect.succeed(editor),
 *         getMany: (ids) => Effect.succeed(HashMap.fromIterable(ids.map((id) => [id, id] as const))),
 *       },
 *       leaf: {
 *         access: { kind: "reference" },
 *         columns: HashSet.empty(),
 *         policy,
 *         followers: makeInMemoryFollowers([]),
 *       },
 *       branch: makeInMemoryTagBranch({
 *         tags: store,
 *         rows: () => [{ id: "post-1", action: "create" }],
 *         now: new Date(0),
 *       }),
 *     },
 *   },
 *   tags: store,
 *   viewer: Effect.succeedSome(editor),
 *   policy,
 * });
 * const page = Effect.runSync(
 *   Effect.andThen(tags.set("posts", "post-1", ["Native Plants"]), tags.get("native-plants")),
 * );
 * deepStrictEqual([page.tag.name, page.count], ["Native Plants", 1]);
 * ```
 *
 * @since 0.6.0
 */
export const defineTags = <Kind extends string, E, R>(
  definition: TagsDefinition<Kind, E, R>,
): TagOps<Kind, E, R> => {
  const { leaves, tags, policy } = definition;
  const viewer = knownViewerOf(definition.viewer);
  const signedIn = signedInAs(viewer);
  const bound: ReadonlyArray<TaggedLeaf<E, R>> = Record.values(leaves);

  const curator = Effect.filterOrFail(
    writing(viewer),
    policy.canWriteCorpus,
    () => new Forbidden({ message: "The viewer's role may not curate tags." }),
  );
  const curates = (account: Option.Option<ViewerAccount>) =>
    Option.exists(account, policy.canWriteCorpus);

  /** The tags on rows the viewer can read, each leaf's counts summed. */
  const visible = Effect.fnUntraced(function* (
    account: Viewer,
    narrowed: Pick<TagBranchRequest, "tagId" | "prefix">,
  ) {
    const counted = yield* Effect.forEach(
      bound,
      ({ leaf, where = always, branch }) =>
        branch.count({
          scope: searchScopeFilter(leaf, account, { includeDeleted: false, where }),
          headFor: searchHeadFor(leaf, account),
          ...narrowed,
        }),
      { concurrency: "unbounded" },
    );

    return HashMap.toValues(
      Array.reduce(Array.flatten(counted), HashMap.empty<string, CountedTag>(), (sums, next) =>
        HashMap.modifyAt(sums, next.tag.id, (held) =>
          Option.some({
            tag: next.tag,
            count:
              next.count +
              Option.getOrElse(
                Option.map(held, (sum) => sum.count),
                () => 0,
              ),
          }),
        ),
      ),
    );
  });

  const known = (id: string) =>
    Effect.flatMap(
      tags.byId(id),
      Option.match({
        onNone: () => Effect.fail(new TagNotFound({ tag: id })),
        onSome: (tag) => Effect.succeed(tag),
      }),
    );

  const set = Effect.fn("tags.set")(function* (
    kind: Kind,
    nodeId: string,
    names: ReadonlyArray<string>,
  ) {
    yield* leaves[kind].ops.authorize(nodeId);
    if (names.length > MAX_TAGS_PER_NODE) return yield* new InvalidTags({ reason: "too-many" });
    const wanted = Array.dedupeWith(
      yield* Effect.forEach(names, named, { concurrency: 1 }),
      (left, right) => left.key === right.key,
    );
    const held = Array.dedupeWith(
      Array.isReadonlyArrayNonEmpty(wanted) ? yield* tags.ensure(wanted) : [],
      (left, right) => left.id === right.id,
    );
    yield* tags.replace(
      nodeId,
      Array.map(held, (tag) => tag.id),
    );

    return Array.sort(
      held,
      Order.mapInput(byCodePoint, (tag: Tag) => tag.key),
    );
  });

  const ofNodes = Effect.fn("tags.ofNodes")(function* (kind: Kind, nodeIds: ReadonlyArray<string>) {
    const wanted = Array.dedupe(nodeIds);
    if (!Array.isReadonlyArrayNonEmpty(wanted) || wanted.length > MAX_SET_VALUES) {
      return HashMap.empty<string, ReadonlyArray<Tag>>();
    }
    const readable = yield* leaves[kind].ops.getMany(wanted);
    const shown = Array.filter(wanted, (id) => HashMap.has(readable, id));
    if (!Array.isReadonlyArrayNonEmpty(shown)) return HashMap.empty<string, ReadonlyArray<Tag>>();
    const byNode = Array.groupBy(yield* tags.ofNodes(shown), (tagging) => tagging.nodeId);

    return HashMap.fromIterable(
      Array.map(shown, (id) => {
        const taggings = Option.getOrElse(Record.get(byNode, id), () => []);
        return [id, Array.map(taggings, ({ tag }) => tag)] as const;
      }),
    );
  });

  const get = Effect.fn("tags.get")(function* (asked: string) {
    const missing = new TagNotFound({ tag: asked });
    const found = yield* tags.byKey(tagKey(asked));
    if (Option.isNone(found)) return yield* missing;
    const tag = found.value;
    const account = yield* viewer;
    const counted = Array.head(yield* visible(account, { tagId: Option.some(tag.id), prefix: "" }));

    if (Option.isSome(counted)) return counted.value;
    return curates(account) ? { tag, count: 0 } : yield* missing;
  });

  const list = Effect.fn("tags.list")(function* (request: {
    readonly limit: number;
    readonly offset: number;
    readonly orderBy?: "key" | "count";
  }) {
    const { limit, offset } = pageWindow(request);
    const all = yield* visible(yield* viewer, { tagId: Option.none(), prefix: "" });

    const sorted = Array.sort(all, request.orderBy === "count" ? mostUsed : byKey);
    return { rows: sorted.slice(offset, offset + limit), total: sorted.length };
  });

  const suggest = Effect.fn("tags.suggest")(function* (request: {
    readonly prefix: string;
    readonly limit: number;
  }) {
    const account = yield* signedIn;
    const { limit } = pageWindow({ limit: request.limit, offset: 0 });
    const prefix = tagKey(request.prefix);
    if (policy.canWriteCorpus(account)) return yield* tags.list({ prefix, limit, offset: 0 });
    const seen = yield* visible(Option.some(account), { tagId: Option.none(), prefix });

    return Array.map(Array.take(Array.sort(seen, byKey), limit), ({ tag }) => tag);
  });

  const rename = Effect.fn("tags.rename")(function* (id: string, name: string) {
    yield* curator;
    const tag: Tag = { id, ...(yield* named(name)) };
    const outcome = yield* tags.rename(tag);
    if (outcome === "missing") return yield* new TagNotFound({ tag: id });
    if (outcome === "taken") return yield* new TagTaken({ key: tag.key });

    return tag;
  });

  const merge = Effect.fn("tags.merge")(function* (request: {
    readonly from: string;
    readonly into: string;
  }) {
    yield* curator;
    const into = yield* known(request.into);

    if (request.from === request.into) return into;
    return (yield* tags.merge(request.from, request.into))
      ? into
      : yield* new TagNotFound({ tag: request.from });
  });

  const remove = Effect.fn("tags.delete")(function* (id: string) {
    yield* curator;
    const existed = yield* tags.delete(id);

    return existed ? undefined : yield* new TagNotFound({ tag: id });
  });

  return {
    set,
    ofNodes,
    get,
    list,
    suggest,
    rename,
    merge,
    delete: remove,
    tagged: tags.tagged,
  };
};
