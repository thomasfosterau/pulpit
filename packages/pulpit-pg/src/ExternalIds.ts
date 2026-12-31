/**
 * @copyright Thomas Foster
 *
 * The kernel's `ExternalIdStore` (docs/seams.md → `ExternalIdStore`)
 * on PostgreSQL: the links `./ReferenceImport`
 * keeps between an authority's identifiers (a Wikidata QID, a DOI, an ISBN)
 * and a tree's nodes, one table keyed `(authority, external_id)` with a
 * second unique key on `(authority, node_id)`, the node reference cascading.
 * Every call runs in the caller's transaction.
 *
 * @since 0.0.0
 */

import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { and, eq, inArray, sql } from "@thomasfosterau/effect-orm/Expr";
import type * as Table from "@thomasfosterau/effect-orm/Table";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import { MAX_SET_VALUES } from "@thomasfosterau/pulpit/Filter";
import type { ExternalIdLink, ExternalIdStore } from "@thomasfosterau/pulpit/ReferenceImport";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { storeTable } from "./internal/family.ts";
import { identityId } from "./internal/tree.ts";

/** A baseline as it is stored: the declared fields' JSON values, by field. */
const Baseline = Schema.Record(Schema.String, Schema.Json);

/**
 * Build the external-identifier table (`name`, `external_id` by default):
 * `authority`, `external_id`, `node_id` (referencing the identity row,
 * cascading) and `baseline` (`jsonb`, nullable), primary key `(authority,
 * external_id)` and unique `(authority, node_id)`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { Column, PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { VersionTree } from "@thomasfosterau/effect-orm-domain";
 * import { makeExternalIdTable } from "@thomasfosterau/pulpit-pg/ExternalIds";
 *
 * const tree = VersionTree.define({ work: { leaf: { title: Column.text().nullable() } } });
 * const schema = PgSchema.make("core");
 * const tables = VersionTree.tables(tree, { schema });
 * const ids = makeExternalIdTable({ schema, identity: tables.root.identity });
 * strictEqual(Table.getName(ids.table), "external_id");
 * ```
 *
 * @since 0.0.0
 */
export const makeExternalIdTable = (options: {
  readonly schema: PgSchema;
  readonly identity: Table.AnyTable;
  readonly name?: string;
}) => {
  const name = options.name ?? "external_id";
  return storeTable(
    options.schema.table(
      name,
      {
        authority: Column.text(),
        externalId: Column.text().named("external_id"),
        nodeId: Column.uuid()
          .named("node_id")
          .references(identityId(options.identity), { onDelete: "cascade" }),
        baseline: Column.jsonb(Baseline).nullable(),
      },
      (table) => [
        Constraint.primaryKey({
          name: `${name}_pkey`,
          columns: [table.authority, table.externalId],
        }),
        Constraint.unique(`${name}_node`).on(table.authority, table.nodeId),
      ],
    ),
  );
};

/**
 * The external-identifier table: {@link makeExternalIdTable}'s.
 *
 * @since 0.0.0
 */
export type ExternalIdTable = ReturnType<typeof makeExternalIdTable>["table"];

const StoredLink = Schema.Struct({
  authority: Schema.String,
  externalId: Schema.String,
  nodeId: Schema.String,
  baseline: Schema.Option(Baseline),
});
const decodeLink = Schema.decodeUnknownEffect(StoredLink);
const decodeBaseline = Schema.decodeUnknownEffect(Baseline);

/**
 * Bind the kernel's `ExternalIdStore` to the external-identifier table, in
 * the caller's transaction.
 *
 * - `lookup(authority, ids)` is one `WHERE authority = $1 AND external_id IN
 *   (…)` read (none for no id, and at most `MAX_SET_VALUES` ids a call).
 * - `link(authority, id, node)` is `INSERT … ON CONFLICT DO NOTHING`:
 *   `"linked"` when written; otherwise `"present"` when the stored link for
 *   the id names this node, `"taken"` when either unique key belongs to
 *   another link.
 * - `recordBaseline` replaces the link's baseline (bound as its JSON text).
 *   A baseline is the declared fields' JSON values; one holding a `Date` or a
 *   `bigint` is a defect.
 *
 * @since 0.0.0
 */
export const makeExternalIdStore = <I>(config: {
  readonly table: ExternalIdTable;
  readonly client: ClientKey<I>;
}): ExternalIdStore<StoreError, I> => {
  const { table, client } = config;
  const nodeIdText = sql`${table.nodeId}::text`.as(Schema.String);
  const fields = {
    authority: table.authority,
    externalId: table.externalId,
    nodeId: nodeIdText,
    baseline: table.baseline,
  };
  return {
    lookup: (authority, externalIds) => {
      const named = Array.dedupe(externalIds);
      if (!Array.isReadonlyArrayNonEmpty(named) || named.length > MAX_SET_VALUES) {
        return Effect.succeed(HashMap.empty<string, ExternalIdLink>());
      }
      return Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* db
          .select(fields)
          .from(table)
          .where(and(eq(table.authority, authority), inArray(table.externalId, named)));
        const links = yield* Effect.forEach(
          rows,
          (row) =>
            Effect.map(Effect.orDie(decodeLink(row)), (link): readonly [string, ExternalIdLink] => [
              link.externalId,
              {
                authority: link.authority,
                externalId: link.externalId,
                nodeId: link.nodeId,
                baseline: link.baseline,
              },
            ]),
          { concurrency: 1 },
        );

        return HashMap.fromIterable(links);
      });
    },
    link: (authority, externalId, nodeId) =>
      Effect.gen(function* () {
        const db = yield* client;
        const inserted = yield* db
          .insert(table)
          .values({ authority, externalId, nodeId })
          .onConflictDoNothing()
          .returning({ authority: table.authority });
        if (Array.isReadonlyArrayNonEmpty(inserted)) return "linked" as const;
        const stored = yield* db
          .select({ nodeId: nodeIdText })
          .from(table)
          .where(and(eq(table.authority, authority), eq(table.externalId, externalId)))
          .limit(1);

        return Option.exists(Array.head(stored), (row) => row.nodeId === nodeId)
          ? ("present" as const)
          : ("taken" as const);
      }),
    recordBaseline: (authority, externalId, baseline) =>
      Effect.gen(function* () {
        const db = yield* client;
        const stored = yield* Effect.orDie(decodeBaseline(baseline));
        yield* db
          .update(table)
          .set({ baseline: stored })
          .where(and(eq(table.authority, authority), eq(table.externalId, externalId)));
      }),
  };
};
