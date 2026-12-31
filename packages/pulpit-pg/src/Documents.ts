/**
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/pulpit-pg.md#documents.
 *
 * @copyright Thomas Foster
 *
 * The kernel's content-addressed `DocumentStore` (docs/seams.md →
 * `DocumentStore`) on PostgreSQL: one table per
 * document family, the document as `jsonb`, keyed by the hash the database
 * generates to the kernel's contract, `digest(document::text,
 * 'sha256')` (pgcrypto's immutable `text` overload, so a generated column
 * may use it). A stored row is never rewritten (`DOC-001`): `put` is
 * `INSERT … ON CONFLICT DO NOTHING RETURNING`, and a document already
 * stored, or equal to one under the canonical text, returns its hash with
 * `inserted: false`. A first insert's side effects (an embedding job) are
 * the kernel's `onDocumentInsert`, composed over this store.
 *
 * @since 0.0.0
 */

import { sql, type AnyExpr } from "@thomasfosterau/effect-orm/Expr";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import { DocumentHash, type DocumentStore } from "@thomasfosterau/pulpit/Documents";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ClientKey, StoreError } from "./internal/client.ts";
import { storeTable } from "./internal/family.ts";
import { selectRows } from "./internal/query.ts";

/**
 * Build one document family's table (`name`): `hash` the generated
 * SHA-256 of the document's canonical text, its primary key, and
 * `document` the document. The database needs pgcrypto (`CREATE
 * EXTENSION pgcrypto`) for `digest`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import { Table } from "@thomasfosterau/effect-orm";
 * import { PgSchema } from "@thomasfosterau/effect-orm-pg";
 * import { makeDocumentTable } from "@thomasfosterau/pulpit-pg/Documents";
 *
 * const blocks = makeDocumentTable({ schema: PgSchema.make("core"), name: "block_documents" });
 * strictEqual(Table.getName(blocks.table), "block_documents");
 * ```
 *
 * @since 0.0.0
 */
export const makeDocumentTable = (options: { readonly schema: PgSchema; readonly name: string }) =>
  storeTable(
    options.schema.table(options.name, {
      hashId: Column.bytea()
        .named("hash")
        .primaryKey()
        .generatedAlwaysAs("digest(document::text, 'sha256')"),
      document: Column.jsonb(Schema.Json),
    }),
  );

/**
 * One document family's table: {@link makeDocumentTable}'s.
 *
 * @since 0.0.0
 */
export type DocumentTable = ReturnType<typeof makeDocumentTable>["table"];

/** A stored hash as the kernel's `DocumentHash`: 64 lowercase hex characters. */
const hashText = (table: DocumentTable) => sql`encode(${table.hashId}, 'hex')`.as(Schema.String);

/** A `DocumentHash` as the `bytea` key it names. */
const hashKey = (hash: string): AnyExpr => sql`decode(${hash}, 'hex')`;

const isDocumentHash = Schema.is(DocumentHash);

/**
 * A document's JSON text, for the digest of a document already stored. The
 * column's own codec binds the text too, so a JSON `null` document is the
 * JSON value, never SQL `NULL`.
 */
const jsonText = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

/**
 * Bind the kernel's `DocumentStore` to one family's table, in the caller's
 * transaction. `document` is the family's schema: every document
 * read back is checked against it, and one that fails is a defect (a row
 * written outside this store).
 *
 * - `put` inserts an unseen document (`ON CONFLICT DO NOTHING RETURNING`)
 *   and answers `{ hash, inserted }`; a seen one writes nothing and
 *   answers the hash Postgres derives for it, `inserted: false`.
 * - `get` / `getMany` read by `hash`; `getMany` is one `IN (…)` read.
 *   A string that is no `DocumentHash` names no document.
 *
 * @since 0.0.0
 */
export const makeDocumentStore = <Document extends Schema.Json, I>(config: {
  readonly table: DocumentTable;
  readonly document: Schema.Codec<Document>;
  readonly client: ClientKey<I>;
}): DocumentStore<Document, StoreError, I> => {
  const { table, client } = config;
  /** A stored document, checked against the family's schema; one that fails is a defect. */
  const decodeDocument = Schema.decodeUnknownEffect(Schema.toType(config.document));

  return {
    put: (document) =>
      Effect.gen(function* () {
        const db = yield* client;
        const text = yield* Effect.orDie(jsonText(document));
        const inserted = yield* db
          .insert(table)
          .values({ document })
          .onConflictDoNothing()
          .returning({ hash: hashText(table) });
        return yield* Option.match(Array.head(inserted), {
          onSome: ({ hash }) => Effect.succeed({ hash, inserted: true }),
          onNone: Effect.fnUntraced(function* () {
            const rows = yield* selectRows(
              db.sql`SELECT encode(digest((${text})::jsonb::text, 'sha256'), 'hex') AS hash`,
              Schema.Struct({ hash: Schema.String }),
            );
            const hash = yield* Effect.orDie(
              Effect.fromOption(Option.map(Array.head(rows), (row) => row.hash)),
            );

            return { hash, inserted: false };
          }),
        });
      }),
    get: (hash) =>
      isDocumentHash(hash)
        ? Effect.gen(function* () {
            const db = yield* client;
            const rows = yield* db
              .select({ document: table.document })
              .from(table)
              .where(sql`${table.hashId} = ${hashKey(hash)}`.as(Schema.Boolean))
              .limit(1);
            return yield* Effect.transposeOption(
              Option.map(Array.head(rows), (row) => Effect.orDie(decodeDocument(row.document))),
            );
          })
        : Effect.succeedNone,
    getMany: (hashes) => {
      const valid = Array.dedupe(Array.filter(hashes, isDocumentHash));
      if (!Array.isReadonlyArrayNonEmpty(valid)) return Effect.succeed(HashMap.empty());
      return Effect.gen(function* () {
        const db = yield* client;
        const rows = yield* db
          .select({ hash: hashText(table), document: table.document })
          .from(table)
          .where(
            sql`${table.hashId} IN (${sql.join(Array.map(valid, hashKey), ", ")})`.as(
              Schema.Boolean,
            ),
          )
          .limit(valid.length);
        const documents = yield* Effect.forEach(
          rows,
          (row) =>
            Effect.map(
              Effect.orDie(decodeDocument(row.document)),
              (document) => [row.hash, document] as const,
            ),
          { concurrency: 1 },
        );

        return HashMap.fromIterable(documents);
      });
    },
  };
};
