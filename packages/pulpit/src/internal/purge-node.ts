/**
 * **The purge itself, ungated**, shared by `./Purge`'s
 * `definePurge` (behind the purge rung) and `./Erasure`'s account erasure
 * (behind the erasure rung), so a node is erased one way.
 *
 * Internal: not a package entry point (absent from `package.json`
 * `exports`) and excluded from the generated API docs (`docgen.json`).
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { eraseBytes, type ContentHash } from "../Blobs.ts";
import type { CacheEvictionFailed } from "../Cache.ts";
import type { PurgeDefinition, PurgeReport } from "../Purge.ts";
import { NodeNotFound } from "../VersionChain.ts";

/**
 * The purge itself, ungated: inside `transact`, erase node `id` through the
 * {@link PurgeStore}, delete the documents nothing else references and read
 * which of its bytes nothing else references; once `transact` has returned,
 * evict the cache and delete those bytes. Fails `NodeNotFound` when `id` has
 * no chain. {@link definePurge} runs it behind the purge rung and
 * `./Erasure` behind the erasure rung; nothing else may call it. A failed
 * post-commit cache eviction fails `CacheEvictionFailed`.
 *
 * @internal
 */
export const purgeNode =
  <E, EB, R>(
    definition: Pick<
      PurgeDefinition<E, EB, R>,
      "type" | "chain" | "store" | "transact" | "blobs" | "cache"
    >,
  ) =>
  (id: string): Effect.Effect<PurgeReport, NodeNotFound | CacheEvictionFailed | E, R> => {
    const { type, chain, store, transact } = definition;
    /** The erasure, in the caller's transaction: what it deleted and which bytes it freed. */
    const erase = Effect.fnUntraced(function* (nodeId: string) {
      const head = yield* chain.head(nodeId);
      if (Option.isNone(head)) return yield* new NodeNotFound({ type, id: nodeId });
      const erased = yield* store.eraseNode(nodeId);
      yield* chain.purge(nodeId);
      const documents = yield* store.deleteUnreferencedDocuments(Array.dedupe(erased.documents));
      const freed = yield* store.unreferencedBlobs(Array.dedupe(erased.blobs));

      return { head: head.value.version, documents, freed };
    });

    /** Delete one blob's bytes, and their renditions, after the commit: whether they are gone. */
    const deleteBytes = (hash: ContentHash) =>
      definition.blobs === undefined
        ? Effect.succeed(false)
        : Effect.exit(eraseBytes(definition.blobs, hash)).pipe(
            Effect.tap((exit) =>
              Exit.isFailure(exit)
                ? Effect.logWarning(`${type}: bytes ${hash} left after purge`, exit.cause)
                : Effect.void,
            ),
            Effect.map(Exit.isSuccess),
          );

    return Effect.gen(function* () {
      const erased = yield* transact(erase(id));
      if (definition.cache !== undefined) yield* definition.cache.delete(id, erased.head + 1n);
      const deleted = yield* Effect.forEach(
        erased.freed,
        (hash) => Effect.map(deleteBytes(hash), (gone) => [hash, gone] as const),
        { concurrency: 1 },
      );

      const gone = (wanted: boolean) =>
        Array.map(
          Array.filter(deleted, ([, deletedNow]) => deletedNow === wanted),
          ([hash]) => hash,
        );
      const report: PurgeReport = {
        id,
        documents: erased.documents,
        blobs: gone(true),
        bytesLeft: gone(false),
      };
      return report;
    });
  };
