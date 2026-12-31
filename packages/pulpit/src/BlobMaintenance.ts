/**
 * **Byte-store maintenance**: the scheduled checks that find what the
 * commit-ordered write (`./Blobs`) and a purge (`./Purge`) can leave behind.
 * A pending version whose bytes never landed, referenced bytes that are
 * missing or altered, and stored bytes nothing references.
 *
 * Each is one page of work that reports and returns where the next begins,
 * so a host can resume it. None deletes bytes: that stays with purge.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/media.md#blobmaintenance.
 *
 * @copyright Thomas Foster
 * @module pulpit/blob-maintenance
 * @since 0.5.0
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  blobKey,
  hashOfKey,
  sha256Hex,
  type BlobStore,
  type ContentHash,
  type FileWriteOps,
  type ListableBlobStore,
} from "./Blobs.ts";
import type { PurgeStore } from "./Purge.ts";
import { pageWindow } from "./Filter.ts";
import { WriteRejected } from "./Hooks.ts";
import { NodeNotFound, StaleVersion, VersionConflict } from "./VersionChain.ts";

/**
 * One page of a maintenance run: at most `limit` items (clamped to
 * `[1, MAX_PAGE_LIMIT]`), from the start or after the last page's `next`.
 *
 * @since 0.5.0
 */
export interface MaintenancePage<Cursor> {
  readonly after: Option.Option<Cursor>;
  readonly limit: number;
}

const limitOf = (page: { readonly limit: number }) =>
  pageWindow({ limit: page.limit, offset: 0 }).limit;

/** The cursor after a page: its last item, or none when the page wasn't full. */
const nextAfter = <A>(items: ReadonlyArray<A>, limit: number): Option.Option<A> =>
  items.length < limit ? Option.none() : Array.last(items);

// ── The pending sweep ─────────────────────────────────────────────────

/**
 * A node whose current version is still `bytesPending`.
 *
 * @since 0.5.0
 */
export interface PendingFile {
  readonly id: string;
  readonly version: bigint;
  readonly contentHash: ContentHash;
}

/**
 * The read an application supplies over one file leaf's current versions:
 * those pending and written before `before`, in ascending id order after
 * `after`. A privileged read, with no viewer; see docs/seams.md.
 *
 * @since 0.5.0
 */
export interface PendingFiles<E, R> {
  readonly pending: (request: {
    readonly before: Date;
    readonly after: Option.Option<string>;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<PendingFile>, E, R>;
}

/**
 * What {@link sweepPending} did with one page.
 *
 * @since 0.5.0
 */
export interface PendingReport {
  /** Finished: their bytes had arrived. */
  readonly confirmed: ReadonlyArray<PendingFile>;
  /** Still incomplete: the store doesn't hold their bytes. Upload the file again. */
  readonly missing: ReadonlyArray<PendingFile>;
  /** Left alone: written, deleted or purged since the page was read, or refused by a hook. */
  readonly skipped: ReadonlyArray<PendingFile>;
  /** The `after` of the next page, or none at the end. */
  readonly next: Option.Option<string>;
}

/** A failure that is about one node, not the sweep: it moved on, or a hook refused it. */
const isSkippable = Schema.is(
  Schema.Union([StaleVersion, VersionConflict, NodeNotFound, WriteRejected]),
);

/**
 * Finish the file versions whose byte write or confirmation failed, a page
 * at a time: each version pending since before `before` is confirmed if its
 * bytes are in the store, and reported if not. Choose `before` well past the
 * longest upload, so a write in progress isn't reported.
 *
 * `files` is the leaf's own writes, bound with a viewer who may update every
 * node (the application's service account): a refusal fails the sweep with
 * `Unauthorized` or `Forbidden`.
 *
 * @since 0.5.0
 */
export const sweepPending = Effect.fn("blobs.sweepPending")(function* <E, R, E2, R2>(
  definition: {
    readonly files: Pick<FileWriteOps<E, R>, "confirmBytes">;
    readonly pending: PendingFiles<E2, R2>;
  },
  page: MaintenancePage<string> & { readonly before: Date },
) {
  const limit = limitOf(page);
  const found = yield* definition.pending.pending({ ...page, limit });
  const outcomes = yield* Effect.forEach(
    found,
    (file) =>
      definition.files.confirmBytes(file).pipe(
        Effect.map((pending) => (pending ? ("missing" as const) : ("confirmed" as const))),
        Effect.catchIf(isSkippable, () => Effect.succeed("skipped" as const)),
        Effect.map((outcome) => ({ file, outcome })),
      ),
    { concurrency: 1 },
  );

  const those = (wanted: "confirmed" | "missing" | "skipped") =>
    Array.map(
      Array.filter(outcomes, ({ outcome }) => outcome === wanted),
      ({ file }) => file,
    );
  const report: PendingReport = {
    confirmed: those("confirmed"),
    missing: those("missing"),
    skipped: those("skipped"),
    next: Option.map(nextAfter(found, limit), ({ id }) => id),
  };
  return report;
});

// ── The integrity check ───────────────────────────────────────────────

/**
 * The read an application supplies over every version of its file leaves:
 * the content hashes that confirmed versions (not `bytesPending`) reference,
 * each once, ascending, after `after`; see docs/seams.md.
 *
 * @since 0.5.0
 */
export interface ReferencedHashes<E, R> {
  readonly referenced: (
    page: MaintenancePage<ContentHash>,
  ) => Effect.Effect<ReadonlyArray<ContentHash>, E, R>;
}

/**
 * What {@link checkBytes} found in one page.
 *
 * @since 0.5.0
 */
export interface IntegrityReport {
  readonly checked: number;
  /** Referenced, but not in the store. */
  readonly missing: ReadonlyArray<ContentHash>;
  /** In the store, but no longer the bytes the hash names. */
  readonly altered: ReadonlyArray<ContentHash>;
  /** The `after` of the next page, or none at the end. */
  readonly next: Option.Option<ContentHash>;
}

/**
 * Check a page of referenced bytes against the store. Each is looked up; one
 * whose own checksum differs from its hash is altered. With `read`, the bytes
 * themselves are read and hashed too, one object at a time, which also finds
 * damage the store hasn't noticed and costs a full download.
 *
 * @since 0.5.0
 */
export const checkBytes = <E, R, E2, R2>(
  definition: {
    readonly references: ReferencedHashes<E, R>;
    readonly blobs: Pick<BlobStore<E2, R2>, "head" | "get">;
  },
  page: MaintenancePage<ContentHash> & { readonly read?: true },
) => {
  const { blobs, references } = definition;

  /** What the store says the object's hash is: read from its bytes, else its own checksum. */
  const storedHash = Effect.fnUntraced(function* (contentHash: ContentHash) {
    const key = blobKey(contentHash);
    if (page.read !== true) {
      return Option.map(yield* blobs.head(key), (object) =>
        Option.getOrElse(object.contentHash, () => contentHash),
      );
    }
    const bytes = yield* blobs.get(key);

    return Option.isNone(bytes)
      ? Option.none<ContentHash>()
      : Option.some(yield* sha256Hex(bytes.value));
  });

  return Effect.gen(function* () {
    const limit = limitOf(page);
    const hashes = yield* references.referenced({ after: page.after, limit });
    const found = yield* Effect.forEach(
      hashes,
      (contentHash) => Effect.map(storedHash(contentHash), (stored) => ({ contentHash, stored })),
      { concurrency: page.read === true ? 1 : 8 },
    );

    const those = (wrong: (entry: (typeof found)[number]) => boolean) =>
      Array.map(Array.filter(found, wrong), ({ contentHash }) => contentHash);
    const report: IntegrityReport = {
      checked: hashes.length,
      missing: those(({ stored }) => Option.isNone(stored)),
      altered: those(({ contentHash, stored }) =>
        Option.exists(stored, (hash) => hash !== contentHash),
      ),
      next: nextAfter(hashes, limit),
    };
    return report;
  }).pipe(Effect.withSpan("blobs.checkBytes"));
};

// ── Unreferenced bytes ────────────────────────────────────────────────

/**
 * What {@link findUnreferenced} found in one page of stored keys.
 *
 * @since 0.5.0
 */
export interface UnreferencedReport {
  /** Hashes with an original or a rendition stored that no version references. */
  readonly unreferenced: ReadonlyArray<ContentHash>;
  /** The key to pass as `after` for the next page, or none at the end. */
  readonly next: Option.Option<string>;
}

/**
 * List a page of the store and report the hashes no version references any
 * longer, such as those a purge left in `bytesLeft`. Erase each with
 * `./Blobs`' `eraseBytes`. Objects that aren't the kernel's (a staging area
 * in the same bucket) are passed over.
 *
 * @since 0.5.0
 */
export const findUnreferenced = Effect.fn("blobs.findUnreferenced")(function* <E, R, E2, R2>(
  definition: {
    readonly blobs: Pick<ListableBlobStore<E, R>, "list">;
    readonly store: Pick<PurgeStore<E2, R2>, "unreferencedBlobs">;
  },
  page: MaintenancePage<string>,
) {
  const limit = limitOf(page);
  const keys = yield* definition.blobs.list("", { after: page.after, limit });
  const hashes = Array.dedupe(Array.getSomes(Array.map(keys, hashOfKey)));
  const report: UnreferencedReport = {
    unreferenced: Array.isReadonlyArrayNonEmpty(hashes)
      ? yield* definition.store.unreferencedBlobs(hashes)
      : [],
    next: nextAfter(keys, limit),
  };

  return report;
});
