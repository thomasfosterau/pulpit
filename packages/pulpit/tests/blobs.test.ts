/**
 * File and media leaves.
 *
 * - The content hash and its key: SHA-256 over the bytes, keyed `sha256/<hash>`.
 * - The commit-ordered write: the version first (pending), the bytes after
 *   the commit, then the confirmation; equal bytes are stored once and
 *   never pending; a failed byte write leaves the node `bytesPending` with
 *   no URL, and `confirmBytes` finishes it; a confirmation never lands over
 *   a later version; `restoreVersion` restores the reference to old bytes,
 *   which are still there.
 * - The media type: identified from the bytes, else octet-stream, else the
 *   client's claim only under `trustDeclaredType`; no URL for an active type.
 * - Direct uploads: the hash comes from the staged bytes, so bytes under a
 *   hash they don't have are never confirmed, nor bytes swapped after hashing.
 * - The usage index's ends.
 *
 * @module tests/blobs
 */

import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import {
  blobKey,
  ContentHash,
  defineDirectUploads,
  defineFileWrites,
  fileResourceFields,
  fileUrl,
  fileUsageEnds,
  sha256Hex,
  isActiveMediaType,
  type BlobStore,
  type FileWrite,
  type MediaTypePolicy,
} from "../src/Blobs.ts";
import { ownedAccess } from "../src/Access.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import {
  makeInMemoryBlobStaging,
  makeInMemoryBlobStore,
  makeInMemoryVersionChain,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
} from "../src/testing.ts";
import { decodes, gardeneriaPolicy, member, NOW } from "./fixtures.ts";

const bytesOf = (text: string) => new TextEncoder().encode(text);
const ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

describe("the content hash", () => {
  it.effect("is SHA-256 over the bytes, as 64 lowercase hex characters", () =>
    Effect.gen(function* () {
      expect(yield* sha256Hex(bytesOf("abc"))).toBe(ABC);
      expect(decodes(ContentHash, ABC)).toBe(true);
      expect(decodes(ContentHash, ABC.toUpperCase())).toBe(false);
    }),
  );

  it("keys the blob by the hash alone", () => {
    expect(blobKey(ABC)).toBe(`sha256/${ABC}`);
  });

  it("the file fields are on the resource only", () => {
    expect(Record.keys(fileResourceFields)).toEqual([
      "contentHash",
      "byteSize",
      "mediaType",
      "filename",
      "bytesPending",
    ]);
  });
});

const uploadOf = (text: string) => ({
  bytes: bytesOf(text),
  mediaType: "text/plain",
  filename: "a.txt",
});

const images = (policy: MediaTypePolicy = { trustDeclaredType: true }) => {
  const chain = makeInMemoryVersionChain("images");
  const leaves = makeInMemoryLeafStore(chain, {
    columns: ["visibility", "contentHash", "byteSize", "mediaType", "filename", "bytesPending"],
    now: NOW,
  });
  const leaf = defineSubtype({
    type: "images",
    access: ownedAccess(),
    chain,
    leaves,
    viewer: Effect.succeedSome(member),
    policy: gardeneriaPolicy,
    followers: makeInMemoryFollowers([]),
    toResource: (row: LeafRow) => row,
  });
  const blobs = makeInMemoryBlobStore();
  const log: Array<string> = [];
  const transact = <A, E2>(effect: Effect.Effect<A, E2>) =>
    Effect.tap(effect, () => Effect.sync(() => log.push("commit")));
  const files = defineFileWrites({
    ...policy,
    leaf,
    blobs: {
      ...blobs,
      put: (key, bytes, head) =>
        Effect.andThen(
          Effect.sync(() => log.push(`put ${key}`)),
          blobs.put(key, bytes, head),
        ),
    },
    transact,
  });
  return { chain, leaf, blobs, files, log, transact, upload: uploadOf };
};

describe("defineFileWrites — the commit-ordered write", () => {
  it.effect("appends the version pending, commits, then puts the bytes and confirms them", () =>
    Effect.gen(function* () {
      const { chain, blobs, files, log, upload } = images();
      const written = yield* files.create({
        id: Option.none(),
        state: { visibility: "public" },
        upload: upload("abc"),
      });
      expect(written).toEqual({
        id: written.id,
        version: 1n,
        contentHash: ABC,
        bytesPending: false,
      });
      expect(log).toEqual(["commit", `put sha256/${ABC}`, "commit"]);
      expect(chain.rows().map((row) => row.state)).toEqual([
        {
          visibility: "public",
          contentHash: ABC,
          byteSize: 3,
          mediaType: "text/plain",
          filename: "a.txt",
          bytesPending: true,
        },
        {
          visibility: "public",
          contentHash: ABC,
          byteSize: 3,
          mediaType: "text/plain",
          filename: "a.txt",
          bytesPending: false,
        },
      ]);
      expect(HashMap.has(blobs.objects(), blobKey(ABC))).toBe(true);
    }),
  );

  it.effect("equal bytes are stored once, and a second upload of them is never pending", () =>
    Effect.gen(function* () {
      const { chain, files, log, upload } = images();
      yield* files.create({ id: Option.none(), state: {}, upload: upload("abc") });
      log.length = 0;
      const second = yield* files.create({ id: Option.none(), state: {}, upload: upload("abc") });
      expect(second.bytesPending).toBe(false);
      expect(log).toEqual(["commit"]);
      expect(chain.rows().at(-1)?.state["bytesPending"]).toBe(false);
    }),
  );

  it.effect(
    "a failed byte write after the commit leaves the node pending, with no URL, until confirmed",
    () =>
      Effect.gen(function* () {
        const { chain, blobs, files, upload } = images();
        blobs.failNextPut();
        const written: FileWrite = yield* files.create({
          id: Option.none(),
          state: {},
          upload: upload("abc"),
        });
        expect(written).toMatchObject({ version: 0n, bytesPending: true });
        expect(chain.rows()).toHaveLength(1);
        const head = { contentHash: ABC, mediaType: "text/plain", bytesPending: true };
        expect(fileUrl(head, blobs)).toEqual(Option.none());
        // Nothing is there yet: confirming writes nothing.
        expect(yield* files.confirmBytes({ id: written.id, version: 0n, contentHash: ABC })).toBe(
          true,
        );
        expect(chain.rows()).toHaveLength(1);
        // The bytes arrive (a retry, or a client's signed upload); now it confirms.
        yield* blobs.put(blobKey(ABC), bytesOf("abc"), { byteSize: 3, mediaType: "text/plain" });
        expect(yield* files.confirmBytes({ id: written.id, version: 0n, contentHash: ABC })).toBe(
          false,
        );
        expect(chain.rows().at(-1)?.state["bytesPending"]).toBe(false);
        expect(fileUrl({ ...head, bytesPending: false }, blobs)).toEqual(
          Option.some(`memory://sha256/${ABC}`),
        );
      }),
  );

  it.effect("a confirmation never lands over a later version", () =>
    Effect.gen(function* () {
      const { chain, blobs, files, upload } = images();
      blobs.failNextPut();
      const first = yield* files.create({ id: Option.none(), state: {}, upload: upload("abc") });
      blobs.failNextPut();
      yield* files.replace({ id: first.id, upload: upload("xyz") });
      yield* blobs.put(blobKey(ABC), bytesOf("abc"), { byteSize: 3, mediaType: "text/plain" });
      const exit = yield* Effect.exit(
        files.confirmBytes({ id: first.id, version: first.version, contentHash: ABC }),
      );
      expect(exit._tag).toBe("Failure");
      expect(chain.rows().at(-1)?.state["bytesPending"]).toBe(true);
    }),
  );

  it.effect(
    "replace is a new version under a new hash; restoreVersion restores the old bytes' reference",
    () =>
      Effect.gen(function* () {
        const { chain, blobs, leaf, files, upload } = images();
        const first = yield* files.create({ id: Option.none(), state: {}, upload: upload("abc") });
        const second = yield* files.replace({ id: first.id, upload: upload("xyz") });
        expect(second.contentHash).not.toBe(ABC);
        yield* leaf.restoreVersion(first.id, first.version);
        expect(chain.rows().at(-1)?.state).toMatchObject({ contentHash: ABC, bytesPending: false });
        // Both byte sets are still there: nothing garbage-collects them.
        expect(HashMap.size(blobs.objects())).toBe(2);
        expect(yield* blobs.get(blobKey(ABC))).toEqual(Option.some(bytesOf("abc")));
      }),
  );

  it.effect("replace honours the expected version", () =>
    Effect.gen(function* () {
      const { files, upload } = images();
      const first = yield* files.create({ id: Option.none(), state: {}, upload: upload("abc") });
      const exit = yield* Effect.exit(
        files.replace({ id: first.id, upload: upload("xyz"), expectedVersion: 0n }),
      );
      expect(exit._tag).toBe("Failure");
    }),
  );
});

const HTML = "<!doctype html><script>alert(1)</script>";
const identifyPng = (bytes: Uint8Array) =>
  bytes[0] === 0x89 ? Option.some("image/png") : Option.none<string>();

describe("the stored media type", () => {
  it.effect.each([
    { label: "HTML claimed as an image", claim: "image/png", policy: {} },
    { label: "HTML claimed as itself", claim: "text/html", policy: {} },
    {
      label: "HTML a family's identifier can't name",
      claim: "text/html",
      policy: { identify: identifyPng },
    },
  ])("$label is stored as octet-stream", ({ claim, policy }) =>
    Effect.gen(function* () {
      const { chain, blobs, files } = images(policy);
      const written = yield* files.create({
        id: Option.none(),
        state: {},
        upload: { bytes: bytesOf(HTML), mediaType: claim, filename: "x.png" },
      });
      expect(chain.rows().at(-1)?.state["mediaType"]).toBe("application/octet-stream");
      const stored = yield* blobs.head(blobKey(written.contentHash));
      expect(Option.map(stored, (head) => head.mediaType)).toEqual(
        Option.some("application/octet-stream"),
      );
    }),
  );

  it.effect("what the bytes are beats the claim, trusted or not", () =>
    Effect.gen(function* () {
      const { chain, files } = images({ identify: identifyPng, trustDeclaredType: true });
      yield* files.create({
        id: Option.none(),
        state: {},
        upload: { bytes: Uint8Array.of(0x89, 1), mediaType: "text/html", filename: "x" },
      });
      expect(chain.rows().at(-1)?.state["mediaType"]).toBe("image/png");
    }),
  );

  it.effect("bytes already stored under an active type are recorded under it, so get no URL", () =>
    Effect.gen(function* () {
      const { chain, blobs, files } = images({});
      const contentHash = yield* sha256Hex(bytesOf(HTML));
      yield* blobs.put(blobKey(contentHash), bytesOf(HTML), {
        byteSize: HTML.length,
        mediaType: "text/html",
      });
      yield* files.create({ id: Option.none(), state: {}, upload: uploadOf(HTML) });
      expect(chain.rows().at(-1)?.state["mediaType"]).toBe("text/html");
      const file = { contentHash, mediaType: "text/html", bytesPending: false };
      expect(fileUrl(file, blobs)).toEqual(Option.none());
      expect(Option.isSome(fileUrl(file, blobs, { serveActive: true }))).toBe(true);
    }),
  );

  it.each([
    ["text/html", true],
    [" Text/HTML ; charset=utf-8", true],
    ["image/svg+xml", true],
    ["application/xhtml+xml", true],
    ["application/xml", true],
    ["text/javascript", true],
    ["text/html,image/png", true],
    ["", true],
    ["image/png", false],
    ["text/plain", false],
    ["application/pdf", false],
    ["application/octet-stream", false],
  ])("isActiveMediaType(%j) is %j", (mediaType, active) => {
    expect(isActiveMediaType(mediaType)).toBe(active);
  });
});

describe("confirmBytes — the bytes must be the version's", () => {
  it.effect.each([{ checksum: true }, { checksum: false }])(
    "never confirms other bytes at the key (store reports a checksum: $checksum)",
    ({ checksum }) =>
      Effect.gen(function* () {
        const { chain, leaf, blobs, transact } = images();
        const store: BlobStore<Effect.Error<ReturnType<typeof blobs.put>>, never> = {
          ...blobs,
          head: (key) =>
            Effect.gen(function* () {
              const head = yield* blobs.head(key);
              const bytes = yield* blobs.get(key);
              if (!checksum || Option.isNone(head) || Option.isNone(bytes)) return head;
              const contentHash = Option.some(yield* sha256Hex(bytes.value));

              return Option.some({ ...head.value, contentHash });
            }),
        };
        const files = defineFileWrites({ leaf, blobs: store, transact });
        blobs.failNextPut();
        const { id, version } = yield* files.create({
          id: Option.none(),
          state: {},
          upload: uploadOf("abc"),
        });
        const confirm = files.confirmBytes({ id, version, contentHash: ABC });
        const head = { byteSize: 3, mediaType: "text/plain" };
        yield* blobs.put(blobKey(ABC), bytesOf("xyz"), head);
        expect(yield* confirm).toBe(true);
        expect(chain.rows()).toHaveLength(1);
        yield* blobs.put(blobKey(ABC), bytesOf("abc"), head);
        expect(yield* confirm).toBe(false);
      }),
  );
});

const direct = (options?: { readonly checksums?: true }) => {
  const base = images({ identify: identifyPng });
  const { leaf, blobs, transact } = base;
  const staging = makeInMemoryBlobStaging(blobs, options);
  const definition = { leaf, blobs, transact, identify: identifyPng };
  const uploads = defineDirectUploads({ ...definition, staging });
  /** Begin an upload and send `bytes` to it. */
  const send = (bytes: Uint8Array) =>
    Effect.map(
      uploads.begin({ byteSize: bytes.byteLength, mediaType: "text/html" }),
      ({ uploadId }) => {
        staging.receive(uploadId, bytes);
        return { uploadId, mediaType: "text/html", filename: "x" };
      },
    );
  return { ...base, definition, staging, uploads, send };
};

describe("defineDirectUploads", () => {
  it.effect.each([
    { label: "with store checksums", options: { checksums: true as const } },
    { label: "without", options: {} },
  ])("$label: stores and confirms the staged bytes under their own hash and type", ({ options }) =>
    Effect.gen(function* () {
      const { chain, blobs, uploads, send } = direct(options);
      const png = Uint8Array.of(0x89, 1, 2);
      const written = yield* uploads.create({
        id: Option.none(),
        state: { visibility: "public" },
        staged: yield* send(png),
      });
      expect(written).toMatchObject({
        version: 1n,
        contentHash: yield* sha256Hex(png),
        bytesPending: false,
      });
      expect(chain.rows().at(-1)?.state).toMatchObject({ byteSize: 3, mediaType: "image/png" });
      expect(yield* blobs.get(blobKey(written.contentHash))).toEqual(Option.some(png));

      const replaced = yield* uploads.replace({
        id: written.id,
        expectedVersion: written.version,
        staged: yield* send(bytesOf(HTML)),
      });
      expect(replaced.contentHash).toBe(yield* sha256Hex(bytesOf(HTML)));
      expect(chain.rows().at(-1)?.state["mediaType"]).toBe("application/octet-stream");
    }),
  );

  it.effect("bytes swapped after they were hashed are never stored or confirmed", () =>
    Effect.gen(function* () {
      const { chain, blobs, definition, staging, send } = direct({ checksums: true });
      const staged = yield* send(bytesOf("abc"));
      const uploads = defineDirectUploads({
        ...definition,
        staging,
        // The client's address is still live, and it writes again before the copy.
        transact: (effect) =>
          Effect.tap(effect, () =>
            Effect.sync(() => staging.receive(staged.uploadId, bytesOf("xyz"))),
          ),
      });
      const written = yield* uploads.create({ id: Option.none(), state: {}, staged });
      expect(written).toMatchObject({ contentHash: ABC, bytesPending: true });
      expect(chain.rows()).toHaveLength(1);
      expect(HashMap.size(blobs.objects())).toBe(0);
    }),
  );

  it.effect("an upload that hasn't arrived writes nothing", () =>
    Effect.gen(function* () {
      const { chain, uploads } = direct();
      const { uploadId } = yield* uploads.begin({ byteSize: 3, mediaType: "text/plain" });
      const staged = { uploadId, mediaType: "text/plain", filename: "x" };
      const created = yield* Effect.flip(uploads.create({ id: Option.none(), state: {}, staged }));
      expect(created._tag).toBe("UploadNotFound");
      expect((yield* Effect.flip(uploads.read(staged)))._tag).toBe("UploadNotFound");
      expect(chain.rows()).toEqual([]);
    }),
  );

  it.effect("read gives a pipeline the bytes as an upload", () =>
    Effect.gen(function* () {
      const { uploads, send } = direct();
      const staged = yield* send(bytesOf("abc"));
      expect(yield* uploads.read(staged)).toEqual({
        bytes: bytesOf("abc"),
        mediaType: "text/html",
        filename: "x",
      });
    }),
  );
});

describe("fileUsageEnds — the usage index as an edge family", () => {
  it("names the user and file ends' columns", () => {
    const { leaf } = images();
    const nodes = { columns: HashSet.make("id", "action"), get: () => Effect.succeedNone };
    const ends = fileUsageEnds({
      user: { type: "posts", access: ownedAccess(), nodes },
      file: { type: "images", access: leaf.access, nodes },
    });
    expect(ends["user"]?.column).toBe("userId");
    expect(ends["file"]?.column).toBe("fileId");
  });
});
