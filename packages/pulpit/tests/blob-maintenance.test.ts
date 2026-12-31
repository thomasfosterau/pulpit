/**
 * Byte-store maintenance: a failed byte write found and finished or
 * reported; missing and altered bytes reported; unreferenced originals and
 * renditions found. Each a page at a time, and none deleting anything.
 *
 * @module tests/blob-maintenance
 */

import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import { checkBytes, findUnreferenced, sweepPending } from "../src/BlobMaintenance.ts";
import { blobKey, defineFileWrites, renditionPrefix, sha256Hex } from "../src/Blobs.ts";
import { ownedAccess } from "../src/Access.ts";
import { defineSubtype, type LeafRow } from "../src/Subtype.ts";
import type { Viewer } from "../src/Viewer.ts";
import {
  makeInMemoryBlobStore,
  makeInMemoryFileIndex,
  makeInMemoryFollowers,
  makeInMemoryLeafStore,
  makeInMemoryPurgeStore,
  makeInMemoryVersionChain,
} from "../src/testing.ts";
import { gardeneriaPolicy, member, NOW } from "./fixtures.ts";

const bytesOf = (text: string) => new TextEncoder().encode(text);
const LATER = DateTime.toDateUtc(DateTime.makeUnsafe("2100-01-01T00:00:00Z"));
const all = { after: Option.none(), limit: 100 };

const setup = () => {
  const chain = makeInMemoryVersionChain("files");
  const blobs = makeInMemoryBlobStore();
  let viewer: Viewer = Option.some(member);
  const leaf = defineSubtype({
    type: "files",
    access: ownedAccess(),
    chain,
    leaves: makeInMemoryLeafStore(chain, {
      columns: ["visibility", "contentHash", "byteSize", "mediaType", "filename", "bytesPending"],
      now: NOW,
    }),
    viewer: Effect.sync(() => viewer),
    policy: gardeneriaPolicy,
    followers: makeInMemoryFollowers([]),
    toResource: (row: LeafRow) => row,
  });
  const files = defineFileWrites({ leaf, blobs, transact: (effect) => effect });
  const create = (text: string) =>
    files.create({
      id: Option.none(),
      state: { visibility: "public" },
      upload: { bytes: bytesOf(text), mediaType: "text/plain", filename: "f" },
    });
  /** A file whose byte write failed. */
  const createPending = (text: string) =>
    Effect.suspend(() => {
      blobs.failNextPut();
      return create(text);
    });
  const put = (key: string, text: string) =>
    blobs.put(key, bytesOf(text), { byteSize: text.length, mediaType: "text/plain" });
  const index = makeInMemoryFileIndex([chain]);
  const signOut = () => {
    viewer = Option.none();
  };
  return { chain, leaf, blobs, files, create, createPending, put, index, signOut };
};

describe("sweepPending", () => {
  it.effect("confirms the versions whose bytes arrived and reports the rest", () =>
    Effect.gen(function* () {
      const { files, create, createPending, put, index } = setup();
      yield* create("done");
      const arrived = yield* createPending("arrived");
      const lost = yield* createPending("lost");
      yield* put(blobKey(arrived.contentHash), "arrived");
      const definition = { files, pending: index };
      const report = yield* sweepPending(definition, { ...all, before: LATER });
      expect(report.confirmed.map(({ id }) => id)).toEqual([arrived.id]);
      expect(report.missing.map(({ id }) => id)).toEqual([lost.id]);
      expect(report.next).toEqual(Option.none());
      // The finished one is not pending again.
      const again = yield* sweepPending(definition, { ...all, before: LATER });
      expect(again.confirmed).toEqual([]);
      expect(again.missing).toHaveLength(1);
    }),
  );

  it.effect("leaves versions younger than the given time alone", () =>
    Effect.gen(function* () {
      const { chain, files, createPending, index } = setup();
      yield* createPending("new");
      const before = chain.rows()[0]?.timestamp ?? LATER;
      const report = yield* sweepPending({ files, pending: index }, { ...all, before });
      expect(report.missing).toEqual([]);
    }),
  );

  it.effect("skips a node written since the page was read, and goes on", () =>
    Effect.gen(function* () {
      const { leaf, files, createPending, put, index } = setup();
      const moved = yield* createPending("one");
      const other = yield* createPending("two");
      yield* put(blobKey(moved.contentHash), "one");
      yield* put(blobKey(other.contentHash), "two");
      const pending: typeof index.pending = (request) =>
        Effect.tap(index.pending(request), () =>
          Effect.orDie(leaf.update({ id: moved.id, patch: { visibility: "private" } })),
        );
      const report = yield* sweepPending(
        { files, pending: { pending } },
        { ...all, before: LATER },
      );
      expect(report.skipped.map(({ id }) => id)).toEqual([moved.id]);
      expect(report.confirmed.map(({ id }) => id)).toEqual([other.id]);
    }),
  );

  it.effect("fails when its viewer may not write, rather than skipping everything", () =>
    Effect.gen(function* () {
      const { files, createPending, put, index, signOut } = setup();
      const file = yield* createPending("one");
      yield* put(blobKey(file.contentHash), "one");
      signOut();
      const error = yield* Effect.flip(
        sweepPending({ files, pending: index }, { ...all, before: LATER }),
      );
      expect(error).toMatchObject({ _tag: "Unauthorized" });
    }),
  );

  it.effect("resumes from the last page's cursor until none is left", () =>
    Effect.gen(function* () {
      const { files, createPending, index } = setup();
      yield* Effect.forEach(["a", "b", "c"], createPending, { concurrency: 1 });
      const page = (after: Option.Option<string>) =>
        sweepPending({ files, pending: index }, { after, limit: 2, before: LATER });
      const first = yield* page(Option.none());
      const second = yield* page(first.next);
      expect([first.missing.length, second.missing.length]).toEqual([2, 1]);
      expect(second.next).toEqual(Option.none());
      expect(Array.dedupe([...first.missing, ...second.missing].map(({ id }) => id))).toHaveLength(
        3,
      );
    }),
  );
});

describe("checkBytes", () => {
  it.effect("reports referenced bytes that are missing, and altered ones when it reads them", () =>
    Effect.gen(function* () {
      const { blobs, create, createPending, put, index } = setup();
      yield* create("good");
      const lost = yield* create("lost");
      const altered = yield* create("altered");
      yield* createPending("never confirmed");
      yield* blobs.delete(blobKey(lost.contentHash));
      yield* put(blobKey(altered.contentHash), "damaged");
      const definition = { references: index, blobs };
      expect(yield* checkBytes(definition, { ...all, read: true })).toEqual({
        checked: 3,
        missing: [lost.contentHash],
        altered: [altered.contentHash],
        next: Option.none(),
      });
      // Without reading, and with no checksum of the store's own, damage goes unseen.
      const quick = yield* checkBytes(definition, all);
      expect([quick.missing, quick.altered]).toEqual([[lost.contentHash], []]);
    }),
  );

  it.effect("sees an altered object by the store's own checksum, without reading it", () =>
    Effect.gen(function* () {
      const { blobs, create, index } = setup();
      const { contentHash } = yield* create("file");
      const other = Option.some(yield* sha256Hex(bytesOf("other")));
      const report = yield* checkBytes(
        {
          references: index,
          blobs: {
            get: () => Effect.die("read"),
            head: (key) =>
              Effect.map(
                blobs.head(key),
                Option.map((head) => ({ ...head, contentHash: other })),
              ),
          },
        },
        all,
      );
      expect(report.altered).toEqual([contentHash]);
    }),
  );
});

describe("findUnreferenced", () => {
  it.effect("reports originals and renditions of no version, and deletes nothing", () =>
    Effect.gen(function* () {
      const { chain, blobs, create, put } = setup();
      const { contentHash } = yield* create("kept");
      const orphan = "a".repeat(64);
      const orphanRendition = "b".repeat(64);
      yield* put(`${renditionPrefix(contentHash)}v1/320.webp`, "r");
      yield* put(blobKey(orphan), "o");
      yield* put(`${renditionPrefix(orphanRendition)}v1/320.webp`, "r");
      yield* put("staging/upload-1", "s");
      const stored = HashMap.size(blobs.objects());
      const store = makeInMemoryPurgeStore({ chains: [chain], blobColumns: ["contentHash"] });
      const report = yield* findUnreferenced({ blobs, store }, all);
      expect(Array.sort(report.unreferenced, Order.String)).toEqual([orphan, orphanRendition]);
      expect(HashMap.size(blobs.objects())).toBe(stored);
      // Pages by key, with an empty page of hashes where the keys aren't the kernel's.
      const last = yield* findUnreferenced(
        { blobs, store },
        { after: Option.some("sha256/z"), limit: 1 },
      );
      expect(last).toEqual({ unreferenced: [], next: Option.some("staging/upload-1") });
    }),
  );
});
