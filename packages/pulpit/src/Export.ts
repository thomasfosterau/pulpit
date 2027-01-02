/**
 * **The full export**: every node a viewer may read, its history and its
 * files, taken out in open formats as one zip.
 *
 * An export runs as a job. {@link ExportOps.stage} reads one page of one
 * family and keeps the result in the application's private staging store, so
 * a background host can persist the cursor between steps and retry any of
 * them. {@link ExportOps.archive} then streams the zip.
 *
 * The module guide: https://github.com/thomasfosterau/pulpit/blob/trunk/docs/erasure.md#export.
 *
 * @copyright Thomas Foster
 * @module pulpit/export
 * @since 0.6.0
 */

// @effect-diagnostics experimentalApiUsage:off -- Effect's own zip encoder, used here alone and never in a public type, so a change to it stays in this file.
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Yaml from "effect/encoding/Yaml";
import * as Zip from "effect/encoding/Zip";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Stream from "effect/Stream";
import * as String from "effect/String";
import { blobKey, ContentHash, type BlobStore, type ListableBlobStore } from "./Blobs.ts";
import { DocumentHash, type DocumentStore } from "./Documents.ts";
import {
  always,
  and,
  eq,
  gt,
  LOCALE_COLUMN,
  MAX_PAGE_LIMIT,
  pageWindow,
  type ListFilter,
} from "./Filter.ts";
import { nowDate, signedIn } from "./internal/plain-rows.ts";
import type { ImportRecord } from "./ReferenceImport.ts";
import { defineSubtype, type LeafRow, type SubtypeDefinition } from "./Subtype.ts";
import {
  MAX_HISTORY_LIMIT,
  NodeNotFound,
  VersionAction,
  type ChainState,
  type ColumnValue,
  type LocaleStates,
  type VersionChange,
  type VersionCursor,
} from "./VersionChain.ts";
import { Forbidden, Unauthorized, type Viewer, type ViewerAccount } from "./Viewer.ts";

// ── The exported node ─────────────────────────────────────────────────

const ColumnRecord = Schema.Record(Schema.String, Schema.Json);
const DateRecord = Schema.Record(Schema.String, Schema.DateFromString);
const BigIntRecord = Schema.Record(Schema.String, Schema.BigIntFromString);

const isDate = (value: ColumnValue): value is Date => Predicate.isDate(value);
const isJson = (value: ColumnValue): value is Schema.Json =>
  !isDate(value) && !Predicate.isBigInt(value);

/**
 * A {@link ChainState} as JSON: its columns, with the two kinds of value JSON
 * can't hold kept apart, `dates` as ISO strings and `bigints` as decimal ones.
 *
 * @since 0.6.0
 */
export const ExportedState = Schema.Struct({
  columns: ColumnRecord,
  dates: DateRecord,
  bigints: BigIntRecord,
}).pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, Schema.Union([Schema.Json, Schema.Date, Schema.BigInt])),
    SchemaTransformation.transform({
      decode: ({ columns, dates, bigints }): ChainState => ({ ...columns, ...dates, ...bigints }),
      encode: (state: ChainState) => ({
        columns: Record.filter(state, isJson),
        dates: Record.filter(state, isDate),
        bigints: Record.filter(state, Predicate.isBigInt),
      }),
    }),
  ),
);
/**
 * A decoded {@link ExportedState}.
 *
 * @since 0.6.0
 */
export type ExportedState = typeof ExportedState.Type;

const ExportedLocales = Schema.Record(Schema.String, ExportedState);

/**
 * One version of an exported node's history.
 *
 * @since 0.6.0
 */
export const ExportedVersion = Schema.Struct({
  version: Schema.BigIntFromString,
  action: VersionAction,
  timestamp: Schema.DateFromString,
  changeNote: Schema.OptionFromNullOr(Schema.String),
  isMinor: Schema.Boolean,
  state: ExportedState,
  locales: ExportedLocales,
});
/**
 * A decoded {@link ExportedVersion}.
 *
 * @since 0.6.0
 */
export type ExportedVersion = typeof ExportedVersion.Type;

/**
 * What a node's `.json` file holds, losslessly: the version the viewer reads,
 * its shared columns in `state` and its translated ones in `locales`; every
 * document any exported version references, by hash; the archive path of every
 * file, by content hash; and the history, oldest first, when it was asked for
 * and the viewer may read it.
 *
 * @since 0.6.0
 */
export const ExportedNode = Schema.Struct({
  format: Schema.Literal(1),
  type: Schema.String,
  id: Schema.String,
  version: Schema.BigIntFromString,
  action: VersionAction,
  state: ExportedState,
  locales: ExportedLocales,
  documents: Schema.Record(Schema.String, Schema.Json),
  files: Schema.Record(Schema.String, Schema.String),
  history: Schema.Array(ExportedVersion),
});
/**
 * A decoded {@link ExportedNode}.
 *
 * @since 0.6.0
 */
export type ExportedNode = typeof ExportedNode.Type;

/**
 * The codec for a node's `.json` file: its text to an {@link ExportedNode}.
 *
 * @since 0.6.0
 */
export const ExportedNodeText = Schema.fromJsonString(ExportedNode);
/**
 * A decoded {@link ExportedNodeText}.
 *
 * @since 0.6.0
 */
export type ExportedNodeText = typeof ExportedNodeText.Type;

/**
 * An exported node as a record `./ReferenceImport` takes back: its id as the
 * external id, and its shared columns as the values. The import writes the
 * fields its family declares and ignores the rest. A document column holds
 * the document's hash, so store the node's `documents` first. Translated
 * columns aren't included, since an import writes none.
 *
 * @since 0.6.0
 */
export const toImportRecord = (node: ExportedNode): ImportRecord => ({
  externalId: node.id,
  values: node.state,
});

// ── The declaration ───────────────────────────────────────────────────

/**
 * What a family's `markdown` renders: one node, or one locale of a localised
 * one. `columns` holds the shared columns and that locale's over them.
 *
 * @since 0.6.0
 */
export interface MarkdownSource {
  readonly type: string;
  readonly id: string;
  readonly version: bigint;
  readonly locale: Option.Option<string>;
  readonly columns: ChainState;
  /** The documents the exported versions reference, by hash. */
  readonly documents: Readonly<Record<string, Schema.Json>>;
}

/**
 * A rendered node: the Markdown body, and the front matter to put above it.
 *
 * @since 0.6.0
 */
export interface ExportedMarkdown {
  readonly frontMatter: Readonly<Record<string, Schema.Json>>;
  readonly body: string;
}

/**
 * One leaf's part of an export.
 *
 * @since 0.6.0
 */
export interface ExportFamilyDefinition<Row extends LeafRow, Resource, E, R> {
  /** The leaf's own `defineSubtype` declaration. The export reads it as the export's viewer. */
  readonly leaf: SubtypeDefinition<Row, Resource, E, R>;
  /**
   * The columns to export. Omitted, every column of the view is, the ones the
   * leaf's resource never shows included.
   */
  readonly columns?: ReadonlyArray<string>;
  /** Narrows the family to some of what the account may read: its own nodes, say. */
  readonly where?: (account: ViewerAccount) => ListFilter;
  /** The columns that hold a `DocumentHash`, and the store that reads them. */
  readonly documents?: {
    readonly columns: ReadonlyArray<string>;
    readonly store: Pick<DocumentStore<Schema.Json, E, R>, "getMany">;
  };
  /** Set on a file leaf (`./Blobs`' `FileColumns`), whose bytes go in the archive. */
  readonly files?: true;
  /** Renders a node. Omitted, its columns are the front matter over an empty body. */
  readonly markdown?: (source: MarkdownSource) => Effect.Effect<ExportedMarkdown, E, R>;
}

/** One page of a family, read. */
interface FamilyPage {
  readonly nodes: number;
  readonly entries: ReadonlyArray<StagedEntry>;
  /** The id the next page starts after, or none at the end of the family. */
  readonly next: Option.Option<string>;
}

interface FamilyRequest {
  readonly account: ViewerAccount;
  readonly after: Option.Option<string>;
  readonly limit: number;
  readonly history: boolean;
  readonly deleted: boolean;
}

/**
 * A family {@link exportFamily} bound, for {@link ExportDefinition.families}.
 *
 * @since 0.6.0
 */
export interface ExportFamily<E, R> {
  readonly type: string;
  /** Whether its nodes carry files, so the export needs a byte store. */
  readonly files: boolean;
  /** Reads one page as `account`; called by the export alone. */
  readonly page: (request: FamilyRequest) => Effect.Effect<FamilyPage, E, R>;
}

/**
 * An export's declaration.
 *
 * @since 0.6.0
 */
export interface ExportDefinition<E, R> {
  /** Who the export runs as. In a background job, the account that asked for it. */
  readonly viewer: Effect.Effect<Viewer, never, R>;
  /** Who may export at all. What they get is still only what they may read. */
  readonly canExport: (account: ViewerAccount) => boolean;
  /** What is exported, in order; each type once. */
  readonly families: ReadonlyArray<ExportFamily<E, R>>;
  /** Where the files' bytes are read from; required by a family with `files`. */
  readonly blobs?: Pick<BlobStore<E, R>, "get">;
  /**
   * Where a job's pages wait for the archive, under `exports/`. They hold
   * private content, so never a store that serves its objects publicly.
   */
  readonly staging: Pick<ListableBlobStore<E, R>, "put" | "get" | "list" | "delete">;
}

/**
 * Where a job goes on from: plain JSON, for a host to keep between steps.
 *
 * @since 0.6.0
 */
export const ExportCursor = Schema.Struct({
  batch: Schema.Int,
  type: Schema.String,
  after: Schema.optionalKey(Schema.String),
});
/**
 * A decoded {@link ExportCursor}.
 *
 * @since 0.6.0
 */
export type ExportCursor = typeof ExportCursor.Type;

/**
 * One step of a job.
 *
 * @since 0.6.0
 */
export interface StageRequest {
  /** The job's name, new for each export: its pages are kept under it. */
  readonly job: string;
  /** The last step's `next`; none to begin. */
  readonly after: Option.Option<ExportCursor>;
  /** The most nodes to read, clamped to `[1, MAX_PAGE_LIMIT]`; 100 when omitted. */
  readonly limit?: number;
  /** Whether to include each node's history, where the viewer may read it. Pass the same each step. */
  readonly history?: boolean;
  /** Whether to include deleted nodes, where the viewer may read them. Pass the same each step. */
  readonly deleted?: boolean;
}

/**
 * What a step did, and where the next begins: none once the job is staged.
 *
 * @since 0.6.0
 */
export interface StageReport {
  readonly type: string;
  readonly nodes: number;
  readonly next: Option.Option<ExportCursor>;
}

/**
 * An export that can't work as declared. Thrown by {@link defineExport}.
 *
 * @since 0.6.0
 */
export class ExportDeclarationError extends Schema.TaggedError<
  ExportDeclarationError,
  { readonly brand: unique symbol }
>()("ExportDeclarationError", { message: Schema.String }) {}

/**
 * A cursor that names a family the export doesn't have: one from another
 * export, or from before a family was removed. Start a new job.
 *
 * @since 0.6.0
 */
export class UnknownExportFamily extends Schema.TaggedError<
  UnknownExportFamily,
  { readonly brand: unique symbol }
>()("UnknownExportFamily", { type: Schema.String }) {}

/**
 * An archive of a job that isn't fully staged, or that was discarded, or that
 * another account ran.
 *
 * @since 0.6.0
 */
export class ExportIncomplete extends Schema.TaggedError<
  ExportIncomplete,
  { readonly brand: unique symbol }
>()("ExportIncomplete", { job: Schema.String }) {}

/**
 * The operations {@link defineExport} produces. Each one checks `canExport`
 * first, and reaches only the viewer's own jobs.
 *
 * @since 0.6.0
 */
export interface ExportOps<E, R> {
  /**
   * Read the next page of the job and stage it. A step that already ran
   * answers what it did then and reads nothing again, so a retry is safe.
   */
  readonly stage: (
    request: StageRequest,
  ) => Effect.Effect<StageReport, Unauthorized | Forbidden | UnknownExportFamily | E, R>;
  /**
   * The job's zip, as a stream that holds one page and one file in memory at
   * a time. A file whose bytes are missing is left out and listed in
   * `manifest.json`. Fails {@link ExportIncomplete}, perhaps after some
   * bytes, when a page isn't there: drop what was written.
   */
  readonly archive: (
    job: string,
  ) => Stream.Stream<Uint8Array, Unauthorized | Forbidden | ExportIncomplete | E, R>;
  /** Delete the job's staged pages, once its archive is kept or given up. */
  readonly discard: (job: string) => Effect.Effect<void, Unauthorized | Forbidden | E, R>;
}

// ── Staged pages ──────────────────────────────────────────────────────

const StagedEntry = Schema.Union([
  Schema.Struct({ path: Schema.String, text: Schema.String }),
  Schema.Struct({ path: Schema.String, blob: ContentHash }),
]);
type StagedEntry = typeof StagedEntry.Type;

const StagedPage = Schema.Struct({
  type: Schema.String,
  exportedAt: Schema.DateFromString,
  nodes: Schema.Int,
  next: Schema.OptionFromNullOr(ExportCursor),
  entries: Schema.Array(StagedEntry),
});
const StagedPageText = Schema.fromJsonString(StagedPage);

// A page or a file that doesn't encode or decode is this module's own fault.
const encodePage = (page: typeof StagedPage.Type) =>
  Effect.orDie(Schema.encodeEffect(StagedPageText)(page));
const decodePage = (bytes: Uint8Array) =>
  Effect.orDie(Schema.decodeEffect(StagedPageText)(new TextDecoder().decode(bytes)));

/** One path segment, whatever the id holds: no separator, and no `.` or `..`. */
const segment = (text: string): string => encodeURIComponent(text).replaceAll(".", "%2E");

const DEFAULT_LIMIT = 100;
const STAGED = { mediaType: "application/json" } as const;

// ── Reading a family ──────────────────────────────────────────────────

const isRefused = Schema.is(Schema.Union([Unauthorized, Forbidden, NodeNotFound]));
const isContentHash = Schema.is(ContentHash);
const isDocumentHash = Schema.is(DocumentHash);

/** A file's place in the archive: by content, so two nodes with the same bytes share it. */
const filePath = (hash: ContentHash, filename: Option.Option<string>): string =>
  Option.match(
    Option.flatMap(filename, (name) => String.match(/\.[a-z0-9]{1,16}$/i)(name)),
    {
      onNone: () => `media/${hash}`,
      onSome: ([extension]) => `media/${hash}${String.toLowerCase(extension)}`,
    },
  );

/** The columns every exported version of a node carries, current first. */
const statesOf = (state: ChainState, locales: LocaleStates): ReadonlyArray<ChainState> => [
  state,
  ...Record.values(locales),
];

const jsonOf = (value: ColumnValue): Schema.Json =>
  isDate(value)
    ? value.toISOString()
    : Predicate.isBigInt(value)
      ? globalThis.String(value)
      : value;

/** YAML front matter, empty values left out, over the body. */
const markdownText = (frontMatter: Readonly<Record<string, Schema.Json>>, body: string) =>
  Effect.map(
    Effect.orDie(
      Effect.fromResult(Yaml.stringify(Record.filter(frontMatter, Predicate.isNotNull))),
    ),
    (yaml) => `---\n${yaml}---\n${body === "" ? "" : `\n${body.trimEnd()}\n`}`,
  );

/**
 * Bind one leaf for {@link defineExport}. Its nodes are read through its own
 * list, as the viewer who exports: never a row they couldn't list
 * (`SEC-AUTH-ENUM-001`), and a node's history only behind the write gate the
 * leaf's own history reads run.
 *
 * @since 0.6.0
 */
export const exportFamily = <Row extends LeafRow, Resource, E, R>(
  definition: ExportFamilyDefinition<Row, Resource, E, R>,
): ExportFamily<E, R> => {
  const { leaf } = definition;
  const { type } = leaf;
  const translated = HashSet.fromIterable(leaf.locales?.columns ?? []);
  const localised = leaf.locales !== undefined;
  const chosen = Option.map(Option.fromUndefinedOr(definition.columns), HashSet.fromIterable);
  const exported = (column: string) =>
    Option.match(chosen, { onNone: () => true, onSome: HashSet.has(column) });
  const kept = (state: ChainState): ChainState =>
    Record.filter(state, (_, column) => exported(column));
  const documentColumns = definition.documents?.columns ?? [];

  /** A node's rows, one per locale, as its shared state and its locales. */
  const nodeOf = (rows: Array.NonEmptyReadonlyArray<Row>) => {
    const { id, version, action, ...columns } = rows[0];
    const state = Record.filter(
      kept(columns),
      (_, column) => column !== LOCALE_COLUMN && !HashSet.has(translated, column),
    );
    const locales: LocaleStates = Record.fromEntries(
      Array.flatMap(localised ? rows : [], (row) => {
        const tag = row[LOCALE_COLUMN];
        return Predicate.isString(tag)
          ? [
              [
                tag,
                Record.filter(kept(row), (_, column) => HashSet.has(translated, column)),
              ] as const,
            ]
          : [];
      }),
    );
    return { id, version, action, state, locales };
  };

  const historyOf = (
    id: string,
    after: Option.Option<VersionCursor>,
  ): Effect.Effect<ReadonlyArray<VersionChange>, E, R> =>
    Effect.flatMap(
      leaf.chain.versions({
        id,
        limit: MAX_HISTORY_LIMIT,
        ...(Option.isSome(after) && { after: after.value }),
      }),
      (page) =>
        page.more && Array.isReadonlyArrayNonEmpty(page.rows)
          ? Effect.map(historyOf(id, Option.some(Array.lastNonEmpty(page.rows))), (older) => [
              ...page.rows,
              ...older,
            ])
          : Effect.succeed(page.rows),
    );

  const documentsOf = (states: ReadonlyArray<ChainState>) => {
    const hashes = Array.dedupe(
      Array.flatMap(states, (state) =>
        Array.filter(
          Array.map(documentColumns, (column) => state[column]),
          isDocumentHash,
        ),
      ),
    );
    return definition.documents === undefined || Array.isArrayEmpty(hashes)
      ? Effect.succeed({})
      : Effect.map(definition.documents.store.getMany(hashes), (found) =>
          Record.fromEntries(HashMap.toEntries(found)),
        );
  };

  const filesOf = (states: ReadonlyArray<ChainState>): Readonly<Record<string, string>> =>
    definition.files === undefined
      ? {}
      : Record.fromEntries(
          // Oldest first, so that the current version names the file.
          Array.flatMap(Array.reverse(states), (state) => {
            const hash = state["contentHash"];
            return isContentHash(hash)
              ? [
                  [
                    hash,
                    filePath(hash, Option.liftPredicate(state["filename"], Predicate.isString)),
                  ] as const,
                ]
              : [];
          }),
        );

  const render =
    definition.markdown ??
    ((source: MarkdownSource) =>
      Effect.succeed<ExportedMarkdown>({
        frontMatter: Record.map(source.columns, jsonOf),
        body: "",
      }));

  const exportNode = Effect.fnUntraced(function* (
    rows: Array.NonEmptyReadonlyArray<Row>,
    readHistory: (id: string) => Effect.Effect<ReadonlyArray<VersionChange>, E, R>,
  ) {
    const node = nodeOf(rows);
    const history = Array.map(Array.reverse(yield* readHistory(node.id)), (change) => ({
      version: change.version,
      action: change.action,
      timestamp: change.timestamp,
      changeNote: change.changeNote,
      isMinor: change.minor,
      state: kept(change.state),
      locales: Record.map(change.locales ?? {}, kept),
    }));
    const current = statesOf(node.state, node.locales);
    const states = [
      ...current,
      ...Array.flatMap(history, ({ state, locales }) => statesOf(state, locales)),
    ];
    const documents = yield* documentsOf(states);
    const files = filesOf(states);
    const base = `content/${segment(type)}/${segment(node.id)}`;
    const json = yield* Effect.orDie(
      Schema.encodeEffect(ExportedNodeText)({
        format: 1,
        type,
        ...node,
        documents,
        files,
        history,
      }),
    );

    const markdown = (locale: Option.Option<string>, columns: ChainState) =>
      Effect.gen(function* () {
        const rendered = yield* render({
          type,
          id: node.id,
          version: node.version,
          locale,
          columns,
          documents,
        });
        const hash = columns["contentHash"];
        const file = Predicate.isString(hash) ? Record.get(files, hash) : Option.none();
        const text = yield* markdownText(
          {
            ...rendered.frontMatter,
            id: node.id,
            type,
            version: globalThis.String(node.version),
            ...(Option.isSome(locale) && { locale: locale.value }),
            ...(Option.isSome(file) && { file: `../../${file.value}` }),
          },
          rendered.body,
        );

        const suffix = Option.match(locale, {
          onNone: () => "",
          onSome: (tag) => `.${segment(tag)}`,
        });
        return { path: `${base}${suffix}.md`, text };
      });
    const texts = yield* Record.isEmptyRecord(node.locales)
      ? Effect.map(markdown(Option.none(), node.state), Array.of)
      : Effect.forEach(
          Record.toEntries(node.locales),
          ([tag, columns]) => markdown(Option.some(tag), { ...node.state, ...columns }),
          { concurrency: 1 },
        );

    return [
      { path: `${base}.json`, text: json },
      ...texts,
      ...Array.flatMap(Record.toEntries(files), ([hash, path]) =>
        isContentHash(hash) ? [{ path, blob: hash }] : [],
      ),
    ] satisfies ReadonlyArray<StagedEntry>;
  });

  const page = Effect.fn(`${type}.export.page`)(function* (request: FamilyRequest) {
    const ops = defineSubtype<Row, Row, E, R>({
      type,
      access: leaf.access,
      chain: leaf.chain,
      leaves: leaf.leaves,
      policy: leaf.policy,
      followers: leaf.followers,
      viewer: Effect.succeedSome(request.account),
      toResource: (row) => row,
      ...(leaf.readable !== undefined && { readable: leaf.readable }),
      ...(leaf.locales !== undefined && { locales: leaf.locales }),
      ...(leaf.publication !== undefined && { publication: leaf.publication }),
    });
    const list = (where: ListFilter, limit: number) =>
      ops
        .list({
          limit,
          offset: 0,
          total: false,
          includeDeleted: request.deleted,
          where: and(definition.where?.(request.account) ?? always, where),
        })
        .pipe(Effect.catchTag("InvalidListOrder", (error) => Effect.die(error)));

    const read = yield* list(
      Option.match(request.after, { onNone: () => always, onSome: (id) => gt("id", id) }),
      request.limit,
    );
    const runs = Array.isReadonlyArrayNonEmpty(read.rows)
      ? Array.groupWith(read.rows, (self, that) => self.id === that.id)
      : [];
    const cut = localised && read.more === true;
    // A page of a localised leaf may end part-way through its last node: that
    // node waits for the next page, unless it is the only one.
    const complete = !cut
      ? runs
      : runs.length > 1
        ? Array.dropRight(runs, 1)
        : yield* Effect.map(list(eq("id", read.rows[0]?.id ?? ""), MAX_PAGE_LIMIT), ({ rows }) =>
            Array.isReadonlyArrayNonEmpty(rows) ? [rows] : [],
          );
    const readHistory = (id: string) =>
      request.history
        ? ops.authorize(id, { reading: true }).pipe(
            Effect.as(true),
            // A reader who may not write a node isn't shown its history.
            Effect.catchIf(isRefused, () => Effect.succeed(false)),
            Effect.flatMap((allowed) =>
              allowed ? historyOf(id, Option.none()) : Effect.succeed([]),
            ),
          )
        : Effect.succeed([]);
    const entries = yield* Effect.forEach(complete, (rows) => exportNode(rows, readHistory), {
      concurrency: 1,
    });

    return {
      nodes: complete.length,
      entries: Array.flatten(entries),
      next:
        read.more === true ? Option.map(Array.last(complete), (rows) => rows[0].id) : Option.none(),
    };
  });

  return { type, files: definition.files === true, page };
};

// ── The export ────────────────────────────────────────────────────────

/** Throw for an export that can't run: no family, a repeated one, or files with nowhere to read them. */
const checkDeclaration = <E, R>(definition: ExportDefinition<E, R>): void => {
  const types = Array.map(definition.families, (family) => family.type);
  if (Array.isArrayEmpty(types)) {
    throw new ExportDeclarationError({ message: "an export needs at least one family" });
  }
  if (Array.dedupe(types).length !== types.length) {
    throw new ExportDeclarationError({ message: "an export names a type more than once" });
  }
  if (definition.blobs === undefined && Array.some(definition.families, (family) => family.files)) {
    throw new ExportDeclarationError({ message: "a family with files needs `blobs`" });
  }
};

// The account is in the key, so a job is only ever its own account's.
const prefixOf = (account: ViewerAccount, job: string) =>
  `exports/${segment(account.id)}/${segment(job)}/`;

const keyOf = (account: ViewerAccount, job: string, batch: number) =>
  `${prefixOf(account, job)}${globalThis.String(batch).padStart(8, "0")}.json`;

/** What `manifest.json` adds up while the archive streams. */
interface Tally {
  readonly exportedAt: Option.Option<Date>;
  readonly nodes: Readonly<Record<string, number>>;
  readonly written: HashSet.HashSet<string>;
  readonly missing: ReadonlyArray<string>;
}

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    format: Schema.Literal(1),
    exportedAt: Schema.OptionFromNullOr(Schema.DateFromString),
    nodes: Schema.Record(Schema.String, Schema.Int),
    missingFiles: Schema.Array(Schema.String),
  }),
);

/**
 * Define an application's export over its leaves. Throws
 * {@link ExportDeclarationError} at import for one that can't work.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 * import * as Stream from "effect/Stream";
 * import { defineExport, exportFamily } from "@thomasfosterau/pulpit/Export";
 * import type { LeafRow, SubtypeDefinition } from "@thomasfosterau/pulpit/Subtype";
 * import {
 *   makeInMemoryBlobStore,
 *   makeInMemoryFollowers,
 *   makeInMemoryLeafStore,
 *   makeInMemoryVersionChain,
 * } from "@thomasfosterau/pulpit/testing";
 *
 * const policy = {
 *   canViewPrivate: () => true,
 *   canViewDeleted: () => true,
 *   canModerate: () => true,
 *   canWriteCorpus: () => true,
 * };
 * const owner = { id: "u-owner", role: "admin" };
 * const viewer = Effect.succeedSome(owner);
 * const chain = makeInMemoryVersionChain("works");
 * const works: SubtypeDefinition<LeafRow, unknown, never, never> = {
 *   type: "works",
 *   access: { kind: "reference" },
 *   chain,
 *   leaves: makeInMemoryLeafStore(chain, { columns: ["title"] }),
 *   viewer,
 *   policy,
 *   followers: makeInMemoryFollowers([]),
 *   toResource: (row) => row,
 * };
 *
 * const site = defineExport({
 *   viewer,
 *   canExport: (account) => account.id === owner.id,
 *   families: [exportFamily({ leaf: works })],
 *   staging: makeInMemoryBlobStore(),
 * });
 *
 * const program = Effect.gen(function* () {
 *   yield* chain.create({ id: Option.none(), state: { title: "Emma" }, actorId: Option.none() });
 *   const { nodes, next } = yield* site.stage({ job: "2026-01", after: Option.none() });
 *   strictEqual(nodes, 1);
 *   strictEqual(Option.isNone(next), true); // staged whole: stream the zip
 *   return yield* Stream.runCollect(site.archive("2026-01"));
 * });
 *
 * await Effect.runPromise(program);
 * ```
 *
 * @since 0.6.0
 */
export const defineExport = <E, R>(definition: ExportDefinition<E, R>): ExportOps<E, R> => {
  checkDeclaration(definition);
  const { blobs, families, staging } = definition;

  const exporter = signedIn(definition.viewer).pipe(
    Effect.filterOrFail(
      definition.canExport,
      () => new Forbidden({ message: "This account may not export." }),
    ),
  );
  const pageAt = (account: ViewerAccount, job: string, batch: number) =>
    Effect.flatMap(
      staging.get(keyOf(account, job, batch)),
      Option.match({
        onNone: () => Effect.succeedNone,
        onSome: (bytes) => Effect.asSome(decodePage(bytes)),
      }),
    );

  /** Where a job goes after a page: on in its family, to the next one, or nowhere. */
  const cursorAfter = (
    { batch, index }: { readonly batch: number; readonly index: number },
    after: Option.Option<string>,
  ): Option.Option<ExportCursor> =>
    Option.match(after, {
      onSome: (id) =>
        Option.map(Array.get(families, index), ({ type }) => ({
          batch: batch + 1,
          type,
          after: id,
        })),
      onNone: () =>
        Option.map(Array.get(families, index + 1), ({ type }) => ({ batch: batch + 1, type })),
    });

  const stage = Effect.fn("export.stage")(function* (request: StageRequest) {
    const account = yield* exporter;
    const batch = Option.match(request.after, { onNone: () => 0, onSome: (at) => at.batch });
    const index = Option.match(request.after, {
      onNone: () => 0,
      onSome: (at) => families.findIndex((family) => family.type === at.type),
    });
    const family = yield* Effect.fromOption(
      Array.get(families, index),
      () =>
        new UnknownExportFamily({
          type: Option.match(request.after, { onNone: () => "", onSome: (at) => at.type }),
        }),
    );
    const staged = yield* pageAt(account, request.job, batch);
    if (Option.isSome(staged)) {
      const { type, nodes, next } = staged.value;
      return { type, nodes, next };
    }
    const exportedAt = yield* nowDate;
    const page = yield* family.page({
      account,
      after: Option.flatMap(request.after, (at) => Option.fromUndefinedOr(at.after)),
      limit: pageWindow({ limit: request.limit ?? DEFAULT_LIMIT, offset: 0 }).limit,
      history: request.history === true,
      deleted: request.deleted === true,
    });
    const report = {
      type: family.type,
      nodes: page.nodes,
      next: cursorAfter({ batch, index }, page.next),
    };
    const text = yield* encodePage({ ...report, exportedAt, entries: page.entries });
    const bytes = new TextEncoder().encode(text);
    yield* staging.put(keyOf(account, request.job, batch), bytes, {
      ...STAGED,
      byteSize: bytes.byteLength,
    });

    return report;
  });

  const archive: ExportOps<E, R>["archive"] = (job) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const account = yield* exporter;
        const tally = yield* Ref.make<Tally>({
          exportedAt: Option.none(),
          nodes: {},
          written: HashSet.empty(),
          missing: [],
        });

        const pages = Stream.paginate(0, (batch) =>
          Effect.gen(function* () {
            const page = yield* Effect.flatMap(
              pageAt(account, job, batch),
              Effect.fromOption(() => new ExportIncomplete({ job })),
            );
            yield* Ref.update(tally, (sum) => ({
              ...sum,
              exportedAt: Option.orElse(sum.exportedAt, () => Option.some(page.exportedAt)),
              nodes: { ...sum.nodes, [page.type]: (sum.nodes[page.type] ?? 0) + page.nodes },
            }));

            const entries = Array.map(page.entries, (entry) => ({ entry, mtime: page.exportedAt }));
            return [entries, Option.map(page.next, (next) => next.batch)] as const;
          }),
        );

        /** A file's bytes, once however many nodes share it, uncompressed as media already is. */
        const fileEntry = Effect.fnUntraced(function* (
          path: string,
          hash: ContentHash,
          mtime: Date,
        ) {
          const { written } = yield* Ref.get(tally);
          if (blobs === undefined || HashSet.has(written, path)) return [];
          const bytes = yield* blobs.get(blobKey(hash));
          yield* Ref.update(tally, (sum) => ({
            ...sum,
            written: HashSet.add(sum.written, path),
            missing: Option.isSome(bytes) ? sum.missing : [...sum.missing, path],
          }));

          return Option.toArray(
            Option.map(bytes, (content) => Zip.file(path, content, { mtime, method: "Store" })),
          );
        });

        const manifest = Effect.fnUntraced(function* () {
          const { exportedAt, missing, nodes } = yield* Ref.get(tally);
          const text = yield* Effect.orDie(
            Schema.encodeEffect(Manifest)({ format: 1, exportedAt, nodes, missingFiles: missing }),
          );

          return Zip.file(
            "manifest.json",
            text,
            Option.match(exportedAt, { onNone: () => ({}), onSome: (mtime) => ({ mtime }) }),
          );
        });

        return pages.pipe(
          Stream.mapEffect(
            ({ entry, mtime }) =>
              "blob" in entry
                ? fileEntry(entry.path, entry.blob, mtime)
                : Effect.succeed([Zip.file(entry.path, entry.text, { mtime })]),
            { concurrency: 1 },
          ),
          Stream.flatMap(Stream.fromIterable, { concurrency: 1 }),
          Stream.concat(Stream.fromEffect(manifest())),
          Stream.pipeThroughChannel(Zip.encode()),
          // Every entry's path, time and size is this module's own.
          Stream.catchTag("ZipError", (error) => Stream.die(error)),
        );
      }),
    ).pipe(Stream.withSpan("export.archive"));

  const discard = Effect.fn("export.discard")(function* (job: string) {
    const account = yield* exporter;
    const prefix = prefixOf(account, job);
    yield* Stream.paginate(Option.none<string>(), (after) =>
      Effect.map(staging.list(prefix, { after, limit: MAX_PAGE_LIMIT }), (keys) => [
        keys,
        keys.length < MAX_PAGE_LIMIT ? Option.none() : Option.map(Array.last(keys), Option.some),
      ]),
    ).pipe(Stream.runForEach((key) => staging.delete(key)));
  });

  return { stage, archive, discard };
};
