/**
 * `./Discovery` against the in-memory seams.
 *
 * - What is discoverable: for every visibility × draft × moderation state ×
 *   tombstone × path cell of an owned leaf, the feed and the sitemap list a
 *   row exactly when it is `public`, not a draft, `approved`, live and has a
 *   canonical path (`SEC-AUTH-ENUM-001`, `CACHE-AUTH-005`).
 * - A publish-gated leaf lists its live version, never the head; a node
 *   never published, unpublished, or published only at a future stamp is
 *   not listed.
 * - Keyset paging: every page size walks the same order with no node
 *   skipped or repeated, ties and `NULL` keys included, and a page the
 *   guards thin still carries the cursor on.
 * - A localised leaf: every listed `(node, locale)` exactly
 *   once in the feed and the sitemap, for every page size; a locale only
 *   the unpublished head carries is not listed; the per-locale feed; the
 *   sitemap's alternates, complete even when a page would end inside a
 *   node.
 * - The declaration's refusals, and the purge hint per write.
 *
 * @module tests/discovery
 */

import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as TestClock from "effect/testing/TestClock";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import {
  defineDiscovery,
  defineRecentChanges,
  type DiscoveryItem,
  lastModified,
  purgeHintHook,
  type DiscoveryCursor,
  type DiscoveryPage,
  type DiscoveryRequest,
  type PurgeHint,
  type RecentChangesCursor,
  type RecentChangesPage,
  type RecentChangesRequest,
} from "../src/Discovery.ts";
import { ownedAccess } from "../src/Access.ts";
import { defineLocaleLevel } from "../src/Localisation.ts";
import {
  defineSubtype,
  type LeafRow,
  type SubtypeDefinition,
  type SubtypeOps,
} from "../src/Subtype.ts";
import type { Viewer, ViewerAccount } from "../src/Viewer.ts";
import {
  makeInMemoryVersionChain,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryPathStore,
  makeInMemoryPublication,
} from "../src/testing.ts";
import type { ChainState, WriteAction } from "../src/VersionChain.ts";
import { follower, gardeneriaPolicy, member, NOW } from "./fixtures.ts";

const as = (account: ViewerAccount): Viewer => Option.some(account);

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.andThen(TestClock.setTime(NOW.getTime()), effect);

/** The JSON:API shape the serveability guard reads. */
interface Resource {
  readonly id: string;
  readonly attributes: { readonly [column: string]: LeafRow[string] };
}

const toResource = (row: LeafRow): Resource => {
  const { id, version: _version, action: _action, ...attributes } = row;
  return { id, attributes };
};

const project = (resource: Resource) => ({
  // A localised leaf's shared row carries no title: its titles are the locales'.
  title: Option.getOrElse(
    Option.liftPredicate(resource.attributes["title"], Predicate.isString),
    () => "",
  ),
  summary: Option.none<string>(),
  image: Option.none<{ readonly url: string; readonly alt: Option.Option<string> }>(),
  schemaType: "Article",
  published: Option.liftPredicate(
    resource.attributes["publishedAt"],
    (value) => value instanceof Date,
  ),
  modified: Option.none<Date>(),
});

const at = (minutes: number) =>
  DateTime.toDate(DateTime.makeUnsafe(NOW.getTime() - minutes * 60_000));

/** An owned leaf with the draft and moderation axes, its stores, and an actor switch. */
const fixture = (options: {
  readonly gated: boolean;
  readonly sortable: Option.Option<ReadonlyArray<string>>;
  readonly type?: string;
}) => {
  const type = options.type ?? "posts";
  const chain = makeInMemoryVersionChain(type);
  const heads = makeInMemoryLeafStore(chain, {
    columns: ["title", "visibility", "draft", "moderationState", "createdAt", "publishedAt"],
  });
  const publication = makeInMemoryPublication({ chain, leaves: heads, now: NOW });
  const paths = makeInMemoryPathStore();
  let viewer: Viewer = as(member);
  const base: SubtypeDefinition<LeafRow, Resource, never, never> = {
    type,
    access: ownedAccess({ draft: true, moderation: true }),
    chain,
    leaves: options.gated ? publication.leaves : heads,
    viewer: Effect.sync(() => viewer),
    policy: gardeneriaPolicy,
    followers: makeInMemoryFollowers([[follower.id, [member.id]]]),
    toResource,
  };
  const sorted = Option.match(options.sortable, {
    onNone: () => base,
    onSome: (sortable) => ({ ...base, sortable }),
  });
  const leaf = options.gated
    ? { ...sorted, publication: { live: publication.live, facts: publication.facts } }
    : sorted;
  const ops = defineSubtype(leaf);
  const create = (
    id: string,
    state: ChainState,
    path: Option.Option<string> = Option.some(`/${id}`),
  ) =>
    Effect.gen(function* () {
      viewer = as(member);
      yield* ops.create({ id: Option.some(id), state });
      yield* Effect.forEach(Option.toArray(path), (claimed) => paths.claim(id, claimed), {
        concurrency: 1,
      });
    });
  return { leaf, ops, paths, create, publication };
};

/** `request` resuming after `after`; none, the first page. */
const afterCursor = (
  request: Omit<DiscoveryRequest, "after">,
  after: Option.Option<DiscoveryCursor>,
): DiscoveryRequest =>
  Option.match(after, {
    onNone: () => request,
    onSome: (cursor) => ({ ...request, after: cursor }),
  });

/** Walk every page of a read, `limit` at a time. */
const walk = (
  read: (request: DiscoveryRequest) => Effect.Effect<DiscoveryPage<Resource>>,
  limit: number,
  after: Option.Option<DiscoveryCursor> = Option.none(),
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.flatMap(read(afterCursor({ limit }, after)), (page) => {
    const ids = Array.map(page.items, (item) => item.id);
    return Option.isNone(page.next)
      ? Effect.succeed(ids)
      : Effect.map(walk(read, limit, page.next), (rest) => [...ids, ...rest]);
  });

const walkRecent = (
  read: (request: RecentChangesRequest) => Effect.Effect<RecentChangesPage<Resource>>,
  limit: number,
  excludeMinor = false,
  after: Option.Option<RecentChangesCursor> = Option.none(),
): Effect.Effect<RecentChangesPage<Resource>["items"]> =>
  Effect.flatMap(
    read({
      limit,
      excludeMinor,
      ...Option.match(after, {
        onNone: () => ({}),
        onSome: (cursor) => ({ after: cursor }),
      }),
    }),
    (page) =>
      Option.isNone(page.next)
        ? Effect.succeed(page.items)
        : Effect.map(walkRecent(read, limit, excludeMinor, page.next), (rest) => [
            ...page.items,
            ...rest,
          ]),
  );

describe("what is discoverable (an owned leaf)", () => {
  const cells = Array.flatMap(["public", "followers", "private"] as const, (visibility) =>
    Array.flatMap([false, true], (draft) =>
      Array.flatMap(["approved", "pending", "rejected"] as const, (moderationState) =>
        Array.flatMap([false, true], (tombstoned) =>
          Array.map([false, true], (pathed) => ({
            visibility,
            draft,
            moderationState,
            tombstoned,
            pathed,
          })),
        ),
      ),
    ),
  );
  const idOf = (cell: (typeof cells)[number]) =>
    `n-${cell.visibility}-${String(cell.draft)}-${cell.moderationState}-${String(cell.tombstoned)}-${String(cell.pathed)}`;
  const expected = Array.map(
    Array.filter(
      cells,
      (cell) =>
        cell.visibility === "public" &&
        !cell.draft &&
        cell.moderationState === "approved" &&
        !cell.tombstoned &&
        cell.pathed,
    ),
    idOf,
  );

  const seed = Effect.fn("seed")(function* () {
    const { leaf, ops, paths, create } = fixture({ gated: false, sortable: Option.none() });
    yield* Effect.forEach(
      cells,
      (cell, index) =>
        Effect.gen(function* () {
          const id = idOf(cell);
          yield* create(
            id,
            {
              title: id,
              visibility: cell.visibility,
              draft: cell.draft,
              moderationState: cell.moderationState,
              createdAt: at(index),
            },
            cell.pathed ? Option.some(`/${id}`) : Option.none(),
          );
          if (cell.tombstoned) yield* ops.delete(id);
        }),
      { concurrency: 1 },
    );

    return defineDiscovery({ leaf, paths, feedColumn: "createdAt", project });
  });

  it.effect(
    "the feed lists exactly the public, published, approved, live, routable rows, newest first",
    () =>
      Effect.gen(function* () {
        const ids = yield* run(Effect.flatMap(seed(), (discovery) => walk(discovery.feed, 1000)));
        // Seeded oldest-last, so newest first is seed order.
        expect(ids).toEqual(expected);
      }),
  );

  it.effect("the sitemap lists the same rows, by id", () =>
    Effect.gen(function* () {
      const ids = yield* run(Effect.flatMap(seed(), (discovery) => walk(discovery.sitemap, 1000)));
      expect(ids).toEqual(
        Array.sort(expected, (left: string, right: string) =>
          left < right ? -1 : left > right ? 1 : 0,
        ),
      );
    }),
  );

  it.effect.each([1, 2, 3, 7, Number.NaN, Number.POSITIVE_INFINITY])(
    "every page size walks the same nodes (limit %i)",
    (limit) =>
      Effect.gen(function* () {
        const [feed, sitemap] = yield* run(
          Effect.flatMap(seed(), (discovery) =>
            Effect.all([walk(discovery.feed, limit), walk(discovery.sitemap, limit)], {
              concurrency: 1,
            }),
          ),
        );
        expect(feed).toEqual(expected);
        expect(Array.dedupe(sitemap)).toEqual(sitemap);
        expect(
          Array.sort(sitemap, (left: string, right: string) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        ).toEqual(sitemap);
        expect(sitemap.length).toBe(expected.length);
      }),
  );

  it.effect("an item carries its canonical path and projected metadata", () =>
    Effect.gen(function* () {
      const page = yield* run(
        Effect.flatMap(seed(), (discovery) => discovery.feed({ limit: 1000 })),
      );
      const [item] = page.items;
      expect(item?.path).toBe(`/${expected[0]}`);
      expect(item?.metadata.title).toBe(expected[0]);
      expect(item?.type).toBe("posts");
    }),
  );
});

describe("keyset paging", () => {
  it.effect.each([1, 2, 3, 5])(
    "ties and NULL keys never skip or repeat a node (limit %i)",
    (limit) =>
      Effect.gen(function* () {
        const ids = yield* run(
          Effect.gen(function* () {
            const { leaf, paths, create } = fixture({ gated: false, sortable: Option.none() });
            const keys = [at(1), at(1), null, at(2), at(1), null, at(3)];
            yield* Effect.forEach(
              keys,
              (createdAt, index) =>
                create(`k-${String(index)}`, {
                  title: "t",
                  visibility: "public",
                  draft: false,
                  moderationState: "approved",
                  createdAt,
                }),
              { concurrency: 1 },
            );
            return yield* walk(
              defineDiscovery({ leaf, paths, feedColumn: "createdAt", project }).feed,
              limit,
            );
          }),
        );
        // Newest first, `id` ascending among ties, NULLs last.
        expect(ids).toEqual(["k-0", "k-1", "k-4", "k-3", "k-6", "k-2", "k-5"]);
      }),
  );

  it.effect("a page the guards thin still carries the cursor on", () =>
    Effect.gen(function* () {
      const pages = yield* run(
        Effect.gen(function* () {
          const { leaf, paths, create } = fixture({ gated: false, sortable: Option.none() });
          yield* Effect.forEach(
            [0, 1, 2],
            (index) =>
              create(
                `g-${String(index)}`,
                {
                  title: "t",
                  visibility: "public",
                  draft: false,
                  moderationState: "approved",
                  createdAt: at(index),
                },
                index === 0 ? Option.none() : Option.some(`/g-${String(index)}`),
              ),
            { concurrency: 1 },
          );
          const discovery = defineDiscovery({ leaf, paths, feedColumn: "createdAt", project });
          const first = yield* discovery.feed({ limit: 1 });
          const second = yield* discovery.feed(afterCursor({ limit: 1 }, first.next));

          return { first, second };
        }),
      );
      expect(pages.first.items).toEqual([]);
      expect(Option.isSome(pages.first.next)).toBe(true);
      expect(Array.map(pages.second.items, (item) => item.id)).toEqual(["g-1"]);
    }),
  );

  it.effect("feed and sitemap ask the leaf for more without an exact total", () =>
    Effect.gen(function* () {
      const { leaf, paths, create } = fixture({ gated: false, sortable: Option.none() });
      yield* create("a", { ...publicState("a"), createdAt: at(1) });
      yield* create("b", { ...publicState("b"), createdAt: at(0) });
      const requests: Array<Option.Option<boolean>> = [];
      const leaves = leaf.leaves;
      const spied: typeof leaf = {
        ...leaf,
        leaves: {
          ...leaves,
          list: (query: Parameters<typeof leaves.list>[0]) => {
            requests.push(Option.fromNullishOr(query.total));
            return leaves.list(query);
          },
        },
      };
      const discovery = defineDiscovery({ leaf: spied, paths, feedColumn: "createdAt", project });
      yield* discovery.feed({ limit: 1 });
      yield* discovery.sitemap({ limit: 1 });
      expect(requests).toEqual([Option.some(false), Option.some(false)]);
    }),
  );
});

describe("canonical path reads", () => {
  it.effect("reads one batch per feed and sitemap page, with no per-item fallback", () =>
    Effect.gen(function* () {
      const { leaf, paths: inner, create } = fixture({ gated: false, sortable: Option.none() });
      yield* Effect.forEach(
        ["a", "b", "c"],
        (id, index) => create(id, { ...publicState(id), createdAt: at(index) }),
        { concurrency: 1 },
      );
      const batches: Array<ReadonlyArray<string>> = [];
      let singles = 0;
      const paths = {
        ...inner,
        canonicalOf: (id: string) =>
          Effect.suspend(() => {
            singles += 1;
            return inner.canonicalOf(id);
          }),
        canonicalOfMany: (ids: ReadonlyArray<string>) =>
          Effect.suspend(() => {
            batches.push(ids);
            return inner.canonicalOfMany(ids);
          }),
      };
      const discovery = defineDiscovery({ leaf, paths, feedColumn: "createdAt", project });
      const [feed, sitemap] = yield* run(
        Effect.all([discovery.feed({ limit: 3 }), discovery.sitemap({ limit: 3 })], {
          concurrency: 1,
        }),
      );
      expect([feed.items.length, sitemap.items.length]).toEqual([3, 3]);
      expect(batches).toHaveLength(2);
      expect(batches.every((ids) => ids.length === 3)).toBe(true);
      expect(singles).toBe(0);
    }),
  );

  it.effect("retains the per-id fallback for a store without a batch read", () =>
    Effect.gen(function* () {
      const { leaf, paths: inner, create } = fixture({ gated: false, sortable: Option.none() });
      yield* Effect.forEach(
        ["a", "b", "c"],
        (id, index) => create(id, { ...publicState(id), createdAt: at(index) }),
        { concurrency: 1 },
      );
      const { canonicalOfMany: _omitted, ...base } = inner;
      let singles = 0;
      const paths = {
        ...base,
        canonicalOf: (id: string) =>
          Effect.suspend(() => {
            singles += 1;
            return inner.canonicalOf(id);
          }),
      };
      const page = yield* run(
        defineDiscovery({ leaf, paths, feedColumn: "createdAt", project }).feed({ limit: 3 }),
      );
      expect(Array.map(page.items, (item) => item.path)).toEqual(["/a", "/b", "/c"]);
      expect(singles).toBe(3);
    }),
  );
});

const publicState = (title: string) => ({
  title,
  visibility: "public",
  draft: false,
  moderationState: "approved",
});

describe("a publish-gated leaf", () => {
  it.effect("lists the live version, never the head, and nothing unpublished or scheduled", () =>
    Effect.gen(function* () {
      const page = yield* run(
        Effect.gen(function* () {
          const { leaf, ops, paths, create } = fixture({ gated: true, sortable: Option.none() });
          const lifecycle = yield* Effect.fromOption(ops.publication);
          yield* create("live", publicState("live v0"));
          yield* lifecycle.publish("live", { at: at(10) });
          yield* ops.update({ id: "live", patch: { title: "unpublished head" } });
          yield* create("never", publicState("never"));
          yield* create("scheduled", publicState("scheduled"));
          yield* lifecycle.publish("scheduled", { at: at(-1) });
          yield* create("withdrawn", publicState("withdrawn"));
          yield* lifecycle.publish("withdrawn", { at: at(5) });
          yield* lifecycle.unpublish("withdrawn");
          return yield* defineDiscovery({ leaf, paths, feedColumn: "publishedAt", project }).feed({
            limit: 10,
          });
        }),
      );
      expect(Array.map(page.items, (item) => item.id)).toEqual(["live"]);
      expect(page.items[0]?.metadata.title).toBe("live v0");
      expect(
        Option.getOrUndefined(
          Option.flatMap(Array.head(page.items), (item) => lastModified(item.metadata)),
        )?.getTime(),
      ).toBe(at(10).getTime());
    }),
  );
});

describe("the declaration", () => {
  it.effect("a feed column the leaf can't sort by is a defect", () =>
    Effect.gen(function* () {
      const exit = yield* run(
        Effect.exit(
          Effect.suspend(() => {
            const { leaf, paths } = fixture({ gated: false, sortable: Option.some([]) });
            return defineDiscovery({ leaf, paths, feedColumn: "createdAt", project }).feed({
              limit: 1,
            });
          }),
        ),
      );
      expect(exit._tag).toBe("Failure");
    }),
  );

  it.effect("a feed column holding a value that doesn't order is a defect", () =>
    Effect.gen(function* () {
      const exit = yield* run(
        Effect.exit(
          Effect.gen(function* () {
            const { leaf, paths, create } = fixture({ gated: false, sortable: Option.none() });
            yield* Effect.forEach(
              ["a", "b"],
              (id) =>
                create(id, {
                  title: "t",
                  visibility: "public",
                  draft: false,
                  moderationState: "approved",
                  createdAt: at(1),
                }),
              { concurrency: 1 },
            );
            return yield* defineDiscovery({ leaf, paths, feedColumn: "draft", project }).feed({
              limit: 1,
            });
          }),
        ),
      );
      expect(exit._tag).toBe("Failure");
    }),
  );

  it.effect("a declared serveable guard replaces the leaf's posture", () =>
    Effect.gen(function* () {
      const page = yield* run(
        Effect.gen(function* () {
          const { leaf, paths, create } = fixture({ gated: false, sortable: Option.none() });
          yield* create("a", {
            title: "keep",
            visibility: "public",
            draft: false,
            moderationState: "approved",
            createdAt: at(1),
          });
          yield* create("b", {
            title: "drop",
            visibility: "public",
            draft: false,
            moderationState: "approved",
            createdAt: at(2),
          });
          return yield* defineDiscovery({
            leaf,
            paths,
            feedColumn: "createdAt",
            project,
            serveable: (resource) => resource.attributes["title"] === "keep",
          }).sitemap({ limit: 10 });
        }),
      );
      expect(Array.map(page.items, (item) => item.id)).toEqual(["a"]);
    }),
  );
});

describe("purgeHintHook", () => {
  const actions: ReadonlyArray<WriteAction> = [
    "create",
    "update",
    "delete",
    "restore",
    "restoreVersion",
    "publish",
    "unpublish",
  ];
  const cases = Array.flatMap([false, true], (publishGated) =>
    Array.map(actions, (action) => ({
      label: `${publishGated ? "gated" : "ungated"} ${action}`,
      publishGated,
      action,
      purges: !publishGated || (action !== "create" && action !== "update"),
    })),
  );

  it.effect.each(cases)("$label", ({ publishGated, action, purges }) =>
    Effect.gen(function* () {
      const emitted = yield* run(
        Effect.gen(function* () {
          const hints = yield* Effect.sync(() => Array.empty<PurgeHint>());
          const collected: Array<PurgeHint> = [...hints];
          const hook = purgeHintHook<Resource>({
            publishGated,
            emit: (hint) => Effect.sync(() => void collected.push(hint)),
          });
          yield* hook.run({
            type: "posts",
            action,
            write: { id: "p-1", version: 2n },
            resource: Option.none(),
            publication: Option.none(),
          });

          return collected;
        }),
      );
      expect(emitted).toEqual(
        purges ? [{ type: "posts", id: "p-1", tags: ["discovery:posts", "node:posts:p-1"] }] : [],
      );
    }),
  );
});
const pair = (item: DiscoveryItem<Resource>) =>
  `${item.id}:${Option.getOrElse(item.locale, () => "-")}`;

// ── A localised leaf ─────────────────────────────────────

describe("a localised leaf", () => {
  /** A localised, publish-gated owned leaf and its discovery. */
  const site = Effect.fn("site")(function* () {
    const chain = makeInMemoryVersionChain("posts");
    const heads = makeInMemoryLeafStore(chain, {
      columns: ["title", "visibility", "draft", "createdAt"],
      localised: true,
    });
    const publication = makeInMemoryPublication({ chain, leaves: heads, now: NOW });
    const paths = makeInMemoryPathStore();
    const leaf: SubtypeDefinition<LeafRow, Resource, never, never> = {
      type: "posts",
      access: ownedAccess({ draft: true }),
      chain,
      leaves: publication.leaves,
      viewer: Effect.succeed(as(member)),
      policy: gardeneriaPolicy,
      followers: makeInMemoryFollowers([]),
      toResource,
      locales: defineLocaleLevel({ columns: ["title"] }),
      publication: { live: publication.live, facts: publication.facts },
    };
    const ops: SubtypeOps<Resource, never, never> = defineSubtype(leaf);
    const publish = (id: string, when: Option.Option<Date> = Option.none()) =>
      Effect.flatMap(Effect.fromOption(ops.publication), (live) =>
        live.publish(
          id,
          Option.match(when, { onNone: () => ({}), onSome: (stamp) => ({ at: stamp }) }),
        ),
      );
    const node = (
      id: string,
      locales: ReadonlyArray<string>,
      minutes: number,
      visibility: "public" | "private" = "public",
    ) =>
      Effect.gen(function* () {
        yield* ops.create({
          id: Option.some(id),
          state: { visibility, draft: false, createdAt: at(minutes) },
          locales: Record.fromEntries(
            Array.map(locales, (tag) => [tag, { title: `${id}-${tag}` }]),
          ),
        });
        yield* paths.claim(id, `/${id}`);
      });
    // a and c tie on the feed key; d carries no locale; e gains `fr` only in
    // its unpublished head; f is private; g is scheduled for later.
    yield* node("a", ["en", "fr"], 5);
    yield* node("b", ["en"], 3);
    yield* node("c", ["de", "en", "fr"], 5);
    yield* node("d", [], 1);
    yield* node("e", ["en"], 2);
    yield* node("f", ["en", "fr"], 4, "private");
    yield* node("g", ["en"], 6);
    yield* Effect.forEach(["a", "b", "c", "d", "e", "f"], (id) => publish(id), { concurrency: 1 });
    yield* publish("g", Option.some(DateTime.toDate(DateTime.makeUnsafe(NOW.getTime() + 60_000))));
    yield* ops.update({ id: "e", patch: {}, locales: { fr: { title: "e-fr" } } });

    return defineDiscovery({ leaf, paths, feedColumn: "createdAt", project });
  });
  /** Walk every page of a read, `limit` at a time, keeping each item. */
  const walkItems = (
    read: (request: DiscoveryRequest) => Effect.Effect<DiscoveryPage<Resource>>,
    request: Omit<DiscoveryRequest, "after">,
    after: Option.Option<DiscoveryCursor> = Option.none(),
  ): Effect.Effect<ReadonlyArray<DiscoveryItem<Resource>>> =>
    Effect.flatMap(read(afterCursor(request, after)), (page) =>
      Option.isNone(page.next)
        ? Effect.succeed(page.items)
        : Effect.map(walkItems(read, request, page.next), (rest) => [...page.items, ...rest]),
    );

  // Newest first by createdAt (d, e, b, then the a / c tie), the tie by locale, then node.
  const feedOrder = ["d:-", "e:en", "b:en", "c:de", "a:en", "c:en", "a:fr", "c:fr"];

  it.effect.each([1, 2, 3, 1000])(
    "the feed lists every live (node, locale) once, %i at a time",
    (limit) =>
      Effect.gen(function* () {
        const items = yield* run(
          Effect.flatMap(site(), (discovery) => walkItems(discovery.feed, { limit })),
        );
        // A page may end inside a node's locales, and on a tie, without a skip or a repeat.
        expect(Array.map(items, pair)).toEqual(feedOrder);
        expect(Array.every(items, (item) => Array.isReadonlyArrayEmpty(item.alternates))).toBe(
          true,
        );
      }),
  );

  it.effect(
    "a locale only the unpublished head carries is not listed, nor a private or scheduled node",
    () =>
      Effect.gen(function* () {
        const items = yield* run(
          Effect.flatMap(site(), (discovery) => walkItems(discovery.feed, { limit: 1000 })),
        );
        const listed = Array.map(items, pair);
        expect(listed).not.toContain("e:fr");
        expect(
          Array.filter(listed, (value) => value.startsWith("f:") || value.startsWith("g:")),
        ).toEqual([]);
      }),
  );

  it.effect("the per-locale feed lists one language", () =>
    Effect.gen(function* () {
      const items = yield* run(
        Effect.flatMap(site(), (discovery) =>
          walkItems(discovery.feed, { limit: 1, locale: "fr" }),
        ),
      );
      expect(Array.map(items, pair)).toEqual(["a:fr", "c:fr"]);
    }),
  );

  const sitemapAlternates = {
    "a:en": ["fr"],
    "a:fr": ["en"],
    "b:en": [],
    "c:de": ["en", "fr"],
    "c:en": ["de", "fr"],
    "c:fr": ["de", "en"],
    "d:-": [],
    "e:en": [],
  };

  it.effect.each([1, 2, 3, 4, 1000])(
    "the sitemap lists each node's locales once with complete alternates, %i at a time",
    (limit) =>
      Effect.gen(function* () {
        const items = yield* run(
          Effect.flatMap(site(), (discovery) => walkItems(discovery.sitemap, { limit })),
        );
        expect(Array.sort(Array.map(items, pair), Order.String)).toEqual(
          Record.keys(sitemapAlternates),
        );
        expect(
          Record.fromEntries(Array.map(items, (item) => [pair(item), item.alternates])),
        ).toEqual(sitemapAlternates);
        expect(Array.every(items, (item) => item.path === `/${item.id}`)).toBe(true);
      }),
  );

  it.effect("a sitemap page never splits a node's locales", () =>
    Effect.gen(function* () {
      const two = yield* run(
        Effect.flatMap(site(), (discovery) => discovery.sitemap({ limit: 2 })),
      );
      // a's two locales fill the page; the next page starts after a.
      expect(Array.map(two.items, pair)).toEqual(["a:en", "a:fr"]);
      expect(Option.map(two.next, (cursor) => cursor.id)).toEqual(Option.some("a"));
      const three = yield* run(
        Effect.flatMap(site(), (discovery) => discovery.sitemap({ limit: 4 })),
      );
      // a, b and part of c fit four rows: the page ends before c, which the next page holds whole.
      expect(Array.map(three.items, pair)).toEqual(["a:en", "a:fr", "b:en"]);
      const one = yield* run(
        Effect.flatMap(site(), (discovery) => discovery.sitemap({ limit: 1 })),
      );
      // A page holding only one node holds all of its locales, past the limit.
      expect(Array.sort(Array.map(one.items, pair), Order.String)).toEqual(["a:en", "a:fr"]);
    }),
  );

  it.effect.each([1, 2, 3, 1000])(
    "recent changes keeps each live version's locales together, %i at a time",
    (limit) =>
      Effect.gen(function* () {
        const items = yield* run(
          Effect.flatMap(site(), (discovery) =>
            walkRecent(defineRecentChanges([discovery]).changes, limit),
          ),
        );
        expect(Array.map(items, pair)).toEqual([
          "a:en",
          "a:fr",
          "b:en",
          "c:de",
          "c:en",
          "c:fr",
          "d:-",
          "e:en",
        ]);
      }),
  );
});

describe("site-wide recent changes", () => {
  type Item = RecentChangesPage<Resource>["items"][number];
  const key = (item: Item) => `${item.type}:${item.id}@${item.version}`;

  const seed = Effect.fn("recentChanges.seed")(function* () {
    const posts = fixture({ gated: false, sortable: Option.none(), type: "posts" });
    const pages = fixture({ gated: false, sortable: Option.none(), type: "pages" });
    yield* posts.create("a", { ...publicState("A v0"), createdAt: at(5) });
    yield* posts.ops.update({
      id: "a",
      patch: { title: "A v1" },
      changeNote: "A edit",
    });
    yield* posts.ops.update({
      id: "a",
      patch: { title: "A typo" },
      changeNote: "Typo",
      minor: true,
    });
    yield* pages.create("b", { ...publicState("B v0"), createdAt: at(4) });
    yield* pages.ops.update({
      id: "b",
      patch: { title: "B v1" },
      changeNote: "B edit",
    });

    const postDiscovery = defineDiscovery({
      leaf: posts.leaf,
      paths: posts.paths,
      feedColumn: "createdAt",
      project,
    });
    const pageDiscovery = defineDiscovery({
      leaf: pages.leaf,
      paths: pages.paths,
      feedColumn: "createdAt",
      project,
    });
    return defineRecentChanges([postDiscovery, pageDiscovery]);
  });

  it.effect.each([1, 2, 3])("merges every family newest first, %i at a time", (limit) =>
    Effect.gen(function* () {
      const items = yield* run(
        Effect.flatMap(seed(), (recent) => walkRecent(recent.changes, limit)),
      );
      expect(Array.map(items, key)).toEqual([
        "pages:b@1",
        "pages:b@0",
        "posts:a@2",
        "posts:a@1",
        "posts:a@0",
      ]);
    }),
  );

  it.effect("carries notes, minor flags and the historical feed projection", () =>
    Effect.gen(function* () {
      const items = yield* run(
        Effect.flatMap(seed(), (recent) => walkRecent(recent.changes, 1000)),
      );
      expect(
        Array.map(items, (item) => [key(item), item.changeNote, item.minor, item.metadata.title]),
      ).toEqual([
        ["pages:b@1", Option.some("B edit"), false, "B v1"],
        ["pages:b@0", Option.none(), false, "B v0"],
        ["posts:a@2", Option.some("Typo"), true, "A typo"],
        ["posts:a@1", Option.some("A edit"), false, "A v1"],
        ["posts:a@0", Option.none(), false, "A v0"],
      ]);
      expect(Array.every(items, (item) => item.resource.attributes["ownerId"] === member.id)).toBe(
        true,
      );
    }),
  );

  it.effect("excludes minor edits on request", () =>
    Effect.gen(function* () {
      const items = yield* run(
        Effect.flatMap(seed(), (recent) => walkRecent(recent.changes, 2, true)),
      );
      expect(Array.map(items, key)).toEqual(["pages:b@1", "pages:b@0", "posts:a@1", "posts:a@0"]);
      expect(Array.every(items, (item) => !item.minor)).toBe(true);
    }),
  );

  it.effect("guards the current node and every historical version, path and serveability", () =>
    Effect.gen(function* () {
      const { leaf, ops, paths, create } = fixture({ gated: false, sortable: Option.none() });
      yield* create("old-public", publicState("public then private"));
      yield* ops.update({ id: "old-public", patch: { visibility: "private" } });
      yield* create("old-private", {
        ...publicState("private then public"),
        visibility: "private",
      });
      yield* ops.update({ id: "old-private", patch: { visibility: "public" } });
      yield* create("unpath", publicState("no canonical path"), Option.none());
      const discovery = defineDiscovery({ leaf, paths, feedColumn: "createdAt", project });
      const items = yield* run(walkRecent(defineRecentChanges([discovery]).changes, 1000));
      expect(Array.map(items, key)).toEqual(["posts:old-private@1"]);
      const blocked = defineDiscovery({
        leaf,
        paths,
        feedColumn: "createdAt",
        project,
        serveable: () => false,
      });
      expect(yield* run(walkRecent(defineRecentChanges([blocked]).changes, 1000))).toEqual([]);
    }),
  );

  it.effect("a publish-gated leaf lists its live version, never an unpublished head", () =>
    Effect.gen(function* () {
      const { leaf, ops, paths, create } = fixture({ gated: true, sortable: Option.none() });
      const lifecycle = yield* Effect.fromOption(ops.publication);
      yield* create("live", publicState("live v0"));
      yield* lifecycle.publish("live", { at: at(10) });
      yield* ops.update({ id: "live", patch: { title: "unpublished head" } });
      const discovery = defineDiscovery({ leaf, paths, feedColumn: "createdAt", project });
      const items = yield* run(walkRecent(defineRecentChanges([discovery]).changes, 1000));
      expect(Array.map(items, key)).toEqual(["posts:live@0"]);
      expect(items[0]?.metadata.title).toBe("live v0");
    }),
  );

  it("refuses duplicate family types", () => {
    const { leaf, paths } = fixture({ gated: false, sortable: Option.none() });
    const discovery = defineDiscovery({ leaf, paths, feedColumn: "createdAt", project });
    expect(() => defineRecentChanges([discovery, discovery])).toThrow(/duplicate family type/u);
  });
});
