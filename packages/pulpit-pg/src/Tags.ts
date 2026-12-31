/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#tags.
 *
 * @copyright Thomas Foster
 *
 * The kernel's `TagStore` and `TagBranch` (docs/seams.md → `TagStore`) over
 * three tables: the tags, the aliases a rename or a merge leaves, and one row
 * per tagged node and tag.
 *
 * @since 0.6.0
 */

import { asc, eq, inArray, and, not, sql } from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import { eq as is, isIn, membersWhere } from "@thomasfosterau/pulpit/Filter";
import type { Tag, TagBranch, TagStore } from "@thomasfosterau/pulpit/Tags";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { tableRelation, type FilterRelations } from "./Filter.ts";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { isNodeId } from "./internal/node-id.ts";
import type { NodeOwnerTable } from "./internal/owners.ts";
import { rawOf } from "./internal/raw.ts";
import * as Rows from "./internal/rows.ts";
import * as Internal from "./internal/tags.ts";

/**
 * Build the tag tables: `<name>` (`tag` by default) with `id`, a unique `key`
 * and `name`; `<name>_alias`, an old `key` and the `tag_id` it now names; and
 * `<name>_node`, keyed `(node_id, tag_id)`, whose node references the identity
 * row. Every reference cascades. Keys collate as `"C"`, the order the kernel
 * sorts them in. Declare the result in the application's `Database.make`; its
 * `tables` are what the store and the branches take.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeTagTables } from "@thomasfosterau/pulpit-pg/Tags";
 *
 * const tree = VersionTree.define({ post: { leaf: { title: Column.text().nullable() } } });
 * const schema = PgSchema.make("content");
 * const { root } = VersionTree.tables(tree, { schema });
 * const { tables } = makeTagTables({ schema, identity: root.identity });
 * strictEqual(Table.getName(tables.taggings), "tag_node");
 * ```
 *
 * @since 0.6.0
 */
export const makeTagTables = Internal.makeTagTables;

/**
 * The tables {@link makeTagTables} builds.
 *
 * @since 0.6.0
 */
export type TagTables = Internal.TagTables;

/**
 * The kernel's `TagStore`, with the relation its `tagged` filter reads: give
 * `relations` to every leaf store, publication and branch whose lists are
 * narrowed by tag.
 *
 * @since 0.6.0
 */
export interface PgTagStore<I> extends TagStore<StoreError, I> {
  readonly relations: FilterRelations;
}

/**
 * Bind the kernel's `TagStore` to the tag tables, in the caller's
 * transaction.
 *
 * - `ensure` reads the tags the keys name or are aliases of, inserts the rest
 *   `ON CONFLICT (key) DO NOTHING`, and reads those back, so two writers
 *   coining one tag get one row.
 * - `replace` deletes the node's other taggings and inserts the missing ones
 *   from the tag table, so an id that names no tag is skipped.
 * - `rename` and `merge` lock the tags they change `FOR UPDATE`, by id. A
 *   merge copies the taggings `ON CONFLICT DO NOTHING`, repoints the aliases
 *   and deletes the tag, whose own taggings cascade.
 *
 * `merge` and `rename` are several statements: run them in a transaction. A
 * node or tag id that is no canonical UUID names none.
 *
 * @since 0.6.0
 */
export const makeTagStore = <I>(config: {
  readonly tables: TagTables;
  readonly client: ClientKey<I>;
}): PgTagStore<I> => {
  const { tables, client } = config;
  const { tags, aliases, taggings } = tables;
  const columns = Internal.tagColumns(tables);
  const relation = Table.qualifiedName(taggings);

  const byId = (id: string) =>
    !isNodeId(id)
      ? Effect.succeed(Option.none<Tag>())
      : Effect.gen(function* () {
          const db = yield* client;

          return Array.head(yield* db.select(columns).from(tags).where(eq(tags.id, id)).limit(1));
        });

  /** Each key that names a tag, or is an alias of one, with the tag. */
  const resolve = (keys: Array.NonEmptyReadonlyArray<string>) =>
    Effect.gen(function* () {
      const db = yield* client;
      const own = yield* db.select(columns).from(tags).where(inArray(tags.key, keys));
      const old = yield* db
        .select({ alias: aliases.key, ...columns })
        .from(aliases)
        .innerJoin(tags, eq(tags.id, aliases.tagId))
        .where(inArray(aliases.key, keys));

      return Record.fromEntries([
        ...Array.map(old, ({ alias, ...tag }) => [alias, tag] as const),
        ...Array.map(own, (tag) => [tag.key, tag] as const),
      ]);
    });

  /** Lock the tags of `ids` in id order; the ones there are. */
  const lock = (ids: Array.NonEmptyReadonlyArray<string>) =>
    Effect.gen(function* () {
      const db = yield* client;
      return yield* db
        .select(columns)
        .from(tags)
        .where(inArray(tags.id, Array.sort(ids, String.Order)))
        .orderBy(asc(tags.id))
        .for("update");
    });

  return {
    byKey: (key) => Effect.map(resolve([key]), Record.get(key)),
    byId,
    ensure: (names) => {
      if (!Array.isReadonlyArrayNonEmpty(names)) return Effect.succeed([]);
      return Effect.gen(function* () {
        const db = yield* client;
        const keys = Array.map(names, ({ key }) => key);
        const held = yield* resolve(keys);
        // In key order, so two writers coining the same tags never deadlock.
        const fresh = Array.sort(
          Array.filter(names, ({ key }) => !Record.has(held, key)),
          Order.mapInput(String.Order, ({ key }: Pick<Tag, "key">) => key),
        );
        if (!Array.isReadonlyArrayNonEmpty(fresh))
          return Array.getSomes(Array.map(keys, (key) => Record.get(held, key)));
        yield* db
          .insert(tags)
          .values(Array.map(fresh, ({ key, name }) => ({ key, name })))
          .onConflictDoNothing({ target: tags.key });
        const all = yield* resolve(keys);

        return Array.getSomes(Array.map(keys, (key) => Record.get(all, key)));
      });
    },
    replace: (nodeId, tagIds) =>
      !isNodeId(nodeId)
        ? Effect.void
        : Effect.gen(function* () {
            const db = yield* client;
            const kept = Array.dedupe(Array.filter(tagIds, isNodeId));
            const own = eq(taggings.nodeId, nodeId);
            if (!Array.isReadonlyArrayNonEmpty(kept)) {
              yield* db.deleteFrom(taggings).where(own);
              return;
            }
            yield* db.deleteFrom(taggings).where(and(own, not(inArray(taggings.tagId, kept))));
            const raw = rawOf(db);
            yield* raw.sql`INSERT INTO ${raw.table(taggings)} (node_id, tag_id)
              SELECT ${nodeId}::uuid, id FROM ${raw.table(tags)}
              WHERE ${raw.sql.in("id", kept)} ORDER BY id FOR KEY SHARE
              ON CONFLICT DO NOTHING`;
          }),
    ofNodes: (nodeIds) => {
      const named = Array.dedupe(Array.filter(nodeIds, isNodeId));
      if (!Array.isReadonlyArrayNonEmpty(named)) return Effect.succeed([]);
      return Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* db
          .select({ nodeId: sql`${taggings.nodeId}::text`.as(Schema.String), ...columns })
          .from(taggings)
          .innerJoin(tags, eq(tags.id, taggings.tagId))
          .where(inArray(taggings.nodeId, named))
          .orderBy(asc(tags.key), asc(taggings.nodeId));

        return Array.map(rows, ({ nodeId, ...tag }) => ({ nodeId, tag }));
      });
    },
    list: ({ prefix, limit, offset }) =>
      Effect.gen(function* () {
        const db = yield* client;
        return yield* db
          .select(columns)
          .from(tags)
          .where(Internal.startsWith(tables, prefix))
          .orderBy(asc(tags.key))
          .limit(limit)
          .offset(offset);
      }),
    rename: (tag) =>
      !isNodeId(tag.id)
        ? Effect.succeed("missing" as const)
        : Effect.gen(function* () {
            const db = yield* client;
            const held = Array.head(yield* lock([tag.id]));
            if (Option.isNone(held)) return "missing" as const;
            const { key: before } = held.value;
            const holder = Record.get(yield* resolve([tag.key]), tag.key);
            if (Option.exists(holder, ({ id }) => id !== tag.id)) return "taken" as const;
            if (before !== tag.key) {
              yield* db.deleteFrom(aliases).where(eq(aliases.key, tag.key));
              yield* db.insert(aliases).values({ key: before, tagId: tag.id });
            }
            yield* db.update(tags).set({ key: tag.key, name: tag.name }).where(eq(tags.id, tag.id));

            return "renamed" as const;
          }),
    merge: (from, into) =>
      from === into || !isNodeId(from) || !isNodeId(into)
        ? Effect.succeed(false)
        : Effect.gen(function* () {
            const db = yield* client;
            const locked = yield* lock([from, into]);
            const source = Array.findFirst(locked, ({ id }) => id === from);
            if (Option.isNone(source) || locked.length < 2) return false;
            const raw = rawOf(db);
            const joined = raw.table(taggings);
            yield* raw.sql`INSERT INTO ${joined} (node_id, tag_id)
              SELECT node_id, ${into}::uuid FROM ${joined} WHERE tag_id = ${from}::uuid
              ON CONFLICT DO NOTHING`;
            yield* db.update(aliases).set({ tagId: into }).where(eq(aliases.tagId, from));
            yield* db.deleteFrom(tags).where(eq(tags.id, from));
            yield* db.insert(aliases).values({ key: source.value.key, tagId: into });

            return true;
          }),
    delete: (id) =>
      !isNodeId(id)
        ? Effect.succeed(false)
        : Effect.gen(function* () {
            const db = yield* client;
            const gone = yield* db
              .deleteFrom(tags)
              .where(eq(tags.id, id))
              .returning({ id: tags.id });

            return Array.isReadonlyArrayNonEmpty(gone);
          }),
    tagged: (tagId) => isIn("id", membersWhere(relation, is("tagId", tagId))),
    relations: { [relation]: tableRelation(taggings, "nodeId") },
  };
};

/**
 * Bind the kernel's `TagBranch` to one leaf view, the owner joined in as
 * `ownerId` as `./LeafStore` reads it: one statement that joins the rows under
 * the request's scope to their tags and counts each tag's nodes (`TAG-001`). A
 * publish-gated leaf's branch is `./Publication`'s `tagBranch`, over the rows
 * its lists read.
 *
 * Throws effect-orm-domain's `VersionTreeError` at module load for a view with
 * no `id` column.
 *
 * @since 0.6.0
 */
export const makeTagBranch = <I>(config: {
  readonly name: string;
  readonly view: Table.AnyTable;
  readonly owners: NodeOwnerTable;
  readonly relations?: FilterRelations;
  readonly tables: TagTables;
  readonly client: ClientKey<I>;
}): TagBranch<StoreError, I> => {
  const rows = Rows.relating(
    Rows.leafRows(config.name, config.view, config.owners, `${config.name}_tag_rows`),
    config.relations,
  );
  return Internal.countsOver(() => rows, config.tables, config.client);
};
