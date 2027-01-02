/**
 * Which services `makeStores`' layer provides: those of the tables it is
 * given, and no other.
 *
 * @module tests/stores.types
 */

// The missing store is what each refusal asserts, through `@ts-expect-error`.
// @effect-diagnostics missingLayerContext:off

import type * as Layer from "effect/Layer";
import type * as Stores from "@thomasfosterau/pulpit/Stores";
import { makeStores, type SiteTables } from "../src/Stores.ts";
import { Db, owners, tables, tagTables, tree, views } from "./fixtures/tree.ts";

const given = { tree, tables, views, owners, client: Db };

const { layer } = makeStores({ ...given, published: "live", site: { tags: tagTables } });
export const tags: Layer.Layer<Stores.Store<"Tags">, never, Db> = layer;
export const live: Layer.Layer<Stores.Store<"LiveView", "posts">, never, Db> = layer;
// @ts-expect-error -- no reaction table was given
export const reactions: Layer.Layer<Stores.Store<"Reactions">, never, Db> = layer;
// @ts-expect-error -- links aren't published through this pointer
export const liveLinks: Layer.Layer<Stores.Store<"LiveView", "links">, never, Db> = layer;
// @ts-expect-error -- the database is still needed
export const closed: Layer.Layer<Stores.Store<"Tags">> = layer;

const ungated = makeStores(given);
// @ts-expect-error -- nothing is published
export const draft: Layer.Layer<Stores.Store<"LiveView", "posts">, never, Db> = ungated.layer;

// A table that may be absent doesn't count as given.
declare const site: Partial<SiteTables>;
const perhaps = makeStores({ ...given, site });
// @ts-expect-error -- the tag tables may be missing
export const maybeTags: Layer.Layer<Stores.Store<"Tags">, never, Db> = perhaps.layer;

// @ts-expect-error -- the tree has no such pointer
export const unknownPointer = () => makeStores({ ...given, published: "shown" });
