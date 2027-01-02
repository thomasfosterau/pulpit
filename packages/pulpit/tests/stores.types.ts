/**
 * What the compiler holds `./Stores` to: a store nobody provides stays in the
 * requirements, and one that lacks an operation its service needs isn't
 * accepted.
 *
 * @module tests/stores.types
 */

// The missing database is what two cases assert, through `@ts-expect-error`.
// @effect-diagnostics missingLayerContext:off

import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type { BlobStore } from "../src/Blobs.ts";
import type { DocumentStore } from "../src/Documents.ts";
import type { EdgeRow, EdgeStore } from "../src/Edges.ts";
import * as Stores from "../src/Stores.ts";
import type { LeafRow, LeafStore } from "../src/Subtype.ts";
import type { TagStore } from "../src/Tags.ts";
import { defineVersionChain } from "../src/VersionChain.ts";

interface Database {
  readonly database: unique symbol;
}
declare const tags: TagStore<Error, Database>;
declare const leaves: LeafStore<LeafRow, Error, Database>;
declare const edges: EdgeStore<EdgeRow, Error, Database>;
declare const bytes: BlobStore<Error, Database>;
declare const numbers: DocumentStore<number, Error, Database>;

const posts = defineVersionChain("posts", Stores.chain("posts").store);
type Needs = Effect.Services<ReturnType<typeof posts.getVersion>>;
export const needed = (chain: Stores.Store<"VersionChain", "posts">): Needs => chain;
// @ts-expect-error -- another type's chain doesn't provide this one's
export const other = (chain: Stores.Store<"VersionChain", "pages">): Needs => chain;

// What a store requires, its layer requires.
export const tagLayer: Layer.Layer<Stores.Store<"Tags">, never, Database> = Stores.Tags.layer(tags);
// @ts-expect-error -- the database is missing
export const bareTags: Layer.Layer<Stores.Store<"Tags">> = Stores.Tags.layer(tags);
// @ts-expect-error -- the database is missing
export const bareLeaves: Layer.Layer<Stores.Store<"Leaves", "posts">> = Stores.leaves(
  "posts",
  [],
).layer(leaves);

// @ts-expect-error -- this store may have no closeValidity
export const validity = Stores.edgeValidity("terms").layer(edges);
// @ts-expect-error -- this byte store may have no list
export const listing = Stores.BlobListing.layer(bytes);
// @ts-expect-error -- another grammar's documents
export const bodies = Stores.documents<string>()("bodies").layer(numbers);
