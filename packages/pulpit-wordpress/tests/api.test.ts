/**
 * `./Api` — the `wp/v2` read API over leaves bound to WordPress's post types,
 * against the kernel's in-memory fakes (phase 1): the read rule
 * (`SEC-AUTH-ENUM-001`) through `/posts/{id}` and `/posts`, the collection
 * headers, related nodes the viewer can't read, `_embed`'s batching, the
 * cache header, the routes it refuses, and the wire forms WordPress core
 * answers in.
 */

import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Schema from "effect/Schema";
import { Visibility } from "@thomasfosterau/pulpit/Content";
import { always } from "@thomasfosterau/pulpit/Filter";
import { hybridSearch } from "@thomasfosterau/pulpit/Search";
import {
  defineLocaleLevel,
  defineSubtype,
  ownedAccess,
  searchHeadFor,
  searchScopeFilter,
  type AccessPolicy,
  type LeafRow,
  type Viewer,
  type ViewerAccount,
} from "@thomasfosterau/pulpit/Subtype";
import { defineEdgeOps, type EdgeRow, type EdgeValues } from "@thomasfosterau/pulpit/Edges";
import { routable } from "@thomasfosterau/pulpit/Paths";
import {
  makeInMemoryVersionChain,
  makeInMemoryEdgeStore,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryPathStore,
  makeInMemorySearchBranch,
  type InMemoryFollowing,
  makeInMemoryPublication,
} from "@thomasfosterau/pulpit/testing";
import type { ColumnValue, LocaleStates } from "@thomasfosterau/pulpit/VersionChain";
import {
  bind,
  bindTaxonomy,
  defineWordPress,
  fileMediaFields,
  MAX_LIST_PARAMETER,
  type Author,
  type PostColumns,
  type PostFields,
  type PostType,
  type RenderRequest,
  type SearchRequest,
  type WordPressConfig,
  type WordPressCaching,
  type Taxonomy,
  type TermFields,
  type WordPressResponse,
} from "../src/Api.ts";
import { integerIds } from "../src/Ids.ts";
import { makeInMemoryIdCodec } from "../src/testing.ts";
import {
  ATTACHMENT_FORM,
  CATEGORY_FORM,
  LINKS_FORM,
  PAGE_FORM,
  POST_FORM,
  TAG_FORM,
  TERM_LINKS_FORM,
  USER_FORM,
  WP_TERM_LINK_FORM,
  type WireForm,
} from "./fixtures/wordpress-forms.ts";

const member: ViewerAccount = { id: "u-member", role: "user" };
const stranger: ViewerAccount = { id: "u-stranger", role: "user" };
const moderator: ViewerAccount = { id: "u-moderator", role: "moderator" };
const policy: AccessPolicy = {
  canViewPrivate: (account) => account.role === "moderator",
  canViewDeleted: (account) => account.role === "moderator",
  canModerate: (account) => account.role === "moderator",
  canWriteCorpus: (account) => account.role === "moderator",
};

const at = (iso: string) => DateTime.toDate(DateTime.makeUnsafe(iso));
const PAST = at("2026-01-01T00:00:00.000Z");
const FUTURE = at("2999-01-01T00:00:00.000Z");
const NOW = at("2026-10-22T00:00:00.000Z");
const COLUMNS = [
  "title",
  "content",
  "excerpt",
  "slug",
  "publishedAt",
  "updatedAt",
  "visibility",
  "draft",
  "featuredMediaId",
  "parentId",
  "menuOrder",
  "mimeType",
  "bytesPending",
];

/** A row's string column, or none. */
const stringOf = (row: LeafRow, column: string) =>
  Option.filter(Option.fromNullishOr(row[column]), P.isString);
const textOf = (row: LeafRow, column: string) => Option.getOrElse(stringOf(row, column), () => "");

const fieldsOf = (row: LeafRow): PostFields => {
  const fields: PostFields = {
    id: row.id,
    slug: textOf(row, "slug"),
    date: Option.liftPredicate(row["publishedAt"], P.isDate),
    modified: P.isDate(row["updatedAt"]) ? row["updatedAt"] : PAST,
    title: textOf(row, "title"),
    content: textOf(row, "content"),
    excerpt: textOf(row, "excerpt"),
    author: stringOf(row, "ownerId"),
    featuredMedia: stringOf(row, "featuredMediaId"),
    parent: stringOf(row, "parentId"),
    menuOrder: P.isNumber(row["menuOrder"]) ? row["menuOrder"] : 0,
    draft: row["draft"] !== false,
    visibility: Schema.is(Visibility)(row["visibility"]) ? row["visibility"] : "private",
    deleted: row.action === "delete",
  };
  const mimeType = row["mimeType"];
  return P.isString(mimeType)
    ? {
        ...fields,
        media: {
          caption: "",
          description: "",
          altText: "",
          mediaType: "image",
          mimeType,
          sourceUrl: `https://cdn.example.org/${textOf(row, "slug")}.jpg`,
          mediaDetails: {},
          fileSize: Option.none(),
          bytesPending: row["bytesPending"] === true,
        },
      }
    : fields;
};

const serveable = (row: LeafRow) =>
  row["visibility"] === "public" && row["draft"] === false && row.action !== "delete";

type Target = "posts" | "pages" | "media";

/** What a test may vary about {@link site}: the bound columns, which types are bound, a failing seam. */
interface SiteOptions {
  readonly columns?: PostColumns;
  readonly caching?: WordPressCaching;
  readonly bound?: ReadonlyArray<PostType>;
  readonly failing?: "render" | "list";
  /** Bind `category` and `post_tag` over two term leaves and their assignment families (phase 2). */
  readonly terms?: boolean;
  /** Make the `posts` leaf publish-gated over `makeInMemoryPublication`. */
  readonly gated?: boolean;
  /** Make the `posts` leaf localised (`title` and `content` per locale, default `en`) and bind `?lang=`. */
  readonly localised?: boolean;
  /**
   * Bind a ranked `search` over the posts' titles: `scoped` runs the
   * kernel's `hybridSearch` under the viewer's `searchScopeFilter`; `stale` is an index
   * that ignores the scope, returning every post, so only hydration protects the reader.
   */
  readonly search?: "scoped" | "stale";
}

const TERM_COLUMNS = ["name", "slug", "description", "parentId"];

const termFieldsOf = (row: LeafRow): TermFields => ({
  id: row.id,
  name: textOf(row, "name"),
  slug: textOf(row, "slug"),
  description: textOf(row, "description"),
  parent: stringOf(row, "parentId"),
});

/** A site over three in-memory leaves (posts, pages, media), all owned, with a draft column. */
/** The in-memory title branch over `rows`: a shorter title matching the text ranks higher. */
const titleBranch = (rows: ReadonlyArray<LeafRow>) =>
  makeInMemorySearchBranch({
    name: "title",
    rows: () => rows,
    score: (row, text) => {
      const title = P.isString(row["title"]) ? row["title"] : "";
      return title.includes(text) ? Option.some(1 / title.length) : Option.none();
    },
    now: NOW,
  });

/** A chain and the current-version view over it. */
const chainStore = (columns: ReadonlyArray<string>) => {
  const chain = makeInMemoryVersionChain("posts");
  return { chain, leaves: makeInMemoryLeafStore(chain, { columns, now: NOW }) };
};

const site = (options: SiteOptions = {}) => {
  let viewer: Viewer = Option.none();
  const followers = makeInMemoryFollowers([]);
  const viewerSeam = Effect.sync(() => viewer);
  /** The posts' live pointer, when gated: the publication log and the head view with `draft` computed from it. */
  const gatedPosts = (() => {
    const chain = makeInMemoryVersionChain("posts");
    const heads = makeInMemoryLeafStore(chain, { columns: COLUMNS, now: NOW });
    return { chain, publication: makeInMemoryPublication({ chain, leaves: heads }) };
  })();
  const gated = options.gated === true;
  const localisedStore = () => {
    const chain = makeInMemoryVersionChain("posts");
    return {
      chain,
      leaves: makeInMemoryLeafStore(chain, { columns: COLUMNS, now: NOW, localised: true }),
    };
  };
  const postStore = () => {
    if (gated) return { chain: gatedPosts.chain, leaves: gatedPosts.publication.leaves };
    return options.localised === true ? localisedStore() : chainStore(COLUMNS);
  };
  const leafStores = {
    posts: postStore(),
    pages: chainStore(COLUMNS),
    media: chainStore(COLUMNS),
  };
  const leaf = (type: Target) => {
    const declaration = {
      type,
      access: ownedAccess({ draft: true }),
      chain: leafStores[type].chain,
      leaves: leafStores[type].leaves,
      viewer: viewerSeam,
      policy,
      followers,
      toResource: (row: LeafRow) => row,
    };
    if (type === "posts" && gated) {
      return defineSubtype({
        ...declaration,
        publication: { live: gatedPosts.publication.live, facts: gatedPosts.publication.facts },
      });
    }
    return type === "posts" && options.localised === true
      ? defineSubtype({
          ...declaration,
          locales: defineLocaleLevel({ columns: ["title", "content"] }),
        })
      : defineSubtype(declaration);
  };
  const ops = { posts: leaf("posts"), pages: leaf("pages"), media: leaf("media") };
  const termStores = {
    category: chainStore(TERM_COLUMNS),
    post_tag: chainStore(TERM_COLUMNS),
  };
  const termOps = (taxonomy: Taxonomy) =>
    defineSubtype({
      type: taxonomy,
      access: { kind: "reference" },
      chain: termStores[taxonomy].chain,
      leaves: termStores[taxonomy].leaves,
      viewer: viewerSeam,
      policy,
      followers,
      toResource: (row: LeafRow) => row,
    });
  const terms = { category: termOps("category"), post_tag: termOps("post_tag") };
  const assignmentOps = (taxonomy: Taxonomy) => {
    const ends = {
      post: {
        column: "postId",
        type: "posts",
        access: ownedAccess({ draft: true }),
        nodes: leafStores.posts.leaves,
      },
      term: {
        column: "termId",
        type: taxonomy,
        access: { kind: "reference" } as const,
        nodes: termStores[taxonomy].leaves,
      },
    };
    return defineEdgeOps({
      type: `post_${taxonomy}`,
      ends,
      edges: makeInMemoryEdgeStore({ ends, uniqueKey: ["postId", "termId"], now: NOW }),
      viewer: viewerSeam,
      policy,
      followers,
      values: (input: EdgeValues) => input,
      toResource: (row: EdgeRow) => row,
    });
  };
  const assignments = { category: assignmentOps("category"), post_tag: assignmentOps("post_tag") };
  const termReads: Array<readonly [Taxonomy, ReadonlyArray<string>]> = [];
  const bindTerms = (taxonomy: Taxonomy) =>
    bindTaxonomy({
      terms: {
        ...terms[taxonomy],
        getMany: (ids) => {
          termReads.push([taxonomy, ids]);
          return terms[taxonomy].getMany(ids);
        },
      },
      columns:
        taxonomy === "category"
          ? { name: "name", slug: "slug", parent: "parentId" }
          : { name: "name", slug: "slug" },
      fields: termFieldsOf,
      serveable: () => true,
      link: (fields) => `https://example.org/${taxonomy}/${fields.slug}`,
      assignments: assignments[taxonomy],
      ends: {
        post: { alias: "post", column: "postId" },
        term: { alias: "term", column: "termId" },
      },
      assignment: (edge: EdgeRow) => ({
        post: P.isString(edge["postId"]) ? edge["postId"] : "",
        term: P.isString(edge["termId"]) ? edge["termId"] : "",
      }),
    });
  const nodes = makeInMemoryIdCodec();
  const accounts = makeInMemoryIdCodec([member.id, stranger.id, moderator.id]);
  const renders: Array<ReadonlyArray<RenderRequest>> = [];
  const authorReads: Array<ReadonlyArray<string>> = [];
  const mediaReads: Array<ReadonlyArray<string>> = [];
  const columns = options.columns ?? {
    slug: "slug",
    date: "publishedAt",
    modified: "updatedAt",
    title: "title",
    author: "ownerId",
    parent: "parentId",
    menuOrder: "menuOrder",
    draft: "draft",
    visibility: "visibility",
    mimeType: "mimeType",
  };
  /** Every batch the posts binding asked `scheduled` for. */
  const scheduledReads: Array<ReadonlyArray<string>> = [];
  const postOps =
    options.failing === "list"
      ? { ...ops.posts, list: () => Effect.fail("the store is down") }
      : ops.posts;
  /** The posts' view rows, as the in-memory search branch reads them. */
  const postRows = Effect.map(
    leafStores.posts.leaves.list({ where: always, orderBy: [], limit: 10_000, offset: 0 }),
    (page) => page.rows,
  );
  const searchPosts = (request: SearchRequest<InMemoryFollowing>) =>
    Effect.flatMap(
      Effect.all([viewerSeam, postRows], { concurrency: 1 }),
      ([who, rows]): Effect.Effect<ReadonlyArray<{ readonly id: string }>> =>
        options.search === "stale"
          ? Effect.succeed(rows)
          : hybridSearch({ branches: [titleBranch(rows)] })({
              query: request.query,
              limit: request.limit,
              scope: searchScopeFilter(
                {
                  access: ownedAccess({ draft: true }),
                  columns: leafStores.posts.leaves.columns,
                  policy,
                  followers,
                },
                who,
                request,
              ),
              headFor: searchHeadFor({ access: ownedAccess({ draft: true }), policy }, who),
            }),
    );
  const postBinding = {
    ops: {
      ...postOps,
      publication: Option.map(postOps.publication, (publication) => ({
        ...publication,
        scheduled: (ids: ReadonlyArray<string>) => {
          scheduledReads.push(ids);
          return publication.scheduled(ids);
        },
      })),
    },
    columns,
    fields: fieldsOf,
    serveable,
  };
  const postType = () => {
    const localised = options.localised === true;
    if (options.search === undefined) {
      return localised ? bind({ ...postBinding, defaultLocale: "en" }) : bind(postBinding);
    }
    return localised
      ? bind({ ...postBinding, defaultLocale: "en", search: searchPosts })
      : bind({ ...postBinding, search: searchPosts });
  };
  const config: WordPressConfig<never, InMemoryFollowing> = {
    site: {
      url: "https://example.org",
      name: "Example",
      description: "A site",
      timezone: "Australia/Sydney",
    },
    ids: integerIds(nodes),
    viewer: viewerSeam,
    policy,
    render: (requests) =>
      options.failing === "render"
        ? Effect.fail("the renderer is down")
        : Effect.sync(() => {
            renders.push(requests);
            return requests.map(
              ({ field, value }) => `<${field}>${P.isString(value) ? value : ""}</${field}>`,
            );
          }),
    link: (type, fields) => `https://example.org/${type}/${fields.slug}`,
    types: R.filter(
      {
        post: postType(),
        page: bind({ ops: ops.pages, columns, fields: fieldsOf, serveable }),
        attachment: bind({
          ops: {
            ...ops.media,
            getMany: (ids) => {
              mediaReads.push(ids);
              return ops.media.getMany(ids);
            },
          },
          // A file leaf's bytesPending column: lists read confirmed files only.
          columns: { ...columns, bytesPending: "bytesPending" },
          fields: fieldsOf,
          serveable,
        }),
      },
      (_, type) => options.bound === undefined || Arr.contains(options.bound, type),
    ),
    authors: {
      ids: integerIds(accounts),
      getMany: (accountIds) =>
        Effect.sync(() => {
          authorReads.push(accountIds);
          return HashMap.fromIterable(
            accountIds.map((id): readonly [string, Author] => [
              id,
              {
                name: id,
                slug: id,
                description: "",
                url: "",
                avatarUrls: { "24": `https://example.org/${id}-24.png`, "48": "", "96": "" },
              },
            ]),
          );
        }),
    },
  };
  if (options.caching !== undefined) Object.assign(config, { caching: options.caching });
  const api = defineWordPress(
    options.terms === true
      ? {
          ...config,
          taxonomies: { category: bindTerms("category"), post_tag: bindTerms("post_tag") },
        }
      : config,
  );
  const as = <A, E>(who: Viewer, effect: Effect.Effect<A, E>) =>
    Effect.ensuring(
      Effect.suspend(() => {
        viewer = who;
        return effect;
      }),
      Effect.sync(() => {
        viewer = Option.none();
      }),
    );
  const create = (
    target: Target,
    state: { readonly [column: string]: ColumnValue },
    owner: ViewerAccount = member,
    locales: LocaleStates = {},
  ) =>
    Effect.gen(function* () {
      const { id } = yield* as(
        Option.some(owner),
        ops[target].create({
          id: Option.none(),
          locales,
          state: {
            ...(options.localised === true && target === "posts"
              ? { excerpt: "Short" }
              : { title: "A title", content: "Body", excerpt: "Short" }),
            slug: "a-slug",
            publishedAt: PAST,
            updatedAt: PAST,
            visibility: "public",
            draft: false,
            bytesPending: false,
            ...state,
          },
        }),
      );
      return { id, wireId: nodes.assign(id) };
    });
  const get = (
    path: string,
    query: ReadonlyArray<readonly [string, string]> = [],
    who: Viewer = Option.none(),
    method = "GET",
    ifNoneMatch: Option.Option<string> = Option.none(),
  ) =>
    as(
      who,
      api.handle({
        method,
        path: `/wp-json${path}`,
        query,
        ...Option.match(ifNoneMatch, {
          onNone: () => ({}),
          onSome: (value) => ({ ifNoneMatch: value }),
        }),
      }),
    );
  /** A term, created by a moderator (a reference leaf's writer). */
  const createTerm = (taxonomy: Taxonomy, state: { readonly [column: string]: ColumnValue } = {}) =>
    Effect.gen(function* () {
      const { id } = yield* as(
        Option.some(moderator),
        terms[taxonomy].create({
          id: Option.none(),
          state: { name: "A term", slug: "a-term", description: "", ...state },
        }),
      );
      return { id, wireId: nodes.assign(id) };
    });
  /** Assign a post a term, as a moderator. */
  const assign = (taxonomy: Taxonomy, postId: string, termId: string) =>
    as(Option.some(moderator), assignments[taxonomy].create({ postId, termId }));
  return {
    api,
    ops,
    nodes,
    accounts,
    create,
    createTerm,
    assign,
    get,
    renders,
    authorReads,
    mediaReads,
    scheduledReads,
    termReads,
    as,
    chains: { posts: leafStores.posts.chain },
  };
};

// ── Reading a response ──────────────────────────────────────────────────

const decodeBody =
  <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  (response: WordPressResponse): S["Type"] =>
    Schema.decodeSync(schema)(Option.getOrNull(response.body));

const ErrorBody = Schema.Struct({
  code: Schema.String,
  data: Schema.Struct({
    status: Schema.Finite,
    params: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
});
const codeOf = (response: WordPressResponse) => decodeBody(ErrorBody)(response).code;

const Embedded = Schema.Record(Schema.String, Schema.Array(Schema.Struct({ id: Schema.Finite })));
const Item = Schema.Struct({
  id: Schema.Finite,
  status: Schema.String,
  date: Schema.String,
  date_gmt: Schema.NullOr(Schema.String),
  featured_media: Schema.optionalKey(Schema.Finite),
  parent: Schema.optionalKey(Schema.Finite),
  _links: Schema.Record(Schema.String, Schema.Json),
  _embedded: Schema.optionalKey(Embedded),
});
const itemOf = decodeBody(Item);
const listed = (response: WordPressResponse) =>
  decodeBody(Schema.Array(Item))(response).map(({ id }) => id);
const objectOf = decodeBody(Schema.Record(Schema.String, Schema.Json));

describe("the wp/v2 read API — the read rule (SEC-AUTH-ENUM-001)", () => {
  const states = [
    { visibility: "public", draft: false },
    { visibility: "public", draft: true },
    { visibility: "private", draft: false },
    { visibility: "followers", draft: false },
  ];
  const viewers = [
    ["anonymous", Option.none()],
    ["a stranger", Option.some(stranger)],
    ["the owner", Option.some(member)],
    ["a moderator", Option.some(moderator)],
  ] as const;

  it.effect.each(viewers)(
    "answers a row %s can't read as 404 rest_post_invalid_id and omits it, never 401 or 403",
    ([_, who]) =>
      Effect.gen(function* () {
        const wp = site();
        const rows = yield* Effect.forEach(states, (state) => wp.create("posts", state), {
          concurrency: 1,
        });
        const unknown = yield* wp.get("/wp/v2/posts/9999", [], who);
        expect([unknown.status, codeOf(unknown)]).toEqual([404, "rest_post_invalid_id"]);
        const reads = yield* Effect.forEach(
          rows,
          ({ wireId }) =>
            Effect.map(wp.get(`/wp/v2/posts/${wireId}`, [], who), (response) => response.status),
          { concurrency: 1 },
        );
        // Each row reads exactly when the kernel's own get serves it to this viewer.
        const kernel = yield* Effect.forEach(
          rows,
          ({ id }) => Effect.map(Effect.exit(wp.as(who, wp.ops.posts.get(id))), Exit.isSuccess),
          { concurrency: 1 },
        );
        expect(reads).toEqual(kernel.map((readable) => (readable ? 200 : 404)));
        // A list never shows a row the item route hides, nor counts it.
        const list = yield* wp.get("/wp/v2/posts", [["status", "publish"]], who);
        const shown = listed(list);
        const readableIds = Arr.filter(rows, (_row, index) => reads[index] === 200).map(
          ({ wireId }) => wireId,
        );
        expect(Arr.every(shown, (id) => Arr.contains(readableIds, id))).toBe(true);
        expect(list.headers["x-wp-total"]).toBe(String(shown.length));
      }),
  );

  it.effect("answers a hidden row exactly as a missing one, body and headers", () =>
    Effect.gen(function* () {
      const wp = site();
      const hidden = yield* wp.create("posts", { visibility: "private" });
      const missing = yield* wp.get("/wp/v2/posts/9999");
      expect(yield* wp.get(`/wp/v2/posts/${hidden.wireId}`)).toEqual(missing);
    }),
  );

  it.effect(
    "answers a path id that is no integer as rest_no_route, and one the codec doesn't know as the 404",
    () =>
      Effect.gen(function* () {
        const wp = site();
        expect(codeOf(yield* wp.get("/wp/v2/posts/abc"))).toBe("rest_no_route");
        expect(codeOf(yield* wp.get("/wp/v2/posts/0"))).toBe("rest_post_invalid_id");
      }),
  );

  it.effect(
    "answers a status beyond the scope with rest_forbidden_status, which names no row",
    () =>
      Effect.gen(function* () {
        const wp = site();
        const anonymous = yield* wp.get("/wp/v2/posts", [["status", "draft"]]);
        expect([anonymous.status, codeOf(anonymous)]).toEqual([401, "rest_forbidden_status"]);
        const trash = yield* wp.get("/wp/v2/posts", [["status", "trash"]], Option.some(member));
        expect([trash.status, codeOf(trash)]).toEqual([403, "rest_forbidden_status"]);
        // The owner lists their own drafts; a stranger lists none of them.
        const draft = yield* wp.create("posts", { draft: true });
        expect(
          listed(yield* wp.get("/wp/v2/posts", [["status", "draft"]], Option.some(member))),
        ).toEqual([draft.wireId]);
        expect(
          listed(yield* wp.get("/wp/v2/posts", [["status", "draft"]], Option.some(stranger))),
        ).toEqual([]);
      }),
  );

  it.effect("refuses context=edit after the 404, so the refusal never confirms a row", () =>
    Effect.gen(function* () {
      const wp = site();
      const hidden = yield* wp.create("posts", { visibility: "private" });
      const shown = yield* wp.create("posts", {});
      expect(codeOf(yield* wp.get(`/wp/v2/posts/${hidden.wireId}`, [["context", "edit"]]))).toBe(
        "rest_post_invalid_id",
      );
      const refused = yield* wp.get(`/wp/v2/posts/${shown.wireId}`, [["context", "edit"]]);
      expect([refused.status, codeOf(refused)]).toEqual([401, "rest_forbidden_context"]);
    }),
  );

  it.effect(
    "derives status: publish, future, draft, private, and trash for the view-deleted rung",
    () =>
      Effect.gen(function* () {
        // Between PAST and FUTURE, as a publication's schedule reads the clock.
        yield* TestClock.setTime(NOW.getTime());
        const wp = site();
        const rows = yield* Effect.forEach(
          [{}, { publishedAt: FUTURE }, { draft: true }, { visibility: "followers" }],
          (state) => wp.create("posts", state),
          { concurrency: 1 },
        );
        const statuses = yield* Effect.forEach(
          rows,
          ({ wireId }) =>
            Effect.gen(function* () {
              return itemOf(yield* wp.get(`/wp/v2/posts/${wireId}`, [], Option.some(member)))
                .status;
            }),
          { concurrency: 1 },
        );
        expect(statuses).toEqual(["publish", "future", "draft", "private"]);
        const deleted = yield* wp.create("posts", {});
        yield* wp.as(Option.some(member), wp.ops.posts.delete(deleted.id));
        const trash = yield* wp.get("/wp/v2/posts", [["status", "trash"]], Option.some(moderator));
        expect(decodeBody(Schema.Array(Item))(trash).map(({ id, status }) => [id, status])).toEqual(
          [[deleted.wireId, "trash"]],
        );
      }),
  );
});
const seed = (count: number) =>
  Effect.gen(function* () {
    const wp = site();
    const rows = yield* Effect.forEach(
      Arr.range(0, count - 1),
      (index) =>
        wp.create("posts", {
          slug: `post-${index}`,
          publishedAt: at(`2026-01-01T00:0${index}:00.000Z`),
        }),
      { concurrency: 1 },
    );
    return { wp, ids: rows.map(({ wireId }) => wireId) };
  });

const href = (n: number) => `<https://example.org/wp-json/wp/v2/posts?per_page=2&page=${n}>`;

describe("the wp/v2 read API — collections", () => {
  it.effect(
    "sets X-WP-Total, X-WP-TotalPages and the prev / next Link for the first, middle and last pages",
    () =>
      Effect.gen(function* () {
        const { wp } = yield* seed(5);
        const pages = yield* Effect.forEach(
          [1, 2, 3],
          (n) =>
            wp.get("/wp/v2/posts", [
              ["per_page", "2"],
              ["page", String(n)],
            ]),
          { concurrency: 1 },
        );
        expect(
          pages.map((response) => [
            response.headers["x-wp-total"],
            response.headers["x-wp-totalpages"],
          ]),
        ).toEqual([
          ["5", "3"],
          ["5", "3"],
          ["5", "3"],
        ]);
        const api = '<https://example.org/wp-json/>; rel="https://api.w.org/"';
        expect(pages.map((response) => response.headers["link"])).toEqual([
          `${api}, ${href(2)}; rel="next"`,
          `${api}, ${href(1)}; rel="prev", ${href(3)}; rel="next"`,
          `${api}, ${href(2)}; rel="prev"`,
        ]);
        expect(pages.map((response) => listed(response).length)).toEqual([2, 2, 1]);
      }),
  );

  it.effect(
    "answers a page past the end of a non-empty list as rest_post_invalid_page_number, and an empty list's as []",
    () =>
      Effect.gen(function* () {
        const { wp } = yield* seed(3);
        const past = yield* wp.get("/wp/v2/posts", [
          ["per_page", "2"],
          ["page", "3"],
        ]);
        expect([past.status, codeOf(past)]).toEqual([400, "rest_post_invalid_page_number"]);
        const empty = yield* site().get("/wp/v2/posts", [["page", "4"]]);
        expect([empty.status, listed(empty), empty.headers["x-wp-total"]]).toEqual([200, [], "0"]);
      }),
  );

  it.effect(
    "orders by date descending by default, by slug, and by the include list with orderby=include",
    () =>
      Effect.gen(function* () {
        const { wp, ids } = yield* seed(3);
        expect(listed(yield* wp.get("/wp/v2/posts"))).toEqual(Arr.reverse(ids));
        expect(
          listed(
            yield* wp.get("/wp/v2/posts", [
              ["order", "asc"],
              ["orderby", "slug"],
            ]),
          ),
        ).toEqual(ids);
        const picked = Arr.getSomes([Arr.get(ids, 2), Arr.get(ids, 0)]);
        expect(
          listed(
            yield* wp.get("/wp/v2/posts", [
              ["include", picked.join(",")],
              ["orderby", "include"],
            ]),
          ),
        ).toEqual(picked);
        expect(codeOf(yield* wp.get("/wp/v2/posts", [["orderby", "include"]]))).toBe(
          "rest_orderby_include_missing_include",
        );
      }),
  );

  it.effect("filters by include, exclude, slug, after and before", () =>
    Effect.gen(function* () {
      const { wp, ids } = yield* seed(3);
      const [first = 0, second = 0, third = 0] = ids;
      expect(
        listed(
          yield* wp.get("/wp/v2/posts", [
            ["include[]", String(first)],
            ["include[]", "9999"],
          ]),
        ),
      ).toEqual([first]);
      expect(listed(yield* wp.get("/wp/v2/posts", [["exclude", `${first},${second}`]]))).toEqual([
        third,
      ]);
      expect(listed(yield* wp.get("/wp/v2/posts", [["slug", "post-1"]]))).toEqual([second]);
      // Sydney is UTC+11 in January: 11:00:30 local is 00:00:30 UTC.
      expect(listed(yield* wp.get("/wp/v2/posts", [["after", "2026-01-01T11:00:30"]]))).toEqual([
        third,
        second,
      ]);
      expect(listed(yield* wp.get("/wp/v2/posts", [["before", "2026-01-01T00:00:30Z"]]))).toEqual([
        first,
      ]);
    }),
  );

  it.effect(
    "refuses an id list past MAX_LIST_PARAMETER before decoding it, and a parameter it can't honour",
    () =>
      Effect.gen(function* () {
        const { wp } = yield* seed(1);
        const many = Arr.range(1, MAX_LIST_PARAMETER + 1).join(",");
        const decodesBefore = wp.nodes.decodeCalls().length;
        const exclude = yield* wp.get("/wp/v2/posts", [["exclude", many]]);
        expect([exclude.status, codeOf(exclude)]).toEqual([400, "rest_invalid_param"]);
        expect(wp.nodes.decodeCalls().length).toBe(decodesBefore);
        const search = decodeBody(ErrorBody)(yield* wp.get("/wp/v2/posts", [["search", "hello"]]));
        expect([search.code, search.data.params]).toEqual([
          "rest_invalid_param",
          { search: "search is not supported for this post type." },
        ]);
        expect(codeOf(yield* wp.get("/wp/v2/posts", [["per_page", "101"]]))).toBe(
          "rest_invalid_param",
        );
        expect(codeOf(yield* wp.get("/wp/v2/posts", [["menu_order", "1"]]))).toBe(
          "rest_invalid_param",
        );
      }),
  );
});

describe("the wp/v2 read API — related nodes, _embed and _fields", () => {
  const embed = [["_embed", "1"]] as const;

  it.effect(
    "zeroes a featured_media or parent the viewer can't read, and drops it from _links and _embedded",
    () =>
      Effect.gen(function* () {
        const wp = site();
        const shownMedia = yield* wp.create("media", { mimeType: "image/jpeg", slug: "shown" });
        const hiddenMedia = yield* wp.create("media", {
          mimeType: "image/jpeg",
          visibility: "private",
        });
        const hiddenParent = yield* wp.create("pages", { visibility: "private" });
        const withShown = yield* wp.create("posts", { featuredMediaId: shownMedia.id });
        const withHidden = yield* wp.create("posts", { featuredMediaId: hiddenMedia.id });
        const child = yield* wp.create("pages", { parentId: hiddenParent.id });

        const shown = itemOf(yield* wp.get(`/wp/v2/posts/${withShown.wireId}`, embed));
        expect(shown.featured_media).toBe(shownMedia.wireId);
        expect(R.has(shown._links, "wp:featuredmedia")).toBe(true);
        expect(shown._embedded?.["wp:featuredmedia"]?.map(({ id }) => id)).toEqual([
          shownMedia.wireId,
        ]);

        const hidden = itemOf(yield* wp.get(`/wp/v2/posts/${withHidden.wireId}`, embed));
        expect(hidden.featured_media).toBe(0);
        expect(R.has(hidden._links, "wp:featuredmedia")).toBe(false);
        expect(R.has(hidden._embedded ?? {}, "wp:featuredmedia")).toBe(false);

        const page = itemOf(yield* wp.get(`/wp/v2/pages/${child.wireId}`, embed));
        expect([page.parent, R.has(page._links, "up")]).toEqual([0, false]);
        // The owner reads the hidden page, so the parent is theirs to see.
        const owned = itemOf(
          yield* wp.get(`/wp/v2/pages/${child.wireId}`, embed, Option.some(member)),
        );
        expect([owned.parent, owned._embedded?.["up"]?.map(({ id }) => id)]).toEqual([
          hiddenParent.wireId,
          [hiddenParent.wireId],
        ]);
      }),
  );

  it.effect(
    "reads each related kind once per response: one encode, one render, one author read, one media read",
    () =>
      Effect.gen(function* () {
        const wp = site();
        const media = yield* wp.create("media", { mimeType: "image/jpeg" });
        yield* Effect.forEach(
          Arr.range(0, 3),
          (n) => wp.create("posts", { slug: `p-${n}`, featuredMediaId: media.id }),
          { concurrency: 1 },
        );
        const encodes = wp.nodes.encodeCalls().length;
        const response = yield* wp.get("/wp/v2/posts", embed);
        expect(listed(response)).toHaveLength(4);
        expect(wp.nodes.encodeCalls().length - encodes).toBe(1);
        expect([wp.renders.length, wp.authorReads.length, wp.mediaReads.length]).toEqual([1, 1, 1]);
      }),
  );

  it.effect("embeds only the rels named, and keeps only the _fields asked for", () =>
    Effect.gen(function* () {
      const wp = site();
      const post = yield* wp.create("posts", {});
      const authorOnly = itemOf(
        yield* wp.get(`/wp/v2/posts/${post.wireId}`, [["_embed", "author"]]),
      );
      expect(R.keys(authorOnly._embedded ?? {})).toEqual(["author"]);
      expect(
        objectOf(
          yield* wp.get(`/wp/v2/posts/${post.wireId}`, [["_fields", "id,title.rendered,slug"]]),
        ),
      ).toEqual({
        id: post.wireId,
        title: { rendered: "<title>A title</title>" },
        slug: "a-slug",
      });
    }),
  );
});

describe("the wp/v2 read API — caching (CACHE-AUTH-005)", () => {
  it.effect("is public only for the anonymous when every item, embeds included, is serveable", () =>
    Effect.gen(function* () {
      const wp = site();
      const hiddenMedia = yield* wp.create("media", {
        mimeType: "image/jpeg",
        visibility: "private",
      });
      const post = yield* wp.create("posts", { featuredMediaId: hiddenMedia.id });
      yield* wp.create("posts", { draft: true });
      const cacheOf = (
        path: string,
        query: ReadonlyArray<readonly [string, string]>,
        who: Viewer,
      ) => Effect.map(wp.get(path, query, who), (response) => response.headers["cache-control"]);
      expect(
        yield* Effect.forEach(
          [
            [`/wp/v2/posts/${post.wireId}`, [], Option.none()],
            [`/wp/v2/posts/${post.wireId}`, [], Option.some(member)],
            // The owner's embed reaches their private media: never public.
            [`/wp/v2/posts/${post.wireId}`, [["_embed", "1"]], Option.some(member)],
            ["/wp/v2/posts", [["status", "draft"]], Option.some(member)],
          ] as const,
          ([path, query, who]) => cacheOf(path, query, who),
          { concurrency: 1 },
        ),
      ).toEqual(["public", "private, no-store", "private, no-store", "private, no-store"]);
    }),
  );

  it.effect("adds configured freshness and purge tags to public responses only", () =>
    Effect.gen(function* () {
      const wp = site({
        terms: true,
        caching: {
          sMaxAge: 60,
          maxAge: 30,
          staleWhileRevalidate: 15,
          cacheTags: true,
        },
      });
      const post = yield* wp.create("posts", {});
      const item = yield* wp.get(`/wp/v2/posts/${post.wireId}`);
      const list = yield* wp.get("/wp/v2/posts");
      const index = yield* wp.get("/");
      const privateItem = yield* wp.get(`/wp/v2/posts/${post.wireId}`, [], Option.some(member));
      const parent = yield* wp.createTerm("category");
      const child = yield* wp.createTerm("category", { parentId: parent.id });
      const term = yield* wp.get(`/wp/v2/categories/${child.wireId}`);
      const lifetime = "public, s-maxage=60, max-age=30, stale-while-revalidate=15";
      expect([item, list, index].map((response) => response.headers["cache-control"])).toEqual([
        lifetime,
        lifetime,
        lifetime,
      ]);
      expect(item.headers["cache-tag"]).toBe(`node:posts:${post.id}`);
      expect(list.headers["cache-tag"]).toBe(`discovery:posts, node:posts:${post.id}`);
      expect(term.headers["cache-tag"]).toBe(
        `node:category:${child.id}, node:category:${parent.id}`,
      );
      expect(index.headers["cache-tag"]).toBeUndefined();
      expect(privateItem.headers["cache-control"]).toBe("private, no-store");
      expect(privateItem.headers["cache-tag"]).toBeUndefined();
    }),
  );
});
const conditional = (
  wp: ReturnType<typeof site>,
  path: string,
  ifNoneMatch: string,
  query: ReadonlyArray<readonly [string, string]> = [],
  who: Viewer = Option.none(),
) => wp.get(path, query, who, "GET", Option.some(ifNoneMatch));

describe("the wp/v2 read API — conditional reads", () => {
  it.effect(
    "sends a weak ETag hashed from the body of an item, a term and a user, and none on a collection",
    () =>
      Effect.gen(function* () {
        const wp = site({ terms: true });
        const post = yield* wp.create("posts", {});
        const category = yield* wp.createTerm("category");
        const [item, term, user, list] = yield* Effect.all(
          [
            wp.get(`/wp/v2/posts/${post.wireId}`),
            wp.get(`/wp/v2/categories/${category.wireId}`),
            wp.get(`/wp/v2/users/${wp.accounts.assign(member.id)}`),
            wp.get("/wp/v2/posts"),
          ],
          { concurrency: "unbounded" },
        );
        expect(
          [item, term, user].map((response) =>
            /^W\/"[0-9a-f]{64}"$/.test(response.headers["etag"] ?? ""),
          ),
        ).toEqual([true, true, true]);
        expect(list.headers["etag"]).toBeUndefined();
        // The same body, the same tag; a HEAD carries it too.
        expect((yield* wp.get(`/wp/v2/posts/${post.wireId}`)).headers["etag"]).toBe(
          item.headers["etag"],
        );
        expect(
          (yield* wp.get(`/wp/v2/posts/${post.wireId}`, [], Option.none(), "HEAD")).headers["etag"],
        ).toBe(item.headers["etag"]);
      }),
  );

  it.effect("answers 304 with the tag and Cache-Control alone when If-None-Match matches", () =>
    Effect.gen(function* () {
      const wp = site();
      const post = yield* wp.create("posts", {});
      const path = `/wp/v2/posts/${post.wireId}`;
      const fresh = yield* wp.get(path);
      const etag = fresh.headers["etag"] ?? "";
      const matched = yield* conditional(wp, path, etag);
      expect([matched.status, matched.headers, matched.body]).toEqual([
        304,
        { etag, "cache-control": "public" },
        Option.none(),
      ]);
      // A strong spelling of the tag, a list holding it, and `*` all match (weak comparison).
      const statuses = yield* Effect.forEach(
        [etag.slice(2), `"other", ${etag}`, "*"],
        (header) => Effect.map(conditional(wp, path, header), (response) => response.status),
        { concurrency: "unbounded" },
      );
      expect(statuses).toEqual([304, 304, 304]);
      expect((yield* conditional(wp, path, '"other"')).status).toBe(200);
    }),
  );

  it.effect("tags a collection with its body and paging headers, and revalidates it", () =>
    Effect.gen(function* () {
      const wp = site({ caching: { collectionEtags: true, cacheTags: true } });
      const first = yield* wp.create("posts", {});
      const path = "/wp/v2/posts";
      const query: ReadonlyArray<readonly [string, string]> = [["per_page", "1"]];
      const fresh = yield* wp.get(path, query);
      const etag = fresh.headers["etag"] ?? "";
      expect(/^W\/"[0-9a-f]{64}"$/.test(etag)).toBe(true);
      expect(fresh.headers["x-wp-total"]).toBe("1");
      const matched = yield* conditional(wp, path, etag, query);
      expect(matched).toEqual({
        status: 304,
        headers: {
          etag,
          "cache-control": "public",
          "cache-tag": `discovery:posts, node:posts:${first.id}`,
        },
        body: Option.none(),
      });
      const head = yield* wp.get(path, query, Option.none(), "HEAD");
      expect(head.headers["etag"]).toBe(etag);
      expect(head.body).toEqual(Option.none());
      yield* wp.create("posts", {});
      const changed = yield* conditional(wp, path, etag, query);
      expect(changed.status).toBe(200);
      expect(changed.headers["x-wp-total"]).toBe("2");
      expect(changed.headers["etag"]).not.toBe(etag);
    }),
  );

  it.effect(
    "hashes the body asked for, so _embed, _fields and context each have their own tag",
    () =>
      Effect.gen(function* () {
        const wp = site();
        const post = yield* wp.create("posts", {});
        const path = `/wp/v2/posts/${post.wireId}`;
        const tags = yield* Effect.forEach(
          [[], [["_embed", "1"]], [["_fields", "id"]], [["context", "embed"]]] as const,
          (query) => Effect.map(wp.get(path, query), (response) => response.headers["etag"]),
          { concurrency: 1 },
        );
        expect(HashSet.size(HashSet.fromIterable(tags))).toBe(4);
        const embedded = tags[1] ?? "";
        expect((yield* conditional(wp, path, embedded, [["_embed", "1"]])).status).toBe(304);
        expect((yield* conditional(wp, path, embedded)).status).toBe(200);
      }),
  );

  it.effect("changes the tag when the item or something it embeds changes", () =>
    Effect.gen(function* () {
      const wp = site();
      const media = yield* wp.create("media", { mimeType: "image/jpeg" });
      const post = yield* wp.create("posts", { featuredMediaId: media.id });
      const path = `/wp/v2/posts/${post.wireId}`;
      const before = (yield* wp.get(path, [["_embed", "1"]])).headers["etag"] ?? "";
      yield* wp.as(
        Option.some(member),
        wp.ops.media.update({ id: media.id, patch: { slug: "renamed" } }),
      );
      expect((yield* conditional(wp, path, before, [["_embed", "1"]])).status).toBe(200);
    }),
  );

  it.effect(
    "never tags or conditions an error, so a hidden item still answers as a missing one",
    () =>
      Effect.gen(function* () {
        const wp = site();
        const hidden = yield* wp.create("posts", { visibility: "private" });
        const missing = yield* wp.get("/wp/v2/posts/9999");
        const answered = yield* conditional(wp, `/wp/v2/posts/${hidden.wireId}`, "*");
        expect(answered).toEqual(missing);
        expect(answered.headers["etag"]).toBeUndefined();
      }),
  );
});
/** `live` is published; `fresh` never was; `soon` is scheduled for later; `edited` is live with a newer version scheduled. */
const gatedSite = () =>
  Effect.gen(function* () {
    const wp = site({ gated: true });
    const publication = Option.match(wp.ops.posts.publication, {
      onNone: () => expect.unreachable("a gated leaf has publication operations"),
      onSome: (operations) => operations,
    });
    const publishAs = (id: string, options?: { readonly at: Date; readonly version: bigint }) =>
      wp.as(Option.some(member), publication.publish(id, options));
    const live = yield* wp.create("posts", { slug: "live", draft: true });
    yield* publishAs(live.id);
    const fresh = yield* wp.create("posts", { slug: "fresh", draft: true });
    const soon = yield* wp.create("posts", { slug: "soon", draft: true });
    yield* publishAs(soon.id, { at: FUTURE, version: 0n });
    const edited = yield* wp.create("posts", { slug: "edited", draft: true });
    yield* publishAs(edited.id);
    yield* wp.as(
      Option.some(member),
      wp.ops.posts.update({ id: edited.id, patch: { title: "v2" } }),
    );
    yield* publishAs(edited.id, { at: FUTURE, version: 1n });
    return { wp, live, fresh, soon, edited };
  });

const statusAndDate = (response: WordPressResponse) =>
  decodeBody(Schema.Struct({ status: Schema.String, date_gmt: Schema.NullOr(Schema.String) }))(
    response,
  );

describe("the wp/v2 read API — a publish-gated leaf", () => {
  it.effect(
    "serves readers the live version only, and a writer's unpublished node as draft or future",
    () =>
      Effect.gen(function* () {
        // Between PAST and FUTURE, as a publication's schedule reads the clock.
        yield* TestClock.setTime(NOW.getTime());
        const { wp, live, fresh, soon, edited } = yield* gatedSite();
        const read = (post: { readonly wireId: number }, who: Viewer) =>
          Effect.gen(function* () {
            const response = yield* wp.get(`/wp/v2/posts/${post.wireId}`, [], who);
            return response.status === 200 ? statusAndDate(response).status : response.status;
          });
        const asOwner = Option.some(member);
        expect(
          yield* Effect.forEach(
            [live, fresh, soon, edited],
            (post) =>
              Effect.gen(function* () {
                return [
                  yield* read(post, Option.none()),
                  yield* read(post, Option.some(stranger)),
                  yield* read(post, asOwner),
                  yield* read(post, Option.some(moderator)),
                ];
              }),
            { concurrency: 1 },
          ),
        ).toEqual([
          ["publish", "publish", "publish", "publish"],
          [404, 404, "draft", "draft"],
          [404, 404, "future", "future"],
          ["publish", "publish", "publish", "publish"],
        ]);
        // The scheduled instant is the item's date.
        const scheduled = statusAndDate(yield* wp.get(`/wp/v2/posts/${soon.wireId}`, [], asOwner));
        expect(scheduled.date_gmt).toBe("2999-01-01T00:00:00");
      }),
  );

  it.effect(
    "lists drafts and scheduled items for their writer, asking `scheduled` once per page, and never for a reader",
    () =>
      Effect.gen(function* () {
        // Between PAST and FUTURE, as a publication's schedule reads the clock.
        yield* TestClock.setTime(NOW.getTime());
        const { wp, soon, fresh } = yield* gatedSite();
        const before = wp.scheduledReads.length;
        const reader = yield* wp.get("/wp/v2/posts", [["status", "any"]]);
        expect(reader.status).toBe(401);
        const anonymous = yield* wp.get("/wp/v2/posts");
        expect(listed(anonymous)).toHaveLength(2);
        expect(wp.scheduledReads.length).toBe(before);
        const own = yield* wp.get("/wp/v2/posts", [["status", "draft"]], Option.some(member));
        expect(
          decodeBody(Schema.Array(Schema.Struct({ id: Schema.Finite, status: Schema.String })))(
            own,
          ),
        ).toEqual([
          // Ordered by the stored stamp (equal here), not by the scheduled instant shown.
          { id: fresh.wireId, status: "draft" },
          { id: soon.wireId, status: "future" },
        ]);
        // One batch for the page, holding the writer's two undecided nodes.
        expect(wp.scheduledReads.slice(before).map((ids) => ids.length)).toEqual([2]);
        // A scheduled node is filed with the drafts: `status=future` selects by the stamp column, which it hasn't.
        const future = yield* wp.get("/wp/v2/posts", [["status", "future"]], Option.some(member));
        expect(listed(future)).toEqual([]);
      }),
  );
});
const localeTitle = (tag: string, text: string) => [tag, { title: text }] as const;

/** `hello` in en, pt and pt-BR; `plain` in en alone; `french` in fr alone; a draft in pt. */
const localisedSite = () =>
  Effect.gen(function* () {
    const wp = site({ localised: true });
    const hello = yield* wp.create("posts", {}, member, {
      en: { title: "Hello" },
      pt: { title: "Ola" },
      "pt-BR": { title: "Oi" },
    });
    const plain = yield* wp.create(
      "posts",
      {},
      member,
      R.fromEntries([localeTitle("en", "Plain")]),
    );
    const french = yield* wp.create(
      "posts",
      {},
      member,
      R.fromEntries([localeTitle("fr", "Salut")]),
    );
    const draft = yield* wp.create("posts", { draft: true }, member, {
      pt: { title: "Rascunho" },
    });
    return { wp, hello, plain, french, draft };
  });

const titleOf = (response: WordPressResponse) =>
  decodeBody(Schema.Struct({ title: Schema.Struct({ rendered: Schema.String }) }))(response).title;

const titlesOf = (response: WordPressResponse) =>
  decodeBody(Schema.Array(Schema.Struct({ title: Schema.Struct({ rendered: Schema.String }) })))(
    response,
  ).map(({ title }) => title.rendered);

describe("the wp/v2 read API — lang", () => {
  it.effect(
    "serves an item in the requested locale, the best prefix of it, then the default, and says which",
    () =>
      Effect.gen(function* () {
        const { wp, hello, plain } = yield* localisedSite();
        const read = (post: { readonly wireId: number }, lang: string) =>
          Effect.gen(function* () {
            const response = yield* wp.get(`/wp/v2/posts/${post.wireId}`, [["lang", lang]]);
            return [
              response.status,
              response.headers["content-language"],
              response.status === 200 ? titleOf(response).rendered : "",
            ];
          });
        expect(
          yield* Effect.forEach(
            [
              [hello, "pt-BR"],
              [hello, "pt-PT"],
              [hello, "pt"],
              [hello, "de"],
              [plain, "pt-BR"],
              [plain, "en"],
            ] as const,
            ([post, lang]) => read(post, lang),
            { concurrency: 1 },
          ),
        ).toEqual([
          [200, "pt-BR", "<title>Oi</title>"],
          [200, "pt", "<title>Ola</title>"],
          [200, "pt", "<title>Ola</title>"],
          [200, "en", "<title>Hello</title>"],
          [200, "en", "<title>Plain</title>"],
          [200, "en", "<title>Plain</title>"],
        ]);
      }),
  );

  it.effect(
    "answers an item carrying none of the order, and a hidden one, as 404 rest_post_invalid_id",
    () =>
      Effect.gen(function* () {
        const { wp, french, draft } = yield* localisedSite();
        const missing = yield* wp.get("/wp/v2/posts/9999", [["lang", "pt"]]);
        const none = yield* wp.get(`/wp/v2/posts/${french.wireId}`, [["lang", "pt"]]);
        const hidden = yield* wp.get(`/wp/v2/posts/${draft.wireId}`, [["lang", "pt"]]);
        expect([none.status, codeOf(none), hidden]).toEqual([404, "rest_post_invalid_id", missing]);
        // The owner reads their draft, in the locale it carries.
        const own = yield* wp.get(
          `/wp/v2/posts/${draft.wireId}`,
          [["lang", "pt"]],
          Option.some(member),
        );
        expect(titleOf(own).rendered).toBe("<title>Rascunho</title>");
      }),
  );

  it.effect("lists each node once, in its best locale, with a total and pages over nodes", () =>
    Effect.gen(function* () {
      const { wp, hello, plain, french } = yield* localisedSite();
      const pt = yield* wp.get("/wp/v2/posts", [
        ["lang", "pt-BR"],
        ["orderby", "id"],
        ["order", "asc"],
      ]);
      expect([listed(pt), titlesOf(pt), pt.headers["x-wp-total"]]).toEqual([
        [hello.wireId, plain.wireId],
        ["<title>Oi</title>", "<title>Plain</title>"],
        "2",
      ]);
      const fr = yield* wp.get("/wp/v2/posts", [
        ["lang", "fr"],
        ["orderby", "id"],
        ["order", "asc"],
      ]);
      expect([listed(fr), titlesOf(fr)]).toEqual([
        [hello.wireId, plain.wireId, french.wireId],
        ["<title>Hello</title>", "<title>Plain</title>", "<title>Salut</title>"],
      ]);
      const second = yield* wp.get("/wp/v2/posts", [
        ["lang", "fr"],
        ["orderby", "id"],
        ["order", "asc"],
        ["per_page", "2"],
        ["page", "2"],
      ]);
      expect([
        listed(second),
        second.headers["x-wp-total"],
        second.headers["x-wp-totalpages"],
      ]).toEqual([[french.wireId], "3", "2"]);
      // A viewer sees the same set their gate allows: the draft counts for its owner alone.
      const own = yield* wp.get(
        "/wp/v2/posts",
        [
          ["lang", "pt"],
          ["status", "draft"],
        ],
        Option.some(member),
      );
      expect(titlesOf(own)).toEqual(["<title>Rascunho</title>"]);
    }),
  );

  it.effect("orders by the resolved row's own column", () =>
    Effect.gen(function* () {
      const { wp } = yield* localisedSite();
      const response = yield* wp.get("/wp/v2/posts", [
        ["lang", "pt"],
        ["orderby", "title"],
        ["order", "asc"],
      ]);
      expect(titlesOf(response)).toEqual(["<title>Ola</title>", "<title>Plain</title>"]);
    }),
  );

  it.effect(
    "refuses a malformed tag, and a type that declares no default locale, as rest_invalid_param",
    () =>
      Effect.gen(function* () {
        const { wp, hello } = yield* localisedSite();
        const refused = yield* Effect.forEach(
          [
            ["/wp/v2/posts", "en_US"],
            [`/wp/v2/posts/${hello.wireId}`, "en_US"],
            ["/wp/v2/pages", "en"],
            ["/wp/v2/pages/1", "en"],
          ] as const,
          ([path, lang]) =>
            Effect.gen(function* () {
              const response = yield* wp.get(path, [["lang", lang]]);
              return [response.status, codeOf(response)];
            }),
          { concurrency: 1 },
        );
        expect(refused).toEqual([
          [400, "rest_invalid_param"],
          [400, "rest_invalid_param"],
          [400, "rest_invalid_param"],
          [400, "rest_invalid_param"],
        ]);
      }),
  );
});
const searchSite = (search: "scoped" | "stale" = "scoped") =>
  Effect.gen(function* () {
    const wp = site({ search });
    const post = (title: string, state: { readonly [column: string]: ColumnValue } = {}) =>
      wp.create("posts", { title, slug: title.replaceAll(" ", "-"), ...state });
    const soup = yield* post("tomato soup recipe");
    const short = yield* post("tomato");
    const basil = yield* post("basil");
    const secret = yield* post("tomato secret", { visibility: "private" });
    const draft = yield* post("tomato draft", { draft: true });
    return { wp, soup, short, basil, secret, draft };
  });

const slugsOf = (response: WordPressResponse) =>
  decodeBody(Schema.Array(Schema.Struct({ slug: Schema.String })))(response).map(
    ({ slug }) => slug,
  );

describe("the wp/v2 read API — search", () => {
  it.effect("orders by relevance by default, and counts the hydrated hits", () =>
    Effect.gen(function* () {
      const { wp } = yield* searchSite();
      const found = yield* wp.get("/wp/v2/posts", [["search", "tomato"]]);
      expect([
        slugsOf(found),
        found.headers["x-wp-total"],
        found.headers["x-wp-totalpages"],
      ]).toEqual([["tomato", "tomato-soup-recipe"], "2", "1"]);
      // `order` does not reverse relevance; an explicit orderby=relevance is the same.
      const explicit = yield* wp.get("/wp/v2/posts", [
        ["search", "tomato"],
        ["orderby", "relevance"],
        ["order", "asc"],
      ]);
      expect(slugsOf(explicit)).toEqual(["tomato", "tomato-soup-recipe"]);
    }),
  );

  it.effect("re-sorts the hits by any other orderby, and ignores a blank search", () =>
    Effect.gen(function* () {
      const { wp, soup, short } = yield* searchSite();
      const by = (orderby: string, order: string) =>
        Effect.gen(function* () {
          return listed(
            yield* wp.get("/wp/v2/posts", [
              ["search", "tomato"],
              ["orderby", orderby],
              ["order", order],
            ]),
          );
        });
      expect(yield* by("title", "asc")).toEqual([short.wireId, soup.wireId]);
      expect(yield* by("title", "desc")).toEqual([soup.wireId, short.wireId]);
      expect(yield* by("slug", "desc")).toEqual([soup.wireId, short.wireId]);
      expect(yield* by("id", "asc")).toEqual([soup.wireId, short.wireId]);
      expect((yield* wp.get("/wp/v2/posts", [["search", "  "]])).headers["x-wp-total"]).toBe("3");
    }),
  );

  it.effect("applies the request's other filters inside the search scope", () =>
    Effect.gen(function* () {
      const { wp, soup } = yield* searchSite();
      const filtered = yield* wp.get("/wp/v2/posts", [
        ["search", "tomato"],
        ["slug", "tomato-soup-recipe"],
      ]);
      expect(listed(filtered)).toEqual([soup.wireId]);
      const draft = yield* wp.get(
        "/wp/v2/posts",
        [
          ["search", "tomato"],
          ["status", "draft"],
        ],
        Option.some(member),
      );
      expect(slugsOf(draft)).toEqual(["tomato-draft"]);
    }),
  );

  it.effect(
    "shows each viewer only what their gate reads, even from a stale index (SEC-AUTH-ENUM-001)",
    () =>
      Effect.gen(function* () {
        const { wp } = yield* searchSite("stale");
        const anonymous = yield* wp.get("/wp/v2/posts", [["search", "tomato"]]);
        // The index returned every post; hydration dropped the private and the draft, and the total follows.
        expect([slugsOf(anonymous).length, anonymous.headers["x-wp-total"]]).toEqual([3, "3"]);
        const owner = yield* wp.get("/wp/v2/posts", [["search", "tomato"]], Option.some(member));
        expect(owner.headers["x-wp-total"]).toBe("5");
        const other = yield* wp.get("/wp/v2/posts", [["search", "tomato"]], Option.some(stranger));
        expect(other.headers["x-wp-total"]).toBe("3");
      }),
  );

  it.effect(
    "pages in memory, and answers a page past the hits as rest_post_invalid_page_number",
    () =>
      Effect.gen(function* () {
        const { wp, soup, short } = yield* searchSite();
        const second = yield* wp.get("/wp/v2/posts", [
          ["search", "tomato"],
          ["per_page", "1"],
          ["page", "2"],
        ]);
        expect([
          listed(second),
          second.headers["x-wp-total"],
          second.headers["x-wp-totalpages"],
        ]).toEqual([[soup.wireId], "2", "2"]);
        const offset = yield* wp.get("/wp/v2/posts", [
          ["search", "tomato"],
          ["offset", "1"],
        ]);
        expect(listed(offset)).toEqual([soup.wireId]);
        const past = yield* wp.get("/wp/v2/posts", [
          ["search", "tomato"],
          ["page", "3"],
          ["per_page", "1"],
        ]);
        expect([past.status, codeOf(past)]).toEqual([400, "rest_post_invalid_page_number"]);
        const none = yield* wp.get("/wp/v2/posts", [["search", "zucchini"]]);
        expect([listed(none), none.headers["x-wp-total"]]).toEqual([[], "0"]);
        expect(short.wireId).toBeGreaterThan(0);
      }),
  );

  it.effect("shows a scheduled item found by search as future, with its scheduled date", () =>
    Effect.gen(function* () {
      const wp = site({ gated: true, search: "scoped" });
      const publication = Option.match(wp.ops.posts.publication, {
        onNone: () => expect.unreachable("a gated leaf has publication operations"),
        onSome: (operations) => operations,
      });
      const soon = yield* wp.create("posts", { title: "tomato soon", draft: true });
      yield* wp.as(Option.some(member), publication.publish(soon.id, { at: FUTURE, version: 0n }));
      const found = yield* wp.get(
        "/wp/v2/posts",
        [
          ["search", "tomato"],
          ["status", "draft"],
        ],
        Option.some(member),
      );
      expect(
        decodeBody(
          Schema.Array(
            Schema.Struct({ status: Schema.String, date_gmt: Schema.NullOr(Schema.String) }),
          ),
        )(found),
      ).toEqual([{ status: "future", date_gmt: "2999-01-01T00:00:00" }]);
    }),
  );

  it.effect("refuses lang with search as rest_invalid_param, which names lang", () =>
    Effect.gen(function* () {
      const wp = site({ localised: true, search: "scoped" });
      yield* wp.create("posts", {}, member, { en: { title: "tomato" } });
      const both = yield* wp.get("/wp/v2/posts", [
        ["search", "tomato"],
        ["lang", "en"],
      ]);
      expect([both.status, codeOf(both), decodeBody(ErrorBody)(both).data.params]).toEqual([
        400,
        "rest_invalid_param",
        { lang: "lang cannot be combined with search." },
      ]);
      // Either alone is served.
      expect((yield* wp.get("/wp/v2/posts", [["lang", "en"]])).status).toBe(200);
      expect((yield* wp.get("/wp/v2/posts", [["search", "tomato"]])).status).toBe(200);
    }),
  );

  it.effect("is rest_invalid_param on a type that binds no search, and for search_columns", () =>
    Effect.gen(function* () {
      const { wp } = yield* searchSite();
      const refused = yield* Effect.forEach(
        [
          ["/wp/v2/pages", [["search", "tomato"]]],
          ["/wp/v2/posts", [["search_columns", "post_title"]]],
          ["/wp/v2/users", [["search", "tomato"]]],
        ] as const,
        ([path, query]) =>
          Effect.gen(function* () {
            const response = yield* wp.get(path, query);
            return [response.status, codeOf(response)];
          }),
        { concurrency: 1 },
      );
      expect(refused).toEqual(Array.from({ length: 3 }, () => [400, "rest_invalid_param"]));
    }),
  );
});

describe("the wp/v2 read API — routes", () => {
  it.effect("answers every write method, and an unbound or unknown route, as rest_no_route", () =>
    Effect.gen(function* () {
      const wp = site();
      const post = yield* wp.create("posts", {});
      const answers = yield* Effect.forEach(
        ["POST", "PUT", "PATCH", "DELETE"],
        (method) => wp.get(`/wp/v2/posts/${post.wireId}`, [], Option.none(), method),
        { concurrency: 1 },
      );
      expect(answers.map((response) => [response.status, codeOf(response)])).toEqual(
        answers.map(() => [404, "rest_no_route"]),
      );
      expect(codeOf(yield* wp.get("/wp/v2/comments"))).toBe("rest_no_route");
      expect(codeOf(yield* wp.get("/wp/v2/settings"))).toBe("rest_no_route");
      // A taxonomy the site doesn't bind has no route.
      expect(codeOf(yield* wp.get("/wp/v2/categories"))).toBe("rest_no_route");
    }),
  );

  it.effect(
    "serves the discovery index and the namespace, with the api.w.org Link on every response",
    () =>
      Effect.gen(function* () {
        const wp = site();
        const index = decodeBody(
          Schema.Struct({
            namespaces: Schema.Array(Schema.String),
            routes: Schema.Record(Schema.String, Schema.Json),
            gmt_offset: Schema.String,
          }),
        )(yield* wp.get("/"));
        expect(index.namespaces).toEqual(["wp/v2"]);
        expect(R.keys(index.routes)).toEqual([
          "/wp/v2/posts",
          "/wp/v2/posts/(?P<id>[\\d]+)",
          "/wp/v2/pages",
          "/wp/v2/pages/(?P<id>[\\d]+)",
          "/wp/v2/media",
          "/wp/v2/media/(?P<id>[\\d]+)",
          "/wp/v2/users",
          "/wp/v2/users/(?P<id>[\\d]+)",
        ]);
        expect(["10", "11"]).toContain(index.gmt_offset);
        expect((yield* wp.get("/wp/v2")).status).toBe(200);
        expect((yield* wp.get("/wp/v2/nothing")).headers["link"]).toBe(
          '<https://example.org/wp-json/>; rel="https://api.w.org/"',
        );
      }),
  );

  it.effect("answers HEAD with GET's status and headers and no body", () =>
    Effect.gen(function* () {
      const wp = site();
      yield* wp.create("posts", {});
      const head = yield* wp.get("/wp/v2/posts", [], Option.none(), "HEAD");
      const get = yield* wp.get("/wp/v2/posts");
      expect([head.status, head.headers, head.body]).toEqual([
        get.status,
        get.headers,
        Option.none(),
      ]);
    }),
  );
});
/** The names `rest_invalid_param` lists for a query, or none for another answer. */
const refusedParams = (
  path: string,
  query: ReadonlyArray<readonly [string, string]>,
  wp = site(),
) =>
  Effect.gen(function* () {
    const body = decodeBody(ErrorBody)(yield* wp.get(path, query));
    return [body.code, R.keys(body.data.params ?? {})];
  });

describe("the wp/v2 read API — every parameter's check", () => {
  it.effect(
    "names each bad value: a non-integer, an out-of-range one, an unknown enum, a bad date, context and status",
    () =>
      Effect.gen(function* () {
        expect(
          yield* refusedParams("/wp/v2/posts", [
            ["page", "two"],
            ["per_page", "0"],
            ["offset", "-1"],
            ["order", "sideways"],
            ["orderby", "parent"],
            ["after", "yesterday"],
            ["modified_before", "2026-13-45T99:00:00"],
            ["context", "print"],
            ["status", "publish,unknown"],
          ]),
        ).toEqual([
          "rest_invalid_param",
          [
            "context",
            "status",
            "page",
            "per_page",
            "offset",
            "order",
            "orderby",
            "after",
            "modified_before",
          ],
        ]);
        const bounds = decodeBody(ErrorBody)(
          yield* site().get("/wp/v2/posts", [
            ["page", "0"],
            ["per_page", "500"],
          ]),
        );
        expect(bounds.data.params).toEqual({
          page: "page must be greater than or equal to 1",
          per_page: "per_page must be between 1 (inclusive) and 100 (inclusive)",
        });
      }),
  );

  it.effect(
    "refuses a parameter the post type doesn't take, or whose column the binding leaves out",
    () =>
      Effect.gen(function* () {
        expect(yield* refusedParams("/wp/v2/posts", [["parent", "1"]])).toEqual([
          "rest_invalid_param",
          ["parent"],
        ]);
        expect(
          yield* refusedParams("/wp/v2/media", [
            ["media_type", "hologram"],
            ["menu_order", "1"],
          ]),
        ).toEqual(["rest_invalid_param", ["menu_order", "media_type"]]);
        const narrow = site({
          columns: { slug: "slug", date: "publishedAt", modified: "updatedAt" },
        });
        expect(
          yield* refusedParams(
            "/wp/v2/pages",
            [
              ["author", "1"],
              ["parent", "1"],
            ],
            narrow,
          ),
        ).toEqual(["rest_invalid_param", ["author", "parent"]]);
      }),
  );

  it.effect("refuses context=edit on a collection, as core does for a caller who can't edit", () =>
    Effect.gen(function* () {
      const wp = site();
      const anonymous = yield* wp.get("/wp/v2/posts", [["context", "edit"]]);
      expect([anonymous.status, codeOf(anonymous)]).toEqual([401, "rest_forbidden_context"]);
      const signedIn = yield* wp.get("/wp/v2/posts", [["context", "edit"]], Option.some(member));
      expect([signedIn.status, codeOf(signedIn)]).toEqual([403, "rest_forbidden_context"]);
    }),
  );

  it.effect("answers an orderby whose column is unbound or unsortable as rest_invalid_param", () =>
    Effect.gen(function* () {
      const narrow = site({
        columns: { slug: "slug", date: "publishedAt", modified: "updatedAt" },
      });
      expect(
        decodeBody(ErrorBody)(yield* narrow.get("/wp/v2/posts", [["orderby", "title"]])).data
          .params,
      ).toEqual({ orderby: "orderby title is not supported for this post type." });
      const unsortable = site({
        columns: { slug: "slug", date: "publishedAt", modified: "updatedAt", title: "subtitle" },
      });
      expect(
        decodeBody(ErrorBody)(yield* unsortable.get("/wp/v2/posts", [["orderby", "title"]])).data
          .params,
      ).toEqual({ orderby: "orderby title is not sortable for this post type." });
    }),
  );
});

describe("the wp/v2 read API — every filter and order", () => {
  it.effect(
    "lists media under the inherit default, and filters it by mime_type and media_type",
    () =>
      Effect.gen(function* () {
        const wp = site();
        const jpeg = yield* wp.create("media", { mimeType: "image/jpeg" });
        yield* wp.create("media", { mimeType: "image/png" });
        expect(listed(yield* wp.get("/wp/v2/media", [["mime_type", "image/jpeg"]]))).toEqual([
          jpeg.wireId,
        ]);
        // The in-memory leaf has no media-type column; a binding that names one filters on it.
        const typed = site({
          columns: {
            slug: "slug",
            date: "publishedAt",
            modified: "updatedAt",
            mediaType: "mimeType",
          },
        });
        const image = yield* typed.create("media", { mimeType: "image" });
        expect(listed(yield* typed.get("/wp/v2/media", [["media_type", "image"]]))).toEqual([
          image.wireId,
        ]);
        // An attachment is never `publish` or `future`, and a post is never `inherit`.
        expect(
          listed(
            yield* wp.get("/wp/v2/media", [["status", "publish,future"]], Option.some(member)),
          ),
        ).toEqual([]);
        expect(
          listed(yield* wp.get("/wp/v2/posts", [["status", "inherit"]], Option.some(member))),
        ).toEqual([]);
      }),
  );

  it.effect("filters pages by author, author_exclude, parent, parent_exclude and menu_order", () =>
    Effect.gen(function* () {
      const wp = site();
      const top = yield* wp.create("pages", { slug: "top", menuOrder: 1 });
      const child = yield* wp.create("pages", { slug: "child", parentId: top.id, menuOrder: 2 });
      const theirs = yield* wp.create("pages", { slug: "theirs", parentId: child.id }, stranger);
      const memberWire = 1;
      const strangerWire = 2;
      const of = (query: ReadonlyArray<readonly [string, string]>) =>
        Effect.map(
          wp.get("/wp/v2/pages", [["orderby", "slug"], ["order", "asc"], ...query]),
          listed,
        );
      expect(yield* of([["author", String(memberWire)]])).toEqual([child.wireId, top.wireId]);
      expect(yield* of([["author_exclude", String(memberWire)]])).toEqual([theirs.wireId]);
      expect(yield* of([["author", String(strangerWire)]])).toEqual([theirs.wireId]);
      expect(yield* of([["parent", String(top.wireId)]])).toEqual([child.wireId]);
      // `top` has no parent, which WordPress stores as `post_parent = 0` and keeps.
      expect(yield* of([["parent_exclude", String(top.wireId)]])).toEqual([
        theirs.wireId,
        top.wireId,
      ]);
      expect(yield* of([["menu_order", "2"]])).toEqual([child.wireId]);
    }),
  );

  it.effect("keeps every top-level page under parent_exclude, as WordPress does", () =>
    Effect.gen(function* () {
      const wp = site();
      const top = yield* wp.create("pages", { slug: "top" });
      const child = yield* wp.create("pages", { slug: "child", parentId: top.id });
      const theirs = yield* wp.create("pages", { slug: "theirs" }, stranger);
      const of = (query: ReadonlyArray<readonly [string, string]>) =>
        Effect.map(
          wp.get("/wp/v2/pages", [["orderby", "slug"], ["order", "asc"], ...query]),
          listed,
        );
      expect(yield* of([["parent_exclude", String(top.wireId)]])).toEqual([
        theirs.wireId,
        top.wireId,
      ]);
      expect(yield* of([["parent_exclude", String(child.wireId)]])).toEqual([
        child.wireId,
        theirs.wireId,
        top.wireId,
      ]);
    }),
  );

  it.effect("filters by modified_after and modified_before, and skips offset rows", () =>
    Effect.gen(function* () {
      const wp = site();
      const old = yield* wp.create("posts", { slug: "old", updatedAt: PAST });
      const recent = yield* wp.create("posts", { slug: "recent", updatedAt: NOW });
      expect(
        listed(yield* wp.get("/wp/v2/posts", [["modified_after", "2026-06-01T00:00:00Z"]])),
      ).toEqual([recent.wireId]);
      expect(
        listed(yield* wp.get("/wp/v2/posts", [["modified_before", "2026-06-01T00:00:00Z"]])),
      ).toEqual([old.wireId]);
      expect(
        listed(
          yield* wp.get("/wp/v2/posts", [
            ["orderby", "slug"],
            ["offset", "1"],
          ]),
        ),
      ).toEqual([old.wireId]);
    }),
  );

  it.effect("orders by author, id, modified, title, parent and menu_order", () =>
    Effect.gen(function* () {
      const wp = site();
      const first = yield* wp.create("pages", {
        slug: "b",
        title: "Beta",
        menuOrder: 2,
        updatedAt: NOW,
      });
      const second = yield* wp.create("pages", {
        slug: "a",
        title: "Alpha",
        menuOrder: 1,
        parentId: first.id,
        updatedAt: PAST,
      });
      const orderedBy = (orderby: string) =>
        Effect.map(
          wp.get("/wp/v2/pages", [
            ["orderby", orderby],
            ["order", "asc"],
          ]),
          listed,
        );
      const sorted = yield* Effect.forEach(
        ["author", "id", "modified", "title", "parent", "menu_order"],
        (orderby) =>
          Effect.gen(function* () {
            return [orderby, (yield* orderedBy(orderby)).length];
          }),
        { concurrency: 1 },
      );
      expect(sorted).toEqual([
        ["author", 2],
        ["id", 2],
        ["modified", 2],
        ["title", 2],
        ["parent", 2],
        ["menu_order", 2],
      ]);
      expect(yield* orderedBy("title")).toEqual([second.wireId, first.wireId]);
      expect(yield* orderedBy("menu_order")).toEqual([second.wireId, first.wireId]);
      expect(yield* orderedBy("modified")).toEqual([second.wireId, first.wireId]);
    }),
  );

  it.effect("lists status=any and status=private for the owner, and pending as nothing", () =>
    Effect.gen(function* () {
      const wp = site();
      const shown = yield* wp.create("posts", { slug: "shown" });
      const drafted = yield* wp.create("posts", { slug: "drafted", draft: true });
      const hidden = yield* wp.create("posts", { slug: "hidden", visibility: "private" });
      // A `group` row is non-public, so its status is `private` too.
      const shared = yield* wp.create("posts", { slug: "shared", visibility: "group" });
      const owner = Option.some(member);
      const asc = [
        ["orderby", "slug"],
        ["order", "asc"],
      ] as const;
      expect(listed(yield* wp.get("/wp/v2/posts", [...asc, ["status", "any"]], owner))).toEqual([
        drafted.wireId,
        hidden.wireId,
        shared.wireId,
        shown.wireId,
      ]);
      expect(listed(yield* wp.get("/wp/v2/posts", [...asc, ["status", "private"]], owner))).toEqual(
        [hidden.wireId, shared.wireId],
      );
      expect(itemOf(yield* wp.get(`/wp/v2/posts/${shared.wireId}`, [], owner)).status).toBe(
        "private",
      );
      expect(listed(yield* wp.get("/wp/v2/posts", [["status", "pending"]], owner))).toEqual([]);
    }),
  );

  it.effect(
    "selects nothing by draft or private, and everything live by publish, without those columns",
    () =>
      Effect.gen(function* () {
        const wp = site({ columns: { slug: "slug", date: "publishedAt", modified: "updatedAt" } });
        const post = yield* wp.create("posts", {});
        const owner = Option.some(member);
        expect(listed(yield* wp.get("/wp/v2/posts", [["status", "draft,private"]], owner))).toEqual(
          [],
        );
        expect(listed(yield* wp.get("/wp/v2/posts", [], owner))).toEqual([post.wireId]);
      }),
  );
});

describe("the wp/v2 read API — item forms and failures", () => {
  it.effect(
    "answers context=embed for an item and a list, with an attachment's media fields only when it has media",
    () =>
      Effect.gen(function* () {
        const wp = site();
        const bare = yield* wp.create("media", { slug: "bare" });
        const withMedia = yield* wp.create("media", { mimeType: "image/jpeg", slug: "photo" });
        const embedOf = (wireId: number) =>
          Effect.gen(function* () {
            return R.keys(
              objectOf(yield* wp.get(`/wp/v2/media/${wireId}`, [["context", "embed"]])),
            );
          });
        expect(yield* embedOf(bare.wireId)).not.toContain("source_url");
        expect(yield* embedOf(withMedia.wireId)).toContain("source_url");
        const embedded = decodeBody(Schema.Array(Schema.Record(Schema.String, Schema.Json)))(
          yield* wp.get("/wp/v2/media", [["context", "embed"]]),
        );
        expect(embedded.map((item) => R.has(item, "description"))).toEqual([false, false]);
        const post = yield* wp.create("posts", {});
        expect(
          R.keys(objectOf(yield* wp.get(`/wp/v2/posts/${post.wireId}`, [["context", "embed"]]))),
        ).not.toContain("content");
      }),
  );

  it.effect(
    "answers an attachment without media with empty file fields, and its post as post",
    () =>
      Effect.gen(function* () {
        const wp = site();
        const post = yield* wp.create("posts", {});
        const media = yield* wp.create("media", { slug: "bare", parentId: post.id });
        const body = objectOf(yield* wp.get(`/wp/v2/media/${media.wireId}`));
        expect([body["source_url"], body["filename"], body["filesize"], body["post"]]).toEqual([
          "",
          "",
          null,
          post.wireId,
        ]);
      }),
  );

  it.effect("falls back to the modified date for an item with no published date", () =>
    Effect.gen(function* () {
      const wp = site();
      const post = yield* wp.create("posts", { publishedAt: null, updatedAt: NOW });
      expect(objectOf(yield* wp.get(`/wp/v2/posts/${post.wireId}`))["date"]).toBe(
        "2026-10-22T11:00:00",
      );
    }),
  );

  it.effect(
    "keeps a whole field asked for twice, a scalar asked for by a sub-field, and skips a missing one",
    () =>
      Effect.gen(function* () {
        const wp = site();
        const post = yield* wp.create("posts", {});
        expect(
          objectOf(
            yield* wp.get(`/wp/v2/posts/${post.wireId}`, [
              ["_fields", "title,title.rendered,slug.part,nothing"],
            ]),
          ),
        ).toEqual({ title: { rendered: "<title>A title</title>" }, slug: "a-slug" });
      }),
  );

  it.effect("is public for the anonymous when an embedded parent is serveable", () =>
    Effect.gen(function* () {
      const wp = site();
      const parent = yield* wp.create("pages", { slug: "parent" });
      const child = yield* wp.create("pages", { slug: "child", parentId: parent.id });
      const response = yield* wp.get(`/wp/v2/pages/${child.wireId}`, [["_embed", "up"]]);
      expect(response.headers["cache-control"]).toBe("public");
    }),
  );

  it.effect("reads no related node of an unbound type", () =>
    Effect.gen(function* () {
      const wp = site({ bound: ["post"] });
      const media = yield* wp.create("media", { mimeType: "image/jpeg" });
      const post = yield* wp.create("posts", { featuredMediaId: media.id });
      expect(itemOf(yield* wp.get(`/wp/v2/posts/${post.wireId}`)).featured_media).toBe(0);
      expect(codeOf(yield* wp.get(`/wp/v2/media/${media.wireId}`))).toBe("rest_no_route");
    }),
  );

  it.effect("answers a failing renderer, store or codec as 500 internal_server_error", () =>
    Effect.gen(function* () {
      const rendering = site({ failing: "render" });
      const post = yield* rendering.create("posts", {});
      const failed = yield* rendering.get(`/wp/v2/posts/${post.wireId}`);
      expect([failed.status, codeOf(failed)]).toEqual([500, "internal_server_error"]);
      const listing = yield* site({ failing: "list" }).get("/wp/v2/posts");
      expect([listing.status, codeOf(listing)]).toEqual([500, "internal_server_error"]);
      // The author codec knows only the accounts assigned it, as a real codec's table does.
      const wp = site();
      const outsider: ViewerAccount = { id: "u-outsider", role: "user" };
      const theirs = yield* wp.create("posts", {}, outsider);
      expect(codeOf(yield* wp.get(`/wp/v2/posts/${theirs.wireId}`))).toBe("internal_server_error");
    }),
  );

  it.effect("answers a path outside the prefix as rest_no_route", () =>
    Effect.gen(function* () {
      const wp = site();
      const response = yield* wp.api.handle({ method: "GET", path: "/elsewhere", query: [] });
      expect(codeOf(response)).toBe("rest_no_route");
    }),
  );
});

// ── The wire forms WordPress core answers in (golden) ───────────────────

const isJsonList = Schema.is(Schema.Array(Schema.Json));
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json));
const isFormObject = (form: WireForm): form is { readonly [key: string]: WireForm } =>
  P.isObject(form) && !isJsonList(form);

/** A value's wire form, as `tests/fixtures/wordpress-forms.ts` records WordPress's. */
const formOf = (value: Schema.Json): WireForm => {
  if (P.isNull(value)) return "null";
  if (P.isString(value)) return "string";
  if (P.isNumber(value)) return "number";
  if (P.isBoolean(value)) return "boolean";
  if (isJsonList(value)) {
    return Arr.fromOption(Option.map(Arr.head(value), formOf));
  }
  return isJsonObject(value) ? R.map(value, formOf) : "unknown";
};

/**
 * The deliberate differences from the fixture: core's `meta` carries the
 * fixture's registered meta key where a site with none registered answers
 * `[]`, and phase 1 has no terms, so `categories` is empty.
 */
const ADJUSTED: R.ReadonlyRecord<string, WireForm> = { meta: [], categories: [] };
const adjusted = (form: WireForm): WireForm =>
  isFormObject(form)
    ? R.map(form, (field, key) => Option.getOrElse(R.get(ADJUSTED, key), () => field))
    : form;

const withoutLinks = (response: WordPressResponse) => R.remove(objectOf(response), "_links");

describe("the wp/v2 read API — the wire forms WordPress core answers in (golden)", () => {
  it.effect("answers /posts and /posts/{id} in core's post form", () =>
    Effect.gen(function* () {
      const wp = site();
      const post = yield* wp.create("posts", {});
      const [first] = decodeBody(Schema.Array(Schema.Record(Schema.String, Schema.Json)))(
        yield* wp.get("/wp/v2/posts"),
      );
      expect(formOf(R.remove(first ?? {}, "_links"))).toEqual(adjusted(POST_FORM));
      const item = yield* wp.get(`/wp/v2/posts/${post.wireId}`);
      expect(formOf(withoutLinks(item))).toEqual(adjusted(POST_FORM));
      const links = itemOf(item)._links;
      expect(
        formOf(
          R.filter(links, (_, rel) => Arr.contains(["self", "collection", "about", "curies"], rel)),
        ),
      ).toEqual(LINKS_FORM);
    }),
  );

  it.effect("answers /pages/{id} in core's page form", () =>
    Effect.gen(function* () {
      const wp = site();
      const page = yield* wp.create("pages", {});
      expect(formOf(withoutLinks(yield* wp.get(`/wp/v2/pages/${page.wireId}`)))).toEqual(
        adjusted(PAGE_FORM),
      );
    }),
  );

  it.effect("answers /media/{id} in core's attachment form", () =>
    Effect.gen(function* () {
      const wp = site();
      const media = yield* wp.create("media", { mimeType: "image/jpeg" });
      expect(formOf(withoutLinks(yield* wp.get(`/wp/v2/media/${media.wireId}`)))).toEqual(
        adjusted(ATTACHMENT_FORM),
      );
    }),
  );

  it.effect("formats date in the site's time zone and date_gmt in UTC, as core does", () =>
    Effect.gen(function* () {
      const wp = site();
      const post = yield* wp.create("posts", {});
      const item = itemOf(yield* wp.get(`/wp/v2/posts/${post.wireId}`));
      expect([item.date, item.date_gmt]).toEqual(["2026-01-01T11:00:00", "2026-01-01T00:00:00"]);
    }),
  );
});

// ── Phase 2: taxonomies and authors ─────────────────────────────────────

const Term = Schema.Struct({
  id: Schema.Finite,
  count: Schema.optionalKey(Schema.Finite),
  parent: Schema.optionalKey(Schema.Finite),
  slug: Schema.String,
  _links: Schema.Record(Schema.String, Schema.Json),
});
const termOf = decodeBody(Term);
const termsOf = decodeBody(Schema.Array(Term));
const User = Schema.Struct({ id: Schema.Finite, slug: Schema.String });
const usersOf = decodeBody(Schema.Array(User));
const sorted = (values: ReadonlyArray<number>) => Arr.sort(values, Order.Number);

/**
 * A site with both taxonomies bound: `news` and its child `sport`
 * (categories), `hot` (a tag); the member's public `open` post in `news`,
 * their draft in `news` and `sport`, and a stranger's public post tagged
 * `hot`; a moderator owns only a draft.
 */
const taxonomySite = () =>
  Effect.gen(function* () {
    const wp = site({ terms: true });
    const news = yield* wp.createTerm("category", { name: "News", slug: "news" });
    const sport = yield* wp.createTerm("category", {
      name: "Sport",
      slug: "sport",
      parentId: news.id,
    });
    const hot = yield* wp.createTerm("post_tag", { name: "Hot", slug: "hot" });
    const open = yield* wp.create("posts", { slug: "open" });
    const draft = yield* wp.create("posts", { slug: "draft", draft: true });
    const theirs = yield* wp.create("posts", { slug: "theirs" }, stranger);
    yield* wp.create("posts", { slug: "moderated", draft: true }, moderator);
    yield* wp.assign("category", open.id, news.id);
    yield* wp.assign("category", draft.id, news.id);
    yield* wp.assign("category", draft.id, sport.id);
    yield* wp.assign("post_tag", theirs.id, hot.id);
    return { wp, news, sport, hot, open, draft, theirs };
  });

describe("the wp/v2 read API — taxonomies (phase 2)", () => {
  it.effect(
    "counts only the assignments the viewer can read (EDGE-001), and hide_empty drops the rest",
    () =>
      Effect.gen(function* () {
        const { wp, news, sport } = yield* taxonomySite();
        const counts = (who: Viewer, query: ReadonlyArray<readonly [string, string]> = []) =>
          Effect.gen(function* () {
            return termsOf(yield* wp.get("/wp/v2/categories", query, who)).map(({ id, count }) => [
              id,
              count,
            ]);
          });
        expect(yield* counts(Option.none())).toEqual([
          [news.wireId, 1],
          [sport.wireId, 0],
        ]);
        expect(yield* counts(Option.some(member))).toEqual([
          [news.wireId, 2],
          [sport.wireId, 1],
        ]);
        expect(yield* counts(Option.none(), [["hide_empty", "true"]])).toEqual([[news.wireId, 1]]);
        expect(yield* counts(Option.some(member), [["hide_empty", "1"]])).toHaveLength(2);
        expect(
          yield* counts(Option.some(member), [
            ["orderby", "count"],
            ["order", "asc"],
          ]),
        ).toEqual([
          [sport.wireId, 1],
          [news.wireId, 2],
        ]);
      }),
  );

  it.effect(
    "answers the total and the paging headers, with an empty page past the end as core does",
    () =>
      Effect.gen(function* () {
        const { wp } = yield* taxonomySite();
        const first = yield* wp.get("/wp/v2/categories", [["per_page", "1"]]);
        expect([first.headers["x-wp-total"], first.headers["x-wp-totalpages"]]).toEqual(["2", "2"]);
        expect(first.headers["link"]).toContain('rel="next"');
        const past = yield* wp.get("/wp/v2/categories", [["page", "9"]]);
        expect([past.status, termsOf(past)]).toEqual([200, []]);
      }),
  );

  it.effect("filters terms by include, exclude, slug, parent and post", () =>
    Effect.gen(function* () {
      const { wp, news, sport, open, draft } = yield* taxonomySite();
      const ids = (query: ReadonlyArray<readonly [string, string]>, who: Viewer = Option.none()) =>
        Effect.gen(function* () {
          return termsOf(yield* wp.get("/wp/v2/categories", query, who)).map(({ id }) => id);
        });
      expect(yield* ids([["slug", "sport"]])).toEqual([sport.wireId]);
      expect(yield* ids([["exclude", String(news.wireId)]])).toEqual([sport.wireId]);
      expect(yield* ids([["parent", "0"]])).toEqual([news.wireId]);
      expect(yield* ids([["parent", String(news.wireId)]])).toEqual([sport.wireId]);
      expect(yield* ids([["post", String(open.wireId)]])).toEqual([news.wireId]);
      expect(yield* ids([["post", String(draft.wireId)]], Option.some(member))).toEqual([
        news.wireId,
        sport.wireId,
      ]);
      expect(
        yield* ids([
          ["include", `${sport.wireId},${news.wireId}`],
          ["orderby", "include"],
        ]),
      ).toEqual([sport.wireId, news.wireId]);
    }),
  );

  it.effect(
    "answers post= for a post the viewer can't read as an unknown post (SEC-AUTH-ENUM-001)",
    () =>
      Effect.gen(function* () {
        const { wp, draft } = yield* taxonomySite();
        const hidden = yield* wp.get("/wp/v2/categories", [["post", String(draft.wireId)]]);
        const unknown = yield* wp.get("/wp/v2/categories", [["post", "999"]]);
        expect([hidden.status, codeOf(hidden)]).toEqual([400, "rest_post_invalid_id"]);
        expect([unknown.status, codeOf(unknown)]).toEqual([400, "rest_post_invalid_id"]);
      }),
  );

  it.effect(
    "answers one term, its readable parent, and 404 rest_term_invalid for an unknown id",
    () =>
      Effect.gen(function* () {
        const { wp, news, sport, hot } = yield* taxonomySite();
        const child = termOf(yield* wp.get(`/wp/v2/categories/${sport.wireId}`));
        expect(child.parent).toBe(news.wireId);
        expect(R.has(child._links, "up")).toBe(true);
        expect(termOf(yield* wp.get(`/wp/v2/tags/${hot.wireId}`)).parent).toBeUndefined();
        const missing = yield* wp.get("/wp/v2/categories/999");
        expect([missing.status, codeOf(missing)]).toEqual([404, "rest_term_invalid"]);
        const edit = yield* wp.get(`/wp/v2/tags/${hot.wireId}`, [["context", "edit"]]);
        expect([edit.status, codeOf(edit)]).toEqual([401, "rest_forbidden_context"]);
      }),
  );

  it.effect("refuses the term parameters it can't honour", () =>
    Effect.gen(function* () {
      const { wp } = yield* taxonomySite();
      const refused = yield* Effect.forEach(
        [
          ["/wp/v2/categories", "search", "news"],
          ["/wp/v2/categories", "orderby", "term_group"],
          ["/wp/v2/tags", "parent", "1"],
          ["/wp/v2/tags", "hide_empty", "maybe"],
        ] as const,
        ([path, name, value]) => wp.get(path, [[name, value]]),
        { concurrency: 1 },
      );
      expect(refused.map(codeOf)).toEqual(refused.map(() => "rest_invalid_param"));
    }),
  );
});

describe("the wp/v2 read API — items and their terms (phase 2)", () => {
  it.effect("lists the members of a term through memberFilter, joined by tax_relation", () =>
    Effect.gen(function* () {
      const { wp, news, sport, hot, open, theirs } = yield* taxonomySite();
      const ids = (query: ReadonlyArray<readonly [string, string]>) =>
        Effect.gen(function* () {
          return sorted(listed(yield* wp.get("/wp/v2/posts", query)));
        });
      expect(yield* ids([["categories", String(news.wireId)]])).toEqual([open.wireId]);
      // The only post in `sport` is a draft: nothing an anonymous viewer can read.
      expect(yield* ids([["categories", String(sport.wireId)]])).toEqual([]);
      expect(yield* ids([["tags", String(hot.wireId)]])).toEqual([theirs.wireId]);
      expect(
        yield* ids([
          ["categories", String(news.wireId)],
          ["tags", String(hot.wireId)],
        ]),
      ).toEqual([]);
      expect(
        yield* ids([
          ["categories", String(news.wireId)],
          ["tags", String(hot.wireId)],
          ["tax_relation", "OR"],
        ]),
      ).toEqual(sorted([open.wireId, theirs.wireId]));
      expect(yield* ids([["categories", "999"]])).toEqual([]);
    }),
  );

  it.effect(
    "excludes a term's readable members through nonMemberFilter, joined by tax_relation",
    () =>
      Effect.gen(function* () {
        const { wp, news, sport, hot, open, theirs } = yield* taxonomySite();
        const ids = (query: ReadonlyArray<readonly [string, string]>) =>
          Effect.gen(function* () {
            return sorted(listed(yield* wp.get("/wp/v2/posts", query)));
          });
        expect(yield* ids([["categories_exclude", String(news.wireId)]])).toEqual([theirs.wireId]);
        expect(yield* ids([["tags_exclude", String(hot.wireId)]])).toEqual([open.wireId]);
        // `sport`'s only post is a draft the anonymous viewer can't read: its assignment excludes nothing.
        expect(yield* ids([["categories_exclude", String(sport.wireId)]])).toEqual(
          sorted([open.wireId, theirs.wireId]),
        );
        // An unknown term excludes nothing, as an absent one doesn't.
        expect(yield* ids([["categories_exclude", "999"]])).toEqual(
          sorted([open.wireId, theirs.wireId]),
        );
        expect(
          yield* ids([
            ["categories", String(news.wireId)],
            ["tags_exclude", String(hot.wireId)],
          ]),
        ).toEqual([open.wireId]);
        const both = [
          ["categories_exclude", String(news.wireId)],
          ["tags_exclude", String(hot.wireId)],
        ] as const;
        expect(yield* ids(both)).toEqual([]);
        expect(yield* ids([...both, ["tax_relation", "OR"]])).toEqual(
          sorted([open.wireId, theirs.wireId]),
        );
      }),
  );

  it.effect("refuses an _exclude list past the cap and a taxonomy the post type doesn't take", () =>
    Effect.gen(function* () {
      const { wp, news } = yield* taxonomySite();
      const tooMany = Array.from({ length: MAX_LIST_PARAMETER + 1 }, (_, index) =>
        String(index + 1),
      ).join(",");
      const responses = yield* Effect.all(
        [
          wp.get("/wp/v2/posts", [["categories_exclude", tooMany]]),
          wp.get("/wp/v2/pages", [["categories", String(news.wireId)]]),
          wp.get("/wp/v2/pages", [["categories_exclude", String(news.wireId)]]),
        ],
        { concurrency: "unbounded" },
      );
      expect(responses.map(codeOf)).toEqual(responses.map(() => "rest_invalid_param"));
    }),
  );

  it.effect(
    "shows an item's readable terms, its wp:term link and its embedded terms, one read per taxonomy",
    () =>
      Effect.gen(function* () {
        const { wp, news, hot, open, theirs } = yield* taxonomySite();
        const Shown = Schema.Struct({
          id: Schema.Finite,
          categories: Schema.Array(Schema.Finite),
          tags: Schema.Array(Schema.Finite),
          _links: Schema.Struct({
            "wp:term": Schema.Array(Schema.Struct({ taxonomy: Schema.String })),
          }),
          _embedded: Schema.Struct({
            "wp:term": Schema.Array(Schema.Array(Schema.Struct({ id: Schema.Finite }))),
          }),
        });
        const before = wp.termReads.length;
        const items = decodeBody(Schema.Array(Shown))(
          yield* wp.get("/wp/v2/posts", [["_embed", "wp:term"]]),
        );
        const byId = (id: number) => items.find((item) => item.id === id);
        expect([byId(open.wireId)?.categories, byId(open.wireId)?.tags]).toEqual([
          [news.wireId],
          [],
        ]);
        expect([byId(theirs.wireId)?.categories, byId(theirs.wireId)?.tags]).toEqual([
          [],
          [hot.wireId],
        ]);
        expect(byId(open.wireId)?._links["wp:term"].map(({ taxonomy }) => taxonomy)).toEqual([
          "category",
          "post_tag",
        ]);
        expect(
          byId(open.wireId)?._embedded["wp:term"].map((terms) => terms.map(({ id }) => id)),
        ).toEqual([[news.wireId], []]);
        expect(wp.termReads.slice(before).map(([taxonomy]) => taxonomy)).toEqual([
          "category",
          "post_tag",
        ]);
      }),
  );

  it.effect("never shows a term through an item the viewer can't read", () =>
    Effect.gen(function* () {
      const { wp, draft } = yield* taxonomySite();
      expect(codeOf(yield* wp.get(`/wp/v2/posts/${draft.wireId}`))).toBe("rest_post_invalid_id");
      const own = decodeBody(Schema.Struct({ categories: Schema.Array(Schema.Finite) }))(
        yield* wp.get(`/wp/v2/posts/${draft.wireId}`, [], Option.some(member)),
      );
      expect(own.categories).toHaveLength(2);
    }),
  );
});

describe("the wp/v2 read API — authors (phase 2)", () => {
  it.effect("lists only the authors of an item the viewer can read (SEC-AUTH-ENUM-001)", () =>
    Effect.gen(function* () {
      const { wp } = yield* taxonomySite();
      const slugs = (who: Viewer, query: ReadonlyArray<readonly [string, string]> = []) =>
        Effect.gen(function* () {
          return usersOf(yield* wp.get("/wp/v2/users", query, who)).map(({ slug }) => slug);
        });
      expect(yield* slugs(Option.none())).toEqual([member.id, stranger.id]);
      expect(yield* slugs(Option.some(moderator))).toEqual([member.id, moderator.id, stranger.id]);
      expect(yield* slugs(Option.none(), [["slug", stranger.id]])).toEqual([stranger.id]);
      expect(
        yield* slugs(Option.none(), [["exclude", String(wp.accounts.assign(member.id))]]),
      ).toEqual([stranger.id]);
      expect(yield* slugs(Option.none(), [["order", "desc"]])).toEqual([stranger.id, member.id]);
      const response = yield* wp.get("/wp/v2/users");
      expect([response.headers["x-wp-total"], response.headers["cache-control"]]).toEqual([
        "2",
        "private, no-store",
      ]);
    }),
  );

  it.effect(
    "answers an account with no readable item as 404 rest_user_invalid_id, exactly as an unknown one",
    () =>
      Effect.gen(function* () {
        const { wp } = yield* taxonomySite();
        const hidden = yield* wp.get(`/wp/v2/users/${wp.accounts.assign(moderator.id)}`);
        const unknown = yield* wp.get("/wp/v2/users/999");
        expect([hidden.status, codeOf(hidden)]).toEqual([404, "rest_user_invalid_id"]);
        expect([unknown.status, codeOf(unknown)]).toEqual([404, "rest_user_invalid_id"]);
        const shown = yield* wp.get(
          `/wp/v2/users/${wp.accounts.assign(moderator.id)}`,
          [],
          Option.some(moderator),
        );
        expect(shown.status).toBe(200);
      }),
  );

  it.effect(
    "answers an order core reserves for list_users as rest_forbidden_orderby, and refuses search",
    () =>
      Effect.gen(function* () {
        const { wp } = yield* taxonomySite();
        const email = yield* wp.get("/wp/v2/users", [["orderby", "email"]]);
        expect([email.status, codeOf(email)]).toEqual([401, "rest_forbidden_orderby"]);
        expect(codeOf(yield* wp.get("/wp/v2/users", [["search", "a"]]))).toBe("rest_invalid_param");
      }),
  );
});

describe("the wp/v2 read API — phase 2 wire forms (golden)", () => {
  it.effect("answers terms and users in core's forms", () =>
    Effect.gen(function* () {
      const { wp, news, hot, open } = yield* taxonomySite();
      const category = yield* wp.get(`/wp/v2/categories/${news.wireId}`);
      expect(formOf(withoutLinks(category))).toEqual(adjusted(CATEGORY_FORM));
      expect(formOf(termOf(category)._links)).toEqual(TERM_LINKS_FORM);
      expect(formOf(withoutLinks(yield* wp.get(`/wp/v2/tags/${hot.wireId}`)))).toEqual(
        adjusted(TAG_FORM),
      );
      expect(
        formOf(withoutLinks(yield* wp.get(`/wp/v2/users/${wp.accounts.assign(member.id)}`))),
      ).toEqual(adjusted(USER_FORM));
      const links = itemOf(yield* wp.get(`/wp/v2/posts/${open.wireId}`))._links;
      expect(formOf(links["wp:term"] ?? null)).toEqual(WP_TERM_LINK_FORM);
    }),
  );

  it.effect("lists the bound taxonomies in the discovery index", () =>
    Effect.gen(function* () {
      const { wp } = yield* taxonomySite();
      const index = decodeBody(
        Schema.Struct({ routes: Schema.Record(Schema.String, Schema.Json) }),
      )(yield* wp.get("/"));
      expect(R.keys(index.routes)).toEqual(
        expect.arrayContaining(["/wp/v2/categories", "/wp/v2/tags/(?P<id>[\\d]+)", "/wp/v2/users"]),
      );
    }),
  );
});

describe("the wp/v2 read API — media from a file leaf", () => {
  it.effect(
    "reads a file whose bytes are pending as missing: 404, out of lists and totals, never featured",
    () =>
      Effect.gen(function* () {
        const wp = site();
        const ready = yield* wp.create("media", { mimeType: "image/jpeg", slug: "ready" });
        const pending = yield* wp.create("media", { mimeType: "image/jpeg", bytesPending: true });
        const post = yield* wp.create("posts", { featuredMediaId: pending.id });

        expect(codeOf(yield* wp.get(`/wp/v2/media/${pending.wireId}`))).toBe(
          "rest_post_invalid_id",
        );
        const list = yield* wp.get("/wp/v2/media");
        expect(listed(list)).toEqual([ready.wireId]);
        expect(list.headers["x-wp-total"]).toBe("1");
        const item = itemOf(yield* wp.get(`/wp/v2/posts/${post.wireId}`, [["_embed", "1"]]));
        expect(item.featured_media).toBe(0);
        expect(R.has(item._embedded ?? {}, "wp:featuredmedia")).toBe(false);
        // Its owner, too, reads it as missing until the bytes are there.
        expect(
          codeOf(yield* wp.get(`/wp/v2/media/${pending.wireId}`, [], Option.some(member))),
        ).toBe("rest_post_invalid_id");
      }),
  );

  it("maps a file version onto the media fields", () => {
    const file = {
      contentHash: "a".repeat(64),
      byteSize: 2048,
      mediaType: "image/png",
      filename: "fern.png",
      bytesPending: false,
    };
    const blobs = { publicUrl: (key: string) => Option.some(`https://cdn.example.org/${key}`) };
    const described = { caption: "c", description: "d", altText: "A fern" };
    const media = fileMediaFields(file, blobs, described);
    expect(media).toMatchObject({
      mediaType: "image",
      mimeType: "image/png",
      altText: "A fern",
      fileSize: Option.some(2048),
      bytesPending: false,
      mediaDetails: {},
    });
    expect(media.sourceUrl).toMatch(/^https:\/\/cdn\.example\.org\//);
    // Pending bytes: no URL, and the item is marked pending.
    const pendingMedia = fileMediaFields({ ...file, bytesPending: true }, blobs, described);
    expect([pendingMedia.sourceUrl, pendingMedia.bytesPending]).toEqual(["", true]);
    // A top-level type WordPress doesn't name is `application`.
    expect(fileMediaFields({ ...file, mediaType: "model/gltf" }, blobs, described).mediaType).toBe(
      "application",
    );
    expect(
      fileMediaFields(file, blobs, { ...described, mediaDetails: { width: 10 } }).mediaDetails,
    ).toEqual({ width: 10 });
  });
});
/** A post written through `./Paths`' `routable`, so its slug is its claimed path. */
const routed = () => {
  const wp = site();
  const paths = makeInMemoryPathStore();
  const posts = routable(wp.ops.posts, { column: "slug", paths, chain: wp.chains.posts });
  return { wp, paths, posts };
};

describe("the wp/v2 read API — a routable leaf's paths", () => {
  it.effect(
    "finds a renamed post by its canonical path only: an alias neither matches ?slug= nor redirects",
    () =>
      Effect.gen(function* () {
        const { wp, paths, posts } = routed();
        const { id } = yield* wp.as(
          Option.some(member),
          posts.create({
            id: Option.none(),
            state: {
              title: "T",
              content: "",
              excerpt: "",
              slug: "old",
              publishedAt: PAST,
              updatedAt: PAST,
              visibility: "public",
              draft: false,
            },
          }),
        );
        yield* wp.as(Option.some(member), posts.update({ id, patch: { slug: "new" } }));
        const wireId = wp.nodes.assign(id);
        // The path table keeps "old" as an alias of the node.
        const canonical = (path: string) =>
          Option.map(HashMap.get(paths.entries(), path), (entry) => entry.canonical);
        expect([canonical("new"), canonical("old")]).toEqual([
          Option.some(true),
          Option.some(false),
        ]);
        expect(listed(yield* wp.get("/wp/v2/posts", [["slug", "new"]]))).toEqual([wireId]);
        expect(listed(yield* wp.get("/wp/v2/posts", [["slug", "old"]]))).toEqual([]);
        // `link` is built from the canonical path the slug column holds.
        const item = objectOf(yield* wp.get(`/wp/v2/posts/${wireId}`));
        expect([item["slug"], item["link"]]).toEqual(["new", "https://example.org/post/new"]);
      }),
  );

  it.effect("reveals nothing of a hidden node through its path or its alias", () =>
    Effect.gen(function* () {
      const { wp, posts } = routed();
      const { id } = yield* wp.as(
        Option.some(member),
        posts.create({
          id: Option.none(),
          state: {
            title: "T",
            content: "",
            excerpt: "",
            slug: "secret",
            publishedAt: PAST,
            updatedAt: PAST,
            visibility: "private",
            draft: false,
          },
        }),
      );
      yield* wp.as(Option.some(member), posts.update({ id, patch: { slug: "secret-2" } }));
      const wireId = wp.nodes.assign(id);
      const anonymous = yield* Effect.forEach(
        ["secret", "secret-2"],
        (slug) => wp.get("/wp/v2/posts", [["slug", slug]]),
        { concurrency: 1 },
      );
      expect(
        anonymous.map((response) => [listed(response), response.headers["x-wp-total"]]),
      ).toEqual([
        [[], "0"],
        [[], "0"],
      ]);
      // Its owner finds it by its canonical path, never by the alias.
      const owned = (slug: string) =>
        wp.get(
          "/wp/v2/posts",
          [
            ["slug", slug],
            ["status", "private"],
          ],
          Option.some(member),
        );
      expect(listed(yield* owned("secret-2"))).toEqual([wireId]);
      expect(listed(yield* owned("secret"))).toEqual([]);
    }),
  );
});
