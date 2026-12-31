/**
 * @copyright Thomas Foster
 *
 * The tag tables `../Tags.ts` publishes, and the tag count over a row source,
 * which an ungated leaf's branch (`../Tags.ts`) and a gated leaf's
 * (`../Publication.ts`) share.
 *
 * @since 0.6.0
 */

import * as Database from "@thomasfosterau/effect-orm/Database";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, eq, sql, type AnyExpr } from "@thomasfosterau/effect-orm/Expr";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import type { TagBranch, TagBranchRequest } from "@thomasfosterau/pulpit/Tags";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { renderWhere } from "../Filter.ts";
import { loose, type ClientKey, type StoreError } from "./client.ts";
import { isNodeId } from "./node-id.ts";
import type { Source } from "./rows.ts";
import { identityId } from "./tree.ts";

/**
 * Tables grouped with their indexes: a `Database.Group` to declare in the
 * application's `Database.make`, carrying the `tables` a tag store takes.
 *
 * @since 0.6.0
 */
export interface TagTableGroup<T> extends Database.Group {
  readonly tables: T;
}

const grouped = <T>(group: Database.Group, tables: T): TagTableGroup<T> => ({ ...group, tables });

/**
 * The tag, alias and tagging tables, and the `Database.Group` that declares
 * them.
 *
 * @since 0.6.0
 */
export const makeTagTables = (options: {
  readonly schema: PgSchema;
  readonly identity: Table.AnyTable;
  readonly name?: string;
}) => {
  const { schema, name = "tag" } = options;
  const tags = schema.table(name, {
    id: Column.uuid().primaryKey().defaultSql("gen_random_uuid()"),
    key: Column.text().unique().collate("C"),
    name: Column.text(),
  });
  const aliases = schema.table(`${name}_alias`, {
    key: Column.text().primaryKey().collate("C"),
    tagId: Column.uuid()
      .named("tag_id")
      .references(() => tags.id, { onDelete: "cascade" }),
  });
  const taggings = schema.table(
    `${name}_node`,
    {
      nodeId: Column.uuid()
        .named("node_id")
        .references(identityId(options.identity), { onDelete: "cascade" }),
      tagId: Column.uuid()
        .named("tag_id")
        .references(() => tags.id, { onDelete: "cascade" }),
    },
    (table) => [
      Constraint.primaryKey({ name: `${name}_node_pkey`, columns: [table.nodeId, table.tagId] }),
    ],
  );
  return grouped(
    Database.group(
      tags,
      aliases,
      taggings,
      Index.make(`${name}_alias_tag_id_idx`, aliases, [aliases.tagId]),
      Index.make(`${name}_node_tag_id_idx`, taggings, [taggings.tagId, taggings.nodeId]),
    ),
    { tags, aliases, taggings },
  );
};

/**
 * The tables a tag store and its branches read.
 *
 * @since 0.6.0
 */
export type TagTables = ReturnType<typeof makeTagTables>["tables"];

/** A tag's columns, its id as text. */
export const tagColumns = ({ tags }: TagTables) => ({
  id: sql`${tags.id}::text`.as(Schema.String),
  key: tags.key,
  name: tags.name,
});

/** Whether a tag's key starts with `prefix`; every key starts with `""`. */
export const startsWith = ({ tags }: TagTables, prefix: string): AnyExpr =>
  String.isEmpty(prefix)
    ? sql`true`.as(Schema.Boolean)
    : sql`starts_with(${tags.key}, ${prefix})`.as(Schema.Boolean);

/**
 * The kernel's `TagBranch` over the row source `sourceFor` picks for a
 * request: one statement that joins the rows under the scope to their tags and
 * counts each tag's nodes.
 *
 * @since 0.6.0
 */
export const countsOver = <I>(
  sourceFor: (request: TagBranchRequest) => Source,
  tables: TagTables,
  client: ClientKey<I>,
): TagBranch<StoreError, I> => ({
  count: (request) => {
    const { tags, taggings } = tables;
    if (Option.exists(request.tagId, (id) => !isNodeId(id))) return Effect.succeed([]);
    return Effect.gen(function* () {
      const db = yield* client;
      const source = sourceFor(request)(db);
      const rows = yield* loose(db)
        .select({ ...tagColumns(tables), count: sql`count(*)::int`.as(Schema.Int) })
        .from(source.relation)
        .innerJoin(taggings, sql`${taggings.nodeId} = ${source.id}`)
        .innerJoin(tags, eq(tags.id, taggings.tagId))
        .where(
          and(
            renderWhere(request.scope, source.columns, source.relations),
            startsWith(tables, request.prefix),
            Option.match(request.tagId, {
              onNone: () => sql`true`.as(Schema.Boolean),
              onSome: (id) => eq(tags.id, id),
            }),
          ),
        )
        .groupBy(tags.id, tags.key, tags.name);

      return Array.map(rows, ({ count, ...tag }) => ({ tag, count }));
    });
  },
});
