/**
 * The sweep `./Search` runs over documents and `./ImageSearch` over images:
 * one batch after another until nothing is left or the bound is reached.
 *
 * @internal
 */

import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { pageWindow } from "../Filter.ts";
import type { EmbeddingBatch } from "../Search.ts";

/**
 * Repeat `batch` until one embeds and discards nothing, or `maxBatches`
 * (clamped as a page limit) have run, and return the totals.
 *
 * @internal
 */
export const sweepBatches = <E, R>(
  batch: Effect.Effect<EmbeddingBatch, E, R>,
  maxBatches: number,
): Effect.Effect<EmbeddingBatch, E, R> =>
  Effect.gen(function* () {
    const total = yield* Ref.make<EmbeddingBatch>({ embedded: 0, discarded: 0 });
    yield* batch.pipe(
      Effect.tap((done) =>
        Ref.update(total, (sum) => ({
          embedded: sum.embedded + done.embedded,
          discarded: sum.discarded + done.discarded,
        })),
      ),
      Effect.repeat({
        times: pageWindow({ limit: maxBatches, offset: 0 }).limit - 1,
        until: (done) => done.embedded + done.discarded === 0,
      }),
    );
    return yield* Ref.get(total);
  });
