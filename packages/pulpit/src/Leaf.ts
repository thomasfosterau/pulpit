/**
 * **A leaf as an effect-domain type** — the commands a content leaf accepts,
 * attached to the application's aggregate, and the leaf's
 * {@link VersionChain} over that aggregate's repository and history.
 *
 * A leaf is a `Type` of an effect-domain ontology: its fields are the leaf's
 * columns, a write-once field is a permanent column, and a kernel-managed one
 * (an audit or archive stamp) is effect-domain's own and never part of the
 * chain's state. {@link make} adds {@link Create}, {@link Edit},
 * {@link RestoreEdit} and `Archive.Archive` to the aggregate the type belongs
 * to; {@link chain} runs them, so every write is one accepted command and one
 * version, decided against the head it extends.
 *
 * @copyright Thomas Foster
 * @module pulpit/leaf
 * @since 0.5.0
 */

import {
  Aggregate,
  Archive,
  Audit,
  Decision,
  Errors,
  FieldRole,
  History,
  type Locale,
  OpenStatement,
  type Outbox,
  type Repository,
  Stamp,
  Transaction,
  Type,
} from "@thomasfosterau/effect-domain";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { localesOfType } from "./internal/leaf-locales.ts";
import { changesAny } from "./internal/moderation-rules.ts";
import { mintNodeId } from "./internal/node-id.ts";
import { moderationOf } from "./Traits.ts";
import {
  applyLocalePatch,
  applyPatch,
  BrokenChain,
  type ChainState,
  type LocalePatch,
  type LocaleStates,
  localesOf,
  MAX_HISTORY_LIMIT,
  NodeAlreadyExists,
  NodeNotFound,
  type Precondition,
  StaleVersion,
  type UpdateInput,
  type VersionAction,
  type VersionChain,
  type VersionChainEntry,
  type VersionChange,
  type VersionChangesPage,
  type VersionChangesRequest,
  VersionConflict,
  VersionNotFound,
  type VersionSnapshot,
} from "./VersionChain.ts";

// ── Commands ──────────────────────────────────────────────────────────

/** A `ColumnValue`. `Number` is its own member because a `float8` column holds `NaN`, which JSON doesn't. */
const Column = Schema.Union([Schema.Date, Schema.BigInt, Schema.Number, Schema.Json]);
const Columns = Schema.Record(Schema.String, Column);
const Locales = Schema.Record(Schema.String, Columns);

const editFields = {
  /** The leaf the command is for: an aggregate may hold several. */
  leaf: Schema.String,
  /** The columns to set; one it leaves out is carried forward. */
  patch: Columns,
  /** The locales to patch; `null` drops one. */
  locales: Schema.Record(Schema.String, Schema.NullOr(Columns)),
  /** Whether the patch is the whole content, rather than laid over the current one. */
  replace: Schema.Boolean,
  /** On a restored version, the revisions its locales had ({@link Content.revisions}). */
  revisions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
};

/**
 * Create a node of a leaf.
 *
 * @since 0.5.0
 */
export class Create extends Schema.TaggedClass<Create, { readonly brand: unique symbol }>()(
  "Create",
  {
    /** The leaf the command is for: an aggregate may hold several. */
    leaf: Schema.String,
    state: Columns,
    locales: Locales,
    /** The permanent columns, which no later command changes. */
    stable: Columns,
  },
) {}

/**
 * Edit a live node. An archived one rejects it.
 *
 * @since 0.5.0
 */
export class Edit extends Schema.TaggedClass<Edit, { readonly brand: unique symbol }>()(
  "Edit",
  editFields,
) {}

/**
 * Restore an archived node and edit it, in one version.
 *
 * @since 0.5.0
 */
export class RestoreEdit extends Archive.Restore.extend<
  RestoreEdit,
  typeof Archive.Restore,
  { readonly restoreEdit: unique symbol }
>("RestoreEdit")(editFields) {}

/**
 * The commands every leaf accepts.
 *
 * @since 0.5.0
 */
export type Command = Create | Edit | RestoreEdit | Archive.Archive;

/**
 * Content the leaf's type does not accept: a column it doesn't declare, a
 * value its field's schema rejects, or a change to a permanent column.
 *
 * @since 0.5.0
 */
export class InvalidContent extends Schema.TaggedError<
  InvalidContent,
  { readonly brand: unique symbol }
>()("InvalidContent", { type: Schema.String, message: Schema.String }) {}

/**
 * What a leaf's own commands may be rejected with.
 *
 * @since 0.5.0
 */
export type Rejection = InvalidContent | Errors.InstanceArchived | Errors.CommandNotApplicable;

// ── The leaf ──────────────────────────────────────────────────────────

/**
 * A node's content at one version, as the chain reads and writes it.
 *
 * @since 0.5.0
 */
export interface Content {
  readonly state: ChainState;
  readonly locales: LocaleStates;
  /** The permanent columns. */
  readonly stable: ChainState;
  /**
   * How often each locale's text has changed, on a leaf that counts it. A
   * write counts for itself, and reads this only as the revisions a restored
   * version's lineage was recorded in.
   */
  readonly revisions?: Readonly<Record<string, number>>;
}

/**
 * How a leaf's content is held in its aggregate's state.
 *
 * @since 0.5.0
 */
export interface Model<State> {
  /** The leaf's wire type, which its chain's errors name. */
  readonly type: string;
  /** The content of an instance of this leaf; `none` for another leaf's. */
  readonly contentOf: (state: State) => Option.Option<Content>;
  readonly isArchived: (state: State) => boolean;
  /** The state holding `content`, over the current one's managed and permanent fields when there is one. */
  readonly build: (
    content: Content,
    current: Option.Option<State>,
  ) => Effect.Effect<State, InvalidContent>;
}

/**
 * A leaf: its content model and the aggregate that accepts its commands.
 * Provide `aggregate.Repository` and `aggregate.History` from any effect-domain
 * backend.
 *
 * @since 0.5.0
 */
export interface Leaf<
  in out Name extends string,
  in out State,
  in out Event extends Aggregate.Tagged,
  out C extends Aggregate.Tagged,
  out E,
> extends Model<State> {
  readonly aggregate: Aggregate.Aggregate<Name, string, State, Event, C | Command, E | Rejection>;
}

/** The command schema of one leaf: `command` for `type` alone. */
const forLeaf = <C extends Aggregate.Tagged & { readonly leaf: string }>(
  command: Schema.Codec<C, unknown>,
  type: string,
): Schema.Codec<C, unknown> =>
  command.pipe(
    Schema.check(
      Schema.makeFilter((value) => value.leaf === type, {
        identifier: `LeafCommand<${type}>`,
        title: `A command for ${type}`,
        description: `A command whose leaf is ${type}`,
      }),
    ),
  );

type Written = Pick<Content, "state" | "locales">;

/** The state a write stores, given the content it replaces (none for a create) and the one it asks for. */
type Settle = (
  before: Option.Option<Written>,
  after: Written,
) => Effect.Effect<ChainState, InvalidContent>;

const asAsked: Settle = (_, after) => Effect.succeed(after.state);

/** Whether `columns` differ between two contents, in the shared state or in a locale the second has. */
const changesContent = (columns: ReadonlyArray<string>, before: Written, after: Written): boolean =>
  changesAny(columns, before.state, after.state) ||
  Array.some(Record.toEntries(after.locales), ([locale, state]) =>
    changesAny(columns, before.locales[locale] ?? {}, state),
  );

/**
 * A moderated type's review rule, whichever way a write arrives: content is
 * created `pending`, and approved content whose reviewed fields change goes
 * back there.
 */
const reviewing = (type: Type.Any): Settle =>
  Option.match(moderationOf(type), {
    onNone: () => asAsked,
    onSome:
      ({ column, reReviewOn }): Settle =>
      (before, after) => {
        const asked = after.state[column] ?? "pending";
        if (Option.isNone(before)) {
          return asked === "pending"
            ? Effect.succeed(after.state)
            : Effect.fail(
                new InvalidContent({ type: type.name, message: `${type.name} is created pending` }),
              );
        }
        return Effect.succeed(
          before.value.state[column] === "approved" &&
            asked === "approved" &&
            changesContent(reReviewOn, before.value, after)
            ? { ...after.state, [column]: "pending" }
            : after.state,
        );
      },
  });

/** The handlers of a leaf's commands, over its content model. */
const handlersOf = <State>(model: Model<State>, settle: Settle) => {
  const edited = Effect.fnUntraced(function* (
    state: State,
    command: Edit | RestoreEdit,
    { id }: Aggregate.HandlerContext<string>,
    aggregate: string,
  ) {
    const content = model.contentOf(state);
    if (Option.isNone(content)) {
      return yield* new Errors.CommandNotApplicable({
        aggregate,
        id,
        command: command._tag,
        type: model.type,
      });
    }
    if (Predicate.isTagged(command, "Edit") && model.isArchived(state)) {
      return yield* new Errors.InstanceArchived({ aggregate, id, command: command._tag });
    }
    const base = command.replace ? { state: {}, locales: {} } : content.value;
    const locales = applyLocalePatch(base.locales, command.locales);
    const next = yield* model.build(
      {
        state: yield* settle(content, { state: applyPatch(base.state, command.patch), locales }),
        locales,
        stable: content.value.stable,
        ...(command.revisions !== undefined && { revisions: command.revisions }),
      },
      Option.some(state),
    );

    return Decision.accept(next, []);
  });
  return {
    create: ({ state, locales, stable }: Create) =>
      settle(Option.none(), { state, locales }).pipe(
        Effect.flatMap((settled) =>
          model.build({ state: settled, locales, stable }, Option.none()),
        ),
        Effect.map((next) => Decision.accept(next, [])),
      ),
    edited,
  };
};

/**
 * A leaf over a plain aggregate, one declared on a state schema rather than a
 * type. `archived` writes the tombstone into the state, which effect-domain
 * stamps itself on a typed instance.
 *
 * @internal
 */
export const makePlain = <
  Name extends string,
  State,
  Event extends Aggregate.Tagged,
  C extends Aggregate.Tagged,
  E,
>(
  base: Aggregate.Aggregate<Name, string, State, Event, C, E>,
  model: Model<State> & { readonly archived: (state: State) => State },
): Leaf<Name, State, Event, C, E> => {
  const { create, edited } = handlersOf(model, asAsked);
  return {
    ...model,
    aggregate: base
      .creates(forLeaf(Create, model.type), create)
      .handles(forLeaf(Edit, model.type), (state, command, context) =>
        edited(state, command, context, base.name),
      )
      .handles(forLeaf(RestoreEdit, model.type), (state, command, context) =>
        edited(state, command, context, base.name),
      )
      .handles(Archive.Archive, (state) =>
        Effect.succeed(Decision.accept(model.archived(state), [])),
      ),
  };
};

const localisationOf = (instance: Type.Instance<Type.Any>) =>
  Option.fromNullishOr(instance.localisation);

/** The instance of `type` holding `fields` and its locales, keeping what else `current` holds. */
function instanceOf<Members extends Type.Any>(
  type: Members,
  fields: FieldRole.Values,
  localisation: Option.Option<Locale.Localisation>,
  current: Option.Option<Type.Instance<Members>>,
): Type.Instance<Members>;
function instanceOf(
  type: Type.Any,
  fields: FieldRole.Values,
  localisation: Option.Option<Locale.Localisation>,
  current: Option.Option<Type.Instance<Type.Any>>,
): Type.Instance<Type.Any> {
  const { localisation: _, ...held } = Option.getOrElse(current, (): Type.Instance<Type.Any> => ({
    type: type.name,
    fields,
    statements: OpenStatement.empty,
  }));
  return Option.match(localisation, {
    onNone: () => ({ ...held, fields }),
    onSome: (carried) => ({ ...held, fields, localisation: carried }),
  });
}

/** The fields of `type` a caller may give a value: all but the kernel-managed ones. */
function declaredFields(type: Type.Any): Schema.Codec<FieldRole.Values, unknown>;
function declaredFields(type: Type.Any): Schema.Top {
  const managed = FieldRole.fieldsWith(type, "managed");
  return Schema.Struct(Record.filter(type.fields, (_, field) => !Array.contains(managed, field)));
}

/**
 * The content model of a typed leaf: the type's declared fields, encoded. Its
 * translatable fields are part of the state until the node has a locale, and
 * of that locale's from then on.
 */
const typedModel = <Members extends Type.Any>(type: Members): Model<Type.Instance<Members>> => {
  const managed = FieldRole.fieldsWith(type, "managed");
  const permanent = FieldRole.fieldsWith(type, "writeOnce");
  const declared = declaredFields(type);
  const encode = Schema.encodeSync(declared);
  const decode = Schema.decodeUnknownEffect(declared, { onExcessProperty: "error" });
  const isColumns = Schema.is(Columns);
  const invalid = (message: string) => new InvalidContent({ type: type.name, message });
  const translations = localesOfType(type, { isColumns, invalid });

  /** Every declared field of `instance`, encoded; none for a value no column holds. */
  const columnsOf = (instance: Type.Instance<Type.Any>) =>
    Option.liftPredicate(
      encode(Record.filter(instance.fields, (_, field) => !Array.contains(managed, field))),
      isColumns,
    );

  /** A write's columns and localisation, whichever of them hold the translatable fields. */
  const placed = Effect.fnUntraced(function* (
    { state, locales, revisions }: Content,
    current: Option.Option<Type.Instance<Members>>,
  ) {
    if (Record.isEmptyRecord(locales)) {
      return { columns: state, localisation: Option.none<Locale.Localisation>() };
    }
    if (!translations.isLocalised) return yield* invalid(`${type.name} has no translatable field`);
    const written = yield* translations.write({
      locales,
      adopted: Record.filter(state, (_, field) => translations.isTranslatable(field)),
      restored: Option.fromUndefinedOr(revisions),
      current: Option.flatMap(current, (instance) =>
        Option.all({ localisation: localisationOf(instance), columns: columnsOf(instance) }),
      ),
    });

    return {
      columns: { ...state, ...written.columns },
      localisation: Option.some(written.localisation),
    };
  });

  return {
    type: type.name,
    contentOf: (instance) => {
      const held: Type.Instance<Type.Any> = instance;
      if (held.type !== type.name) return Option.none();
      return Option.map(columnsOf(held), (all): Content => {
        const stable = Record.filter(all, (_, field) => Array.contains(permanent, field));
        const state = Record.filter(all, (_, field) => !Array.contains(permanent, field));
        return Option.match(localisationOf(held), {
          onNone: () => ({ state, locales: {}, stable }),
          onSome: (localisation) => ({
            state: Record.filter(state, (_, field) => !translations.isTranslatable(field)),
            stable,
            ...translations.read(localisation, all),
          }),
        });
      });
    },
    isArchived: (instance) => Stamp.isArchived(type, instance.fields),
    build: Effect.fnUntraced(function* (content, current) {
      const { columns, localisation } = yield* placed(content, current);
      const misplaced = Array.findFirst(permanent, (field) => Record.has(columns, field));
      if (Option.isSome(misplaced)) {
        return yield* invalid(`${type.name}.${misplaced.value} is permanent`);
      }
      const fields = yield* Effect.mapError(decode({ ...columns, ...content.stable }), (error) =>
        invalid(error.message),
      );

      const kept = Option.match(current, {
        onNone: (): FieldRole.Values => ({}),
        onSome: (instance): FieldRole.Values =>
          Record.filter(instance.fields, (_, field) => Array.contains(managed, field)),
      });
      return instanceOf(type, { ...fields, ...kept }, localisation, current);
    }),
  };
};

/**
 * The leaf `type` of the aggregate `base`: `base` with the leaf's commands
 * declared on `type`. Several leaves may share one aggregate, each made from
 * the same `base`. A chain's state is the type's fields as they encode, less
 * the kernel-managed ones; its permanent columns are the write-once fields.
 *
 * Its locales are effect-domain's: a field marked `FieldRole.translatable`
 * belongs to each locale of a node that has one, and the first original
 * locale is the base, whose text the instance's own fields hold. The other
 * locales are facets, which may lack a field, and a derived one keeps its
 * lineage (`./Translation`'s `lineageColumns`).
 *
 * `type` needs `Archive.fields`, since a chain's tombstone is an archived
 * instance. Leave `Archive.Restore` to the leaf: a handler `base` declares for
 * it on `type` itself would take {@link RestoreEdit} first.
 *
 * On a type that includes `./Traits`' `moderated`, a create stores `pending`
 * content only, and an edit or restore that changes a field needing review
 * sends approved content back to `pending`.
 *
 * @since 0.5.0
 */
export const make = <
  Root extends Type.Any,
  Members extends Type.Any,
  Event extends Aggregate.Tagged,
  C extends Aggregate.Tagged,
  E,
>(
  base: Aggregate.Rooted<Root, Members, string, Event, C, E>,
  type: Members & { readonly fields: typeof Archive.fields },
): Leaf<Root["name"], Type.Instance<Members>, Event, C, E> => {
  const model = typedModel<Members>(type);
  const { create, edited } = handlersOf(model, reviewing(type));
  const aggregate = base
    .creates(forLeaf(Create, type.name), create)
    .on(type)
    .handles(forLeaf(Edit, type.name), (state, command, context) =>
      edited(state, command, context, base.name),
    )
    .on(type)
    .handles(forLeaf(RestoreEdit, type.name), (state, command, context) =>
      edited(state, command, context, base.name),
    )
    .on(type)
    .handles(Archive.Archive, (state) => Effect.succeed(Decision.accept(state, [])));
  return { ...model, aggregate };
};

// ── The chain ─────────────────────────────────────────────────────────

/**
 * One version as a {@link Log} lists it: everything a {@link VersionChange}
 * says of it but its content, which the chain reads from the aggregate's own
 * history.
 *
 * @since 0.5.0
 */
export type LogRow = Omit<VersionChange, "state" | "locales">;

/**
 * One page of a {@link Log}. `more` reports rows past it under the same filters.
 *
 * @since 0.5.0
 */
export interface LogPage {
  readonly rows: ReadonlyArray<LogRow>;
  readonly more: boolean;
}

/**
 * What a chain needs beyond an aggregate's repository and history: the
 * cross-node log read, and the erasure's hard delete. effect-domain has
 * neither, since it reads one instance's history at a time and never deletes.
 *
 * @since 0.5.0
 */
export interface Log<E, R> {
  /** The rows of {@link VersionChain.versions}, without their content. */
  readonly versions: (request: VersionChangesRequest) => Effect.Effect<LogPage, E, R>;
  /** {@link VersionChain.purge} */
  readonly purge: (id: string) => Effect.Effect<void, E, R>;
}

const Handled = Schema.Union([
  Errors.AggregateNotFound,
  Errors.AggregateAlreadyExists,
  Errors.CommandNotApplicable,
  Errors.CrossTenantAccess,
  Errors.InstanceArchived,
  Errors.StaleVersion,
  Errors.VersionConflict,
  Errors.StoredStateInvalid,
]);
type Handled = typeof Handled.Type;
const isHandled = Schema.is(Handled);

/** Answer the kernel's failures a chain has its own word for, and pass on the rest. */
const answering =
  <E2>(answer: (error: Handled) => Effect.Effect<never, E2>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Exclude<E, Handled> | E2, R> => {
    const passesOn = (error: E): error is Exclude<E, Handled> => !isHandled(error);
    return Effect.matchEffect(effect, {
      onSuccess: Effect.succeed,
      onFailure: (error): Effect.Effect<never, Exclude<E, Handled> | E2> => {
        if (passesOn(error)) return Effect.fail(error);
        return isHandled(error) ? answer(error) : Effect.die(error);
      },
    });
  };

/**
 * What a chain fails with beyond the port's own errors: content the type
 * rejects, a transient backend failure, and the aggregate's other rejections
 * (one declared for a database constraint, say).
 *
 * @since 0.5.0
 */
export type ChainFailure<E> = Exclude<E, Handled> | InvalidContent | Errors.TransientFailure;

/**
 * What a chain requires: the aggregate's ports, and a transaction to commit
 * them in, which joins the caller's when one is open.
 *
 * @since 0.5.0
 */
export type ChainServices<Name extends string> =
  | Transaction.Transaction
  | Outbox.Outbox
  | Repository.For<Name>
  | History.For<Name>;

const actions: Record<History.Action, VersionAction> = {
  create: "create",
  update: "update",
  archive: "delete",
  restore: "update",
};

/**
 * What a version's row records of effect-domain's `change`: archiving is a
 * `delete`, and a restore an `update`.
 *
 * @since 0.5.0
 */
export const changeOf = (change: History.Change): Omit<VersionChainEntry, "version"> => ({
  action: actions[change.action],
  timestamp: DateTime.toDate(change.at),
  changeNote: change.details.note,
  minor: change.details.minor,
});

const entryOf = ({ version, change }: History.Entry): VersionChainEntry => ({
  version,
  ...changeOf(change),
});

/** `effect` with no actor, so a write that names none doesn't record an ambient one. */
function anonymously<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
function anonymously(
  effect: Effect.Effect<unknown, Errors.TransientFailure, Transaction.Transaction>,
): Effect.Effect<unknown, Errors.TransientFailure, Transaction.Transaction> {
  return Effect.updateContext(effect, Context.omit(Audit.CurrentActor));
}

/** `effect` under the write's actor (and no other), with its change metadata. */
const recording =
  (
    actorId: Option.Option<string>,
    { changeNote, minor }: Precondition,
    proposedBy: Option.Option<string> = Option.none(),
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    History.withDetails(
      Option.match(actorId, {
        onNone: () => anonymously(effect),
        onSome: (actor) => Audit.withActor(effect, actor),
      }),
      {
        ...(changeNote !== undefined && { note: changeNote }),
        ...(minor !== undefined && { minor }),
        ...(Option.isSome(proposedBy) && { proposedBy: proposedBy.value }),
      },
    );

// oxlint-disable-next-line effect/prefer-option-over-null -- the tri-state patch convention: `undefined` says "not supplied", and dropping those keys is this function's whole job
const supplied = <A>(patch: { readonly [key: string]: A | undefined }) =>
  Record.filter(patch, (value): value is A => value !== undefined);

const localesPatch = (locales: LocalePatch) =>
  Record.map(supplied(locales), (patch) => (patch === null ? patch : supplied(patch)));

/**
 * The {@link VersionChain} of `leaf`: each operation is one transaction over
 * its aggregate, and each write one accepted command.
 *
 * A tombstone is an archived instance. A node of another leaf, or another
 * tenant's, reads as missing.
 *
 * @since 0.5.0
 */
export const chain = <
  Name extends string,
  State,
  Event extends Aggregate.Tagged,
  C extends Aggregate.Tagged,
  E,
  LogE,
  LogR,
>(
  leaf: Leaf<Name, State, Event, C, E>,
  options: {
    readonly log: Log<LogE, LogR>;
    /** How an id the caller doesn't supply is made. Default: a random UUID. */
    readonly mint?: Effect.Effect<string>;
  },
): VersionChain<ChainFailure<E> | LogE, ChainServices<Name> | LogR> => {
  const { aggregate, type } = leaf;
  const mint = options.mint ?? mintNodeId;
  const isId = Schema.is(aggregate.id);

  const entries = (id: string, window: History.Window) =>
    aggregate.History.use((history) => history.entries(id, window));
  const latest = (id: string) =>
    Effect.map(entries(id, { limit: 1 }), (found) => Option.map(Array.head(found), entryOf));

  const snapshotOf = (past: History.Entry & { readonly state: State }) =>
    Option.map(leaf.contentOf(past.state), ({ state, locales, revisions }): VersionSnapshot => ({
      ...entryOf(past),
      state,
      ...(!Record.isEmptyRecord(locales) && { locales }),
      ...(revisions !== undefined && { revisions }),
    }));

  /** The head's state, whether or not this leaf's; `none` for an id no node has. */
  const load = Effect.fnUntraced(function* (id: string) {
    if (!isId(id)) return Option.none<Repository.Loaded<State>>();
    const repository = yield* aggregate.Repository;
    return yield* repository
      .load(id)
      .pipe(
        Effect.catchTag("CrossTenantAccess", () =>
          Effect.succeed(Option.none<Repository.Loaded<State>>()),
        ),
      );
  });

  const head = (id: string) =>
    load(id).pipe(
      Effect.map(Option.exists(({ state }) => Option.isSome(leaf.contentOf(state)))),
      // A head that no longer decodes still has its entry.
      Effect.catchTag("StoredStateInvalid", () => Effect.succeed(true)),
      Effect.flatMap((held) =>
        held ? latest(id) : Effect.succeed(Option.none<VersionChainEntry>()),
      ),
      Effect.catchTags({
        CrossTenantAccess: () => Effect.succeed(Option.none<VersionChainEntry>()),
        StoredStateInvalid: Effect.die,
      }),
    );

  /** The head a write extends. One without a state is a broken chain: a defect. */
  const current = (id: string) =>
    load(id).pipe(
      Effect.map(Option.filter(({ state }) => Option.isSome(leaf.contentOf(state)))),
      Effect.catchTag("StoredStateInvalid", () =>
        Effect.flatMap(head(id), (entry) =>
          Effect.die(
            new BrokenChain({
              type,
              id,
              version: Option.match(entry, { onNone: () => 0n, onSome: ({ version }) => version }),
            }),
          ),
        ),
      ),
      Effect.flatMap((found) => Effect.fromOption(found, () => new NodeNotFound({ type, id }))),
    );

  /** Run `command` on the node whose head is `version`, as one appended version. */
  const append = (
    id: string,
    version: bigint,
    command: Edit | RestoreEdit | Archive.Archive,
    { expectedVersion }: Precondition,
  ) => {
    if (expectedVersion !== undefined && expectedVersion !== version) {
      return Effect.fail(
        new StaleVersion({ type, id, expected: expectedVersion, current: version }),
      );
    }
    return (
      expectedVersion === undefined
        ? Aggregate.execute(aggregate, id, command)
        : Aggregate.execute(aggregate, id, command, { expected: expectedVersion })
    ).pipe(
      Effect.map((executed) => ({ id, version: executed.version })),
      answering((error) =>
        Match.value(error).pipe(
          Match.withReturnType<
            Effect.Effect<never, StaleVersion | VersionConflict | NodeNotFound>
          >(),
          Match.tag("StaleVersion", ({ expected, actual }) =>
            Effect.fail(new StaleVersion({ type, id, expected, current: actual })),
          ),
          Match.tag("StoredStateInvalid", () => Effect.die(new BrokenChain({ type, id, version }))),
          Match.tag("VersionConflict", () =>
            Effect.fail(new VersionConflict({ id, version: version + 1n })),
          ),
          // Archived, restored away or moved to another leaf since the head was read.
          Match.orElse(() => Effect.fail(new NodeNotFound({ type, id }))),
        ),
      ),
    );
  };

  const edit = Effect.fnUntraced(function* (input: UpdateInput, restoring: boolean) {
    const { state, version } = yield* current(input.id);
    const archived = leaf.isArchived(state);
    if (archived && !restoring) return yield* new NodeNotFound({ type, id: input.id });
    const fields = {
      leaf: type,
      patch: supplied(input.patch),
      locales: localesPatch(input.locales ?? {}),
      replace: false,
    };
    return yield* append(
      input.id,
      version,
      archived ? new RestoreEdit(fields) : new Edit(fields),
      input,
    );
  });

  const at = Effect.fnUntraced(function* (id: string, version: bigint) {
    const missing = Effect.fail(new VersionNotFound({ type, id, version }));
    if (!isId(id)) return yield* missing;
    const history = yield* aggregate.History;
    const past = yield* history
      .at(id, version)
      .pipe(
        Effect.catchTags({ CrossTenantAccess: () => missing, StoredStateInvalid: () => missing }),
      );
    return yield* Effect.fromOption(
      Option.flatMap(past, snapshotOf),
      () => new VersionNotFound({ type, id, version }),
    );
  });

  /** A listed version with its content; `none` for one this leaf, or this tenant, may not read. */
  const changeAt = (row: LogRow) =>
    Effect.gen(function* () {
      const history = yield* aggregate.History;
      const past = yield* history.at(row.id, row.version).pipe(
        Effect.map(Option.flatMap(({ state }) => leaf.contentOf(state))),
        Effect.catchTags({
          CrossTenantAccess: () => Effect.succeed(Option.none<Content>()),
          StoredStateInvalid: () =>
            Effect.die(new BrokenChain({ type, id: row.id, version: row.version })),
        }),
      );

      return Option.map(past, ({ state, locales }): VersionChange => ({
        ...row,
        state,
        ...(!Record.isEmptyRecord(locales) && { locales }),
      }));
    });

  /** A page is empty only at the end of the log, so a caller can always resume after its last row. */
  const versions = (
    request: VersionChangesRequest,
  ): Effect.Effect<
    VersionChangesPage,
    LogE | Errors.TransientFailure,
    ChainServices<Name> | LogR
  > =>
    Effect.gen(function* () {
      const { rows, more } = yield* options.log.versions(request);
      const read = Array.getSomes(yield* Effect.forEach(rows, changeAt, { concurrency: 1 }));
      const last = Array.last(rows);
      if (Array.isReadonlyArrayEmpty(read) && more && Option.isSome(last)) {
        return yield* versions({ ...request, after: last.value });
      }

      return { rows: read, more };
    }).pipe(Transaction.atomically);

  return {
    create: Effect.fnUntraced(function* (input) {
      const id = Option.isSome(input.id) ? input.id.value : yield* mint;
      if (!isId(id)) {
        return yield* new InvalidContent({
          type,
          message: `${String(id)} is not an id of ${type}`,
        });
      }
      return yield* Aggregate.execute(
        aggregate,
        id,
        new Create({
          leaf: type,
          state: supplied(input.state),
          locales: input.locales ?? {},
          stable: input.stable ?? {},
        }),
      ).pipe(
        Effect.map(({ version }) => ({ id, version })),
        answering(() => Effect.fail(new NodeAlreadyExists({ type, id }))),
        Transaction.atomically,
        recording(input.actorId, input),
      );
    }),
    update: (input) =>
      Transaction.atomically(edit(input, false)).pipe(
        recording(input.actorId, input, input.proposedBy),
      ),
    restore: (input) =>
      Transaction.atomically(edit(input, true)).pipe(
        recording(input.actorId, input, input.proposedBy),
      ),
    delete: (id, actorId, precondition = {}) =>
      Effect.gen(function* () {
        const { state, version } = yield* current(id);
        if (leaf.isArchived(state)) return { id, version, alreadyDeleted: true };
        const written = yield* append(id, version, new Archive.Archive(), precondition);

        return { ...written, alreadyDeleted: false };
      }).pipe(Transaction.atomically, recording(actorId, precondition)),
    restoreVersion: (id, version, actorId, precondition = {}) => {
      const missing = () => new VersionNotFound({ type, id, version });
      return Effect.gen(function* () {
        // The whole historical state first: an unreadable version fails before any write.
        const restored = yield* at(id, version);
        const live = yield* current(id);
        const fields = {
          leaf: type,
          patch: restored.state,
          locales: localesOf(restored),
          replace: true,
          ...(restored.revisions !== undefined && { revisions: restored.revisions }),
        };
        return yield* append(
          id,
          live.version,
          leaf.isArchived(live.state) ? new RestoreEdit(fields) : new Edit(fields),
          precondition,
        );
      }).pipe(
        Effect.catchTag("NodeNotFound", () => Effect.fail(missing())),
        // A past version the type no longer accepts can't be restored.
        Effect.catchIf(Schema.is(InvalidContent), () => Effect.fail(missing())),
        Transaction.atomically,
        recording(actorId, precondition),
      );
    },
    getVersion: (id, version) => Transaction.atomically(at(id, version)),
    history: (id, limit = MAX_HISTORY_LIMIT) =>
      Effect.gen(function* () {
        if (Option.isNone(yield* head(id))) return yield* new NodeNotFound({ type, id });
        // Versions count up from zero, so the oldest `bounded` are those below it.
        const bounded = Math.max(1, Math.min(Math.trunc(limit), MAX_HISTORY_LIMIT));
        const found = yield* entries(id, { before: BigInt(bounded), limit: bounded }).pipe(
          Effect.catchTags({ CrossTenantAccess: Effect.die, StoredStateInvalid: Effect.die }),
        );

        return Array.map(Array.reverse(found), entryOf);
      }).pipe(Transaction.atomically),
    head: (id) => Transaction.atomically(head(id)),
    versions,
    purge: options.log.purge,
  };
};
