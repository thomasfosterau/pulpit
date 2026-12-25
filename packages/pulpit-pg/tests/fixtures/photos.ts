/**
 * The image fixture: one publish-gated leaf of photos (the file columns the
 * image embedding store reads, and `visibility` for a scope) in the
 * `pulpit_photos` schema, its owners, and the image vector table, with
 * `double precision[]` vectors so no extension is needed.
 */

import { Database } from "@thomasfosterau/effect-orm";
import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
import { VersionTree } from "@thomasfosterau/effect-orm-domain";
import { makeImageEmbeddingTable } from "@thomasfosterau/pulpit-pg/ImageEmbeddings";
import { makeNodeOwnerTable } from "@thomasfosterau/pulpit-pg/LeafStore";

const schema = PgSchema.make("pulpit_photos");

export const tree = VersionTree.define({
  photos: {
    leaf: {
      contentHash: Column.text().nullable().named("content_hash"),
      bytesPending: Column.boolean().nullable().named("bytes_pending"),
      mediaKind: Column.text().nullable().named("media_kind"),
      visibility: Column.text().nullable(),
    },
  },
});
// Named apart from the main tree's `live`: a database takes each index name once.
export const tables = VersionTree.tables(tree, { schema, root: { pointers: ["shown"] } });
export const views = VersionTree.views(tree, tables, { schema, pointers: { shown: ["photos"] } });

const ownersFamily = makeNodeOwnerTable({
  schema,
  identity: tables.root.identity,
  name: "photo_node_owner",
});
export const owners = ownersFamily.table;

export const imageEmbeddings = makeImageEmbeddingTable({
  schema,
  name: "image_embedding",
  vector: { kind: "float8" },
});

/** Everything of the image fixture, for the database that declares it. */
export const group = Database.group(
  schema,
  VersionTree.group(tables, views),
  ownersFamily,
  imageEmbeddings.group,
);
