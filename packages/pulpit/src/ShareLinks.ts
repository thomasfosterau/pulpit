/**
 * **Share links** — a node, or a collection and its members, shown to anyone
 * who holds the link, with no account.
 *
 * ## The model
 *
 * - **A link is a stored row**, so it can be listed, given an expiry date and
 *   turned off. Its secret is a random token the store never sees: the row
 *   holds the token's SHA-256 hash, so the token is answered once, by
 *   `create`.
 * - **A link reads as its sharer reads now** (`SHARE-001`). Every read through
 *   it runs the leaf's own read gate as the account that made it, with the
 *   role that account has today. A shared album therefore shows the album as
 *   it is: a member added later appears, a removed one goes, and one the
 *   sharer can't read is left out. A sharer who can no longer read the node,
 *   or whose account is gone, takes the link with them.
 * - **A deleted node is never shown**, not even one whose sharer holds the
 *   view-deleted rung.
 * - **A link that doesn't open answers one way** (`SHARE-002`): unknown,
 *   turned off, expired and hidden are all {@link ShareLinkNotFound}.
 *
 * What a link never reveals: who shared it, its id, that a collection has
 * members left out, and, unless it was made to, a node's metadata or its
 * original file.
 *
 * Nothing read through a link may enter a shared cache: send
 * {@link SHARE_LINK_HEADERS} with every response, images included.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/participation.md#sharelinks.
 *
 * @copyright Thomas Foster
 * @module pulpit/share-links
 * @since 0.6.0
 */

import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { sha256Hex, type ContentHash } from "./Blobs.ts";
import type { CollectionMember, CollectionStore } from "./Collections.ts";
import { pageWindow, type Page } from "./Filter.ts";
import { membersPage, orderOf } from "./internal/collection-read.ts";
import { knownViewerOf } from "./internal/delegated-access.ts";
import { mintNodeId, mintToken } from "./internal/node-id.ts";
import { dateAt, signedIn as signedInAs, writing } from "./internal/plain-rows.ts";
import type { LeafRow, LeafStore, SubtypeOps } from "./Subtype.ts";
import { NodeNotFound } from "./VersionChain.ts";
import { Forbidden, Unauthorized, type Viewer, type ViewerAccount } from "./Viewer.ts";

// ── Vocabulary ────────────────────────────────────────────────────────

/**
 * How much of a node a link shows, each including the one before: its
 * `content`, its `metadata` too, or its `originals` as well. An original file
 * carries its own metadata, so there is no way to offer one and hide the
 * other.
 *
 * @since 0.6.0
 */
export const ShareScope = Schema.Literals(["content", "metadata", "originals"]);
/**
 * The {@link ShareScope} literal union.
 *
 * @since 0.6.0
 */
export type ShareScope = typeof ShareScope.Type;

/**
 * A link as its sharer sees it in a list. The token is not here: it can't be
 * read back.
 *
 * @since 0.6.0
 */
export interface ShareLink {
  readonly id: string;
  /** The kind and id of the node it opens. */
  readonly targetType: string;
  readonly targetId: string;
  /** The account it reads as. */
  readonly sharerId: string;
  readonly shows: ShareScope;
  readonly createdAt: Date;
  /** When it stops opening; none for a link that never does by itself. */
  readonly expiresAt: Option.Option<Date>;
}

/**
 * What every response served through a link must carry (`SHARE-003`): no
 * cache keeps it, search engines don't index it, and the address, which holds
 * the token, is not sent on to the sites it links to.
 *
 * @since 0.6.0
 */
export const SHARE_LINK_HEADERS = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex",
} as const;

// ── Errors ────────────────────────────────────────────────────────────

/**
 * The link doesn't open, or there is no such link for this viewer to change.
 * It never says which (`SHARE-002`), and it doesn't carry the token, so
 * logging it is safe. The wire's 404.
 *
 * @since 0.6.0
 */
export class ShareLinkNotFound extends Schema.TaggedError<
  ShareLinkNotFound,
  { readonly brand: unique symbol }
>()("ShareLinkNotFound", {}) {}

/**
 * An expiry date that has already passed, or is no date. The wire's 422.
 *
 * @since 0.6.0
 */
export class InvalidShareExpiry extends Schema.TaggedError<
  InvalidShareExpiry,
  { readonly brand: unique symbol }
>()("InvalidShareExpiry", {}) {}

// ── The store seam ────────────────────────────────────────────────────

/**
 * The application's link table (docs/seams.md → `ShareLinkStore`). It
 * persists and applies no policy: an expired link is still answered. The
 * writes run in the caller's transaction.
 *
 * @since 0.6.0
 */
export interface ShareLinkStore<E, R> {
  /** Store a link under the hash of its token. */
  readonly insert: (link: ShareLink, tokenHash: ContentHash) => Effect.Effect<void, E, R>;
  readonly byToken: (tokenHash: ContentHash) => Effect.Effect<Option.Option<ShareLink>, E, R>;
  readonly byId: (id: string) => Effect.Effect<Option.Option<ShareLink>, E, R>;
  /** One page of an account's links, or of every link to a node, newest first, then by id. */
  readonly list: (request: {
    readonly by:
      | { readonly sharerId: string }
      | { readonly targetType: string; readonly targetId: string };
    readonly limit: number;
    readonly offset: number;
  }) => Effect.Effect<Page<ShareLink>, E, R>;
  /** Replace a link's expiry. A missing id changes nothing. */
  readonly setExpiry: (id: string, expiresAt: Option.Option<Date>) => Effect.Effect<void, E, R>;
  /** Delete a link; whether there was one. */
  readonly delete: (id: string) => Effect.Effect<boolean, E, R>;
  /** Delete at most `limit` of the links the account made, and count them (`./Erasure`). */
  readonly eraseAccount: (accountId: string, limit: number) => Effect.Effect<number, E, R>;
}

// ── The definition ────────────────────────────────────────────────────

/**
 * One kind of node a link can show.
 *
 * @since 0.6.0
 */
export interface SharedLeaf<Resource, Kind extends string, E, R> {
  /** The leaf's operations: its read gate, and the write gate that sharing needs. */
  readonly ops: Pick<SubtypeOps<Resource, E, R>, "authorize" | "getMany">;
  /** The leaf's store, read only to leave deleted nodes out. */
  readonly rows: Pick<LeafStore<LeafRow, E, R>, "getMany">;
  /**
   * The resource without its metadata, for a link that shows only `content`:
   * a photo's camera, place and time, say. A kind with none returns it as is.
   */
  readonly hideMetadata: (resource: Resource) => Resource;
  /** For a collection (an album, a list): its order, and the kinds its members are. */
  readonly collection?: {
    readonly store: Pick<CollectionStore<E, R>, "entries">;
    readonly members: ReadonlyArray<Kind>;
  };
}

/**
 * What {@link defineShareLinks} needs: `Kinds` maps each kind a link can show
 * to its resource.
 *
 * @since 0.6.0
 */
export interface ShareLinksDefinition<Kinds extends Record<string, unknown>, E, R> {
  /** Every kind a link opens, or shows as a collection's member, by leaf type. */
  readonly leaves: {
    readonly [K in keyof Kinds]: SharedLeaf<Kinds[K], NoInfer<keyof Kinds & string>, E, R>;
  };
  readonly links: ShareLinkStore<E, R>;
  readonly viewer: Effect.Effect<Viewer, never, R>;
  /**
   * The account with this id and the role it has now, or none when it is
   * deleted or suspended, which closes its links.
   */
  readonly account: (id: string) => Effect.Effect<Option.Option<ViewerAccount>, E, R>;
  /**
   * Run an effect with `account` as the viewer the leaves read, usually
   * `Effect.provideService(effect, CurrentViewer, Option.some(account))`.
   */
  readonly actAs: <A, E2>(
    account: ViewerAccount,
    effect: Effect.Effect<A, E2, R>,
  ) => Effect.Effect<A, E2, R>;
}

/**
 * A node read through a link: its kind and its resource.
 *
 * @since 0.6.0
 */
export interface SharedNode<Kind extends string, Resource> {
  readonly type: Kind;
  readonly resource: Resource;
}

/**
 * The share link operations {@link defineShareLinks} answers.
 *
 * @since 0.6.0
 */
export interface ShareLinkOps<Kinds extends Record<string, unknown>, E, R> {
  /**
   * Make a link to a node the viewer can read and may write, and answer it
   * with its token. This is the only time the token can be read. Fails
   * `NodeNotFound` for a hidden, deleted or missing node.
   */
  readonly create: (
    kind: keyof Kinds & string,
    nodeId: string,
    options: { readonly shows: ShareScope; readonly expiresAt: Option.Option<Date> },
  ) => Effect.Effect<
    { readonly token: string; readonly link: ShareLink },
    InvalidShareExpiry | Unauthorized | Forbidden | NodeNotFound | E,
    R
  >;
  /**
   * One page of the viewer's own links, or with `target` of every link to
   * that node, whoever made it, behind the node's write gate. Newest first,
   * expired ones included.
   */
  readonly list: (request: {
    readonly target?: { readonly type: keyof Kinds & string; readonly id: string };
    readonly limit: number;
    readonly offset: number;
  }) => Effect.Effect<Page<ShareLink>, Unauthorized | Forbidden | NodeNotFound | E, R>;
  /**
   * Change when one of the viewer's own links expires, or with none let it
   * run on. It shares the node anew, so it needs the node's write gate.
   */
  readonly setExpiry: (
    id: string,
    expiresAt: Option.Option<Date>,
  ) => Effect.Effect<
    ShareLink,
    ShareLinkNotFound | InvalidShareExpiry | Unauthorized | Forbidden | NodeNotFound | E,
    R
  >;
  /**
   * Turn a link off for good: its sharer may, and so may anyone who passes
   * the node's write gate. To anyone else it is {@link ShareLinkNotFound}.
   */
  readonly revoke: (
    id: string,
  ) => Effect.Effect<void, ShareLinkNotFound | Unauthorized | Forbidden | E, R>;
  /** The node a token opens, what the link shows of it, and until when. */
  readonly open: (
    token: string,
  ) => Effect.Effect<
    SharedNode<keyof Kinds & string, Kinds[keyof Kinds]> & Pick<ShareLink, "shows" | "expiresAt">,
    ShareLinkNotFound | E,
    R
  >;
  /**
   * One page of the members of the collection a token opens, in order, with
   * the total of those shown. A node that is no collection has none. Each
   * member's `data` is shown whatever the link `shows`.
   */
  readonly members: (
    token: string,
    request: { readonly limit: number; readonly offset: number },
  ) => Effect.Effect<
    Page<CollectionMember<SharedNode<keyof Kinds & string, Kinds[keyof Kinds]>>>,
    ShareLinkNotFound | E,
    R
  >;
  /**
   * `./Collections`' `dataOf`, read through a link: what the collection
   * `parentId` records about a member. A link that doesn't open or opens
   * another node, and a member it doesn't show, are each `NodeNotFound`. It is
   * the `editsOf` of an album in `./Media`'s `defineRenditions`, so a shared
   * album's images are served as the album shows them.
   */
  readonly dataOf: (
    token: string,
    parentId: string,
    memberId: string,
  ) => Effect.Effect<Option.Option<Schema.JsonObject>, NodeNotFound | E, R>;
  /**
   * One leaf's batch read, narrowed to what the link shows: its node and that
   * node's members. Give it to `./Media`'s `defineRenditions` in place of the
   * leaf's own, so an image is served only if the link reaches it. With
   * `originals`, it reads nothing unless the link shows originals. A link that
   * doesn't open reads nothing.
   */
  readonly through: <K extends keyof Kinds & string>(
    token: string,
    kind: K,
    options?: { readonly originals?: boolean },
  ) => {
    readonly type: K;
    readonly getMany: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<HashMap.HashMap<string, Kinds[K]>, E, R>;
  };
}

const hashToken = (token: string): Effect.Effect<ContentHash> =>
  sha256Hex(new TextEncoder().encode(token));

const isUnopened = Schema.is(ShareLinkNotFound);
/** A write gate's refusals, as opposed to a store's failure. */
const isRefusal = Schema.is(Schema.Union([Unauthorized, Forbidden, NodeNotFound]));

/** An expiry still ahead; an invalid `Date` never is. */
const isAhead = (expiresAt: Option.Option<Date>, now: number): boolean =>
  Option.match(expiresAt, { onNone: () => true, onSome: (at) => at.getTime() > now });

/**
 * Bind the share links of every kind a link can show. Each operation is
 * traced as `shareLinks.<operation>`, never with the token, and the writes run
 * in the caller's transaction.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import * as Context from "effect/Context";
 * import * as Effect from "effect/Effect";
 * import * as HashMap from "effect/HashMap";
 * import * as Option from "effect/Option";
 * import { defineShareLinks } from "@thomasfosterau/pulpit/ShareLinks";
 * import { makeInMemoryShareLinkStore } from "@thomasfosterau/pulpit/testing";
 * import type { Viewer } from "@thomasfosterau/pulpit/Viewer";
 *
 * class CurrentViewer extends Context.Service<CurrentViewer, Viewer>()("@app/CurrentViewer") {}
 * interface Photo {
 *   readonly id: string;
 *   readonly camera: string;
 * }
 * const ada = { id: "u-1", role: "user" };
 * const shareLinks = defineShareLinks({
 *   leaves: {
 *     photos: {
 *       // In an application, the leaf's `defineSubtype` operations and its store.
 *       ops: {
 *         authorize: () => Effect.succeed(ada),
 *         getMany: (ids) =>
 *           Effect.map(CurrentViewer, (viewer) =>
 *             Option.isSome(viewer)
 *               ? HashMap.fromIterable(ids.map((id) => [id, { id, camera: "X100" }] as const))
 *               : HashMap.empty<string, Photo>(),
 *           ),
 *       },
 *       rows: { getMany: (ids) => Effect.succeed(ids.map((id) => ({ id, version: 0n, action: "create" }))) },
 *       hideMetadata: (photo: Photo) => ({ ...photo, camera: "" }),
 *     },
 *   },
 *   links: makeInMemoryShareLinkStore(),
 *   viewer: CurrentViewer,
 *   account: () => Effect.succeedSome(ada),
 *   actAs: (account, effect) => Effect.provideService(effect, CurrentViewer, Option.some(account)),
 * });
 *
 * const opened = await Effect.runPromise(
 *   Effect.gen(function* () {
 *     const { token } = yield* Effect.provideService(
 *       shareLinks.create("photos", "photo-1", { shows: "content", expiresAt: Option.none() }),
 *       CurrentViewer,
 *       Option.some(ada),
 *     );
 *     return yield* Effect.provideService(shareLinks.open(token), CurrentViewer, Option.none());
 *   }),
 * );
 * deepStrictEqual(opened.resource, { id: "photo-1", camera: "" });
 * ```
 *
 * @since 0.6.0
 */
export const defineShareLinks = <Kinds extends Record<string, unknown>, E, R>(
  definition: ShareLinksDefinition<Kinds, E, R>,
): ShareLinkOps<Kinds, E, R> => {
  type Kind = keyof Kinds & string;
  type Node = SharedNode<Kind, Kinds[Kind]>;
  const { leaves, links, account, actAs } = definition;
  const viewer = knownViewerOf(definition.viewer);
  const signedIn = signedInAs(viewer);
  const writer = writing(viewer);
  const isKind = (type: string): type is Kind => Record.has(leaves, type);
  const notFound = Effect.fail(new ShareLinkNotFound());

  const collectionOf = (kind: Kind) => Option.fromUndefinedOr(leaves[kind].collection);

  /** The nodes of `ids` that `reader` can read and that aren't deleted. */
  const readAs = Effect.fnUntraced(function* <K extends Kind>(
    reader: ViewerAccount,
    kind: K,
    ids: ReadonlyArray<string>,
    shows: ShareScope,
  ) {
    if (!Array.isReadonlyArrayNonEmpty(ids)) return HashMap.empty<string, Kinds[K]>();
    const { rows, ops, hideMetadata } = leaves[kind];
    const live = Array.dedupe(
      Array.map(
        Array.filter(yield* rows.getMany(ids), (row) => row.action !== "delete"),
        (row) => row.id,
      ),
    );
    if (!Array.isReadonlyArrayNonEmpty(live)) return HashMap.empty<string, Kinds[K]>();
    const readable = yield* actAs(reader, ops.getMany(live));

    return shows === "content" ? HashMap.map(readable, hideMetadata) : readable;
  });

  /** The link a token opens, its node read as the sharer; every failure is the same one. */
  const opened = Effect.fnUntraced(function* (token: string) {
    const link = yield* Effect.flatMap(hashToken(token), links.byToken);
    if (Option.isNone(link)) return yield* notFound;
    const { targetType, targetId, sharerId, shows, expiresAt } = link.value;
    if (!isAhead(expiresAt, yield* Clock.currentTimeMillis)) return yield* notFound;
    if (!isKind(targetType)) return yield* notFound;
    const sharer = yield* account(sharerId);
    if (Option.isNone(sharer)) return yield* notFound;
    const found = yield* readAs(sharer.value, targetType, [targetId], shows);
    const resource = HashMap.get(found, targetId);
    if (Option.isNone(resource)) return yield* notFound;

    return {
      link: link.value,
      sharer: sharer.value,
      kind: targetType,
      resource: resource.value,
      collection: collectionOf(targetType),
    };
  });

  /** The write gate sharing needs, for a node the viewer can read. */
  const shareable = Effect.fnUntraced(function* (kind: Kind, nodeId: string, reading = false) {
    const actor = yield* reading ? signedIn : writer;
    // Read first, so a hidden node is missing rather than forbidden (SEC-AUTH-ENUM-001).
    const readable = yield* readAs(actor, kind, [nodeId], "metadata");
    if (!HashMap.has(readable, nodeId)) return yield* new NodeNotFound({ type: kind, id: nodeId });
    yield* leaves[kind].ops.authorize(nodeId, { reading });

    return actor;
  });

  const checkExpiry = Effect.fnUntraced(function* (expiresAt: Option.Option<Date>) {
    const now = yield* Clock.currentTimeMillis;
    if (!isAhead(expiresAt, now)) return yield* new InvalidShareExpiry();

    return dateAt(now);
  });

  const create = Effect.fn("shareLinks.create")(function* (
    kind: Kind,
    nodeId: string,
    options: { readonly shows: ShareScope; readonly expiresAt: Option.Option<Date> },
  ) {
    const actor = yield* shareable(kind, nodeId);
    const { shows, expiresAt } = options;
    const createdAt = yield* checkExpiry(expiresAt);
    const token = yield* mintToken;
    const link: ShareLink = {
      id: yield* mintNodeId,
      targetType: kind,
      targetId: nodeId,
      sharerId: actor.id,
      shows,
      createdAt,
      expiresAt,
    };
    yield* links.insert(link, yield* hashToken(token));

    return { token, link };
  });

  const list = Effect.fn("shareLinks.list")(function* (request: {
    readonly target?: { readonly type: Kind; readonly id: string };
    readonly limit: number;
    readonly offset: number;
  }) {
    const { target } = request;
    const window = pageWindow(request);
    if (target === undefined) {
      const { id } = yield* signedIn;
      return yield* links.list({ by: { sharerId: id }, ...window });
    }
    yield* shareable(target.type, target.id, true);
    return yield* links.list({
      by: { targetType: target.type, targetId: target.id },
      ...window,
    });
  });

  const setExpiry = Effect.fn("shareLinks.setExpiry")(function* (
    id: string,
    expiresAt: Option.Option<Date>,
  ) {
    const actor = yield* writer;
    const link = Option.filter(yield* links.byId(id), ({ sharerId }) => sharerId === actor.id);
    if (Option.isNone(link)) return yield* notFound;
    const { targetType, targetId } = link.value;
    if (!isKind(targetType)) return yield* notFound;
    yield* shareable(targetType, targetId);
    yield* checkExpiry(expiresAt);
    yield* links.setExpiry(id, expiresAt);

    return { ...link.value, expiresAt };
  });

  /** Whether the viewer may turn off someone else's link: the gate's refusals are a no, the store's failure is not. */
  const mayRevoke = (kind: Kind, nodeId: string): Effect.Effect<boolean, E, R> =>
    leaves[kind].ops.authorize(nodeId).pipe(
      Effect.as(true),
      Effect.catchIf(isRefusal, () => Effect.succeed(false)),
    );

  const revoke = Effect.fn("shareLinks.revoke")(function* (id: string) {
    const actor = yield* writer;
    const link = yield* links.byId(id);
    if (Option.isNone(link)) return yield* notFound;
    const { sharerId, targetType, targetId } = link.value;
    const allowed =
      sharerId === actor.id || (isKind(targetType) && (yield* mayRevoke(targetType, targetId)));
    if (!allowed) return yield* notFound;

    return (yield* links.delete(id)) ? undefined : yield* notFound;
  });

  const open = Effect.fn("shareLinks.open")(function* (token: string) {
    const { link, kind, resource } = yield* opened(token);

    return { type: kind, resource, shows: link.shows, expiresAt: link.expiresAt };
  });

  /** A collection's members, of any of its kinds, read as the link's sharer. */
  const membersOf =
    (
      { link, sharer }: Pick<Effect.Success<ReturnType<typeof opened>>, "link" | "sharer">,
      kinds: ReadonlyArray<Kind>,
    ) =>
    (ids: ReadonlyArray<string>) =>
      Effect.map(
        Effect.forEach(
          kinds,
          (kind) =>
            Effect.map(readAs(sharer, kind, ids, link.shows), (found) =>
              HashMap.map(found, (resource): Node => ({ type: kind, resource })),
            ),
          { concurrency: "unbounded" },
        ),
        // Ids are node ids, so at most one kind has each.
        (found) =>
          Array.reduce(found, HashMap.empty<string, Node>(), (all, next) =>
            HashMap.union(all, next),
          ),
      );

  const members = Effect.fn("shareLinks.members")(function* (
    token: string,
    request: { readonly limit: number; readonly offset: number },
  ) {
    const access = yield* opened(token);
    if (Option.isNone(access.collection)) return { rows: [], total: 0 };
    const { store, members: kinds } = access.collection.value;
    return yield* membersPage(store, membersOf(access, kinds), access.link.targetId, request);
  });

  const dataOf = Effect.fn("shareLinks.dataOf")(function* (
    token: string,
    parentId: string,
    memberId: string,
  ) {
    const missing = new NodeNotFound({ type: "share-link", id: memberId });
    const access = yield* Effect.catchIf(opened(token), isUnopened, () => Effect.fail(missing));
    const { link, collection } = access;
    if (link.targetId !== parentId || Option.isNone(collection)) return yield* missing;
    const { store, members: kinds } = collection.value;
    const entry = Array.findFirst(
      yield* orderOf(store, parentId),
      (candidate) => candidate.memberId === memberId,
    );
    if (Option.isNone(entry)) return yield* missing;
    const shown = yield* membersOf(access, kinds)([memberId]);

    return HashMap.has(shown, memberId) ? entry.value.data : yield* missing;
  });

  /** Those of `ids` the link reaches: its own node, and that node's members of `kind`. */
  const reached = Effect.fnUntraced(function* (
    { link, collection }: Effect.Success<ReturnType<typeof opened>>,
    kind: Kind,
    ids: ReadonlyArray<string>,
  ) {
    const own = link.targetType === kind ? [link.targetId] : [];
    const held =
      Option.isSome(collection) && Array.contains(collection.value.members, kind)
        ? yield* orderOf(collection.value.store, link.targetId)
        : [];

    return Array.intersection(Array.dedupe(ids), [
      ...own,
      ...Array.map(held, (entry) => entry.memberId),
    ]);
  });

  const through = <K extends Kind>(
    token: string,
    kind: K,
    options: { readonly originals?: boolean } = {},
  ) => ({
    type: kind,
    getMany: Effect.fn("shareLinks.through")(function* (ids: ReadonlyArray<string>) {
      const access = yield* Effect.catchIf(
        Effect.asSome(opened(token)),
        isUnopened,
        () => Effect.succeedNone,
      );
      if (Option.isNone(access)) return HashMap.empty<string, Kinds[K]>();
      const { link, sharer } = access.value;
      if (options.originals === true && link.shows !== "originals") {
        return HashMap.empty<string, Kinds[K]>();
      }
      return yield* readAs(sharer, kind, yield* reached(access.value, kind, ids), link.shows);
    }),
  });

  return { create, list, setExpiry, revoke, open, members, dataOf, through };
};
