/**
 * **File and media leaves** — the blob-store seam a file leaf's bytes live
 * behind, the field spread a file version carries, the commit-ordered byte
 * write, and the usage index as an edge family.
 *
 * The behavioural spec is gardeneria's `apps/api/src/operations/media.ts`
 * (bytes written only after the transaction commits) and `apps/api/src/files.ts`
 * (the content hash), and website's `apps/api/src/operations/file-chain.ts`.
 *
 * ## The model
 *
 * - **Bytes are keyed by their content hash** ({@link blobKey}), so a
 *   version's bytes are immutable: new bytes are a new hash and a new
 *   version, and `restoreVersion` restores the reference to the old bytes,
 *   which are still there. Equal bytes are stored once.
 * - **Bytes are written after the chain commits.** {@link defineFileWrites}
 *   appends the version first, marked `bytesPending: true` unless the store
 *   already holds the bytes, puts the bytes once the transaction has
 *   returned, and then appends `bytesPending: false`. A byte write that
 *   fails leaves the node visibly incomplete: `bytesPending` stays `true`
 *   and {@link fileUrl} gives no URL, so no reader is ever pointed at
 *   missing bytes. `confirmBytes` finishes it later, once the bytes are
 *   there.
 * - **A client's word is not evidence.** The stored media type is what the
 *   bytes are identified as, or `application/octet-stream`, unless the
 *   family declares `trustDeclaredType`; and a direct upload
 *   ({@link defineDirectUploads}) lands in a staging area, so a client never
 *   writes to a key that other nodes read.
 * - **Nothing garbage-collects bytes.** They stay for as long as any
 *   version references them; purge is the only removal path,
 *   which is what {@link BlobStore.delete} is for.
 * - **"Where is this file used" is an edge family** ({@link fileUsageEnds}),
 *   so the endpoint-visibility gate (`EDGE-001`) applies: a "used by" list
 *   never reveals content the viewer can't see. Maintaining those edges is
 *   the referencing leaf's job (or an after hook's).
 *
 * The adapters (R2, S3), image transforms, EXIF extraction and video
 * streaming are the application's.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/media.md#blobs.
 *
 * @copyright Thomas Foster
 * @module pulpit/blobs
 * @since 0.1.0
 */

import { Resource } from "@thomasfosterau/effect-jsonapi";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { EdgeEnd, EdgeEnds } from "./Edges.ts";
import type { WriteRejected } from "./Hooks.ts";
import type { SubtypeOps } from "./Subtype.ts";
import type { Forbidden, Unauthorized } from "./Viewer.ts";
import type {
  ChainPatch,
  ChainState,
  ChainWrite,
  NodeAlreadyExists,
  NodeNotFound,
  Precondition,
  StaleVersion,
  VersionConflict,
} from "./VersionChain.ts";

// ── Vocabulary ────────────────────────────────────────────────────────

/**
 * A file's content hash: the SHA-256 digest of its bytes as 64 lowercase
 * hexadecimal characters ({@link sha256Hex}).
 *
 * @since 0.1.0
 */
export const ContentHash = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}$/, {
    description: "a SHA-256 content hash as 64 lowercase hexadecimal characters",
  }),
);
/**
 * The {@link ContentHash} string.
 *
 * @since 0.1.0
 */
export type ContentHash = typeof ContentHash.Type;

/** Web Crypto rejected the digest; `sha256Hex` turns it into a defect. */
class DigestFailed extends Schema.TaggedError<DigestFailed, { readonly brand: unique symbol }>()(
  "DigestFailed",
  {
    message: Schema.String,
  },
) {}

/**
 * The SHA-256 content hash of `bytes`, through the platform's Web Crypto
 * (`globalThis.crypto.subtle`, in browsers, Node 22+ and Workers alike).
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import { sha256Hex } from "@thomasfosterau/pulpit/Blobs";
 *
 * strictEqual(
 *   await Effect.runPromise(sha256Hex(new TextEncoder().encode("abc"))),
 *   "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
 * );
 * ```
 *
 * @since 0.1.0
 */
export const sha256Hex = (bytes: Uint8Array): Effect.Effect<ContentHash> =>
  Effect.tryPromise({
    try: () => globalThis.crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)),
    catch: (cause) => new DigestFailed({ message: String(cause) }),
  }).pipe(
    // Web Crypto's SHA-256 over bytes has no failure a caller could act on.
    Effect.orDie,
    Effect.map((digest) => Hex.encode(new Uint8Array(digest))),
  );

/**
 * The blob-store key for a content hash: `sha256/<hash>`. The key is
 * derived from the bytes alone, never from a node id, so a node's history
 * can point at every set of bytes it has ever had.
 *
 * @since 0.1.0
 */
export const blobKey = (hash: ContentHash): string => `sha256/${hash}`;

/**
 * Where the cached renditions of a content hash are stored
 * (`./Media`'s `cachedRenditions`), so that erasing the hash can find them.
 *
 * @since 0.5.0
 */
export const renditionPrefix = (hash: ContentHash): string => `renditions/${hash}/`;

/**
 * The content hash a stored key belongs to, an original's or a rendition's,
 * or none for a key the kernel didn't make.
 *
 * @since 0.5.0
 */
export const hashOfKey = (key: string): Option.Option<ContentHash> =>
  Option.fromNullishOr(/^(?:sha256\/([0-9a-f]{64})$|renditions\/([0-9a-f]{64})\/)/.exec(key)).pipe(
    Option.flatMap(([, original, rendition]) => Option.fromNullishOr(original ?? rendition)),
  );

/**
 * What the blob store knows of one stored object.
 *
 * @since 0.1.0
 */
export interface BlobHead {
  readonly byteSize: number;
  readonly mediaType: string;
}

/**
 * A stored object as {@link BlobStore.head} reports it: its head, and the
 * SHA-256 the store itself computed or verified over the bytes, when it
 * keeps one. Never
 * a hash a client or a caller supplied.
 *
 * @since 0.5.0
 */
export interface StoredBlob extends BlobHead {
  readonly contentHash: Option.Option<ContentHash>;
}

// ── The seam ──────────────────────────────────────────────────────────

/**
 * The byte store an application supplies (R2, S3, a local directory). It
 * applies no policy and fails only with its `E`. Keys come from
 * {@link blobKey}; see docs/seams.md for the contract.
 *
 * @since 0.1.0
 */
export interface BlobStore<E, R> {
  /** Store `bytes` at `key`. Idempotent: the same key always holds the same bytes. */
  readonly put: (key: string, bytes: Uint8Array, head: BlobHead) => Effect.Effect<void, E, R>;
  /** The bytes at `key`, or none. */
  readonly get: (key: string) => Effect.Effect<Option.Option<Uint8Array>, E, R>;
  /** The object's size, media type and own checksum, or none when nothing is stored at `key`. */
  readonly head: (key: string) => Effect.Effect<Option.Option<StoredBlob>, E, R>;
  /** Remove the object at `key`. Purge's alone: nothing else deletes bytes. */
  readonly delete: (key: string) => Effect.Effect<void, E, R>;
  /** The URL a reader fetches `key` from, when the store serves one. */
  readonly publicUrl: (key: string) => Option.Option<string>;
  /**
   * The stored keys that start with `prefix`, ascending, at most `limit` of
   * those after `after`. Needed to cache renditions and to find unreferenced
   * bytes ({@link ListableBlobStore}); a store with neither can omit it.
   */
  readonly list?: (
    prefix: string,
    page: { readonly after: Option.Option<string>; readonly limit: number },
  ) => Effect.Effect<ReadonlyArray<string>, E, R>;
}

/**
 * A {@link BlobStore} that can list its keys.
 *
 * @since 0.5.0
 */
export interface ListableBlobStore<E, R> extends BlobStore<E, R> {
  readonly list: NonNullable<BlobStore<E, R>["list"]>;
}

/**
 * Where a client sends an upload's bytes, and the id it names them by after.
 *
 * @since 0.5.0
 */
export interface StagingTicket {
  readonly uploadId: string;
  /** The signed address the client uploads to. */
  readonly url: string;
}

/**
 * One staged object: its size, the SHA-256 the store computed over it (when
 * it does), and an opaque `revision` that changes whenever the object is
 * written (an ETag).
 *
 * @since 0.5.0
 */
export interface StagedBlob {
  readonly byteSize: number;
  readonly contentHash: Option.Option<ContentHash>;
  readonly revision: string;
}

/**
 * The staging area a client uploads to directly, which an application
 * supplies beside its {@link BlobStore} to use {@link defineDirectUploads}.
 * A staged object is untrusted, never served, and never under a
 * {@link blobKey}; see docs/seams.md for the contract.
 *
 * @since 0.5.0
 */
export interface BlobStaging<E, R> {
  /** Mint an unguessable `uploadId` and sign an address for an upload of `head`'s size. */
  readonly begin: (head: BlobHead) => Effect.Effect<StagingTicket, E, R>;
  /** The staged object, or none when nothing has arrived. */
  readonly head: (uploadId: string) => Effect.Effect<Option.Option<StagedBlob>, E, R>;
  /** The staged bytes, only the first `maxBytes` when given, or none. */
  readonly get: (
    uploadId: string,
    maxBytes?: number,
  ) => Effect.Effect<Option.Option<Uint8Array>, E, R>;
  /**
   * Copy the staged object to `key` in the byte store, with
   * `head.mediaType` as its content type, only while it is still at
   * `revision`: `false`, copying nothing, once it has changed or gone.
   */
  readonly promote: (
    staged: { readonly uploadId: string; readonly revision: string },
    key: string,
    head: BlobHead,
  ) => Effect.Effect<boolean, E, R>;
}

/** The keys one listing asks for while erasing. */
const ERASE_PAGE = 1000;

/**
 * Delete a content hash's bytes, and every rendition of them cached in the
 * same store (when it can list its keys). For purge, and for retrying what a
 * purge left behind (`PurgeReport.bytesLeft`): only call it for a hash that
 * nothing references. Safe to repeat.
 *
 * @since 0.5.0
 */
export const eraseBytes = <E, R>(
  blobs: Pick<BlobStore<E, R>, "delete" | "list">,
  hash: ContentHash,
): Effect.Effect<void, E, R> => {
  const { list } = blobs;
  const prefix = renditionPrefix(hash);
  const eraseRenditions = (after: Option.Option<string>): Effect.Effect<void, E, R> =>
    list === undefined
      ? Effect.void
      : Effect.gen(function* () {
          const keys = yield* list(prefix, { after, limit: ERASE_PAGE });
          yield* Effect.forEach(keys, blobs.delete, { concurrency: 8, discard: true });
          if (keys.length === ERASE_PAGE) yield* eraseRenditions(Array.last(keys));
        });
  // The original first: a rendition being cached meanwhile sees it gone and
  // removes itself (`./Media`'s `cachedRenditions`).
  return Effect.andThen(blobs.delete(blobKey(hash)), eraseRenditions(Option.none()));
};

// ── Media types ───────────────────────────────────────────────────────

/** What bytes nothing vouches for are stored as: a browser downloads it, never renders it. */
const UNIDENTIFIED = "application/octet-stream";

/** A `type/subtype` with no parameters, lower-cased. */
const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
/** The types a browser runs as a document or a script, on the origin that serves them. */
const ACTIVE =
  /^(?:text\/(?:html|xml|xsl|javascript|ecmascript|x-javascript)|application\/(?:xml|javascript|ecmascript|x-javascript)|multipart\/.+|.+\+xml)$/;

/**
 * Whether a browser may run content of this type on the origin that serves
 * it: HTML, XML (SVG and XHTML with it) and JavaScript. A type that can't be
 * parsed counts as active.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { isActiveMediaType } from "@thomasfosterau/pulpit/Blobs";
 *
 * strictEqual(isActiveMediaType("image/svg+xml"), true);
 * strictEqual(isActiveMediaType("Text/HTML; charset=utf-8"), true);
 * strictEqual(isActiveMediaType("image/png"), false);
 * ```
 *
 * @since 0.5.0
 */
export const isActiveMediaType = (mediaType: string): boolean => {
  const [essence = ""] = mediaType.split(";");
  const normalised = essence.trim().toLowerCase();
  return !MEDIA_TYPE.test(normalised) || ACTIVE.test(normalised);
};

/**
 * How a family of file leaves decides the media type it stores.
 *
 * @since 0.5.0
 */
export interface MediaTypePolicy {
  /**
   * The type the bytes themselves say they are, or none. It may be given
   * only the first 4,096 bytes. `@thomasfosterau/pulpit-media`'s
   * `identifyMediaType` is one. Omitted, no type is identified.
   */
  readonly identify?: (bytes: Uint8Array) => Option.Option<string>;
  /**
   * Store the type the client claims for bytes `identify` can't name,
   * rather than `application/octet-stream`. Only for a family whose
   * uploaders are trusted: a claim of `text/html` is stored as one.
   */
  readonly trustDeclaredType?: true;
}

// ── The field spread ──────────────────────────────────────────────────

/**
 * The attributes every file version carries, all server-computed from the
 * upload and present on the resource only (`readOnlyAttribute`): the
 * `contentHash` its bytes are stored under, their `byteSize` and
 * `mediaType`, the original `filename`, and `bytesPending`, `true` while the
 * bytes are not yet confirmed in the blob store. Spread into a file leaf's
 * `Resource.make({ attributes })`.
 *
 * @since 0.1.0
 */
export const fileResourceFields = {
  contentHash: Resource.readOnlyAttribute(ContentHash),
  byteSize: Resource.readOnlyAttribute(Schema.Finite),
  mediaType: Resource.readOnlyAttribute(Schema.String),
  filename: Resource.readOnlyAttribute(Schema.String),
  bytesPending: Resource.readOnlyAttribute(Schema.Boolean),
} as const;

/**
 * A file version's columns, as {@link defineFileWrites} writes them.
 *
 * @since 0.1.0
 */
export interface FileColumns {
  readonly contentHash: ContentHash;
  readonly byteSize: number;
  readonly mediaType: string;
  readonly filename: string;
  readonly bytesPending: boolean;
}

/**
 * The URL a file version's bytes are read from: none while `bytesPending`
 * (anything but an explicit `false`), and none when the store serves no
 * URL, so no reader is pointed at bytes that may not be there. None too for
 * an active type ({@link isActiveMediaType}, SVG included), which would run
 * on the store's origin, unless the family declares `serveActive`.
 *
 * @since 0.1.0
 */
export const fileUrl = <E, R>(
  file: {
    readonly contentHash: ContentHash;
    readonly mediaType: string;
    readonly bytesPending: boolean;
  },
  blobs: Pick<BlobStore<E, R>, "publicUrl">,
  options?: { readonly serveActive?: true },
): Option.Option<string> =>
  file.bytesPending || (options?.serveActive !== true && isActiveMediaType(file.mediaType))
    ? Option.none()
    : blobs.publicUrl(blobKey(file.contentHash));

// ── The commit-ordered write ──────────────────────────────────────────

/**
 * An upload: the bytes and what the client said they are.
 *
 * @since 0.1.0
 */
export interface Upload {
  readonly bytes: Uint8Array;
  /** The type the client claims, stored only under {@link MediaTypePolicy.trustDeclaredType}. */
  readonly mediaType: string;
  readonly filename: string;
}

/**
 * What a file write reports: the version it landed at, its content hash,
 * and whether its bytes are still pending (the post-commit byte write
 * failed, or its confirmation did).
 *
 * @since 0.1.0
 */
export interface FileWrite extends ChainWrite {
  readonly contentHash: ContentHash;
  readonly bytesPending: boolean;
}

type WriteFailure = Unauthorized | Forbidden | WriteRejected | VersionConflict;

/**
 * The input to {@link FileWriteOps.replace}: the node, the new upload, any
 * other columns the same version sets, and an optional expected version.
 *
 * @since 0.2.0
 */
export interface ReplaceInput extends Precondition {
  readonly id: string;
  readonly upload: Upload;
  /** Other leaf columns this version sets (tri-state); the file columns win. Omitted, no other column. */
  readonly patch?: ChainPatch;
}

/**
 * The operations {@link defineFileWrites} produces.
 *
 * @since 0.1.0
 */
export interface FileWriteOps<E, R> {
  /**
   * Create a file node from an upload, with the leaf's other columns in
   * `state`. Fails as the leaf's `create` does; a failure to store the
   * bytes after the commit does not fail it (the node is left
   * `bytesPending`).
   */
  readonly create: (input: {
    readonly id: Option.Option<string>;
    readonly state: ChainState;
    readonly upload: Upload;
  }) => Effect.Effect<FileWrite, WriteFailure | NodeAlreadyExists | E, R>;
  /**
   * Replace a file node's bytes with a new version, with `patch` (any
   * other leaf column, such as `./Media`'s re-extracted metadata) in the
   * same version. Fails as the leaf's `update` does (`StaleVersion`
   * against `expectedVersion`, `NodeNotFound` for a missing or tombstoned
   * node).
   */
  readonly replace: (
    input: ReplaceInput,
  ) => Effect.Effect<FileWrite, WriteFailure | NodeNotFound | StaleVersion | E, R>;
  /**
   * Finish a pending version (`version`, whose bytes `contentHash` names,
   * as a {@link FileWrite} reports them): when the store now holds bytes
   * with that hash, append `bytesPending: false` over exactly that version
   * and report `false`; otherwise, wrong bytes at the key included, write
   * nothing and report `true`. Reads the object to hash it when the store
   * reports no checksum of its own. Gated as the
   * leaf's `update` is; `StaleVersion` when the node has moved past
   * `version` (its head names other bytes).
   */
  readonly confirmBytes: (input: {
    readonly id: string;
    readonly version: bigint;
    readonly contentHash: ContentHash;
  }) => Effect.Effect<boolean, WriteFailure | NodeNotFound | StaleVersion | E, R>;
}

/**
 * What a family of file leaves declares for its writes: the leaf, the byte
 * store, the caller's write boundary, and how a media type is decided.
 *
 * @since 0.5.0
 */
export interface FileWritesDefinition<Resource, E, R> extends MediaTypePolicy {
  readonly leaf: SubtypeOps<Resource, E, R>;
  readonly blobs: BlobStore<E, R>;
  readonly transact: <A, E2>(effect: Effect.Effect<A, E2, R>) => Effect.Effect<A, E2, R>;
}

/** Bytes on their way in, from memory or from staging, already hashed. */
interface Incoming<E, R> {
  readonly contentHash: ContentHash;
  readonly byteSize: number;
  readonly declaredType: string;
  readonly filename: string;
  /** The bytes, or at least their first {@link SAMPLE_BYTES}, to identify them by. */
  readonly sample: Uint8Array;
  /** Put the bytes in the store at `key`. */
  readonly store: (key: string, head: BlobHead) => Effect.Effect<void, E | UploadNotFound, R>;
}

/** How much of a staged object is read to identify its type. */
const SAMPLE_BYTES = 4096;

/** The commit-ordered writes every source of bytes shares. */
const commitOrdered = <Resource, E, R>(definition: FileWritesDefinition<Resource, E, R>) => {
  const { leaf, blobs, transact, identify, trustDeclaredType } = definition;

  /** The type the bytes are stored under: identified, else claimed (if trusted), else neither. */
  const typeOf = (incoming: Incoming<E, R>) =>
    Option.getOrElse(
      identify === undefined ? Option.none<string>() : identify(incoming.sample),
      () => (trustDeclaredType === true ? incoming.declaredType : UNIDENTIFIED),
    );

  /** The incoming bytes' columns, pending unless the store already holds them. */
  const columnsOf = Effect.fnUntraced(function* (incoming: Incoming<E, R>) {
    const { contentHash, byteSize, filename } = incoming;
    // An object whose own checksum isn't its key's is not these bytes: the put replaces it.
    const stored = Option.filter(yield* blobs.head(blobKey(contentHash)), (object) =>
      Option.getOrElse(
        Option.map(object.contentHash, (hash) => hash === contentHash),
        () => true,
      ),
    );

    const columns: FileColumns = {
      contentHash,
      byteSize,
      // Equal bytes keep the type they were first stored under, so record an
      // active one rather than hide it from `fileUrl`.
      mediaType: Option.match(
        Option.filter(stored, (object) => isActiveMediaType(object.mediaType)),
        { onNone: () => typeOf(incoming), onSome: (object) => object.mediaType },
      ),
      filename,
      bytesPending: Option.isNone(stored),
    };
    return columns;
  });

  /**
   * `bytesPending: false`, appended in its own transaction over exactly the
   * pending version: if another write has landed since, it names other
   * bytes, so the confirmation fails `StaleVersion` and confirms nothing.
   */
  const confirm = (id: string, pending: bigint) =>
    transact(leaf.update({ id, patch: { bytesPending: false }, expectedVersion: pending }));

  /**
   * After the commit: store the bytes and confirm them. A failure of either
   * leaves the node pending, never failing the write that committed.
   */
  const afterCommit = Effect.fnUntraced(function* (
    written: ChainWrite,
    columns: FileColumns,
    incoming: Incoming<E, R>,
  ) {
    const { contentHash, byteSize, mediaType } = columns;
    if (!columns.bytesPending) return { ...written, contentHash, bytesPending: false };
    const confirmed = yield* Effect.exit(
      Effect.andThen(
        incoming.store(blobKey(contentHash), { byteSize, mediaType }),
        confirm(written.id, written.version),
      ),
    );
    if (Exit.isFailure(confirmed)) {
      yield* Effect.logWarning(`${leaf.type} ${written.id}: bytes left pending`, confirmed.cause);
      return { ...written, contentHash, bytesPending: true };
    }

    return { ...confirmed.value, contentHash, bytesPending: false };
  });

  const create = Effect.fnUntraced(function* (
    input: { readonly id: Option.Option<string>; readonly state: ChainState },
    incoming: Incoming<E, R>,
  ) {
    const columns = yield* columnsOf(incoming);
    const written = yield* transact(
      leaf.create({ id: input.id, state: { ...input.state, ...columns } }),
    );
    return yield* afterCommit(written, columns, incoming);
  });

  const replace = Effect.fnUntraced(function* (
    input: Omit<ReplaceInput, "upload">,
    incoming: Incoming<E, R>,
  ) {
    const { id, patch, ...precondition } = input;
    const columns = yield* columnsOf(incoming);
    const written = yield* transact(
      leaf.update({ id, patch: { ...patch, ...columns }, ...precondition }),
    );
    return yield* afterCommit(written, columns, incoming);
  });

  return { create, replace, confirm };
};

/** An upload held in memory, hashed. */
const inMemory = <E, R>(blobs: BlobStore<E, R>, upload: Upload) =>
  Effect.map(sha256Hex(upload.bytes), (contentHash): Incoming<E, R> => ({
    contentHash,
    byteSize: upload.bytes.byteLength,
    declaredType: upload.mediaType,
    filename: upload.filename,
    sample: upload.bytes,
    store: (key, head) => blobs.put(key, upload.bytes, head),
  }));

/**
 * Bind a file leaf's commit-ordered writes: the version is appended (in
 * `transact`, the caller's write boundary) before any byte is written, and
 * the bytes go to the blob store only once it has returned. Each version
 * write goes through the leaf's own operations, so their gates,
 * preconditions and before hooks apply; the cache write-through and after
 * hooks are `subtypeHandlers`', which an application that caches the leaf
 * runs itself.
 *
 * The media type stored is what `identify` reads from the bytes. Without
 * one, or for bytes it can't name, it is `application/octet-stream`, unless
 * the family declares `trustDeclaredType` ({@link MediaTypePolicy}).
 *
 * @since 0.1.0
 */
export const defineFileWrites = <Resource, E, R>(
  definition: FileWritesDefinition<Resource, E, R>,
): FileWriteOps<E, R> => {
  const { leaf, blobs } = definition;
  const writes = commitOrdered(definition);

  const create = Effect.fn(`${leaf.type}.files.create`)(function* (input: {
    readonly id: Option.Option<string>;
    readonly state: ChainState;
    readonly upload: Upload;
  }) {
    return yield* writes.create(input, yield* inMemory(blobs, input.upload));
  });

  const replace = Effect.fn(`${leaf.type}.files.replace`)(function* (input: ReplaceInput) {
    const { upload, ...rest } = input;
    return yield* writes.replace(rest, yield* inMemory(blobs, upload));
  });

  /** Whether the store holds bytes that hash to `contentHash`. */
  const holds = Effect.fnUntraced(function* (contentHash: ContentHash) {
    const stored = yield* blobs.head(blobKey(contentHash));
    if (Option.isNone(stored)) return false;
    const hash = Option.isSome(stored.value.contentHash)
      ? stored.value.contentHash
      : yield* Effect.flatMap(
          blobs.get(blobKey(contentHash)),
          Option.match({
            onNone: () => Effect.succeedNone,
            onSome: (bytes) => Effect.asSome(sha256Hex(bytes)),
          }),
        );

    return Option.contains(hash, contentHash);
  });

  const confirmBytes = Effect.fn(`${leaf.type}.files.confirmBytes`)(function* (input: {
    readonly id: string;
    readonly version: bigint;
    readonly contentHash: ContentHash;
  }) {
    if (!(yield* holds(input.contentHash))) return true;
    yield* writes.confirm(input.id, input.version);

    return false;
  });

  return { create, replace, confirmBytes };
};

// ── Direct uploads ────────────────────────────────────────────────────

/**
 * Nothing is staged under this upload id: the bytes haven't arrived, or
 * the staging area has expired them.
 *
 * @since 0.5.0
 */
export class UploadNotFound extends Schema.TaggedError<
  UploadNotFound,
  { readonly brand: unique symbol }
>()("UploadNotFound", { uploadId: Schema.String }) {}

/**
 * A finished direct upload: the {@link StagingTicket} id its bytes were sent
 * under, and what the client said they are.
 *
 * @since 0.5.0
 */
export interface StagedUpload extends Omit<Upload, "bytes"> {
  readonly uploadId: string;
}

/**
 * The operations {@link defineDirectUploads} produces.
 *
 * @since 0.5.0
 */
export interface DirectUploadOps<E, R> {
  /**
   * Sign an address for a client to send bytes to. It writes no version and
   * runs no gate, so the application decides first who may ask and how large
   * an upload may be.
   */
  readonly begin: (head: BlobHead) => Effect.Effect<StagingTicket, E, R>;
  /**
   * The staged upload read into memory, for a pipeline that needs its bytes
   * (`./Media`'s extractor, a location stripper): pass the result to that
   * pipeline's own `create` or `replace`.
   */
  readonly read: (staged: StagedUpload) => Effect.Effect<Upload, UploadNotFound | E, R>;
  /**
   * {@link FileWriteOps.create} from staged bytes. They are copied within
   * the store when it reports their checksum, and otherwise pass through
   * memory to be hashed.
   */
  readonly create: (input: {
    readonly id: Option.Option<string>;
    readonly state: ChainState;
    readonly staged: StagedUpload;
  }) => Effect.Effect<FileWrite, WriteFailure | NodeAlreadyExists | UploadNotFound | E, R>;
  /** {@link FileWriteOps.replace} from staged bytes, stored as `create` stores them. */
  readonly replace: (
    input: Omit<ReplaceInput, "upload"> & { readonly staged: StagedUpload },
  ) => Effect.Effect<FileWrite, WriteFailure | NodeNotFound | StaleVersion | UploadNotFound | E, R>;
}

/**
 * Bind a file leaf's direct uploads, for files too large to pass through the
 * application: `begin` signs an address in the staging area, the client
 * sends the bytes there, and `create` or `replace` then writes the version
 * through the same commit-ordered write as {@link defineFileWrites}.
 *
 * The content hash is always taken from the bytes that arrived, never from
 * the client. So bytes can't be stored under a hash they don't have, and
 * naming a hash neither gives access to a file nor tells whether it is
 * stored (`SEC-AUTH-ENUM-001`).
 *
 * @since 0.5.0
 */
export const defineDirectUploads = <Resource, E, R>(
  definition: FileWritesDefinition<Resource, E, R> & { readonly staging: BlobStaging<E, R> },
): DirectUploadOps<E, R> => {
  const { leaf, blobs, staging } = definition;
  const writes = commitOrdered(definition);

  const read = Effect.fn(`${leaf.type}.uploads.read`)(function* (staged: StagedUpload) {
    const { uploadId, mediaType, filename } = staged;
    const bytes = yield* staging.get(uploadId);
    if (Option.isNone(bytes)) return yield* new UploadNotFound({ uploadId });

    return { bytes: bytes.value, mediaType, filename };
  });

  const incomingOf = Effect.fnUntraced(function* (staged: StagedUpload) {
    const { uploadId } = staged;
    const object = yield* staging.head(uploadId);
    if (Option.isNone(object)) return yield* new UploadNotFound({ uploadId });
    const { contentHash, byteSize, revision } = object.value;
    // Without the store's checksum, store the very bytes that were hashed:
    // the client's address may still be live, so the staged ones can change.
    if (Option.isNone(contentHash)) return yield* inMemory(blobs, yield* read(staged));
    const sample = yield* staging.get(uploadId, SAMPLE_BYTES);

    const incoming: Incoming<E, R> = {
      contentHash: contentHash.value,
      byteSize,
      declaredType: staged.mediaType,
      filename: staged.filename,
      sample: Option.getOrElse(sample, () => new Uint8Array()),
      store: (key, head) =>
        Effect.flatMap(staging.promote({ uploadId, revision }, key, head), (copied) =>
          copied ? Effect.void : Effect.fail(new UploadNotFound({ uploadId })),
        ),
    };
    return incoming;
  });

  const create = Effect.fn(`${leaf.type}.uploads.create`)(function* (input: {
    readonly id: Option.Option<string>;
    readonly state: ChainState;
    readonly staged: StagedUpload;
  }) {
    return yield* writes.create(input, yield* incomingOf(input.staged));
  });

  const replace = Effect.fn(`${leaf.type}.uploads.replace`)(function* (
    input: Omit<ReplaceInput, "upload"> & { readonly staged: StagedUpload },
  ) {
    const { staged, ...rest } = input;
    return yield* writes.replace(rest, yield* incomingOf(staged));
  });

  return { begin: staging.begin, read, create, replace };
};

// ── The usage index ───────────────────────────────────────────────────

/**
 * The ends of a file-usage edge family: `user` (the content node that uses
 * the file) and `file` (the file node), each declared with its own leaf's
 * access and view, for `./Edges`' `defineEdgeOps`. The family's edge table
 * keys `(user_id, file_id)` uniquely, so a re-asserted use is a no-op under
 * `onConflict: "ignore"`. A "used by" list is then an edge list at the file
 * end, and `EDGE-001` hides every use whose content the viewer can't read.
 *
 * @since 0.1.0
 */
export const fileUsageEnds = <E, R>(ends: {
  readonly user: Omit<EdgeEnd<E, R>, "column">;
  readonly file: Omit<EdgeEnd<E, R>, "column">;
}): EdgeEnds<E, R> => ({
  user: { ...ends.user, column: "userId" },
  file: { ...ends.file, column: "fileId" },
});
