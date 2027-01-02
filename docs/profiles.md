# Profiles, and your own accounts

Pulpit has no accounts, sign-in or sessions. It asks your application two things: who is asking, and what their role allows. This guide answers both with accounts of your own, then gives each account a public profile.

The recipe below runs in `packages/pulpit/tests/profiles.test.ts`.

## Bringing your own accounts

`@thomasfosterau/effect-auth` has to be installed, because the kernel uses its rules for who may read and its two gate errors. **You don't have to use its accounts, sessions or sign-in.** If you do use them, [`viewerFromGuards` and `accessPolicyFromGuards`](seams.md#the-viewer-the-role-axes-and-the-follower-seam) fill both parts for you.

**Who is asking** is the `viewer` effect that each type takes. Look the session up however you like, and answer with an id and a role, or with none:

```ts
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
```

- **A banned account, or an expired session, is nobody.** It reads what an anonymous visitor reads, and every write fails `Unauthorized`.
- **Keep the id for good.** Content records it as its owner and author. Never use an email address or a handle, which can change, and never give an old id to a new account.
- **The viewer is read on each operation.** If finding a session is slow, look it up once for each request and provide the result.

**What a role allows** is four questions, which must each answer no for a role they don't know:

```ts
const isStaff = (account: ViewerAccount) => account.role === "staff";
const policy: AccessPolicy = {
  canViewPrivate: isStaff, // private items and drafts
  canViewDeleted: isStaff,
  canModerate: isStaff, // change or remove other people's items
  canWriteCorpus: isStaff, // write the shared reference types
};
```

An account needs no right to change its own items: owning them is enough. For a role in one part of a site, such as a category's moderator, use [`./AreaRoles`](participation.md#arearoles).

## A profile is a content type

Make the profile an ordinary owned type, one for each account. It then has history, visibility, moderation, translations and erasure, like any other type. Keep what is private or belongs to sign-in, such as the email address, in your own accounts table.

**Give the profile its account's id.** An account then can't have two, and you can go from an author's id to their profile without a lookup. A hook holds the rule:

```ts
const ownProfile: BeforeWriteHook<never, never> = {
  name: "own-profile",
  run: ({ action, actorId, id, patch, type }) =>
    action !== "create" || Option.contains(actorId, id)
      ? Effect.succeed(patch)
      : Effect.fail(
          new WriteRejected({ type, id, action, reason: "a profile's id is its account's" }),
        ),
};

const profiles = routable(
  defineSubtype({
    type: "profiles",
    access: ownedAccess({ draft: false }),
    chain,
    leaves,
    viewer: readViewer(),
    policy,
    followers,
    hooks: Effect.succeed({ before: [ownProfile], after: [] }),
    toResource: (row) => ({ id: row.id, name: row["name"] }),
  }),
  { column: "path", paths, chain },
);

yield *
  profiles.create({
    id: Option.some(account.id),
    state: { name, path: `/@${handle}`, visibility: "public" },
  });
```

pulpit-pg's ids are UUIDs. If your account ids aren't, give each account a UUID as well and use that as its id in Pulpit.

**A handle is the profile's path** ([`./Paths`](structure.md#paths)). Two profiles can't have one handle (`PathTaken`), and a link to an old handle redirects to the new one. Check how a handle is written before you save it: one case, and no names your site uses itself, such as `/@admin`.

## Showing who wrote something

Read all the authors of a page at once, as the person reading it:

```ts
const found = yield * profiles.getMany(Array.dedupe(authorIds));
const names = Array.map(authorIds, (id) =>
  Option.match(HashMap.get(found, id), { onNone: () => "Someone", onSome: ({ name }) => name }),
);
```

- **A profile can be missing**: private, deleted, never made, or its account erased. Show a neutral name, and don't say which.
- **The same read fills other places that ask for authors**, such as the [WordPress API](wordpress.md)'s. That one is public, so read it with no viewer.
- **Crediting several authors** is a [byline](structure.md#relations), a collection of profiles. Credit gives no right to edit.

## When an account goes

- **Visibility is not a ban.** A `private` profile hides the name and the page. The account's posts stay up under their own visibility.
- **Erasing an account** is [`./Erasure`](erasure.md#erasure). List the profiles family with `disposition: ErasurePresets.ownedLeaf`, which deletes the profile with its whole history, then delete your own accounts row.
