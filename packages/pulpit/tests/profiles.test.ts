/**
 * The profiles recipe (docs/profiles.md): accounts, sessions and roles that
 * are the application's own, and a profile for each account as an ordinary
 * content type whose id is the account's.
 *
 * @module tests/profiles
 */

import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { ownedAccess } from "../src/Access.ts";
import { WriteRejected, type BeforeWriteHook } from "../src/Hooks.ts";
import { routable } from "../src/Paths.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import {
  nobodyFollows,
  type AccessPolicy,
  type Viewer,
  type ViewerAccount,
} from "../src/Viewer.ts";
import { makeInMemoryPathStore, makeInMemoryStores } from "../src/testing.ts";
import { textOf } from "./fixtures.ts";

// ── The recipe ────────────────────────────────────────────────────────

/** The application's own account row: the kernel never sees it. */
interface Account {
  readonly id: string;
  readonly email: string;
  readonly isStaff: boolean;
  readonly isBanned: boolean;
}

/** The application's own sign-in: a cookie's token to its account. */
class Sessions extends Context.Service<
  Sessions,
  { readonly find: (token: string) => Effect.Effect<Option.Option<Account>> }
>()("tests/profiles/Sessions") {}

class Cookie extends Context.Service<Cookie, Option.Option<string>>()("tests/profiles/Cookie") {}

const readViewer = Effect.fn("viewer")(function* (): Effect.fn.Return<
  Viewer,
  never,
  Sessions | Cookie
> {
  const token = yield* Cookie;
  if (Option.isNone(token)) return Option.none();
  const sessions = yield* Sessions;
  const account = yield* sessions.find(token.value);

  return Option.map(
    Option.filter(account, ({ isBanned }) => !isBanned),
    ({ id, isStaff }) => ({ id, role: isStaff ? "staff" : "member" }),
  );
});

const isStaff = (account: ViewerAccount) => account.role === "staff";
const policy: AccessPolicy = {
  canViewPrivate: isStaff,
  canViewDeleted: isStaff,
  canModerate: isStaff,
  canWriteCorpus: isStaff,
};

/** A profile's id is its account's, so an account has one and can't make another's. */
const ownProfile: BeforeWriteHook<never, never> = {
  name: "own-profile",
  run: ({ action, actorId, id, patch, type }) =>
    action !== "create" || Option.contains(actorId, id)
      ? Effect.succeed(patch)
      : Effect.fail(
          new WriteRejected({ type, id, action, reason: "a profile's id is its account's" }),
        ),
};

const COLUMNS = ["name", "bio", "path", "visibility"];

const site = () => {
  const stores = makeInMemoryStores({ types: { profiles: { columns: COLUMNS } } });
  const { chain, leaves } = stores.types.profiles;
  const profiles = routable(
    defineSubtype({
      type: "profiles",
      access: ownedAccess({ draft: false }),
      chain,
      leaves,
      viewer: readViewer(),
      policy,
      followers: nobodyFollows,
      hooks: Effect.succeed({ before: [ownProfile], after: [] }),
      toResource: (row: LeafRow) => ({ id: row.id, name: textOf(row["name"] ?? null) }),
    }),
    { column: "path", paths: makeInMemoryPathStore(), chain },
  );

  return { profiles };
};

/** Each author's name, for a list of posts or comments; none for one the reader can't see. */
const bylines = Effect.fnUntraced(function* (
  { profiles }: ReturnType<typeof site>,
  authorIds: ReadonlyArray<string>,
) {
  const found = yield* profiles.getMany(Array.dedupe(authorIds));

  return Array.map(authorIds, (id) =>
    Option.match(HashMap.get(found, id), {
      onNone: () => "Someone",
      onSome: ({ name }) => name,
    }),
  );
});

// ── The cases ─────────────────────────────────────────────────────────

const accounts: ReadonlyArray<Account> = [
  { id: "u-ann", email: "ann@example.org", isStaff: false, isBanned: false },
  { id: "u-bob", email: "bob@example.org", isStaff: false, isBanned: false },
  { id: "u-eve", email: "eve@example.org", isStaff: false, isBanned: true },
  { id: "u-sam", email: "sam@example.org", isStaff: true, isBanned: false },
];
const sessions = {
  find: (token: string) =>
    Effect.sync(() => Array.findFirst(accounts, ({ id }) => id === `u-${token}`)),
};
const as = (token: string) => Effect.provideService(Cookie, Option.some(token));
const anonymous = Effect.provideService(Cookie, Option.none());
const signedIn = Effect.provideService(Sessions, sessions);

const draft = (name: string, visibility = "public") => ({
  id: Option.some(`u-${name}`),
  state: { name, path: `/@${name}`, visibility },
});

describe("one profile for each account", () => {
  it.effect("an account makes its own, once, and never another's", () =>
    Effect.gen(function* () {
      const { profiles } = site();
      yield* profiles.create(draft("ann")).pipe(as("ann"));

      const again = yield* Effect.flip(profiles.create(draft("ann")).pipe(as("ann")));
      expect(again._tag).toBe("NodeAlreadyExists");
      const forAnother = yield* Effect.flip(profiles.create(draft("bob")).pipe(as("ann")));
      expect(forAnother._tag).toBe("WriteRejected");
      const unnamed = { ...draft("bob"), id: Option.none() };
      expect((yield* Effect.flip(profiles.create(unnamed).pipe(as("bob"))))._tag).toBe(
        "WriteRejected",
      );
    }).pipe(signedIn),
  );

  it.effect("a handle belongs to one profile, and an old one redirects", () =>
    Effect.gen(function* () {
      const { profiles } = site();
      yield* profiles.create(draft("ann")).pipe(as("ann"));
      const taken = { ...draft("bob"), state: { ...draft("bob").state, path: "/@ann" } };
      expect((yield* Effect.flip(profiles.create(taken).pipe(as("bob"))))._tag).toBe("PathTaken");

      yield* profiles.update({ id: "u-ann", patch: { path: "/@annie" } }).pipe(as("ann"));
      const old = yield* profiles.resolve("/@ann").pipe(anonymous);
      expect(old).toMatchObject({ kind: "redirect", path: "/@annie" });
    }).pipe(signedIn),
  );
});

describe("the application's own accounts", () => {
  it.effect("decide who writes: the owner, staff, and no one banned", () =>
    Effect.gen(function* () {
      const { profiles } = site();
      yield* profiles.create(draft("ann")).pipe(as("ann"));
      const edit = profiles.update({ id: "u-ann", patch: { bio: "Hello" } });

      yield* edit.pipe(as("ann"));
      yield* edit.pipe(as("sam"));
      expect((yield* Effect.flip(edit.pipe(as("bob"))))._tag).toBe("Forbidden");
      expect((yield* Effect.flip(edit.pipe(as("eve"))))._tag).toBe("Unauthorized");
      expect((yield* Effect.flip(edit.pipe(as("unknown"))))._tag).toBe("Unauthorized");
    }).pipe(signedIn),
  );

  it.effect("a byline names only the profiles the reader can see, in order", () =>
    Effect.gen(function* () {
      const made = site();
      yield* made.profiles.create(draft("ann")).pipe(as("ann"));
      yield* made.profiles.create(draft("bob", "private")).pipe(as("bob"));
      const authors = ["u-bob", "u-ann", "u-gone", "u-ann"];

      const read = bylines(made, authors);
      expect(yield* read.pipe(anonymous)).toEqual(["Someone", "ann", "Someone", "ann"]);
      expect(yield* read.pipe(as("bob"))).toEqual(["bob", "ann", "Someone", "ann"]);
    }).pipe(signedIn),
  );
});
