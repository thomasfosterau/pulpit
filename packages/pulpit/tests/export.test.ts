/**
 * `./Export` over the in-memory seams, each archive read back with Effect's
 * own zip decoder.
 *
 * - Every node once whatever the page size, a localised one never split.
 * - What each account gets: private and deleted nodes, and history, only
 *   where they could read them (`SEC-AUTH-ENUM-001`), and never another
 *   account's job.
 * - A step retried, a job unfinished or discarded, and missing bytes.
 * - Dates and bigints survive the round trip through `./ReferenceImport`.
 *
 * @module tests/export
 */

// @effect-diagnostics experimentalApiUsage:off -- the archive is read back with the decoder of the zip module that wrote it.
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Zip from "effect/encoding/Zip";
import * as Exit from "effect/Exit";
import * as Formatter from "effect/Formatter";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { ownedAccess } from "../src/Access.ts";
import { blobKey, sha256Hex } from "../src/Blobs.ts";
import {
  defineExport,
  ExportCursor,
  ExportDeclarationError,
  ExportedNodeText,
  exportFamily,
  toImportRecord,
  type ExportFamily,
  type ExportOps,
  type StageRequest,
} from "../src/Export.ts";
import { eq } from "../src/Filter.ts";
import { defineLocaleLevel } from "../src/Localisation.ts";
import { defineReferenceImport } from "../src/ReferenceImport.ts";
import type { LeafRow, SubtypeDefinition } from "../src/Subtype.ts";
import {
  makeInMemoryBlobStore,
  makeInMemoryDocumentStore,
  makeInMemoryExternalIdStore,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryVersionChain,
  type InMemoryBlobFailure,
} from "../src/testing.ts";
import type { ChainState } from "../src/VersionChain.ts";
import type { Viewer, ViewerAccount } from "../src/Viewer.ts";
import {
  admin,
  contributor,
  gardeneriaPolicy,
  member,
  NOW,
  otherMember,
  textOf,
} from "./fixtures.ts";

const none = Option.none<string>();
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytesOf = (value: string) => new TextEncoder().encode(value);

/** A viewer a test switches. */
const switchable = (first: ViewerAccount) => {
  let viewer: Viewer = Option.some(first);
  return {
    viewer: Effect.sync(() => viewer),
    as: (next: Viewer) => {
      viewer = next;
    },
  };
};

const leafOf = (
  type: string,
  columns: ReadonlyArray<string>,
  options: {
    readonly access?: SubtypeDefinition<LeafRow, LeafRow, never, never>["access"];
    readonly localised?: ReadonlyArray<string>;
  } = {},
): SubtypeDefinition<LeafRow, LeafRow, never, never> => {
  const chain = makeInMemoryVersionChain(type);
  return {
    type,
    access: options.access ?? { kind: "reference" },
    chain,
    leaves: makeInMemoryLeafStore(chain, {
      columns,
      now: NOW,
      ...(options.localised !== undefined && { localised: true }),
    }),
    // The export reads as its own viewer, never as this one.
    viewer: Effect.succeedNone,
    policy: gardeneriaPolicy,
    followers: makeInMemoryFollowers([]),
    toResource: (row) => row,
    ...(options.localised !== undefined && {
      locales: defineLocaleLevel({ columns: options.localised }),
    }),
  };
};

const seed = (
  leaf: SubtypeDefinition<LeafRow, LeafRow, never, never>,
  id: string,
  state: ChainState,
  locales?: Readonly<Record<string, ChainState>>,
) =>
  leaf.chain.create({
    id: Option.some(id),
    state,
    actorId: none,
    ...(locales !== undefined && { locales }),
  });

type Ops = ExportOps<InMemoryBlobFailure, never>;

const CursorText = Schema.fromJsonString(ExportCursor);

/** Stage the whole job; each cursor goes through JSON, as a host's would. */
const stageAll = (
  ops: Ops,
  request: Omit<StageRequest, "after">,
  after: Option.Option<ExportCursor> = Option.none(),
): Effect.Effect<number, Effect.Error<ReturnType<Ops["stage"]>> | Schema.SchemaError> =>
  Effect.gen(function* () {
    const { next, nodes } = yield* ops.stage({ ...request, after });
    if (Option.isNone(next)) return nodes;
    const stored = yield* Effect.flatMap(
      Schema.encodeEffect(CursorText)(next.value),
      Schema.decodeEffect(CursorText),
    );

    return nodes + (yield* stageAll(ops, request, Option.some(stored)));
  });

/** The archive's files, by path; a path written twice fails the test. */
const unzip = (ops: Ops, job: string) =>
  Effect.gen(function* () {
    const files = yield* ops.archive(job).pipe(
      Stream.pipeThroughChannel(Zip.decode()),
      Stream.mapEffect(
        ({ body, header }) =>
          Effect.map(Stream.mkUint8Array(body), (bytes) => [header.path, bytes] as const),
        { concurrency: 1 },
      ),
      Stream.runCollect,
    );

    const paths = Array.map(files, ([path]) => path);
    expect(Array.dedupe(paths)).toEqual(paths);
    return Record.fromEntries(files);
  });

const fileText = (files: Readonly<Record<string, Uint8Array>>, path: string) =>
  Effect.map(Effect.fromOption(Record.get(files, path)), text);
const nodeAt = (files: Readonly<Record<string, Uint8Array>>, path: string) =>
  Effect.flatMap(fileText(files, path), Schema.decodeEffect(ExportedNodeText));
const manifestOf = (files: Readonly<Record<string, Uint8Array>>) =>
  Effect.flatMap(
    fileText(files, "manifest.json"),
    Schema.decodeEffect(Schema.fromJsonString(Schema.Json)),
  );
const contentPaths = (files: Readonly<Record<string, Uint8Array>>) =>
  Array.sort(
    Array.filter(Record.keys(files), (path) => path.startsWith("content/")),
    Order.String,
  );
const failureOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.exit(effect), (exit) =>
    Exit.match(exit, { onSuccess: () => "succeeded", onFailure: (cause) => String(cause) }),
  );

/** A job run to its end, and every node its archive holds. */
const exported = Effect.fnUntraced(function* (ops: Ops, request: Omit<StageRequest, "after">) {
  yield* stageAll(ops, request);
  const files = yield* unzip(ops, request.job);
  return yield* Effect.forEach(
    Array.filter(contentPaths(files), (path) => path.endsWith(".json")),
    (path) => nodeAt(files, path),
    { concurrency: 1 },
  );
});

/** Declares an export with nowhere to read files from. */
const declare = (families: ReadonlyArray<ExportFamily<never, never>>) => () =>
  defineExport({
    viewer: Effect.succeedNone,
    canExport: () => true,
    families,
    staging: makeInMemoryBlobStore(),
  });

const siteOf = (
  viewer: Effect.Effect<Viewer>,
  families: ReadonlyArray<ExportFamily<never, never>>,
) => {
  const staging = makeInMemoryBlobStore();
  const blobs = makeInMemoryBlobStore();
  const ops = defineExport({
    viewer,
    canExport: (account) => account.id !== otherMember.id,
    families,
    blobs,
    staging,
  });
  return { ops, staging, blobs };
};

describe("a full export", () => {
  it.effect.each([1, 2, 3, 1000])("holds every node once, %i at a time", (limit) =>
    Effect.gen(function* () {
      const works = leafOf("works", ["title"]);
      const notes = leafOf("notes", ["slug", "title"], { localised: ["title"] });
      yield* Effect.forEach(["a", "b", "c"], (id) => seed(works, id, { title: `Work ${id}` }), {
        concurrency: 1,
      });
      yield* seed(notes, "n1", { slug: "one" }, { en: { title: "One" }, fr: { title: "Un" } });
      yield* seed(notes, "n2", { slug: "two" });
      yield* seed(
        notes,
        "n3",
        { slug: "three" },
        { de: { title: "Drei" }, en: { title: "Three" }, fr: { title: "Trois" } },
      );
      const { ops } = siteOf(Effect.succeedSome(admin), [
        exportFamily({ leaf: works }),
        exportFamily({ leaf: notes }),
      ]);
      expect(yield* stageAll(ops, { job: "j", limit })).toBe(6);
      const files = yield* unzip(ops, "j");
      expect(contentPaths(files)).toEqual([
        "content/notes/n1.en.md",
        "content/notes/n1.fr.md",
        "content/notes/n1.json",
        "content/notes/n2.json",
        "content/notes/n2.md",
        "content/notes/n3.de.md",
        "content/notes/n3.en.md",
        "content/notes/n3.fr.md",
        "content/notes/n3.json",
        "content/works/a.json",
        "content/works/a.md",
        "content/works/b.json",
        "content/works/b.md",
        "content/works/c.json",
        "content/works/c.md",
      ]);
      const n1 = yield* nodeAt(files, "content/notes/n1.json");
      expect(n1.state).toEqual({ slug: "one" });
      expect(n1.locales).toEqual({ en: { title: "One" }, fr: { title: "Un" } });
      expect(yield* fileText(files, "content/notes/n1.fr.md")).toMatch(
        /^---\n(?=[\s\S]*title: Un\n)(?=[\s\S]*slug: one\n)(?=[\s\S]*locale: fr\n)[\s\S]*---\n$/,
      );
      expect(yield* manifestOf(files)).toMatchObject({
        nodes: { works: 3, notes: 3 },
        missingFiles: [],
      });
    }),
  );

  it.effect("keeps ids that aren't file names inside their folder", () =>
    Effect.gen(function* () {
      const works = leafOf("works", ["title"]);
      yield* seed(works, "../../etc/passwd", { title: "x" });
      const { ops } = siteOf(Effect.succeedSome(admin), [exportFamily({ leaf: works })]);
      yield* stageAll(ops, { job: "../j" });
      expect(contentPaths(yield* unzip(ops, "../j"))).toEqual([
        "content/works/%2E%2E%2F%2E%2E%2Fetc%2Fpasswd.json",
        "content/works/%2E%2E%2F%2E%2E%2Fetc%2Fpasswd.md",
      ]);
    }),
  );

  it.effect("renders the family's Markdown over its documents, and exports only its columns", () =>
    Effect.gen(function* () {
      const documents = makeInMemoryDocumentStore<Schema.Json>();
      const { hash: first } = yield* documents.put({ text: "first" });
      const { hash: second } = yield* documents.put({ text: "second" });
      const works = leafOf("works", ["title", "body", "secret"]);
      yield* seed(works, "a", { title: "A", body: first, secret: "s3cret" });
      yield* works.chain.update({ id: "a", patch: { body: second }, actorId: none });
      const { ops } = siteOf(Effect.succeedSome(admin), [
        exportFamily({
          leaf: works,
          columns: ["title", "body"],
          documents: { columns: ["body"], store: documents },
          markdown: ({ columns, documents: found }) =>
            Effect.succeed({
              frontMatter: { title: textOf(columns["title"] ?? null) },
              body: Formatter.formatJson(found[textOf(columns["body"] ?? null)]),
            }),
        }),
      ]);
      yield* stageAll(ops, { job: "j", history: true });
      const files = yield* unzip(ops, "j");
      const node = yield* nodeAt(files, "content/works/a.json");
      expect(node.documents).toEqual({
        [first]: { text: "first" },
        [second]: { text: "second" },
      });
      expect(Array.map(node.history, ({ version, state }) => [version, state["body"]])).toEqual([
        [0n, first],
        [1n, second],
      ]);
      expect(yield* fileText(files, "content/works/a.md")).toContain('---\n\n{"text":"second"}\n');
      expect(Array.some(Record.values(files), (bytes) => text(bytes).includes("s3cret"))).toBe(
        false,
      );
    }),
  );

  it.effect("stores shared bytes once, and lists the ones that are missing", () =>
    Effect.gen(function* () {
      const media = leafOf("media", ["contentHash", "filename"]);
      const { ops, blobs } = siteOf(Effect.succeedSome(admin), [
        exportFamily({ leaf: media, files: true }),
      ]);
      const hash = yield* sha256Hex(bytesOf("pixels"));
      const lost = yield* sha256Hex(bytesOf("lost"));
      yield* blobs.put(blobKey(hash), bytesOf("pixels"), { byteSize: 6, mediaType: "image/png" });
      yield* seed(media, "a", { contentHash: hash, filename: "Holiday.PNG" });
      yield* seed(media, "b", { contentHash: hash, filename: "copy.png" });
      yield* seed(media, "c", { contentHash: lost, filename: "no extension" });
      yield* stageAll(ops, { job: "j" });
      const files = yield* unzip(ops, "j");
      expect(yield* fileText(files, `media/${hash}.png`)).toBe("pixels");
      expect(Record.has(files, `media/${lost}`)).toBe(false);
      expect((yield* nodeAt(files, "content/media/a.json")).files).toEqual({
        [hash]: `media/${hash}.png`,
      });
      expect(yield* fileText(files, "content/media/a.md")).toContain(
        `file: ../../media/${hash}.png`,
      );
      expect(yield* manifestOf(files)).toMatchObject({
        missingFiles: [`media/${lost}`],
      });
    }),
  );
});

describe("who gets what", () => {
  const world = Effect.fnUntraced(function* () {
    const posts = leafOf("posts", ["title", "visibility"], { access: ownedAccess() });
    const post = (id: string, ownerId: string, visibility: string) =>
      Effect.andThen(
        seed(posts, id, { title: id, visibility }),
        posts.leaves.stampOwner(id, ownerId),
      );
    yield* post("mine", member.id, "private");
    yield* post("theirs-private", contributor.id, "private");
    yield* post("theirs-public", contributor.id, "public");
    yield* post("gone", member.id, "public");
    yield* posts.chain.delete("gone", none);

    const { as, viewer } = switchable(admin);
    return { as, posts, ...siteOf(viewer, [exportFamily({ leaf: posts })]) };
  });

  it.effect("the site's owner gets private nodes, and deleted ones when asked", () =>
    Effect.gen(function* () {
      const { ops } = yield* world();
      const live = yield* exported(ops, { job: "live" });
      expect(Array.map(live, ({ id }) => id)).toEqual(["mine", "theirs-private", "theirs-public"]);
      const all = yield* exported(ops, { job: "all", deleted: true });
      expect(Array.map(all, ({ id, action }) => [id, action])).toContainEqual(["gone", "delete"]);
    }),
  );

  it.effect("a member gets what they may read, and history only of what they may write", () =>
    Effect.gen(function* () {
      const { as, ops } = yield* world();
      as(Option.some(member));
      const nodes = yield* exported(ops, { job: "j", deleted: true, history: true });
      expect(Array.map(nodes, ({ id, history }) => [id, history.length])).toEqual([
        ["mine", 1],
        ["theirs-public", 0],
      ]);
    }),
  );

  it.effect("a family narrowed to the account's own nodes", () =>
    Effect.gen(function* () {
      const { posts } = yield* world();
      const { ops } = siteOf(Effect.succeedSome(member), [
        exportFamily({ leaf: posts, where: (account) => eq("ownerId", account.id) }),
      ]);
      expect(Array.map(yield* exported(ops, { job: "j" }), ({ id }) => id)).toEqual(["mine"]);
    }),
  );

  it.effect("no one else reads or discards a job, and a refused account starts none", () =>
    Effect.gen(function* () {
      const { as, ops, staging } = yield* world();
      yield* stageAll(ops, { job: "j" });
      as(Option.some(member));
      expect(yield* failureOf(unzip(ops, "j"))).toContain("ExportIncomplete");
      yield* ops.discard("j");
      expect(HashMap.size(staging.objects())).toBe(1);
      as(Option.some(otherMember));
      expect(yield* failureOf(ops.stage({ job: "j", after: Option.none() }))).toContain(
        "Forbidden",
      );
      expect(yield* failureOf(unzip(ops, "j"))).toContain("Forbidden");
      expect(yield* failureOf(ops.discard("j"))).toContain("Forbidden");
      as(Option.none());
      expect(yield* failureOf(ops.stage({ job: "j", after: Option.none() }))).toContain(
        "Unauthorized",
      );
    }),
  );
});

describe("a job", () => {
  const twoWorks = Effect.fnUntraced(function* () {
    const works = leafOf("works", ["title"]);
    yield* seed(works, "a", { title: "A" });
    yield* seed(works, "c", { title: "C" });

    return { works, ...siteOf(Effect.succeedSome(admin), [exportFamily({ leaf: works })]) };
  });

  it.effect("a retried step answers as it did, whatever changed since", () =>
    Effect.gen(function* () {
      const { ops, works } = yield* twoWorks();
      const step = { job: "j", after: Option.none<ExportCursor>(), limit: 1 };
      const first = yield* ops.stage(step);
      yield* seed(works, "0", { title: "Sorts first" });
      expect(yield* ops.stage(step)).toEqual(first);
      yield* ops.stage({ ...step, after: first.next });
      expect(contentPaths(yield* unzip(ops, "j"))).toEqual([
        "content/works/a.json",
        "content/works/a.md",
        "content/works/c.json",
        "content/works/c.md",
      ]);
    }),
  );

  it.effect("has no archive until its last page is staged, nor after it is discarded", () =>
    Effect.gen(function* () {
      const { ops, staging } = yield* twoWorks();
      yield* ops.stage({ job: "j", after: Option.none(), limit: 1 });
      expect(yield* failureOf(unzip(ops, "j"))).toContain("ExportIncomplete");
      yield* stageAll(ops, { job: "j", limit: 1 });
      yield* stageAll(ops, { job: "j2", limit: 1 });
      yield* ops.discard("j");
      expect(yield* failureOf(unzip(ops, "j"))).toContain("ExportIncomplete");
      expect(HashMap.size(staging.objects())).toBe(2);
      expect(contentPaths(yield* unzip(ops, "j2"))).toHaveLength(4);
    }),
  );

  it.effect("refuses a cursor for a family it doesn't have", () =>
    Effect.gen(function* () {
      const { ops } = yield* twoWorks();
      const after = Option.some({ batch: 1, type: "gone" });
      expect(yield* failureOf(ops.stage({ job: "j", after }))).toContain("UnknownExportFamily");
    }),
  );

  it("refuses to be declared with no family, a repeated one, or files with nowhere to read", () => {
    const family = exportFamily({ leaf: leafOf("works", ["title"]) });
    const files = exportFamily({ leaf: leafOf("media", ["contentHash"]), files: true });
    expect(declare([])).toThrow(ExportDeclarationError);
    expect(declare([family, family])).toThrow(ExportDeclarationError);
    expect(declare([files])).toThrow(ExportDeclarationError);
    expect(declare([family])).not.toThrow();
  });
});

describe("taking an export back", () => {
  it.effect("ReferenceImport writes the same state, dates and bigints included", () =>
    Effect.gen(function* () {
      const columns = ["title", "tags", "bornAt", "population", "note"];
      const places = leafOf("places", columns);
      const state = {
        title: "Fitzroy: “north” # 3",
        tags: ["a", "b"],
        bornAt: DateTime.toDate(DateTime.makeUnsafe("1858-09-10T00:00:00.000Z")),
        population: 9_007_199_254_740_993n,
        note: null,
      };
      yield* seed(places, "p1", state);
      const { ops } = siteOf(Effect.succeedSome(admin), [exportFamily({ leaf: places })]);
      yield* stageAll(ops, { job: "j" });
      const node = yield* nodeAt(yield* unzip(ops, "j"), "content/places/p1.json");
      expect(node.state).toEqual(state);

      const target = leafOf("places", columns);
      const ids = makeInMemoryExternalIdStore();
      const imports = defineReferenceImport({
        leaf: target,
        ids,
        authorities: ["export"],
        actor: contributor,
        fields: {
          title: "overwrite",
          tags: "overwrite",
          bornAt: "overwrite",
          population: "overwrite",
        },
      });
      const batch = { authority: "export", records: [toImportRecord(node)] };
      expect(yield* imports.run(batch)).toMatchObject({ created: 1 });
      expect(yield* imports.run(batch)).toMatchObject({ unchanged: 1 });
      const [link] = ids.links();
      const row = yield* target.leaves.get(link?.nodeId ?? "");
      expect(Option.getOrNull(row)).toMatchObject({
        title: state.title,
        tags: state.tags,
        bornAt: state.bornAt,
        population: state.population,
      });
    }),
  );
});
