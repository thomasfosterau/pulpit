/**
 * The typed fixture: an ontology of one root and two leaves (`articles`, the
 * columns `versionChainConformance` writes, a translatable `heading` among
 * them, and a write-once `author`, and
 * `replies`, a sibling its port must never touch), its tables derived by
 * `OntologyTree` in the `pulpit_typed` schema, and one owner table.
 */

import { Aggregate, Archive, FieldRole, Ontology, Type } from "@thomasfosterau/effect-domain";
import { Database } from "@thomasfosterau/effect-orm";
import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
import { OntologyTree, VersionTree } from "@thomasfosterau/effect-orm-domain";
import * as Leaf from "@thomasfosterau/pulpit/Leaf";
import { makeNodeOwnerTable } from "@thomasfosterau/pulpit-pg/LeafStore";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

/** Text that may be cleared: a state may leave it out, and it then reads as `null`. */
const clearable = Schema.OptionFromNullOr(Schema.String).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(null)),
);

const Item = Type.make("Item", { fields: { title: clearable, ...Archive.fields } });
const Article = Type.make("Article", {
  supertypes: [Item],
  fields: {
    body: clearable,
    summary: clearable,
    postedAt: Schema.optionalKey(Schema.DateTimeUtcFromDate),
    heading: FieldRole.translatable(Schema.optionalKey(Schema.String)),
    author: Schema.optionalKey(FieldRole.writeOnce(Schema.String)),
  },
});
const Reply = Type.make("Reply", { supertypes: [Item], fields: { text: clearable } });

export const Items = Aggregate.forRoot(Item, {
  partition: Aggregate.partition(Ontology.make([Item, Article, Reply]), { roots: [Item] }),
  id: Schema.String,
  events: [],
});

export const articles = Leaf.make(Items, Article);
export const replies = Leaf.make(Items, Reply);

const schema = PgSchema.make("pulpit_typed");
export const stored = OntologyTree.make(Items, {
  tables: { schema },
  // A column can't be inferred through a default.
  columns: {
    Item: { title: Column.text().nullable() },
    Article: { body: Column.text().nullable(), summary: Column.text().nullable() },
    Reply: { text: Column.text().nullable() },
  },
});
export const views = VersionTree.views(stored.tree, stored.tables, { schema });

const ownersFamily = makeNodeOwnerTable({
  schema,
  identity: stored.tables.root.identity,
  name: "typed_node_owner",
});
export const owners = ownersFamily.table;

/** The rows of an article's own level, one per version. */
export const articleVersions = Option.getOrElse(
  Option.map(Record.get(stored.tables.levels, "article"), ({ version }) => version),
  () => stored.tables.root.version,
);

/** Everything of the typed fixture, for the database that declares it. */
export const group = Database.group(schema, VersionTree.group(stored.tables, views), ownersFamily);
