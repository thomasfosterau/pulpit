/**
 * The fixture tree every suite shares: one branch with a plain leaf
 * (`notes`: the columns the kernel's `versionChainConformance` writes, and a
 * keyed `locale` level), a sibling leaf (`links`, with a stable `listId`) whose
 * nodes a `notes` port must never touch, and an owned leaf (`posts`: the owned access axes and
 * one column of every orderable type, for the leaf store's filter and
 * order). Its tables live in the `pulpit_test` schema, the identity table
 * carries a `slug` extra, the root version table records `proposedBy` and
 * change metadata, and the `entry` branch view projects a `search` vector. `fixtureDatabase`
 * declares all of it, with every store's table, for the migrator.
 */

import { Client, Database, Expr, Table } from "@thomasfosterau/effect-orm";
import { Column, Extensions, PgSchema, Trigger } from "@thomasfosterau/effect-orm-pg";
import { VersionTree } from "@thomasfosterau/effect-orm-domain";
import { makeCollectionTable } from "@thomasfosterau/pulpit-pg/Collections";
import { makeDocumentTable } from "@thomasfosterau/pulpit-pg/Documents";
import { makeEdgeTable } from "@thomasfosterau/pulpit-pg/Edges";
import { makeEmbeddingTables } from "@thomasfosterau/pulpit-pg/Embeddings";
import { makeExternalIdTable } from "@thomasfosterau/pulpit-pg/ExternalIds";
import { makeNodeOwnerTable } from "@thomasfosterau/pulpit-pg/LeafStore";
import { makeAreaRoleTable } from "@thomasfosterau/pulpit-pg/AreaRoles";
import { makeMembershipTable } from "@thomasfosterau/pulpit-pg/Memberships";
import {
  makeInboxTable,
  makeOutboxTable,
  makePreferenceTable,
} from "@thomasfosterau/pulpit-pg/Notifications";
import { makePathTable } from "@thomasfosterau/pulpit-pg/Paths";
import { makeProposalTable } from "@thomasfosterau/pulpit-pg/Proposals";
import { makeReactionTable } from "@thomasfosterau/pulpit-pg/Reactions";
import { makeTagTables } from "@thomasfosterau/pulpit-pg/Tags";
import { makeReportTable } from "@thomasfosterau/pulpit-pg/Reports";
import { makeShareLinkTable } from "@thomasfosterau/pulpit-pg/ShareLinks";
import { makeRelationshipTable } from "@thomasfosterau/pulpit-pg/Social";
import { makeWorkingCopyTable } from "@thomasfosterau/pulpit-pg/WorkingCopy";
import { tableRelation, type FilterRelations } from "@thomasfosterau/pulpit-pg/Filter";
import * as Schema from "effect/Schema";
import * as Photos from "./photos.ts";
import * as Typed from "./typed.ts";

/** A `timestamp with time zone` decoded as a `Date`, as the kernel reads one. */
const timestamptz = () => Column.custom("timestamp with time zone", Schema.Date);

export const tree = VersionTree.define({
  entry: { columns: { title: Column.text().nullable() } },
  notes: {
    parent: "entry",
    leaf: { body: Column.text().nullable(), summary: Column.text().nullable() },
    keyed: { name: "locale", columns: { heading: Column.text().nullable() } },
  },
  links: { parent: "entry", leaf: { href: Column.text().nullable() } },
  posts: {
    parent: "entry",
    leaf: {
      visibility: Column.text().nullable(),
      draft: Column.boolean().nullable(),
      groupId: Column.text().nullable().named("group_id"),
      rank: Column.integer().nullable(),
      score: Column.doublePrecision().nullable(),
      publishedAt: timestamptz().nullable().named("published_at"),
    },
  },
});

export const schema = PgSchema.make("pulpit_test");

export const tables = VersionTree.tables(tree, {
  schema,
  root: {
    identityColumns: { slug: Column.text().nullable() },
    versionColumns: {
      proposedBy: Column.text().nullable().named("proposed_by"),
      changeNote: Column.text().nullable().named("change_note"),
      minor: Column.boolean().nullable(),
    },
    pointers: ["live"],
  },
  levels: { links: { stableColumns: { listId: Column.text().nullable().named("list_id") } } },
});

export const views = VersionTree.views(tree, tables, {
  schema,
  pointers: { live: ["posts", "notes"] },
  // The search union view over every entry: its `search` vector, per leaf.
  branches: {
    entry: {
      project: (_leaf, columns) => ({
        search: Expr.sql`to_tsvector('simple', coalesce(${columns["title"]}, ''))`.as(
          Schema.String,
        ),
      }),
    },
  },
});

/** A routable namespace's path table. */
const pathsFamily = makePathTable({ schema, name: "post_paths", identity: tables.root.identity });
export const paths = pathsFamily.table;
/** A document family's table, keyed by the generated hash. */
const documentsFamily = makeDocumentTable({ schema, name: "block_documents" });
export const documents = documentsFamily.table;

/** The proposal table, over the root tables. */
const proposalsFamily = makeProposalTable({ schema, root: tables.root });
export const proposals = proposalsFamily.table;

/**
 * An edge family between posts: a role (nullable, part of the unique key,
 * `NULLS NOT DISTINCT`) and a validity interval.
 */
const relationsFamily = makeEdgeTable({
  schema,
  name: "relation",
  identity: tables.root.identity,
  ends: { subjectId: "subject_id", objectId: "object_id" },
  columns: {
    role: Column.text().nullable(),
    validFrom: timestamptz().nullable().named("valid_from"),
    validTo: timestamptz().nullable().named("valid_to"),
  },
  uniqueKey: ["subjectId", "objectId", "role"],
});
export const relations = relationsFamily.table;
/** The external-identifier table, over the identity table. */
const externalIdsFamily = makeExternalIdTable({ schema, identity: tables.root.identity });
export const externalIds = externalIdsFamily.table;

/** An account table, for the reaction and relationship tables' cascading account keys. */
export const accounts = schema.table("account", { id: Column.text().primaryKey() });

/** The relationship table (follows, mutes, blocks), its accounts cascading. */
const relationshipsFamily = makeRelationshipTable({ schema, accounts: accounts.id });
export const relationships = relationshipsFamily.table;

/** An ordered family: an entry's members, over the identity table. */
const collectionFamily = makeCollectionTable({
  schema,
  name: "entry_member",
  identity: tables.root.identity,
});
export const collection = collectionFamily.table;

/** The application's groups: an id and an owner. */
export const groups = schema.table("group", {
  id: Column.text().primaryKey(),
  ownerId: Column.text().named("owner_id"),
});

/** The group membership table, its groups and accounts cascading. */
const membershipsFamily = makeMembershipTable({
  schema,
  groups: groups.id,
  accounts: accounts.id,
});
export const memberships = membershipsFamily.table;

/** The area role table, its accounts cascading. */
const areaRolesFamily = makeAreaRoleTable({ schema, accounts: accounts.id });
export const areaRoles = areaRolesFamily.table;

/** The reaction table, its accounts cascading. */
const reactionsFamily = makeReactionTable({
  schema,
  identity: tables.root.identity,
  accounts: accounts.id,
});
export const reactions = reactionsFamily.table;

/** The tag tables, over the identity table. */
const tagsFamily = makeTagTables({ schema, identity: tables.root.identity });
export const tagTables = tagsFamily.tables;

/** The member report table, over the identity table. */
const reportsFamily = makeReportTable({ schema, identity: tables.root.identity });
export const reports = reportsFamily.table;

/** The share link table, its sharers cascading. */
const shareLinksFamily = makeShareLinkTable({
  schema,
  identity: tables.root.identity,
  accounts: accounts.id,
});
export const shareLinks = shareLinksFamily.table;

export const budgetWrites = schema.table("budget_write", {
  id: Column.uuid().primaryKey(),
  type: Column.text(),
  action: Column.text(),
  accountId: Column.text().named("account_id"),
  createdAt: timestamptz().named("created_at"),
});

/** The working copy table, its nodes and accounts cascading. */
const workingCopiesFamily = makeWorkingCopyTable({
  schema,
  identity: tables.root.identity,
  accounts: accounts.id,
});
export const workingCopies = workingCopiesFamily.table;

/** The notification outbox, inbox and preference tables, their accounts cascading. */
const outboxFamily = makeOutboxTable({ schema, accounts: accounts.id });
export const outbox = outboxFamily.table;
const inboxFamily = makeInboxTable({ schema, outbox: outboxFamily.table });
export const inbox = inboxFamily.table;
const preferencesFamily = makePreferenceTable({ schema, accounts: accounts.id });
export const preferences = preferencesFamily.table;

/** The block documents' embedding queue and vectors: `double precision[]`, so no extension is needed. */
export const embeddings = makeEmbeddingTables({
  schema,
  name: "block_embedding",
  documents,
  vector: { kind: "float8" },
});

/** The owner table the leaf stores read and stamp. */
const ownersFamily = makeNodeOwnerTable({ schema, identity: tables.root.identity });
export const owners = ownersFamily.table;

const plainSchema = PgSchema.make("pulpit_plain");
/** The same tree without the `proposedBy` extra. */
export const plainTables = VersionTree.tables(tree, { schema: plainSchema });
const plainOwnersFamily = makeNodeOwnerTable({
  schema: plainSchema,
  identity: plainTables.root.identity,
  name: "plain_node_owner",
});
/** The plain tree's views. */
export const plainViews = VersionTree.views(tree, plainTables, { schema: plainSchema });
/** The plain tree's owner table. */
export const plainOwners = plainOwnersFamily.table;

/** The follower and membership tables the leaf-store suite's seams read as subqueries. */
export const follows = schema.table("follows", {
  followerId: Column.text().named("follower_id"),
  ownerId: Column.text().named("owner_id"),
});
export const groupMembers = schema.table("memberships", {
  accountId: Column.text().named("account_id"),
  groupId: Column.text().named("group_id"),
});

/**
 * The conformance harness's race switch: a `race` table whose row for a
 * node makes that node's next identity or root version insert raise the
 * unique violation a concurrent writer would, with the real constraint
 * name, so the chain reports it exactly as it reports a lost race.
 */
export const race = schema.table("race", { id: Column.uuid().primaryKey() });
const raceSwitch = schema.triggerFunction(
  "race",
  `BEGIN
  IF EXISTS (SELECT 1 FROM pulpit_test.race WHERE id = NEW.id) THEN
    RAISE unique_violation USING CONSTRAINT = TG_TABLE_NAME || '_pkey', MESSAGE = 'simulated concurrent writer';
  END IF;
  RETURN NEW;
END`,
  { dependsOn: [race] },
);
const raceOn = (table: Table.AnyTable, prefix = "") =>
  Trigger.make(`${prefix}${Table.getName(table)}_race`, {
    table,
    timing: "BEFORE",
    events: ["INSERT"],
    function: raceSwitch,
  });

/** Everything the suites read and write, as the migrator creates it. */
export const fixtureDatabase = Database.make(
  "pulpit_test",
  schema,
  // `digest`, which the document tables' generated hash reads.
  Extensions.pgcrypto,
  VersionTree.group(tables, views),
  Typed.group,
  Photos.group,
  VersionTree.group(plainTables, plainViews),
  plainOwnersFamily,
  pathsFamily,
  documentsFamily,
  proposalsFamily,
  relationsFamily,
  externalIdsFamily,
  accounts,
  relationshipsFamily,
  collectionFamily,
  groups,
  membershipsFamily,
  areaRolesFamily,
  reactionsFamily,
  tagsFamily,
  reportsFamily,
  shareLinksFamily,
  budgetWrites,
  workingCopiesFamily,
  outboxFamily,
  inboxFamily,
  preferencesFamily,
  embeddings.group,
  ownersFamily,
  follows,
  groupMembers,
  race,
  raceSwitch,
  raceOn(tables.root.identity),
  raceOn(tables.root.version),
  raceOn(Typed.stored.tables.root.identity, "typed_"),
  raceOn(Typed.stored.tables.root.version, "typed_"),
);

/** The suites' database client. */
export class Db extends Client.Service<Db>()("pulpit-pg/test/Db", [fixtureDatabase]) {}

/** The follower and membership sets the read-scope tests name, over the two tables above. */
export const seamRelations: FilterRelations = {
  follows: tableRelation(follows, "ownerId"),
  groupMembers: tableRelation(groupMembers, "groupId"),
};
