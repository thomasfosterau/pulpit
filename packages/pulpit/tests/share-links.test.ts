/**
 * Share links: what a link opens onto as its sharer reads it now, the ways it
 * stops opening and that they answer alike, what it hides, who may make, see
 * and turn off a link, and the reads it lends to renditions.
 *
 * Integration tests: the operations over the kernel's own leaves,
 * collections and renditions, with the stores' in-memory fakes.
 *
 * @module tests/share-links
 */

import { it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";
import { ownedAccess } from "../src/Access.ts";
import { defineCollection } from "../src/Collections.ts";
import { defineRenditions } from "../src/Media.ts";
import { defineShareLinks, type ShareScope } from "../src/ShareLinks.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import {
  makeInMemoryCollectionStore,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryShareLinkStore,
  makeInMemoryVersionChain,
} from "../src/testing.ts";
import type { ChainState } from "../src/VersionChain.ts";
import type { Viewer, ViewerAccount } from "../src/Viewer.ts";
import { gardeneriaPolicy, member, moderator, NOW, otherMember, textOf } from "./fixtures.ts";

class CurrentViewer extends Context.Service<CurrentViewer, Viewer>()("test/CurrentViewer") {}

const as =
  (who: ViewerAccount) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, CurrentViewer, Option.some(who));
const anonymous = Effect.provideService(CurrentViewer, Option.none());

const HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);
const page = { limit: 100, offset: 0 };
const date = (millis: number) => DateTime.toDate(DateTime.makeUnsafe(millis));

const toResource = (row: LeafRow) => ({
  id: row.id,
  hash: textOf(row["hash"] ?? ""),
  camera: textOf(row["camera"] ?? ""),
});

const hideMetadata = (resource: ReturnType<typeof toResource>) => ({
  ...resource,
  camera: "hidden",
});

const setup = () => {
  let accounts = HashMap.fromIterable(
    [member, otherMember, moderator].map((account) => [account.id, account] as const),
  );
  const leaf = (type: string) => {
    const chain = makeInMemoryVersionChain(type);
    const rows = makeInMemoryLeafStore(chain, {
      columns: ["visibility", "hash", "camera"],
      now: NOW,
    });
    const ops = defineSubtype({
      type,
      access: ownedAccess(),
      chain,
      leaves: rows,
      viewer: CurrentViewer,
      policy: gardeneriaPolicy,
      followers: makeInMemoryFollowers([]),
      toResource,
    });
    return { ops, rows };
  };
  const albums = leaf("albums");
  const photos = leaf("photos");
  const order = makeInMemoryCollectionStore();
  const album = defineCollection({
    type: "album-items",
    parent: albums.ops,
    members: photos.ops,
    store: order,
  });
  const store = makeInMemoryShareLinkStore();
  const links = defineShareLinks({
    leaves: {
      albums: { ...albums, hideMetadata, collection: { store: order, members: ["photos"] } },
      photos: { ...photos, hideMetadata },
    },
    links: store,
    viewer: CurrentViewer,
    account: (id) => Effect.sync(() => HashMap.get(accounts, id)),
    actAs: (account, effect) => as(account)(effect),
  });
  const create = (leafOf: typeof photos, who: ViewerAccount, state: ChainState = {}) =>
    leafOf.ops
      .create({
        id: Option.none(),
        state: { visibility: "private", hash: HASH, camera: "X100", ...state },
      })
      .pipe(
        as(who),
        Effect.map(({ id }) => id),
      );
  /** A private album of the member's, holding private photos of theirs. */
  const shared = (shows: ShareScope = "content", expiresAt = Option.none<Date>()) =>
    Effect.gen(function* () {
      const albumId = yield* create(albums, member);
      const first = yield* create(photos, member);
      const second = yield* create(photos, member, { hash: OTHER_HASH });
      yield* album.append(albumId, first).pipe(as(member));
      yield* album.append(albumId, second).pipe(as(member));
      const { token, link } = yield* links
        .create("albums", albumId, { shows, expiresAt })
        .pipe(as(member));

      return { albumId, first, second, token, link };
    });
  const shown = (token: string) =>
    links.members(token, page).pipe(
      anonymous,
      Effect.map(({ rows, total }) => ({ ids: rows.map(({ memberId }) => memberId), total })),
    );
  const setAccount = (id: string, account: Option.Option<ViewerAccount>) => {
    accounts = Option.match(account, {
      onNone: () => HashMap.remove(accounts, id),
      onSome: (next) => HashMap.set(accounts, id, next),
    });
  };
  return { albums, photos, album, store, links, create, shared, shown, setAccount };
};

type World = ReturnType<typeof setup>;

const failure = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

/** Every way through a link that doesn't open: each answers as an unknown one does. */
const expectClosed = ({ links }: World, token: string, photoId: string) =>
  Effect.gen(function* () {
    expect(yield* Effect.flip(links.open(token))).toEqual(
      yield* Effect.flip(links.open("no-such-token")),
    );
    expect(yield* failure(links.members(token, page))).toBe("ShareLinkNotFound");
    expect(HashMap.size(yield* links.through(token, "photos").getMany([photoId]))).toBe(0);
  }).pipe(anonymous);

describe("what a link opens onto", () => {
  it.effect("shows an anonymous reader a private node, and never who shared it", () =>
    Effect.gen(function* () {
      const { links, shared } = setup();
      const { albumId, token } = yield* shared();
      const opened = yield* links.open(token).pipe(anonymous);
      expect(opened).toEqual({
        type: "albums",
        resource: { id: albumId, hash: HASH, camera: "hidden" },
        shows: "content",
        expiresAt: Option.none(),
      });
    }),
  );

  it.effect(
    "shows the album as it is now, limited to what the sharer can still read (SHARE-001)",
    () =>
      Effect.gen(function* () {
        const { album, photos, create, shared, shown } = setup();
        const { albumId, first, second, token } = yield* shared();
        expect(yield* shown(token)).toEqual({ ids: [first, second], total: 2 });

        // Added later, another member's: public while the sharer can read it, then private.
        const theirs = yield* create(photos, otherMember, { visibility: "public" });
        yield* album.append(albumId, theirs).pipe(as(member));
        yield* album.remove(albumId, first).pipe(as(member));
        expect(yield* shown(token)).toEqual({ ids: [second, theirs], total: 2 });
        yield* photos.ops
          .update({ id: theirs, patch: { visibility: "private" } })
          .pipe(as(otherMember));
        expect(yield* shown(token)).toEqual({ ids: [second], total: 1 });
      }),
  );

  it.effect("leaves deleted nodes out, even for a sharer who can read them", () =>
    Effect.gen(function* () {
      const world = setup();
      const { albums, photos, album, links, create, shown } = world;
      const albumId = yield* create(albums, moderator);
      const photo = yield* create(photos, moderator);
      yield* album.append(albumId, photo).pipe(as(moderator));
      const { token } = yield* links
        .create("albums", albumId, { shows: "content", expiresAt: Option.none() })
        .pipe(as(moderator));
      yield* photos.ops.delete(photo).pipe(as(moderator));
      // The moderator still reads the tombstone, so only the link's own rule hides it.
      expect((yield* album.list(albumId, page).pipe(as(moderator))).total).toBe(1);
      expect(yield* shown(token)).toEqual({ ids: [], total: 0 });
      yield* albums.ops.delete(albumId).pipe(as(moderator));
      yield* expectClosed(world, token, photo);
    }),
  );

  it.effect("has no members when it opens a node that is no collection", () =>
    Effect.gen(function* () {
      const { photos, links, create, shown } = setup();
      const photo = yield* create(photos, member);
      const { token } = yield* links
        .create("photos", photo, { shows: "metadata", expiresAt: Option.none() })
        .pipe(as(member));
      expect(yield* shown(token)).toEqual({ ids: [], total: 0 });
      expect((yield* links.open(token).pipe(anonymous)).resource.camera).toBe("X100");
    }),
  );
});

describe("when a link stops opening (SHARE-002)", () => {
  it.effect("closes at its expiry, and opens again if that is moved", () =>
    Effect.gen(function* () {
      const world = setup();
      const { links, shared } = world;
      const { first, token, link } = yield* shared("content", Option.some(date(60_000)));
      yield* TestClock.adjust("59 seconds");
      yield* links.open(token).pipe(anonymous);
      yield* TestClock.adjust("1 second");
      yield* expectClosed(world, token, first);
      yield* links.setExpiry(link.id, Option.none()).pipe(as(member));
      yield* links.open(token).pipe(anonymous);
    }),
  );

  it.effect("closes when it is turned off", () =>
    Effect.gen(function* () {
      const world = setup();
      const { first, token, link } = yield* world.shared();
      yield* world.links.revoke(link.id).pipe(as(member));
      yield* expectClosed(world, token, first);
    }),
  );

  it.effect("closes when the sharer's account goes", () =>
    Effect.gen(function* () {
      const world = setup();
      const { first, token } = yield* world.shared();
      world.setAccount(member.id, Option.none());
      yield* expectClosed(world, token, first);
    }),
  );

  it.effect("closes when the sharer loses the role that let them read the node", () =>
    Effect.gen(function* () {
      const world = setup();
      const { photos, links, create, setAccount } = world;
      const photo = yield* create(photos, member);
      const { token } = yield* links
        .create("photos", photo, { shows: "content", expiresAt: Option.none() })
        .pipe(as(moderator));
      yield* links.open(token).pipe(anonymous);
      setAccount(moderator.id, Option.some({ ...moderator, role: "user" }));
      yield* expectClosed(world, token, photo);
    }),
  );
});

describe("making and keeping links", () => {
  it.effect("needs the node's write gate, and calls a hidden node missing", () =>
    Effect.gen(function* () {
      const { photos, links, create } = setup();
      const options = { shows: "content", expiresAt: Option.none<Date>() } as const;
      const open = yield* create(photos, member, { visibility: "public" });
      const hidden = yield* create(photos, member);
      const make = (id: string) => failure(links.create("photos", id, options));
      expect(yield* make(open).pipe(as(otherMember))).toBe("Forbidden");
      expect(yield* make(hidden).pipe(as(otherMember))).toBe("NodeNotFound");
      expect(yield* make(open).pipe(anonymous)).toBe("Unauthorized");
      expect(yield* make(open).pipe(as({ ...member, id: "" }))).toBe("Unauthorized");
    }),
  );

  it.effect("refuses an expiry that has passed or is no date", () =>
    Effect.gen(function* () {
      const { photos, links, create } = setup();
      const photo = yield* create(photos, member);
      const make = (expiresAt: Date) =>
        failure(
          links.create("photos", photo, { shows: "content", expiresAt: Option.some(expiresAt) }),
        ).pipe(as(member));
      // DateTime makes no invalid `Date`, so invalidate one in place.
      const invalid = date(1);
      invalid.setTime(Number.NaN);
      expect(yield* make(date(0))).toBe("InvalidShareExpiry");
      expect(yield* make(invalid)).toBe("InvalidShareExpiry");
    }),
  );

  it.effect("stores a hash of the token, never the token", () =>
    Effect.gen(function* () {
      const { store, shared } = setup();
      const { token, link } = yield* shared();
      expect(token).toMatch(/^[\w-]{43}$/);
      expect(store.stored()).toEqual([
        { link, tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
      ]);
    }),
  );

  it.effect("lists your own links, or every link to a node you may write", () =>
    Effect.gen(function* () {
      const { links, shared } = setup();
      const { albumId, link } = yield* shared();
      const { link: other } = yield* links
        .create("albums", albumId, { shows: "content", expiresAt: Option.none() })
        .pipe(as(moderator));
      const target = { type: "albums", id: albumId } as const;
      const ids = (request: Parameters<typeof links.list>[0]) =>
        Effect.map(links.list(request), ({ rows }) => rows.map(({ id }) => id));
      expect(yield* ids(page).pipe(as(member))).toEqual([link.id]);
      expect((yield* ids({ ...page, target }).pipe(as(member))).toSorted()).toEqual(
        [link.id, other.id].toSorted(),
      );
      expect(yield* failure(ids({ ...page, target })).pipe(as(otherMember))).toBe("NodeNotFound");
    }),
  );

  it.effect(
    "lets the sharer and the node's writers turn a link off, and tells nobody else it exists",
    () =>
      Effect.gen(function* () {
        const { links, shared } = setup();
        const { albumId, link } = yield* shared();
        const { link: other } = yield* links
          .create("albums", albumId, { shows: "content", expiresAt: Option.none() })
          .pipe(as(moderator));
        expect(yield* failure(links.revoke(link.id)).pipe(as(otherMember))).toBe(
          "ShareLinkNotFound",
        );
        expect(yield* failure(links.revoke("missing")).pipe(as(otherMember))).toBe(
          "ShareLinkNotFound",
        );
        // The album's owner may close a moderator's link to it, but not prolong it.
        expect(yield* failure(links.setExpiry(other.id, Option.none())).pipe(as(member))).toBe(
          "ShareLinkNotFound",
        );
        yield* links.revoke(other.id).pipe(as(member));
        yield* links.revoke(link.id).pipe(as(member));
        expect((yield* links.list(page).pipe(as(member))).total).toBe(0);
      }),
  );
});

/** The photos' renditions as a route binds them for one request through a link. */
const renditionsOf = (
  { links }: World,
  token: string,
  options: { readonly originals?: boolean } = {},
) =>
  defineRenditions({
    policy: { widths: [320], formats: ["image/jpeg"] },
    references: { referencing: () => Effect.succeed([]) },
    leaves: [
      {
        ops: links.through(token, "photos", options),
        fileOf: ({ hash }) => Option.some({ contentHash: hash, bytesPending: false }),
      },
    ],
    transform: {
      render: () => Effect.succeed({ rendition: "image", size: Option.none() }),
    },
  });

describe("images through a link", () => {
  it.effect("serves the album's images, and no other image the sharer can read", () =>
    Effect.gen(function* () {
      const world = setup();
      const { first, token } = yield* world.shared();
      const elsewhere = yield* world.create(world.photos, member);
      const readable = (id: string) =>
        renditionsOf(world, token)
          .readable(HASH, { node: { type: "photos", id } })
          .pipe(anonymous);
      expect(yield* readable(first)).toBe(true);
      expect(yield* readable(elsewhere)).toBe(false);
    }),
  );

  it.effect("serves an image as the shared album edits it, and answers for no other member", () =>
    Effect.gen(function* () {
      const { album, photos, links, create, shared } = setup();
      const { albumId, first, second, token } = yield* shared();
      yield* album.setData(albumId, first, Option.some({ rotate: 90 })).pipe(as(member));
      const theirs = yield* create(photos, otherMember, { visibility: "public" });
      yield* album.append(albumId, theirs).pipe(as(member));
      yield* photos.ops
        .update({ id: theirs, patch: { visibility: "private" } })
        .pipe(as(otherMember));
      const renditions = defineRenditions({
        policy: { widths: [320], formats: ["image/webp"] },
        references: { referencing: () => Effect.succeed([]) },
        leaves: [
          {
            ops: links.through(token, "photos"),
            fileOf: ({ hash }) => Option.some({ contentHash: hash, bytesPending: false }),
          },
        ],
        uses: [{ type: "albums", editsOf: ({ id, image }) => links.dataOf(token, id, image.id) }],
        transform: {
          render: ({ edits }) => Effect.succeed({ rendition: edits, size: Option.none() }),
        },
      });
      const image = { type: "photos", id: first };
      const use = { type: "albums", id: albumId, image };
      const served = yield* renditions
        .serve({ contentHash: HASH, width: 320, use })
        .pipe(anonymous);
      expect(served.rendition).toEqual({ rotate: 90 });
      expect(yield* links.dataOf(token, albumId, second).pipe(anonymous)).toEqual(Option.none());
      yield* Effect.forEach(
        [
          links.dataOf("no-such-token", albumId, first),
          links.dataOf(token, "another-album", first),
          links.dataOf(token, albumId, "nope"),
          // In the album, but its sharer can't read it now.
          links.dataOf(token, albumId, theirs),
        ],
        (read) =>
          Effect.map(failure(read), (tag) => {
            expect(tag).toBe("NodeNotFound");
          }),
        { concurrency: 1 },
      ).pipe(anonymous);
    }),
  );

  it.effect("serves originals only from a link that shows them", () =>
    Effect.gen(function* () {
      const original = Effect.fnUntraced(function* (shows: ShareScope) {
        const world = setup();
        const { first, token } = yield* world.shared(shows);
        return yield* renditionsOf(world, token, { originals: true })
          .readable(HASH, { node: { type: "photos", id: first } })
          .pipe(anonymous);
      });
      expect(yield* original("content")).toBe(false);
      expect(yield* original("metadata")).toBe(false);
      expect(yield* original("originals")).toBe(true);
    }),
  );
});
