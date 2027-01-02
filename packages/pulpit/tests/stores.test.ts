/**
 * The store services: a family reads the same through its services as over
 * the stores themselves, what a service does to a store's failures and its
 * context, and the one in-memory layer.
 *
 * @module tests/stores
 */

import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import { ownedAccess } from "../src/Access.ts";
import { audienceSeam, type MembershipStore } from "../src/Audience.ts";
import { always, isIn, isNotIn, type ListFilter } from "../src/Filter.ts";
import { PathTaken, type PathStore } from "../src/Paths.ts";
import { socialFollowers, type SocialStore } from "../src/Social.ts";
import * as Stores from "../src/Stores.ts";
import { defineSubtype, type LeafRow, type LeafStore } from "../src/Subtype.ts";
import { NodeNotFound, StaleVersion, type VersionChain } from "../src/VersionChain.ts";
import type { Viewer, ViewerAccount } from "../src/Viewer.ts";
import {
  makeInMemoryLeafStore,
  makeInMemoryPathStore,
  makeInMemorySocialStore,
  makeInMemoryStores,
  makeInMemoryVersionChain,
} from "../src/testing.ts";
import { follower, gardeneriaPolicy, member, otherMember, textOf } from "./fixtures.ts";

const AT = DateTime.toDate(DateTime.makeUnsafe(0));
const COLUMNS = ["title", "visibility", "groupId"];
const VISIBILITIES = ["followers", "group", "private", "public"];
const firstPage = { limit: 10, offset: 0, includeDeleted: false, where: always };

class CurrentViewer extends Context.Service<CurrentViewer, Viewer>()("tests/CurrentViewer") {}
const as = (account: ViewerAccount) => Effect.provideService(CurrentViewer, Option.some(account));

const Notes = Stores.chain("notes");
const NoteRows = Stores.leaves("notes", [...COLUMNS, "ownerId"]);
type Backend = Stores.ServiceOf<
  typeof Notes | typeof NoteRows | typeof Stores.Social | typeof Stores.Memberships
>;

/** An owned family over any four stores. */
const familyOver = <E, R>(stores: {
  readonly chain: VersionChain<E, R>;
  readonly leaves: LeafStore<LeafRow, E, R>;
  readonly social: SocialStore<E, R>;
  readonly memberships: MembershipStore<E, R>;
  readonly viewer: Effect.Effect<Viewer, never, R>;
}) =>
  defineSubtype({
    type: "notes",
    access: ownedAccess({ draft: false, group: true }),
    chain: stores.chain,
    leaves: stores.leaves,
    viewer: stores.viewer,
    policy: gardeneriaPolicy,
    followers: { ...socialFollowers(stores.social), ...audienceSeam(stores.memberships) },
    toResource: (row: LeafRow) => ({ title: textOf(row["title"] ?? null) }),
  });

const inMemory = () =>
  makeInMemoryStores({
    types: { notes: { columns: COLUMNS }, pages: { columns: ["title"], publishGated: true } },
    paths: ["site"],
    edges: {
      citations: {
        ends: {
          note: { column: "noteId", type: "notes" },
          page: { column: "pageId", type: "pages" },
        },
        uniqueKey: ["noteId", "pageId"],
      },
    },
    collections: ["albums"],
    blobColumns: ["contentHash"],
  });

/** What a page shows, in an order that doesn't depend on the ids. */
const titlesOf = (rows: ReadonlyArray<{ readonly title: string }>) =>
  Array.sort(
    Array.map(rows, (row) => row.title),
    Order.String,
  );

/** One note per visibility, a follow and a membership: what each reader lists. */
const scenario = <E, R>(
  family: ReturnType<typeof familyOver<E, R>>,
  { social, memberships }: Pick<Parameters<typeof familyOver<E, R>>[0], "social" | "memberships">,
) =>
  Effect.gen(function* () {
    yield* memberships.add({ groupId: "g-1", accountId: otherMember.id, role: "member", at: AT });
    yield* memberships.invite({
      groupId: "g-1",
      accountId: follower.id,
      invitedBy: member.id,
      role: "member",
      at: AT,
    });
    yield* social.add({ kind: "follow", from: follower.id, to: member.id, at: AT });
    yield* Effect.forEach(
      VISIBILITIES,
      (visibility) =>
        family
          .create({
            id: Option.none(),
            state: {
              title: visibility,
              visibility,
              groupId: visibility === "group" ? "g-1" : null,
            },
          })
          .pipe(as(member)),
      { concurrency: 1 },
    );

    return yield* Effect.forEach(
      [member, follower, otherMember],
      (reader) =>
        family.list(firstPage).pipe(
          as(reader),
          Effect.map((page) => titlesOf(page.rows)),
        ),
      { concurrency: 1 },
    );
  });

describe("a family over the services", () => {
  it.effect("reads what it reads over the stores by hand", () =>
    Effect.gen(function* () {
      const fakes = inMemory();
      const byHand = {
        chain: fakes.types.notes.chain,
        leaves: fakes.types.notes.leaves,
        social: fakes.social,
        memberships: fakes.memberships,
      };
      const ready = {
        chain: Notes.store,
        leaves: NoteRows.store,
        social: Stores.Social.store,
        memberships: Stores.Memberships.store,
      };
      const viewer: Effect.Effect<Viewer, never, CurrentViewer | Backend> = CurrentViewer;
      const through = yield* scenario(familyOver({ ...ready, viewer }), ready).pipe(
        Effect.provide(inMemory().layer),
        as(member),
      );
      const direct = yield* scenario(familyOver({ ...byHand, viewer }), byHand).pipe(
        Effect.provide(fakes.layer),
        as(member),
      );

      expect(through).toEqual(direct);
      expect(through).toEqual([
        VISIBILITIES,
        ["followers", "public"], // its invitation isn't accepted
        ["group", "public"],
      ]);
    }),
  );
});

/** The rows of `notes` a filter of a ready-made store admits, over the in-memory layer. */
const admitted = (where: ListFilter) =>
  Effect.map(NoteRows.store.list({ where, orderBy: [], limit: 10, offset: 0 }), (page) =>
    titlesOf(Array.map(page.rows, (row) => ({ title: textOf(row["title"] ?? null) }))),
  );

const write = (id: string) =>
  Notes.store.create({ id: Option.some(id), state: { title: id }, actorId: Option.none() });

const areas = (type: string, role: string) =>
  isIn("id", Stores.AreaRoles.store.areasOf("u-1", type, [role]));

describe("the relations a ready-made store's filters read", () => {
  it.effect("a tag's nodes, an area's moderators and the accounts a viewer silenced", () =>
    Effect.gen(function* () {
      yield* Effect.forEach(["n-1", "n-2"], write, { concurrency: 1 });
      yield* NoteRows.store.stampOwner("n-1", "u-loud");
      yield* NoteRows.store.stampOwner("n-2", "u-quiet");
      const [tag] = yield* Stores.Tags.store.ensure([{ key: "ferns", name: "Ferns" }]);
      yield* Stores.Tags.store.replace("n-1", [tag?.id ?? ""]);
      yield* Stores.Social.store.add({ kind: "mute", from: "u-1", to: "u-loud", at: AT });
      yield* Stores.Social.store.add({ kind: "follow", from: "u-1", to: "u-quiet", at: AT });
      yield* Stores.AreaRoles.store.assign(
        { area: { type: "category", id: "n-2" }, accountId: "u-1", role: "moderator", at: AT },
        Option.none(),
      );

      expect(yield* admitted(Stores.Tags.store.tagged(tag?.id ?? ""))).toEqual(["n-1"]);
      expect(yield* admitted(isNotIn("ownerId", Stores.Social.store.silencedBy("u-1")))).toEqual([
        "n-2",
      ]);
      expect(yield* admitted(areas("category", "moderator"))).toEqual(["n-2"]);
      expect(yield* admitted(areas("group", "moderator"))).toEqual([]);
      expect(yield* admitted(areas("category", "owner"))).toEqual([]);
    }).pipe(Effect.provide(inMemory().layer)),
  );
});

/** The failure an effect ends with. */
const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect);

class Offline extends Schema.TaggedError<Offline, { readonly brand: unique symbol }>()(
  "Offline",
  {},
) {}
class Refused extends Schema.TaggedError<Refused, { readonly brand: unique symbol }>()(
  "Refused",
  {},
) {}

describe("a store's failures", () => {
  it.effect("the backend's error is the cause of a StoreFailure naming the operation", () =>
    Effect.gen(function* () {
      const broken: PathStore<Offline, never> = {
        ...makeInMemoryPathStore(),
        lookup: () => Effect.fail(new Offline()),
      };
      const Site = Stores.paths("site");
      const failure = yield* failureOf(Site.store.lookup("/")).pipe(
        Effect.provide(Site.layer(broken)),
      );

      expect(failure).toEqual(
        new Stores.StoreFailure({ store: "Paths/site", operation: "lookup", cause: new Offline() }),
      );
    }),
  );

  it.effect("a refusal the seam names passes through", () =>
    Effect.gen(function* () {
      const Site = Stores.paths("site");
      yield* write("n-1");
      yield* Site.store.claim("n-1", "/a");

      expect(yield* failureOf(Site.store.claim("n-2", "/a"))).toBeInstanceOf(PathTaken);
      expect(
        yield* failureOf(
          Notes.store.update({
            id: "n-1",
            patch: {},
            actorId: Option.none(),
            expectedVersion: 7n,
          }),
        ),
      ).toBeInstanceOf(StaleVersion);
      expect(yield* failureOf(Notes.store.history("n-9"))).toBeInstanceOf(NodeNotFound);
    }).pipe(Effect.provide(inMemory().layer)),
  );

  it.effect("a leaf's own refusal passes through only when the chain names it", () =>
    Effect.gen(function* () {
      const refusing: VersionChain<Refused, never> = {
        ...makeInMemoryVersionChain("notes"),
        create: () => Effect.fail(new Refused()),
      };
      const Typed = Stores.chain("notes", { refuses: Schema.is(Refused) });
      const draft = { id: Option.none(), state: {}, actorId: Option.none() };

      expect(
        yield* failureOf(Typed.store.create(draft)).pipe(Effect.provide(Typed.layer(refusing))),
      ).toBeInstanceOf(Refused);
      expect(
        yield* failureOf(Notes.store.create(draft)).pipe(Effect.provide(Notes.layer(refusing))),
      ).toBeInstanceOf(Stores.StoreFailure);
    }),
  );
});

describe("a store that can't do everything", () => {
  it.effect("its refusal reaches the family's caller, by hand and through a service", () =>
    Effect.gen(function* () {
      const fakes = inMemory();
      const store = makeInMemoryVersionChain("notes");
      const refusal = new Stores.Unsupported({ store: "notes", operation: "getVersion" });
      const chain: VersionChain<Stores.Unsupported, never> = {
        ...store,
        getVersion: () => refusal,
      };
      const notes = familyOver<Stores.Unsupported, CurrentViewer>({
        chain,
        leaves: makeInMemoryLeafStore(store, { columns: [...COLUMNS, "ownerId"] }),
        social: fakes.social,
        memberships: fakes.memberships,
        viewer: CurrentViewer,
      });
      const { id } = yield* notes.create({
        id: Option.none(),
        state: { title: "A", visibility: "public", groupId: null },
      });

      const direct = yield* failureOf(notes.getVersion(id, 0n));
      expect(Stores.unsupportedOf(direct)).toEqual(Option.some(refusal));

      const served = yield* failureOf(Notes.store.getVersion(id, 0n)).pipe(
        Effect.provide(Notes.layer(chain)),
      );
      expect(served).toBeInstanceOf(Stores.StoreFailure);
      expect(Stores.unsupportedOf(served)).toEqual(Option.some(refusal));
      expect(Stores.unsupportedOf(new Offline())).toEqual(Option.none());
    }).pipe(as(member)),
  );
});

class Database extends Context.Service<Database, string>()("tests/Database") {}
class Transaction extends Context.Service<Transaction, string>()("tests/Transaction") {}

describe("a store's context", () => {
  it.effect("the layer keeps the client, and each call runs in its caller's transaction", () =>
    Effect.gen(function* () {
      /** Answers where it ran, as a path. */
      const store: PathStore<never, Database> = {
        ...makeInMemoryPathStore(),
        canonicalOf: () =>
          Effect.gen(function* () {
            const database = yield* Database;
            const transaction = yield* Effect.serviceOption(Transaction);

            return Option.some(`${database}/${Option.getOrElse(transaction, () => "none")}`);
          }),
      };
      const Site = Stores.paths("site");
      const layer = Site.layer(store).pipe(Layer.provide(Layer.succeed(Database, "main")));
      const where = Site.store.canonicalOf("n-1");
      const answers = yield* Effect.all(
        [
          where,
          Effect.provideService(where, Transaction, "t-1"),
          Effect.provideService(where, Database, "replica"),
        ],
        { concurrency: 1 },
      ).pipe(Effect.provide(layer));

      expect(Array.getSomes(answers)).toEqual(["main/none", "main/t-1", "replica/none"]);
    }),
  );
});

describe("a store without an optional operation", () => {
  it.effect("canonicalOfMany and anyOf ask one at a time", () =>
    Effect.gen(function* () {
      const { canonicalOfMany: _many, ...paths } = makeInMemoryPathStore();
      const { anyOf: _any, ...social } = makeInMemorySocialStore();
      yield* paths.claim("n-1", "/a");
      yield* social.addBlock({ kind: "block", from: "u-1", to: "u-2", at: AT });
      const Site = Stores.paths("site");
      const found = yield* Effect.all(
        [
          Site.store.canonicalOfMany?.(["n-1", "n-2"]) ?? Effect.die("no batched read"),
          Stores.Social.store.anyOf?.([
            { kind: "mute", from: "u-1", to: "u-2" },
            { kind: "block", from: "u-1", to: "u-2" },
          ]) ?? Effect.die("no batched read"),
        ],
        { concurrency: 1 },
      ).pipe(Effect.provide([Site.layer(paths), Stores.Social.layer(social)]));

      expect(found).toEqual([HashMap.make(["n-1", "/a"]), true]);
    }),
  );
});

describe("a leaf's declared columns", () => {
  it.effect("the layer refuses a view that lacks one, before any read", () =>
    Effect.gen(function* () {
      const { leaves } = inMemory().types.notes;
      const exit = yield* Effect.exit(
        Effect.provide(Effect.void, Stores.leaves("notes", ["title", "subtitle"]).layer(leaves)),
      );

      expect(exit).toEqual(
        Exit.die(
          new Stores.StoreDeclarationError({
            message: "notes: the store's view has no column subtitle",
          }),
        ),
      );
    }),
  );
});

describe("makeInMemoryStores", () => {
  const Citations = Stores.edges("citations");
  const Pages = Stores.chain("pages");
  const PageRows = Stores.leaves("pages", ["title", "draft"]);
  const HASH = "a".repeat(64);

  it.effect("the stores read each other's rows, whichever type holds them", () =>
    Effect.gen(function* () {
      yield* write("n-1");
      yield* Pages.store.create({
        id: Option.some("p-1"),
        state: { title: "Page", contentHash: HASH },
        actorId: Option.none(),
      });
      yield* Citations.store.insert({ noteId: "n-1", pageId: "p-1" });
      yield* Citations.store.insert({ noteId: "n-1", pageId: "p-gone" });
      yield* Stores.Proposals.store.insert({
        id: "r-1",
        targetId: "p-1",
        targetType: "pages",
        authorId: "u-1",
        patch: {},
        locales: Option.none(),
        rationale: Option.none(),
        baseVersion: 0n,
        status: "pending",
        submittedAt: AT,
        decidedAt: Option.none(),
        decidedBy: Option.none(),
        decisionNote: Option.none(),
        appliedVersion: Option.none(),
      });

      const cited = yield* Citations.store.list({ where: always, limit: 10, offset: 0 });
      expect(Array.map(cited.rows, (row) => row["pageId"])).toEqual(["p-1"]);
      const proposed = yield* Stores.Proposals.store.get("r-1");
      expect(Option.map(proposed, (listing) => listing.targetVersion)).toEqual(
        Option.some(Option.some(0n)),
      );
      expect((yield* Stores.Purge.store.eraseNode("p-1")).blobs).toEqual([HASH]);
    }).pipe(Effect.provide(inMemory().layer)),
  );

  it.effect("a publish-gated type's view computes draft from its log", () =>
    Effect.gen(function* () {
      yield* Pages.store.create({
        id: Option.some("p-1"),
        state: { title: "Page" },
        actorId: Option.none(),
      });
      const draftOf = Effect.map(
        PageRows.store.get("p-1"),
        Option.map((row) => row["draft"]),
      );
      expect(yield* draftOf).toEqual(Option.some(true));
      yield* Stores.publication("pages").store.record({
        id: "p-1",
        version: Option.some(0n),
        at: AT,
        actorId: Option.none(),
        recordedAt: AT,
      });
      expect(yield* draftOf).toEqual(Option.some(false));
    }).pipe(Effect.provide(inMemory().layer)),
  );
});
