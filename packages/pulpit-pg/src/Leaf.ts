/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#leaf.
 *
 * @copyright Thomas Foster
 *
 * What a leaf declared as an effect-domain type (the kernel's `Leaf.make`)
 * needs beside effect-orm-domain's `InstanceRepository`, over the tables
 * its `OntologyTree` derives: the `Log` its chain reads. Its
 * `LeafStore` is `./LeafStore`'s `makeLeafStore`.
 *
 * @since 0.5.0
 */

import type { AnyTables } from "@thomasfosterau/effect-orm-domain/VersionTree";
import type { Log } from "@thomasfosterau/pulpit/Leaf";
import * as Effect from "effect/Effect";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { levelOf } from "./internal/level.ts";
import { purgeNode } from "./internal/purge.ts";
import { versionMetadataReader } from "./internal/version-metadata.ts";

/**
 * The {@link Log} of the leaf whose type is `type`, for `Leaf.chain(leaf, { log })`.
 *
 * - `versions` lists the root version rows of the leaf's nodes, newest first.
 * - `purge` deletes the node's identity row, scoped to the leaf, which
 *   cascades through its whole chain; a no-op for an unknown id or another
 *   leaf's node.
 *
 * `tables` and `leaves` are `OntologyTree.make`'s. Without `leaves`, the
 * type's level is the one of its own name.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert";
 * import { Aggregate, Archive, Ontology, SqlOutbox, SqlTransaction, Type } from "@thomasfosterau/effect-domain";
 * import { Client, Database } from "@thomasfosterau/effect-orm";
 * import { InstanceRepository, OntologyTree, VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makeLeafLog } from "@thomasfosterau/pulpit-pg/Leaf";
 * import * as Leaf from "@thomasfosterau/pulpit/Leaf";
 * import * as Layer from "effect/Layer";
 * import * as Schema from "effect/Schema";
 *
 * const Post = Type.make("Post", { fields: { title: Schema.String, ...Archive.fields } });
 * const Posts = Aggregate.forRoot(Post, {
 *   partition: Aggregate.partition(Ontology.make([Post]), { roots: [Post] }),
 *   id: Schema.String,
 *   events: [],
 * });
 *
 * const content = PgSchema.make("content");
 * const stored = OntologyTree.make(Posts, { tables: { schema: content } });
 * const app = Database.make("app", content, VersionTree.group(stored.tables));
 * class Db extends Client.Service<Db>()("app/Db", [app]) {}
 *
 * const posts = Leaf.make(Posts, Post);
 * const chain = Leaf.chain(posts, {
 *   log: makeLeafLog({ type: posts.type, ...stored, client: Db }),
 * });
 *
 * // What the chain requires, over the application's database layer.
 * const ContentLive = Layer.mergeAll(
 *   SqlTransaction.layer,
 *   SqlOutbox.layer(),
 *   InstanceRepository.layer(Posts, { ...stored, client: Db }),
 * );
 * deepStrictEqual(stored.leaves, { Post: "post" });
 * deepStrictEqual([typeof chain.create, Layer.isLayer(ContentLive)], ["function", true]);
 * ```
 *
 * @since 0.5.0
 */
export const makeLeafLog = <I>(config: {
  readonly type: string;
  readonly tables: AnyTables;
  /** Each type's level, by the type's name. */
  readonly leaves?: Readonly<Record<string, string>>;
  readonly client: ClientKey<I>;
}): Log<StoreError, I> => {
  const { type, tables, client } = config;
  const level = levelOf(type, config.leaves);
  const { versions } = versionMetadataReader({ type, level, tables, client });
  return {
    versions,
    purge: Effect.fn(`${type}.purge`)(purgeNode({ level, tables, client })),
  };
};
