# Participation

Participation and user-generated content: comments, reactions, write budgets, the social graph, audiences, notifications, translation lineage and external reference import.

## `./Comments`

The comments family. A comment is an ordinary owned leaf, built with `defineSubtype` with `./Moderation`'s `moderationHook` among its hooks. Edits append versions, a delete tombstones, and its history is gated like any leaf's. `defineComments` wraps it with the comment's own rules.

`CommentsDefinition.maxDepth` and `CommentListRequest.orderBy` are bare `?: T`: a caller that has no value omits the key rather than passing `undefined`.

```ts
import { defineComments } from "@thomasfosterau/pulpit/Comments";
import { moderatedColumns, moderationHook } from "@thomasfosterau/pulpit/Moderation";

const moderation = moderatedColumns(["body"]);
// commentOps = defineSubtype({ …, access: ownedAccess({ moderation: true }), hooks: Effect.succeed({ before: [moderationHook(moderation, policy)], after: [] }) })
const comments = defineComments({
  comments: commentOps,
  leaves: commentLeaves, // the comment leaf's current-version view
  targets: { posts: postOps, images: imageOps }, // each target leaf's own operations
  viewer,
  policy,
  moderation,
  authorColumn: "ownerId",
  maxDepth: 1, // the default: one level of replies; 0 is flat
});
```

- **Three read gates, all of them** (`SEC-AUTH-ENUM-001`). A comment reads to a viewer only when all three admit it; anything else is `NodeNotFound`, never `Forbidden`.
  1. **The comment leaf's own `get`**: its owned visibility, and a tombstone only to the view-deleted rung.
  2. **The moderation gate.** An unapproved comment reads only to its author and the moderate rung, so the target's owner does not see a pending comment on their own row. `canViewModerated` and `moderationListFilter` are this one rule in two readings and never disagree.
  3. **The target gate**, run through the target leaf's own `get`. A comment on a target the viewer can't read is missing to them: a private or followers-only target they aren't admitted to, or a tombstoned one. The comment's own author is no exception.
- **`listByTarget`** checks the target first (`NodeNotFound` for one the viewer can't read), then lists through the comment leaf's own list and the moderation gate. It lists either every comment on the target, the top-level ones only (`parentId: some(none)`), or one comment's replies.
- **Reply depth is `maxDepth`**, default `1`: `0` is flat, `N` nests `N` deep.
  - A reply past it fails `CommentDepthExceeded`.
  - A reply's parent must be a comment the viewer can read, on the same target.
  - Each comment stores `targetType`, `targetId`, `parentId` and `depth`, all written by `create`.
  - A `maxDepth` that isn't a non-negative safe integer throws `CommentDeclarationError` when the family is declared.
- **Stays outside the kernel:** the document grammar (prosekit-utilities), captcha and spam handling, and the UI. Reactions are [`./Reactions`](#reactions).

**Entry points:** `defineComments`, `CommentsDefinition`, `CommentOps`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Replies`

Any leaf can be a reply. `defineReplies` adds a place in a thread, and the gates that go with it, to a leaf you already have. `defineComments` is its preset for moderated comments with a depth limit.

```ts
import { defineReplies } from "@thomasfosterau/pulpit/Replies";

// A forum reply always belongs to a topic, which is a leaf of its own.
const forumReplies = defineReplies({
  replies: replyOps,
  leaves: replyLeaves,
  targets: { topics: topicOps },
  viewer,
  policy,
  moderation: { authorColumn: "ownerId", stateColumn: "moderationState" },
});

// A social post may answer nothing, another post, or an article.
const posts = defineReplies({
  replies: postOps,
  leaves: postLeaves,
  targets: { articles: articleOps },
  startsThreads: true,
  viewer,
  policy,
});

posts.create({ id, replyTo: Option.none(), state }); // starts a thread
posts.create({ id, replyTo: Option.some({ type: "posts", id: postId }), state }); // answers a post
```

- **The leaf needs four columns**, which `create` alone writes. Leave them out of the leaf's update input, because a reply never moves.

  | Column                   | A thread's start | An answer to the root | An answer to a reply   |
  | ------------------------ | ---------------- | --------------------- | ---------------------- |
  | `targetType`, `targetId` | `null`           | the root              | the root               |
  | `parentId`               | `null`           | `null`                | the reply it answers   |
  | `depth`                  | `0`              | `0`                   | the parent's, plus one |

- **You pass only the node being answered** (`replyTo`). The root and the depth come from that node, so they can't disagree with it.
- **The root is another leaf's node, or a thread's start.** `startsThreads` lets a node answer nothing. Without it, such a create fails `ReplyTargetRequired` (422).
- **Every gate must admit the viewer** (`SEC-AUTH-ENUM-001`): the leaf's own `get`, the moderation state if you pass `moderation`, and the root's own read. Anything else is `NodeNotFound`. So when a thread's start is deleted or made private, this family stops showing its replies. The leaf's own `get` and `list` don't apply the root or moderation gate.
- **Depth is unlimited** unless you pass `maxDepth`. A reply past it fails `ReplyDepthExceeded` (422).
- **Reposts and quotes** are an edge family, not replies: see [reshares](structure.md#relations).

**Entry points:** `defineReplies`, `RepliesDefinition`, `ReplyOps`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Reactions`

Reactions, after gardeneria's `social.reactions`: likes and their kin on any node.

```ts
import { defineReactions, reactionKinds } from "@thomasfosterau/pulpit/Reactions";

const reactions = defineReactions({
  type: "posts",
  kinds: reactionKinds(["like", "celebrate", "helpful", "curious", "sympathise"]),
  target: postOps, // the target leaf's `defineSubtype` operations: `get` and `getMany`
  reactions: reactionStore,
  viewer,
});

reactions.react(postId, "like"); // { replaced: Option<kind> }
reactions.tally(pageOfPostIds); // HashMap<postId, { counts, total }>
```

- **A fact beside the node**. No version chain and no history: the store keys a reaction `(node, account)`, so an account has at most one per node. `react` with another kind replaces it (and returns the kind it replaced); `unreact` hard-deletes it.
- **The kinds are the family's.** `reactionKinds(kinds)` throws `ReactionDeclarationError` at import for no kind, an empty one or a repeated one; `react` with an undeclared kind fails `InvalidReactionKind` (422). The kernel holds no list of kinds.
- **The target's read gate on every operation** (`SEC-AUTH-ENUM-001`). `react` and `unreact` on a node the viewer can't read fail `NodeNotFound`, never `Forbidden`. `tally(nodeIds)` answers only for the nodes the viewer can read (a hidden or missing one has no key; a readable one with no reaction has a zero tally), in one `getMany` and one grouped store read (`PERF-DB-001`); more than `MAX_SET_VALUES` ids reads nothing (`SEC-INPUT-003`). `mine({ limit, offset })` is the viewer's own reactions, newest first, omitting one whose node is now hidden from them.
- **Account erasure** deletes a member's reactions through the store's `eraseAccount`; no reaction operation exposes it.
- **Block and mute** suppress interaction only: a family that wants a block to stop reactions checks [`./Social`](#social)'s `interactionAllowed` before it calls `react`; a tally counts every account's reaction.

**Entry points:** `defineReactions`, `ReactionsDefinition`, `ReactionOps`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Budgets`

Write budgets: every family that takes user content needs a write throttle, and gardeneria re-adds one per family (a locked count-then-insert in the write's transaction). A budget is declared once per family and action: at most `limit` writes per account in any window of `windowSeconds`.

`WriteBudget.exempt` is a bare `?: (policy) => (account) => boolean`: omit the key for the default (the moderate rung) rather than passing `undefined`.

```ts
import * as Effect from "effect/Effect";
import { bindBudget, budgetHook, countingCounter } from "@thomasfosterau/pulpit/Budgets";

const budget = bindBudget({
  type: "comments",
  budget: { limit: 10, windowSeconds: 3600 }, // ten comments an hour
  counter: countingCounter(commentCounts), // lock the key, then count(*) over the family's own rows
  policy,
});
const comments = defineSubtype({
  // …the leaf's declaration…
  hooks: Effect.succeed({ before: [budgetHook(budget)], after: [] }),
});
const proposals = defineProposals({ /* … */ budget }); // throttles submit
const reports = defineReports({ /* … */ budget }); // throttles file
```

- **Spent inside the write.** `budgetHook(bound, actions?)` is a before hook on [the lifecycle hooks](read-model.md#hooks): it spends one write on each create (or each of the `actions` it lists), so a write over budget appends nothing, and a localised write spends once. `./Proposals`' `submit` and `./Moderation`'s report `file` take the bound budget as an opt-in `budget` and spend it as the `submit` or `file` action once the request is valid, before the row is stored. A comment family throttles through its leaf's hooks.
- **A distinct refusal.** Over budget, the write fails `WriteRejected` with the reason `RATE_LIMITED`; `isRateLimited(error)` tells it apart from every other refusal, so the wire answers 429 rather than 422.
- **Who spends.** Each account has its own budget per family and action. An account the budget's `exempt` rung admits (`(policy) => policy.canModerate` by default) spends nothing, and neither does an anonymous viewer, whom the write's own gate refuses.
- **The window** is rolling: a write counts from the instant it was made until `windowSeconds` later. The clock is Effect's `Clock`, so a test fixes it with `TestClock`.
- **Atomic by default**. `countingCounter(store)` calls `store.lock({ type, action, accountId })` before one indexed `count(*)` of the account's writes since the window opened, with the write's own row as the spend. `@thomasfosterau/pulpit-pg/Budgets`' `makeWriteCountStore` supplies the lock as `pg_advisory_xact_lock`; under READ COMMITTED, a waiter sees the preceding transaction's committed row. REPEATABLE READ and SERIALIZABLE need a counter row instead, as [Seams](seams.md#budgetcountere-r-and-writecountstoree-r-the-write-budget-counter) explains. `unlockedCountingCounter(store)` is the old check-then-act behavior, available only as an explicit opt-in with its race documented. A stateful `BudgetCounter.take` (a Durable Object or a row taken `FOR UPDATE`) remains another atomic shape.
- **A malformed budget** (a `limit` or `windowSeconds` that isn't a positive safe integer) throws `BudgetDeclarationError` when it is bound, never as an Effect failure.

**Entry points:** `WriteBudget`, `bindBudget`, `BoundBudget`, `countingCounter`, `unlockedCountingCounter`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Social`

The social graph, after gardeneria's `social.follows`: who follows, mutes and blocks whom.

`SocialDefinition.accounts` is a bare `?: AccountVisibility<R>`. Its `visible` rule gates follows and filters account lists; its optional `approvalRequired` rule names locked accounts whose follows need the target's approval. Omit `accounts` only for a fully open graph: then every signed-in account can follow every other account immediately, so `followers` protects only against anonymous and blocked readers.

```ts
import { defineSocial, socialFollowers } from "@thomasfosterau/pulpit/Social";

const social = defineSocial({ store: socialStore, viewer, accounts });
const posts = defineSubtype({ …, followers: socialFollowers(socialStore) });

social.follow(accountId); // { changed, status: "following" | "pending" }
social.followRequests(page); // the target's incoming pending requests
social.approveFollow(followerId); // the target approves; only now does access open
social.rejectFollow(followerId);
social.silencedFilter("ownerId"); // drop the authors the viewer muted or blocked
```

- **A relationship is a fact** keyed `(kind, from, to)` for `follow`, `follow_request`, `mute` and `block`: no history, asserting one twice changes nothing (`changed: false`), removing one hard-deletes it. Only the viewer writes their own (`Unauthorized` when anonymous); one with oneself is `SelfRelationship` (422). A `follow` is approved; a `follow_request` is pending and grants nothing.
- **Visibility and approval.** With `AccountVisibility`, following a hidden or missing target fails `AccountNotVisible` (404), indistinguishable from one another, and writes nothing. A visible account is immediately followable unless `approvalRequired` names it. A locked account's `follow` writes a pending request and answers `status: "pending"`; the target lists it with `followRequests`, then `approveFollow` or `rejectFollow` decides it. Approval checks the follower's visibility again. `unfollow` cancels a pending request as well as ending an approved follow. Without `AccountVisibility`, follows are immediate and open to every signed-in account.
- **A block suppresses interaction only**. While either account blocks the other, neither may follow the other (`InteractionBlocked`, 403), and blocking ends both approved follows and pending requests between them. The block check is part of the follow's write (the store's `addFollow`), and `addBlock` inserts the block and ends both follows and requests in one step, all under one lock on the account pair, so a follow racing a block never stands across it. Other modules gate an interaction (a reaction, a reply, a mention) on `interactionAllowed(a, b)`. A block hides no content by itself: `silencedFilter(column)` is the opt-in read filter a feed or thread applies, `column NOT IN` the accounts the viewer muted or blocked (through `./Filter`'s `notIn`; an unset author is kept, and the anonymous get `always`).
- **A mute is one-way and private**: it only feeds that filter.
- **Lists.** `followers` and `following` are public, newest first, `LIMIT`ed (`MAX_PAGE_LIMIT`), count approved follows only, and are shown through `AccountVisibility` when supplied. With one, a subject the viewer can't see answers exactly as an account with no relationships, and `total` is none (the store's count would include accounts the seam hides), so a page may hold fewer than `limit` rows; without one, `total` is the store's. `followRequests`, `muted` and `blocked` are the viewer's own.
- **The follower seam (`PUB-009`).** `socialFollowers(store)` is `./Viewer`'s `FollowerSeam` over approved `follow` rows alone. A pending request neither answers `isFollower` nor appears in `following`, so it reads no `followers` row. Access starts only when an open account's immediate follow or a locked account's approved follow lands, and stops when that follow ends.
- **Account erasure** deletes every relationship, pending requests included, from or to a member through the store's `eraseAccount`.

### A home timeline

The posts of the accounts a reader follows, newest first, without the ones they muted or blocked. It is one leaf's `list`:

```ts
const followers = socialFollowers(socialStore);
const newestFirst = [{ column: "createdAt", direction: "desc" }] as const;

const timeline = Effect.fn("timeline")(function* (me: string, limit: number, after: ListFilter) {
  const where = and(
    or(isIn("ownerId", followers.following(me)), eq("ownerId", me)), // and the reader's own
    yield* social.silencedFilter("ownerId"),
    after, // `always` on the first page
  );

  return yield* posts.list({
    where,
    orderBy: newestFirst,
    limit,
    offset: 0,
    total: false, // answers `more`, without counting the whole timeline
    includeDeleted: false,
  });
});

/** The rows after the last one of a page. */
const afterRow = ({ at, id }: { readonly at: Date; readonly id: string }) =>
  or(lt("createdAt", at), and(gte("createdAt", at), lte("createdAt", at), gt("id", id)));
```

- **The leaf's own read gate still applies**, so a followed account's `private` rows and drafts stay hidden, and its `followers` rows show. A pending follow shows nothing.
- **Page by the last row, not by `offset`**: new posts arrive at the top, and an offset would show the ones it pushed down twice. Keep the `id` in the cursor, since two posts can share a moment.
- **Several kinds in one timeline:** ask each leaf for `limit` rows with the same `where`, then sort them together by `createdAt` descending and `id` ascending, and keep the first `limit`. There is a next page if the merge dropped a row or any leaf answered `more`, and its cursor is the last row kept. Each page costs one query per leaf. Give every leaf a `createdAt` column with the same meaning.
- **On PostgreSQL**, pass the social store's `relations` to each leaf store (`makeLeafStores`' `relations`). A store that doesn't know the relation lists nothing.

**Entry points:** `defineSocial`, `SocialDefinition`, `SocialOps`, `AccountVisibility`, `FollowResult`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Audience`

Audiences, after in-the-dark's groups and gardeneria's `social.group_memberships`: named groups of accounts a row can be shared with, as the `group` visibility state.

```ts
import { audienceSeam, defineAudience } from "@thomasfosterau/pulpit/Audience";

const audience = defineAudience({ store: membershipStore, groups: { ownerOf }, viewer });
const posts = defineSubtype({
  …,
  access: ownedAccess({ draft: true, group: true }), // the `groupId` column names the row's group
  followers: { ...socialFollowers(socialStore), ...audienceSeam(membershipStore) },
});

audience.addMember(groupId, accountId); // { changed }; the owner or a group admin
audience.leave(groupId); // any member but the owner
audience.invite(groupId, accountId, "admin"); // { changed }; pending until the invitee accepts
audience.accept(groupId); // the invitee: the pending invitation becomes a membership
```

- **A group is the application's.** The kernel reads its owner through `GroupOwnership.ownerOf` (none: `GroupNotFound`, 404) and keeps only its memberships, keyed `(groupId, accountId)` with the role `member | admin`.
- **The owner and the admins manage members** (`addMember`, `removeMember`, `setRole`; anyone else signed in is `Forbidden`). A member may only `leave`. The owner can't leave, be removed or be re-roled (`GroupOwnerMembership`, 409). Members are added directly, by account id, or invited.
- **Invitations** are pending memberships. The owner or an admin `invite`s an account with a role (`SelfInvitation`, 422, for themselves; `AlreadyMember`, 409, for an active member; inviting again changes nothing) and may `revoke` it. The invitee alone `accept`s (the invitation becomes a membership with the invited role) or `decline`s it; anyone else has no invitation to answer (`InvitationNotFound`, 404), as does a revoked or declined one. **A pending invitee is not a member**: they read no `group` row, appear in no member list, and a pending `admin` invitation manages nothing until accepted. `invitations(groupId, page)` lists a group's pending invitations to its managers (a member gets `Forbidden`, anyone else `GroupNotFound`); `myInvitations(page)` lists the viewer's own. A direct `addMember` of an invited account supersedes the invitation.
- **The member list** is the owner's and the members'; anyone else gets `GroupNotFound`, never `Forbidden`, so it confirms no group (`SEC-AUTH-ENUM-001`). Oldest first, `LIMIT`ed (`MAX_PAGE_LIMIT`).
- **The audience is the membership rows.** `audienceSeam(store)` is the `isMember` / `groups` pair of `./Viewer`'s `FollowerSeam`; spread it into the seam a leaf or an edge family takes. The owner reads their own rows anyway; to read rows others share with the group, they need a membership too, so record one when the group is created.
- **Deleting a group**: `removeGroup` (the owner only) deletes every membership, so its `group` rows open to nobody but their owners and the view-private rung, and read as `private`. Clear the rows' group column in the same transaction (in-the-dark's `ON DELETE SET NULL`); a column naming no group reads the same.
- **Never cache-serveable.** A `group` row isn't `public`, so `isPubliclyServeable` refuses it (`CACHE-AUTH-005`).
- **Account erasure** deletes an account's memberships through the store's `eraseAccount`, with its pending invitations and the pending invitations it sent, in bounded batches. **A group the erased account owns is reassigned to the tombstone account first**, through the application's `GroupOwnerStore`, so its members keep reading its `group` rows; `GroupOwnership.ownerOf` then answers the tombstone account, which holds no membership. The erasure definition's `disposeGroups` overrides that (see [`./Erasure`](erasure.md#erasure)).

**Entry points:** `defineAudience`, `AudienceDefinition`, `AudienceOps`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./AreaRoles`

Who holds which role in one part of a site: a forum category's moderators, a group's, a section's editors. The kernel stores the assignments, so an application needs no column or check of its own for them.

```ts
import { Ladder } from "@thomasfosterau/effect-auth";
import { defineAreaRoles } from "@thomasfosterau/pulpit/AreaRoles";

const areaRoles = defineAreaRoles({
  store: areaRoleStore, // one table, keyed (area type, area id, account)
  ladder: Ladder.make(["moderator", "owner"]), // your own names, least to most privileged
  manage: "owner", // may give and take away the roles below its own
  administers: (account) => siteRoles.hasAtLeast(Option.some(account), "admin"),
  exists: (area) => categories.exists(area.id),
  viewer: CurrentViewer,
});

areaRoles.assign({ type: "category", id: "general" }, accountId, "moderator"); // { changed }
areaRoles.holds(viewer, { type: "category", id: "general" }, "moderator"); // boolean
isIn("categoryId", areaRoles.areasWhere(viewer, "category", "moderator")); // the same, for a list
```

- **An area is a type and an id.** The application owns the category or the group; `exists` says whether there is one. An account holds at most one role in an area.
- **Area roles and the site-wide role are separate.** The role on `ViewerAccount` stays the application's, and neither implies the other: `holds` answers for the area alone, a site administrator included. A stored role that has left the ladder gives no right.
- **A manager changes only roles below their own**, in the area they manage: an owner can name moderators but not a second owner, and no one can raise themselves. An administrator (`administers`) can set any role, which is how an area gets its first owner. Anyone may `resign` their own role.
- **A write names the role it read.** If someone else changed the account's role in between, nothing is written and the write fails `AreaRoleChanged` (409).
- **What an area discloses:** `list` is for an administrator or anyone with a role there. Everyone else gets `Forbidden`, the same for an area that doesn't exist (`SEC-AUTH-ENUM-001`); only an administrator gets `AreaNotFound` (404). To show a category's moderators in public, read the store in an operation of your own.
- **Deleting an area:** call `removeArea` in the same transaction, or an area made later with the same id starts with the old one's roles.
- **Account erasure** deletes the roles the account holds, in bounded batches, through the erasure definition's `areaRoles`. An area left with no owner is an administrator's to staff.

### Moderating an area

By itself the module only answers who holds what: the write and moderation gates ask the site-wide `AccessPolicy`. To let an area's moderators moderate it, give the gates an `AreaModerators`:

```ts
import { areaModerators, targetModerators } from "@thomasfosterau/pulpit/AreaRoles";

// A topic names its category in a column.
const byCategory = areaModerators({
  roles: areaRoles,
  areaType: "category",
  column: "categoryId",
  min: "moderator",
});
const topicArea = { leaves: topicLeaves, moderators: byCategory };

const topics = defineSubtype({
  // …the leaf's declaration, with access: ownedAccess({ moderation: true })…
  areaModerators: byCategory,
  hooks: Effect.succeed({ before: [moderationHook(declaration, policy, topicArea)], after: [] }),
});
const moderation = defineModeration({
  target: topics,
  declaration,
  viewer,
  policy,
  area: topicArea,
});
reviewQueueFilter(viewer, policy, "moderationState", byCategory); // the pending topics in their categories

// A comment or a report is in the area of the topic it names.
const byTopic = targetModerators({ topics: { ...topicArea, relation: "topicRows" } });
const reports = defineReports({
  target: topics,
  reports: reportStore,
  viewer,
  policy,
  moderation,
  areaModerators: byTopic,
});
```

- **What it opens.** In their area, and only there, a moderator reads unapproved rows, decides on them, and passes the leaf's write gate: edit, delete, restore and history, earlier versions included. They read and resolve the reports against rows there.
- **What stays closed.** A private row, a draft, and a `followers` or `group` row they aren't in the audience of, even in their area. So does a row in no area, and on a publish-gated leaf a head that isn't live. The site-wide rungs are unchanged.
- **Moving a row to another area is a re-review.** An approved row goes back to `pending`, whoever moves it. Deciding in the same write needs the role in both areas, so nobody can approve a row into an area they don't moderate.
- **Comments and replies:** give `targetModerators` to the comment leaf, its `moderationHook`, and `defineComments` or `defineReplies` as `areaModerators`. The target is read as it is now, so a topic that changes category takes its comments and reports with it. On a leaf whose thread starts name their area and whose replies don't, combine the two with `anyModerators`.
- **The relation** is the target leaf's view by id. In pulpit-pg it is `tableRelation(views.leaves.topics, "id")`, among the `relations` of each store that lists comments or reports, with the area role store's own. A missing relation lists nothing. Both sides of each comparison must have one column type: an area's id is `text`, a node's is `uuid`.
- **Every part is opt-in, and a part left out stays closed.** Edges, proposals and write budgets still ask the site-wide policy. Pass `areaModerators` to `searchScopeFilter` and `defineTags` too if an area's moderators should find unapproved rows there.

**Entry points:** `defineAreaRoles`, `AreaRolesDefinition`, `AreaRolesOps`, `areaModerators`, `targetModerators`, `anyModerators`, and the `AreaRoleStore` seam ([seams.md](seams.md#arearolestoree-r-the-area-role-table)). Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./ShareLinks`

Links that show a node, or an album and what is in it, to anyone who holds them. `./Audience` shares with accounts and groups; a link needs no account. A preview grant (`./Subtype`'s `publication.preview`) covers one node's unpublished version instead.

```ts
import { defineShareLinks, SHARE_LINK_HEADERS } from "@thomasfosterau/pulpit/ShareLinks";

const shareLinks = defineShareLinks({
  leaves: {
    albums: {
      ops: albumOps,
      rows: albumLeaves, // the leaf's store
      hideMetadata: (album) => album,
      collection: { store: albumItems, members: ["photos"] },
    },
    photos: { ops: photoOps, rows: photoLeaves, hideMetadata: withoutExif },
  },
  links: shareLinkStore,
  viewer: CurrentViewer,
  account: (id) => accounts.active(id), // with the role it has now; none once deleted or suspended
  actAs: (account, effect) => Effect.provideService(effect, CurrentViewer, Option.some(account)),
});

const { token, link } =
  yield * shareLinks.create("albums", albumId, { shows: "content", expiresAt });
// anyone, with no account: https://example.com/s/<token>
yield * shareLinks.open(token); // { type, resource, shows, expiresAt }
yield * shareLinks.members(token, { limit: 50, offset: 0 });
```

- **A link reads as its sharer reads now** (`SHARE-001`). A shared album shows the album as it is: items added later appear, removed ones go, and only items the sharer can still read are shown. That takes in everything they can read, so it includes their own private items and drafts, and other people's items in the album that are open to them but not to the public. If they lose access to the album, or their account goes, the link closes. Deleted nodes are never shown.
- **Making a link needs the node's write gate**, so a reader can't open someone else's followers-only post to everyone.
- **A link can be listed, given an expiry date and turned off.** `list` answers your own links, or with `target` every link to a node you may write. `setExpiry` changes your own. `revoke` deletes a link; its sharer may, and so may anyone who may write the node.
- **The token is answered once**, by `create`. The store holds only its hash, so a copy of the database opens nothing, and a lost link is replaced rather than looked up.
- **`shows` is one of three steps**, each including the one before: `content`, `metadata`, `originals`. `hideMetadata` takes a resource's metadata off for a `content` link. An original file carries its metadata, so no link offers originals and hides metadata.
- **A link that doesn't open answers one way** (`SHARE-002`): unknown, expired, turned off and hidden are all `ShareLinkNotFound`. An open one never says who shared it, or that an album has items left out. `toResource` runs with the sharer as its viewer, so take out anything it adds for the viewer alone.
- **Never cache what a link shows** (`SHARE-003`). Send `SHARE_LINK_HEADERS` with every response, images included, and bypass the resource cache.
- **Images.** `through(token, kind)` is a leaf's batch read narrowed to what the link reaches. Bind `defineRenditions` over it for the request, and name the node in the image's address:

  ```ts
  const renditions = defineRenditions({
    policy,
    references: { referencing: () => Effect.succeed([]) }, // only the node the address names
    leaves: [{ ops: shareLinks.through(token, "photos"), fileOf }],
    transform,
    uses: [
      {
        type: "albums",
        editsOf: (use) => shareLinks.dataOf(token, use.id, use.image.id),
      },
    ],
  });
  const image = { type: "photos", id };
  renditions.serve({ contentHash, width, use: { type: "albums", id: albumId, image } }); // as the album crops it
  renditions.serve({ contentHash, width, node: image }); // as it was uploaded
  ```

  A member's `data`, its crop included, is shown at every step of `shows`, and a crop hides nothing from someone who holds the link.

  For a route that serves the original, pass `{ originals: true }` to `through` and gate on `readable`.

- **Erasure.** A purge takes a node's links with it. Give the store to `defineAccountErasure` as `shareLinks`, and an erased account's links go too.
- **No password.** A token can't be guessed, but a password can, so asking for one needs a limit on attempts, which is the transport's.

**Entry points:** `defineShareLinks`, `ShareLinksDefinition`, `ShareLinkOps`, `SharedLeaf`, and the `ShareLinkStore` seam ([seams.md](seams.md#sharelinkstoree-r-the-share-link-table)). Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Notifications`

Notifications, after gardeneria's `packages/jobs/src/notifications/` queue and its `social.notification_preferences`: the kernel owns _who is told what_; the application owns _how it is delivered_ (web-push, APNs, FCM, email) and the copy.

```ts
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  commentRepliedHook,
  contentFlagged,
  defineNotifications,
  emitting,
  socialSuppression,
  subjectGateFromGet,
} from "@thomasfosterau/pulpit/Notifications";

// In the write: a comment leaf's before hooks gain the reply event…
const hooks = {
  before: [moderationHook(declaration, policy), commentRepliedHook({ outbox, authorOf })],
  after: [],
};
// …and a write that appends no version emits inside the same transaction.
const file = (input) =>
  transact(
    emitting(outbox, reports.file(input), contentFlagged({ reports: reportStore, moderators })),
  );

// Out of band: the sweep fans the outbox out.
const notifications = defineNotifications({
  outbox,
  inbox,
  preferences,
  delivery, // the application's transports
  subjects: {
    posts: subjectGateFromGet(posts.get, asRecipient),
    comments: subjectGateFromGet(comments.get, asRecipient),
  },
  suppression: Option.some(socialSuppression(socialStore)),
  defaults: { channels: ["push"], mutedKinds: [] },
  viewer,
});
const sweep = Effect.gen(function* () {
  return yield* notifications.sweep(500); // { processed, delivered, suppressed }
});
```

- **The outbox is written by the write that causes it, in its transaction.** A chain write emits through a before hook (`notificationHook`, the place `./Hooks` reserves for an outbox): a refusing hook after it, a lost race at the append or any later failure rolls the event back with the write. A write that appends no version (a report, a proposal's decision, a follow) emits through `emitting(outbox, write, derive)`, run inside the transaction that runs `write`. A draft addressed to its own actor is dropped.
- **The kernel kinds** (`KernelNotificationKind`), each a ready derivation: `comment.replied` (`commentRepliedHook`, the parent's author), `comment.moderated` (`moderationDecidedHook`, a move to `approved` or `rejected` notifies the owner), `content.flagged` (`contentFlagged`, each moderator), `proposal.decided` (`proposalDecided`, the author of an accepted or rejected proposal), `follow.created` (`followCreated`), and `mention.created` (`mentionCreatedHook`, below). An application adds its own kinds by widening `Kind`.
- **Mentions are the new ones in a write's documents**. The kernel never reads a document's grammar: the application fills the [`MentionExtractor`](seams.md#mentionextractordocument-the-mention-extractor) seam (`(document) => accountIds`), and `mentionCreatedHook({ outbox, fields, documents, extract })` on the leaf's before hooks extracts the mentions from every document the write sets in a declared field (every locale's too, on a localised leaf), subtracts those the head's documents already mention (every declared field and locale), and emits one `mention.created` per account left, the node as its subject. So an edit that keeps a mention, or moves it to another field or locale, notifies nobody again; a `restoreVersion` that brings back a mention a later edit removed notifies again, since the diff is over the head. A write whose documents are all the head's (or that sets none) reads nothing; any other reads the new and the head's documents in one `getMany`, and a hash with no stored document mentions nobody. The recipient is gated at fan-out, as every node subject is: a mention of an account that can't read the node (a private post, a draft) or that blocks or is blocked by the author is dropped there (`SEC-AUTH-ENUM-001`), and a self-mention never reaches the outbox. A sibling before hook, `mentionEdgesHook`, keeps the mention edge family (node → account) in step with the head's documents in the same transaction — an edge per newly mentioned account, a hard delete (`EDGE-002`) per mention the resulting documents drop — so "where was I mentioned" is that family's gated `./Edges` list, and `EDGE-001` on the node end keeps a mention on an unreadable node from ever being listed. The extractor seam itself is widened to [`DocumentReferencesExtractor`](seams.md#documentreferencesextractordocument-the-document-references-extractor) (`{ accounts, nodes }`), whose `nodes` half is what a backlink feature reads; `mentionsOf` / `referencesFromMentions` convert between it and `MentionExtractor`.
- **Fan-out reads the outbox oldest first, in bounded batches** (`sweep(limit)`, clamped to `MAX_PAGE_LIMIT`, `PERF-DB-001`). Per event, the recipient gets an inbox entry and a delivery on each channel they enabled, unless they muted the kind, they and the actor are muted or blocked (`socialSuppression`, `./Social`), or **they can't read the subject**: each node subject is checked through its leaf's own `get`, run as the recipient (`subjectGateFromGet`), so nobody is told about a node they can't read (`SEC-AUTH-ENUM-001`). The gate is read at fan-out, once: a subject unreadable then (a reply still `pending` review, say) is dropped for good. A node subject whose type has no declared gate is dropped (fail closed); an account subject (a new follower) is not gated.
- **At-least-once.** The batch is marked processed after its deliveries, so a sweep that stops part-way re-delivers the unprocessed events; `deliver` gets the event, whose `id` is the transport's idempotency key, and the inbox is keyed by it, so a re-run adds no second entry.
- **The inbox is the viewer's own**: `inbox({ unreadOnly, limit, offset })` newest first, `markRead(ids)` (another account's ids change nothing), `unreadCount`, and `preferences` / `setPreferences` (the declared defaults until set). Each fails `Unauthorized` when anonymous.

**Entry points:** `defineNotifications`, `NotificationsDefinition`, `NotificationOps`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Translation`

Translation lineage and staleness, after website's machine translation (`packages/jobs/src/translation/`, the `derivedFromId` lineage and the daily sweep). For a localised leaf (see [Localisation](read-model.md#subtype)).

```ts
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Translator } from "@thomasfosterau/effect-l10n/Translator";
import { defineTranslation, humanLineageHook } from "@thomasfosterau/pulpit/Translation";

const declaration = {
  type: "pages",
  columns: ["title", "body"],
  sourceLocale: "en",
  targets: ["fr", "de"],
};
const translation = defineTranslation({
  ...declaration,
  chain: pagesChain, // the leaf's VersionChain port: the sweep reads `head` / `getVersion`
  candidates, // the nodes the sweep may send to the model, by id
  documents: { body: translateBody }, // the columns that aren't plain text
  landing: { kind: "direct", update: pagesOps.update, actorId: Option.some(botId) },
  // or: { kind: "proposal", submit: botProposals.submit, hasPending }
});
const hooks = { before: [humanLineageHook(declaration)], after: [] }; // the leaf's LifecycleHooks

const nightly = Effect.gen(function* () {
  const page = yield* translation.sweep({ after: Option.none(), limit: 100 }); // { landed, skipped, conflicts, next }
  return page.next; // the cursor for the next page
}).pipe(Effect.provide(TranslatorLive)); // a Layer for effect-l10n's Translator: the application's model
```

- **Lineage is three locale columns**, `lineageColumns`: the locale it was derived from (`derivedFrom`), the revision of that locale it was made from (`derivedFromRevision`, a whole number) and the method, `human` or `machine` (`derivation`). A leaf made with [`./Leaf`](history-and-review.md#leaf) keeps them as the locale's effect-domain `Lineage`. List them in the leaf's `LocaleLevel` beside the translated columns, and only the translatable ones in the declaration's `columns`. As locale columns they travel through every write path (the `VersionChain` port's `locales`, `SubtypeOps.update`, a proposal, `restoreVersion`), and new lineage is always a new version (`VERSION-CHAIN-001/002`). `lineageOf` reads them and fails closed: a missing or malformed source, revision or method reads as an **original** locale, never stale.
- **Stale and missing.** A leaf made with `./Leaf` counts each locale's **revision**, which moves on only when that locale's text changes, and `getVersion` returns the counts as `revisions`. A derived locale is `stale` when its source's revision has moved past the one it records. The count never goes back: source text edited and then edited back to the old wording leaves its translations stale, until they are translated or saved again. `restoreVersion` does make a locale that was current at the restored version current again. A chain that returns no `revisions` has no stale locales, only missing ones. A target the node lacks, while the source locale is present, is `missing`. `pending` lists both for one keyset page of candidate nodes (`limit` clamped to `[1, MAX_PAGE_LIMIT]`), with at most two chain reads per node. A tombstoned node, a source the node dropped and a shared-column edit list nothing.
- **A privileged sweep read.** The sweep reads the chain directly, without a read gate: it is a server job that never serves what it reads. **Which nodes may reach a model is the application's**: `TranslationCandidates.nodes` is where it leaves out owned or private content it must not send to a third party.
- **Landing: per family.** `direct` writes one version per node through the leaf's hooked `update`, attributed to the bot, marked `machine`, and pinned to the head the sweep read (`expectedVersion`), so a concurrent edit is a `CONFLICT` entry, never overwritten. `proposal` submits one proposal per node through a `./Proposals` instance whose viewer is the bot, so a person reviews it. `hasPending`, when given, skips a locale whose bot proposal is still pending, so a re-run doesn't propose it twice. A refused landing is a conflict entry named by its error's tag; a column that isn't plain text and has no translator of its own is `UNTRANSLATABLE_COLUMN`, found before any of the node is sent. The translator's own failure stops the page, and a re-run from the same cursor resumes.
- **Human edits.** `humanLineageHook(declaration)` is a before hook: a write that sets a derived locale's translatable column, but no lineage column, is stamped `human`, keeping its source and revision, so a person's revision still goes stale when the source moves on. `stampHumanLineage` is the same transform for a chain-level `ChainHooks.beforeAppendLocales`.
- **The translator** is effect-l10n's `Translator` service, so one provider serves an application's messages and its content. The sweep needs it in its environment; Pulpit ships none. Each text column is one plain-text request, with the column and type as its description. A `null` or blank value is copied without one.
- **Documents.** A column holding a document (a `DocumentHash`, or inline JSON) needs a `ColumnTranslator` under its name in `documents`. It gets the source value and a `translate(text, notes?)` to send each piece through, and returns the target's value, so the model never sees the document's structure.
- **Locales** are canonical BCP 47 tags; `defineTranslation` throws `SubtypeDeclarationError` for any other in `sourceLocale` or `targets`.
- **Contribution records.** With `contributions: { record, agentOf }` on the `direct` landing, each landed locale also gets a `./Contributions` record (`translated`, as `translator`) at the version the update wrote, one per model that answered for it; `agentOf` turns the provider and model the translator reported into the record's `AgentRef`. The record is a second write, so run the sweep in a transaction where both must land together. On the `proposal` landing the records wait for a person: `submit` is given `agents`, the models by locale, for the application to keep beside the proposal; bind `recordAcceptedTranslation({ contributions, agentOf })` as the proposals' `onAccept`, and accepting records each `machine` locale of the proposal's patch (by the agent `agentOf` resolves for the proposal, dated when it was submitted) at the version the accept wrote, reviewed `reviewed` by the acceptor.

**Entry points:** `defineTranslation`, `TranslationDeclaration`, `TranslationOps`, `lineageColumns`, `lineageOf`, `lineagePatch`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).

## `./Contributions`

AI contribution records: which model did what to which version of a node, and whether a person reviewed it, so a page can disclose exactly where AI was used.

```ts
import * as Option from "effect/Option";
import { defineContributions, disclosure, toJsonLd } from "@thomasfosterau/pulpit/Contributions";

const contributions = defineContributions({ store, chain: pagesChain }); // store: the application's ContributionStore
const agent = {
  ref: "https://example.com/models/claude",
  model: "claude-…",
  provider: "anthropic",
};

yield *
  contributions.record({
    nodeId,
    version,
    scope: { _tag: "Locale", locale: "fr" },
    activity: "translated",
    role: "translator",
    agent,
  });
yield * contributions.review({ contributionId, outcome: "reviewed", by: accountId });

const records = yield * contributions.at(nodeId, liveVersion); // what applies at the version a reader sees
disclosure(records, { locale: "fr" }); // { mode: "machine-generated", digitalSourceType: Option.some(…) }
toJsonLd(pageUrl, records, { locale: "fr" }); // PROV-O + schema.org digitalSourceType
```

- **A record belongs to a version.** A `Contribution` is one act (`generated`, `translated`, `edited`, `summarised`, `transcribed`, `described`, `suggested`, `classified`) in one role (`author`, `translator`, `editor`), written once at the version it produced and never changed (`VERSION-CHAIN-001`). Its scope is the whole node, one locale, one field (shared, or a locale's) or a passage of a field (a block id or a Web Annotation selector).
- **The agent** is the application's reference (a model entity's id or IRI) plus a snapshot of the model id and provider, so a record still reads after the entity goes.
- **Reviews are appended.** `review` adds a `ContributionReview` (`reviewed` or `revised`, by whom, when); the latest one is the record's state.
- **What applies at a version is computed on read.** `at(nodeId, version)` reads the node's records up to that version and drops any a later record covers (`covers`). A record whose covered content differs between its version and the one asked for reads `revised`, with no reviewer: a person (or a later act) changed it. A record whose own version can't be read reads `revised` too, failing toward disclosure. The rest carry their latest review, or `unreviewed`. A passage is compared as its whole field.
- **Disclosure.** `disclosure(records, { locale })` rolls up into the IETF AI-Disclosure draft's modes: a record over the whole node, or the reader's whole locale, makes it `machine-generated` while unreviewed and `ai-originated` once reviewed or revised; any other visible record makes it `ai-modified`; none, `none`. A record on another locale doesn't count. `digitalSourceType` is IPTC's `trainedAlgorithmicMedia` or `compositeWithTrainedAlgorithmicMedia`. `toJsonLd` emits the records as PROV-O activities with a qualified association to the `prov:SoftwareAgent` and its `prov:hadRole`.
- **A privileged read.** `at` reads the chain without a gate, like the translation sweep: gate the node before serving what it returns.

**Entry points:** `defineContributions`, `ContributionStore`, `disclosure`, `toJsonLd`, `effectiveAt`, `covers`; `./Translation`'s `recordAcceptedTranslation` for accepted proposals. Each export's contract is in its TSDoc.

## `./ReferenceImport`

External reference import, after preferenceflow's ingestion writer (`packages/jobs/src/apply/write.ts`: the upsert on an external id, the per-column `UpdateMode`, an admin's pre-attached id), gardeneria's reconcile jobs and website's Wikidata reconciliation: reference content that comes from outside, merged with curated edits.

```ts
import * as Effect from "effect/Effect";
import { defineReferenceImport } from "@thomasfosterau/pulpit/ReferenceImport";

const parties = defineReferenceImport({
  leaf: partiesDefinition, // the reference leaf's own `SubtypeDefinition`
  ids: externalIds, // its `ExternalIdStore`
  authorities: ["aec", "wikidata"],
  actor: { id: ingestBotId, role: "contributor" }, // at the leaf's corpus-write rung
  fields: { name: "overwrite", abbreviation: "coalesce", colour: "curated-wins" },
});

const nightly = Effect.gen(function* () {
  // An admin links a curated node first, so the feed updates it instead of duplicating it.
  yield* parties.attach({ authority: "aec", externalId: "36", id: curatedGreensId });
  const summary = yield* parties.run({ authority: "aec", records: feedPage }); // ≤ MAX_IMPORT_BATCH
  return summary; // { created, updated, unchanged, written, conflicts }
});
```

- **Ordinary chain writes, made as the actor.** `run` rebinds the leaf's own `defineSubtype` operations to the declared actor (a bot account), so the leaf's gates and before hooks apply and every version records the actor: a `create` for an id that names no node (the id is minted and linked before the create), an `update` with the head it read as its expected version otherwise. No version is rewritten (`VERSION-CHAIN-001/002`), and a tombstoned node is never written over (`VERSION-CHAIN-006`). The declaration throws `ReferenceImportDeclarationError` for a leaf that isn't reference data, an actor below its corpus-write rung, no authority or a repeated one, and a field the view lacks.
- **Merge modes**, per declared field; a key the record omits always carries the node's value forward:
  - `overwrite`: the feed's value, `null` included;
  - `coalesce`: the feed's value, except that `null` keeps the node's;
  - `curated-wins`: the feed's value unless the field is **curated**, meaning its value on the node differs from what the last import of this id sent (the link's baseline, kept by the `ExternalIdStore`), so someone else changed it since. With no baseline for the field (a pre-attached id), any present, non-`null` value is curated. The baseline is the feed's own record: the chain's read seam reports no actor per version, and replaying the history per field would be unbounded.
- **No-op detection.** A record whose merged state equals the head appends nothing (`unchanged`); a re-import of identical data writes no version.
- **One external id, one node.** Within a family an `(authority, externalId)` pair names one node and a node has at most one id per authority. `attach` (the leaf's write gate for that node, as the request's viewer) links an existing node, and fails `ExternalIdTaken` when either side is already linked otherwise.
- **A batch, and its conflicts.** At most `MAX_IMPORT_BATCH` records (`PERF-DB-001`; `ImportBatchTooLarge` otherwise, and `UnknownAuthority` for an undeclared authority, both before anything is read), their links read in one `lookup`, the records written in order. A record that loses a race (`StaleVersion`, `VersionConflict`), meets a tombstone, is refused by a before hook (`WriteRejected`), loses a link race or repeats an earlier id is a conflict entry with its reason (`stale`, `deleted`, `rejected`, `taken`, `duplicate`), never a failed batch. Run each batch in one transaction.
- **No cache write-through.** The import writes through the operations, not `subtypeHandlers`: evict each `written` entry's `(id, version)` from the resource cache once the batch commits.

**Entry points:** `defineReferenceImport`, `ReferenceImportDefinition`, `ReferenceImportOps`. Each export's contract, error channel and invariant IDs are in its TSDoc (`vp run -r docgen`).
