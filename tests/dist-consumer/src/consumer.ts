/**
 * A consumer's view of the package: every subpath imported through its
 * EMITTED declarations (`paths` in tsconfig.json points the package name at
 * `dist/*.d.ts`). Each block exercises the types a real consumer depends on,
 * so a declaration that degrades to `any` fails here rather than in an
 * application. Never executed; type-checked only.
 */

import type * as Array from "effect/Array";
import type * as Query from "@thomasfosterau/effect-ext/Query";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import type * as HashSet from "effect/HashSet";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Guard } from "@thomasfosterau/effect-auth";
import { type Locale, Type } from "@thomasfosterau/effect-domain";
import { Resource } from "@thomasfosterau/effect-jsonapi";
import {
  Blobs,
  Budgets,
  Comments,
  Replies,
  Content,
  Documents,
  Edges,
  Pages,
  Media,
  Paths,
  Purge,
  Erasure,
  Export,
  Moderation,
  Search,
  Reactions,
  Tags,
  ShareLinks,
  Cache,
  Collections,
  Links,
  Social,
  AreaRoles,
  Sites,
  Stores,
  Audience,
  Discovery,
  Relations,
  Translation,
  Notifications,
  ReferenceImport,
  Proposals,
  Registry,
  WorkingCopy,
} from "@thomasfosterau/pulpit";
import {
  ContentResource,
  contentVisibilityResourceFields,
  makeContentResource,
  ownedContentLeafResourceFields,
  ownerRef,
  Visibility,
} from "@thomasfosterau/pulpit/Content";
import { flaggedMembers, registryWireTypes } from "@thomasfosterau/pulpit/Registry";
import {
  defineVersionChain,
  diffLocales,
  diffStates,
  type AttributeChange,
  type LocaleChange,
  type LocaleDiff,
  type LocaleStates,
  type ChainState,
  type ChainWrite,
  type NodeAlreadyExists,
  type NodeNotFound,
  type Precondition,
  type StaleVersion,
  type StateDiff,
  type VersionChainOps,
  type VersionChain,
  type VersionChainEntry,
  type VersionComparison,
  type VersionConflict,
  type VersionNotFound,
  type VersionSnapshot,
} from "@thomasfosterau/pulpit/VersionChain";
import {
  always,
  and,
  anyOf,
  eq,
  evaluate,
  gt,
  gte,
  isIn,
  isNotIn,
  lt,
  lte,
  MAX_SET_VALUES,
  ne,
  never,
  noneOf,
  isNull,
  locale,
  membersWhere,
  memberValues,
  noMembers,
  now,
  LOCALE_COLUMN,
  notPublished,
  or,
  published,
  type Comparable,
  type EvaluationContext,
  type EvaluationRelation,
  type FilterRow,
  type ListFilter,
  type MemberSet,
  type Scalar,
} from "@thomasfosterau/pulpit/Filter";
import {
  ownedAccess,
  referencePrivacyFilter,
  type LeafAccess,
} from "@thomasfosterau/pulpit/Access";
import type { Page } from "@thomasfosterau/pulpit/Filter";
import {
  acceptLanguage,
  localePreferences,
  type LocaleLevel,
} from "@thomasfosterau/pulpit/Localisation";
import {
  defineSearchProjection,
  hydrateSearchHits,
  searchHeadFor,
  searchScopeFilter,
  type SearchField,
  type SearchProjection,
  type SearchWeight,
} from "@thomasfosterau/pulpit/Search";
import {
  defineSubtype,
  readableOwners,
  versionEtag,
  versionMeta,
  type DistinctQuery,
  type InvalidListOrder,
  type LeafRow,
  type LeafStore,
  type ListOrder,
  type ListRequest,
  type OwnerSetTooLarge,
  type OwnersRequest,
  type SubtypeDeclarationError,
  type SubtypeDefinition,
  type VersionedResource,
  type VersionMeta,
} from "@thomasfosterau/pulpit/Subtype";
import {
  subtypeResourceHandlers,
  type LocaleWire,
  type SubtypeResourceHandlersConfig,
} from "@thomasfosterau/pulpit/SubtypeHandlers";
import {
  duePublications,
  isPubliclyServeable,
  serveablePolicy,
  type ServeabilityOptions,
} from "@thomasfosterau/pulpit/Publication";
import {
  checkedDocumentStore,
  documentCheckHook,
  DocumentHash,
  documentRef,
  onDocumentInsert,
  type DocumentCheck,
  type DocumentPut,
  type DocumentStore,
  type DocumentViolation,
} from "@thomasfosterau/pulpit/Documents";
import {
  defineEdgeOps,
  endpointColumn,
  rungGate,
  type CloseValidity,
  type EdgeCardinalityExceeded,
  type EdgeDefinition,
  type EdgeEnd,
  type EdgeConflict,
  type EdgeDeclarationError,
  type EdgeNotFound,
  type EdgeRow,
  type EdgeValidity,
  type EdgeStore,
  type EdgeWrite,
  type EdgeWriteGate,
  type InvalidValidity,
  validAt,
} from "@thomasfosterau/pulpit/Edges";
import type { ResourceCacheSeam } from "@thomasfosterau/pulpit/Cache";
import type {
  AfterWriteEvent,
  BeforeWriteEvent,
  BeforeWriteHook,
  LifecycleHooks,
  WriteRejected,
} from "@thomasfosterau/pulpit/Hooks";
import type {
  AccessPolicy,
  accessPolicyFromGuards,
  FollowerSeam,
  Forbidden,
  Unauthorized,
} from "@thomasfosterau/pulpit/Viewer";
import type { ChainPatch, WriteAction } from "@thomasfosterau/pulpit/VersionChain";

/** A compile-time assertion: `T` must be exactly `true`. */
import {
  classifyProposalConflict,
  defineProposals,
  type ProposalOps,
  type ProposalsDefinition,
  type ProposalRow,
  type ProposalStatus,
} from "@thomasfosterau/pulpit/Proposals";
import type { ColumnValue, VersionRow } from "@thomasfosterau/pulpit/VersionChain";
import {
  defineModeration,
  defineReports,
  gradeScores,
  moderationHook,
  type ModerationGrade,
  type ReportStatus,
} from "@thomasfosterau/pulpit/Moderation";

import { defineFileWrites, fileUrl, type FileWrite } from "@thomasfosterau/pulpit/Blobs";
import {
  PathNotFound,
  PathTaken,
  routable,
  type PathEntry,
  type PathStore,
  type Resolution,
  type RoutableOps,
} from "@thomasfosterau/pulpit/Paths";
import {
  localeFallbacks,
  resolveLocalised,
  type LocalisedResolution,
} from "@thomasfosterau/pulpit/Pages";
import {
  defineAlbum,
  defineRenditions,
  mediaResourceFields,
  renditionFormat,
  renditionWidth,
  type MediaItem,
  type Rendered,
  type RenditionNotFound,
  type RenditionOps,
} from "@thomasfosterau/pulpit/Media";

import type { LocalisedResource } from "@thomasfosterau/pulpit/Localisation";
import type { PublicationFact } from "@thomasfosterau/pulpit/Publication";
import type { PublicationOps, SubtypeOps } from "@thomasfosterau/pulpit/Subtype";
import {
  defineShareLinks,
  type ShareLinkNotFound,
  type ShareLinkOps,
  type ShareLinksDefinition,
} from "@thomasfosterau/pulpit/ShareLinks";
import { defineWorkingCopy } from "@thomasfosterau/pulpit/WorkingCopy";
import {
  CommentDepthExceeded,
  defineComments,
  type CommentListRequest,
  type CommentsDefinition,
} from "@thomasfosterau/pulpit/Comments";
import { defineReplies } from "@thomasfosterau/pulpit/Replies";
import {
  definePurge,
  type PurgeDefinition,
  type PurgeOps,
  type PurgeReport,
} from "@thomasfosterau/pulpit/Purge";
import {
  defineAccountErasure,
  type AccountErasureDefinition,
  type AccountErasureOps,
  type Disposition,
  type ErasureFamily,
  type ErasureSummary,
  type TombstoneErasure,
} from "@thomasfosterau/pulpit/Erasure";
import {
  defineExport,
  type ExportOps,
  type StageReport,
  type UnknownExportFamily,
} from "@thomasfosterau/pulpit/Export";
import {
  embedPending,
  fuseRankings,
  hybridSearch,
  type EmbeddingBatch,
  type EmbeddingDimensionMismatch,
  type EmbeddingMismatch,
  type InvalidEmbedding,
  type BranchRequest,
  type FusedHit,
  type FusionOptions,
  type HybridSearchDefinition,
  type SearchBranch,
} from "@thomasfosterau/pulpit/Search";
import {
  bindBudget,
  budgetHook,
  countingCounter,
  isRateLimited,
  RATE_LIMITED,
  unlockedCountingCounter,
  type BoundBudget,
  type BudgetCounter,
  type BudgetRequest,
  type WriteBudget,
  type WriteCountStore,
} from "@thomasfosterau/pulpit/Budgets";
import {
  defineReactions,
  type InvalidReactionKind,
  type ReactionOps,
  type Tally,
} from "@thomasfosterau/pulpit/Reactions";
import {
  defineTags,
  type InvalidTags,
  type Tag,
  type TagOps,
  type TagsDefinition,
} from "@thomasfosterau/pulpit/Tags";
import {
  imageSearchBranch,
  sweepImageEmbeddings,
  type ImageEmbedder,
  type ImageRanking,
  type InvalidQueryEmbedding,
} from "@thomasfosterau/pulpit/ImageSearch";
import {
  type CacheEvictionFailed,
  makeResourceCache,
  type ResourceCache,
  type ResourceCacheOptions,
} from "@thomasfosterau/pulpit/Cache";
import {
  defineCollection,
  type CollectionDefinition,
  type CollectionMember,
  type CollectionOps,
} from "@thomasfosterau/pulpit/Collections";
import {
  DEFAULT_LINK_DEPTH,
  defineLinkList,
  type FollowedTarget,
  type Link,
  type LinkListDefinition,
  type LinkListOps,
  type LinkTarget,
} from "@thomasfosterau/pulpit/Links";
import {
  defineSocial,
  socialFollowers,
  type AccountNotVisible,
  type FollowResult,
  type InteractionBlocked,
  type SelfRelationship,
  type SocialDefinition,
  type SocialOps,
  type SocialStore,
} from "@thomasfosterau/pulpit/Social";
import { defineAreaRoles } from "@thomasfosterau/pulpit/AreaRoles";
import { CurrentSite, siteChain, siteLeaves } from "@thomasfosterau/pulpit/Sites";
import { chain as chainService, type Store } from "@thomasfosterau/pulpit/Stores";
import {
  audienceSeam,
  defineAudience,
  type AudienceOps,
  type AudienceSeam,
  type GroupNotFound,
  type MembershipStore,
} from "@thomasfosterau/pulpit/Audience";
import {
  defineDiscovery,
  purgeHintHook,
  type DiscoveryCursor,
  type DiscoveryDefinition,
  type DiscoveryOps,
  type DiscoveryPage,
  type DiscoveryRequest,
  type PurgeHint,
} from "@thomasfosterau/pulpit/Discovery";
import {
  acceptedAnswerGate,
  defineReshares,
  nodeWriteGate,
  type AnswerNotOfQuestion,
  type ReshareOps,
  type ReshareTarget,
} from "@thomasfosterau/pulpit/Relations";
import type { Translator, TranslatorError } from "@thomasfosterau/effect-l10n/Translator";
import {
  defineTranslation,
  humanLineageHook,
  lineageOf,
  type SweepSummary,
  type TranslationOps,
} from "@thomasfosterau/pulpit/Translation";
import {
  defineNotifications,
  emitting,
  mentionCreatedHook,
  notificationHook,
  type MentionDeclaration,
  type MentionExtractor,
  type NotificationDraft,
  type NotificationOps,
  type OutboxStore,
  // ./translation exports a `SweepSummary` too; each module keeps its own.
  type SweepSummary as NotificationSweepSummary,
} from "@thomasfosterau/pulpit/Notifications";
import {
  defineReferenceImport,
  type ExternalIdStore,
  type ImportSummary,
  type ImportBatchTooLarge,
  type ReferenceImportOps,
  type UnknownAuthority,
} from "@thomasfosterau/pulpit/ReferenceImport";

type Assert<T extends true> = T;
type Equals<A, B> =
  (<X>(value: X) => X extends A ? 1 : 2) extends <X>(value: X) => X extends B ? 1 : 2
    ? true
    : false;

// ── content ──────────────────────────────────────────────────────────────

export type _Visibility = Assert<Equals<Visibility, "public" | "followers" | "group" | "private">>;
export type _Barrel = Assert<Equals<typeof Content.Visibility, typeof Visibility>>;

const UserResource = Resource.make("users", { attributes: { name: Schema.String } });

export const Post = Resource.make("posts", {
  attributes: {
    ...ownedContentLeafResourceFields,
    ...contentVisibilityResourceFields,
    title: Schema.NonEmptyString,
  },
  relationships: { ...ownerRef(() => UserResource) },
});

// The resource object carries the axes as required, the tombstone as optional.
export type _PostAttributes = Assert<
  Equals<
    typeof Post.Type.attributes,
    {
      readonly createdAt: Date;
      readonly updatedAt: Date;
      readonly deletedAt?: Date;
      readonly visibility: "public" | "followers" | "group" | "private";
      readonly draft: boolean;
      readonly title: string;
    }
  >
>;

// The create input has the axes optional (effect-jsonapi's `"optional"`
// presence: absent, or an explicit `undefined` meaning "not supplied") and
// none of the server-set fields. The `| undefined` members restate what the
// emitted declaration says; they are asserted, not chosen here.
/* oxlint-disable effect/prefer-option-over-null -- the assertion must spell the upstream projection exactly, and effect-jsonapi's `"optional"` presence is `?: T | undefined` */
export type _PostCreate = Assert<
  Equals<
    typeof Post.createInput.Type,
    {
      readonly visibility?: "public" | "followers" | "group" | "private" | undefined;
      readonly draft?: boolean | undefined;
      readonly title: string;
    }
  >
>;
/* oxlint-enable effect/prefer-option-over-null */

// `owner` is a to-one linkage to the supplied family.
export type _Owner = Assert<Equals<typeof Post.relationships.owner.kind, "one">>;

const ContentId = Schema.String.pipe(Schema.brand("ContentId"));
export const Branded = makeContentResource(ContentId);
export type _BrandedId = Assert<Equals<typeof Branded.Id, typeof ContentId>>;
export type _DefaultId = Assert<Equals<typeof ContentResource.type, "content">>;

// ── registry ─────────────────────────────────────────────────────────────

const NodeType = Type.make("node");
const ContentType = Type.make("content", { supertypes: [NodeType] });
const PostType = Type.make("posts", { supertypes: [ContentType] });

const REGISTRY = Registry.make([
  { type: NodeType },
  { type: ContentType },
  { type: PostType, resource: Post, id: Post.Id, owned: true },
]);

export const owned = flaggedMembers(REGISTRY, "owned");
export type _Owned = Assert<Equals<typeof owned, readonly [typeof Post]>>;
export type _OwnedBarrel = Assert<
  Equals<
    ReturnType<typeof Registry.flaggedMembers<(typeof REGISTRY)["entries"], "owned">>,
    typeof owned
  >
>;

export const wire = registryWireTypes(REGISTRY, [ContentType]);
export type _Wire = Assert<
  Equals<typeof wire.branches, HashMap.HashMap<"content", ReadonlyArray<string>>>
>;
export type _WireRoutable = Assert<Equals<typeof wire.routable, ReadonlyArray<string>>>;

// ── version-chain ────────────────────────────────────────────────────────

class StoreFailure {
  readonly _tag = "StoreFailure";
}
interface Transaction {
  readonly _tag: "Transaction";
}
declare const port: VersionChain<StoreFailure, Transaction>;
export const chain = defineVersionChain("posts", port);
// The port's own reads beside the operations.
export type _ChainHead = Assert<
  Equals<
    ReturnType<typeof port.head>,
    Effect.Effect<Option.Option<VersionChainEntry>, StoreFailure, Transaction>
  >
>;
export type _ChainPurge = Assert<
  Equals<ReturnType<typeof port.purge>, Effect.Effect<void, StoreFailure, Transaction>>
>;
export type _Chain = Assert<Equals<typeof chain, VersionChainOps<StoreFailure, Transaction>>>;
export type _Create = Assert<
  Equals<
    ReturnType<typeof chain.create>,
    Effect.Effect<ChainWrite, StoreFailure | NodeAlreadyExists | VersionConflict, Transaction>
  >
>;
export type _Update = Assert<
  Equals<
    ReturnType<typeof chain.update>,
    Effect.Effect<
      ChainWrite,
      StoreFailure | NodeNotFound | StaleVersion | VersionConflict,
      Transaction
    >
  >
>;
export type _Precondition = Assert<
  Equals<
    Precondition,
    { readonly expectedVersion?: bigint; readonly changeNote?: string; readonly minor?: boolean }
  >
>;
// The whole parameter list, read off a reference signature so the
// precondition is pinned as an optional trailing parameter.
export type _DeletePrecondition = Assert<
  Equals<
    Parameters<typeof chain.delete>,
    Parameters<(id: string, actorId: Option.Option<string>, precondition?: Precondition) => void>
  >
>;
export type _RestoreVersionPrecondition = Assert<
  Equals<
    Parameters<typeof chain.restoreVersion>,
    Parameters<
      (
        id: string,
        version: bigint,
        actorId: Option.Option<string>,
        precondition?: Precondition,
      ) => void
    >
  >
>;
export type _StaleVersionTag = Assert<Equals<StaleVersion["_tag"], "StaleVersion">>;
export type _StaleVersionExpected = Assert<Equals<StaleVersion["expected"], bigint>>;
export type _StaleVersion = Assert<Equals<StaleVersion["current"], bigint>>;
export type _DiffStates = Assert<
  Equals<typeof diffStates, (from: ChainState, to: ChainState) => StateDiff>
>;
export type _StateDiff = Assert<Equals<StateDiff, { readonly [column: string]: AttributeChange }>>;
export type _AttributeChangeTag = Assert<
  Equals<AttributeChange["_tag"], "added" | "removed" | "changed">
>;
export type _Compare = Assert<
  Equals<
    ReturnType<typeof chain.compare>,
    Effect.Effect<VersionComparison, StoreFailure | VersionNotFound, Transaction>
  >
>;
export type _CompareParameters = Assert<
  Equals<Parameters<typeof chain.compare>, [id: string, from: bigint, to: bigint]>
>;
export type _Comparison = Assert<
  Equals<
    VersionComparison,
    {
      readonly from: VersionSnapshot;
      readonly to: VersionSnapshot;
      readonly changes: StateDiff;
      readonly locales: LocaleDiff;
    }
  >
>;
export type _LocaleDiff = Assert<Equals<LocaleDiff, { readonly [locale: string]: LocaleChange }>>;
export type _LocaleChange = Assert<
  Equals<
    LocaleChange,
    | { readonly _tag: "added"; readonly after: ChainState }
    | { readonly _tag: "removed"; readonly before: ChainState }
    | { readonly _tag: "changed"; readonly changes: StateDiff }
  >
>;
export type _DiffLocales = Assert<
  Equals<typeof diffLocales, (from: LocaleStates, to: LocaleStates) => LocaleDiff>
>;

// ── filter + subtype ─────────────────────────────────────────────────────

export const filter = and(eq("visibility", "public"));
export type _Filter = Assert<Equals<typeof filter, ListFilter>>;
// A list filter is effect-ext's query expression, by name and not only by shape.
export type _ListFilter = Assert<Equals<ListFilter, Query.Expr>>;
// Each `filter` export is asserted on its own declared type, not only through a
// call: a call on a degraded (unbound, so error-typed) callee yields a result
// that `Equals` cannot tell from the real one.
export type _Scalar = Assert<Equals<Scalar, string | number | boolean>>;
export type _Comparable = Assert<Equals<Comparable, string | number | Date>>;
export type _MaxSetValues = Assert<Equals<typeof MAX_SET_VALUES, 1000>>;
export type _FilterRow = Assert<Equals<FilterRow, { readonly [column: string]: ColumnValue }>>;
export type _LocaleColumn = Assert<Equals<typeof LOCALE_COLUMN, "locale">>;
export const localeFilter: ListFilter = locale(["en"]);
export type _Now = Assert<Equals<typeof now, { readonly _tag: "Now" }>>;
export type _MemberSet = Assert<
  Equals<
    MemberSet,
    | { readonly _tag: "Values"; readonly values: ReadonlyArray<string> }
    | { readonly _tag: "Relation"; readonly relation: string; readonly filter: ListFilter }
  >
>;
export type _Always = Assert<Equals<typeof always, ListFilter>>;
export type _Never = Assert<Equals<typeof never, ListFilter>>;
export type _Eq = Assert<Equals<typeof eq, (column: string, value: Scalar) => ListFilter>>;
export type _Ne = Assert<Equals<typeof ne, (column: string, value: Scalar) => ListFilter>>;
export type _Gt = Assert<Equals<typeof gt, (column: string, value: Comparable) => ListFilter>>;
export type _Gte = Assert<Equals<typeof gte, (column: string, value: Comparable) => ListFilter>>;
export type _Lt = Assert<Equals<typeof lt, (column: string, value: Comparable) => ListFilter>>;
export type _Lte = Assert<Equals<typeof lte, (column: string, value: Comparable) => ListFilter>>;
export type _AnyOf = Assert<
  Equals<typeof anyOf, (column: string, values: ReadonlyArray<Scalar>) => ListFilter>
>;
export type _NoneOf = Assert<
  Equals<typeof noneOf, (column: string, values: ReadonlyArray<Scalar>) => ListFilter>
>;
export type _IsNull = Assert<Equals<typeof isNull, (column: string) => ListFilter>>;
export type _Published = Assert<Equals<typeof published, (column: string) => ListFilter>>;
export type _NotPublished = Assert<Equals<typeof notPublished, (column: string) => ListFilter>>;
export type _IsIn = Assert<Equals<typeof isIn, (column: string, set: MemberSet) => ListFilter>>;
export type _IsNotIn = Assert<
  Equals<typeof isNotIn, (column: string, set: MemberSet) => ListFilter>
>;
export type _And = Assert<
  Equals<typeof and, (...filters: ReadonlyArray<ListFilter>) => ListFilter>
>;
export type _Or = Assert<Equals<typeof or, (...filters: ReadonlyArray<ListFilter>) => ListFilter>>;
export type _MemberValues = Assert<
  Equals<typeof memberValues, (values: Iterable<string>) => MemberSet>
>;
export type _MembersWhere = Assert<
  Equals<typeof membersWhere, (relation: string, filter: ListFilter) => MemberSet>
>;
export type _NoMembers = Assert<Equals<typeof noMembers, MemberSet>>;
export type _EvaluationRelation = Assert<
  Equals<
    EvaluationRelation,
    {
      readonly key: string;
      readonly columns?: HashSet.HashSet<string>;
      readonly rows: () => ReadonlyArray<FilterRow>;
    }
  >
>;
export type _EvaluationContext = Assert<
  Equals<
    EvaluationContext,
    {
      readonly now: Date;
      readonly columns?: HashSet.HashSet<string>;
      readonly relations?: { readonly [relation: string]: EvaluationRelation };
    }
  >
>;
export type _Evaluate = Assert<
  Equals<
    typeof evaluate,
    (filter: ListFilter, row: FilterRow, context: EvaluationContext) => boolean
  >
>;

declare const leaves: LeafStore<LeafRow, StoreFailure, Transaction>;
/** The viewer seams both factories take: an anonymous viewer, no rung, nobody following. */
const anonymousSeams = {
  viewer: Effect.succeedNone,
  policy: {
    canViewPrivate: () => false,
    canViewDeleted: () => false,
    canModerate: () => false,
    canWriteCorpus: () => false,
  },
  followers: {
    isFollower: () => Effect.succeed(false),
    following: () => membersWhere("follows", eq("followerId", "v1")),
  },
};
interface PostDoc {
  readonly id: string;
}
export const posts = defineSubtype({
  type: "posts",
  access: ownedAccess({ draft: true }),
  chain: port,
  leaves,
  ...anonymousSeams,
  toResource: (row): PostDoc => ({ id: row.id }),
});
export type _Get = Assert<
  Equals<
    ReturnType<typeof posts.get>,
    Effect.Effect<PostDoc, NodeNotFound | StoreFailure, Transaction>
  >
>;
// Distinct readable owners: per leaf, and the exact union across leaves.
export type _Owners = Assert<
  Equals<ReturnType<typeof posts.owners>, Effect.Effect<Page<string>, StoreFailure, Transaction>>
>;
export type _ReadableOwners = Assert<
  Equals<
    ReturnType<typeof readableOwners<StoreFailure, Transaction>>,
    Effect.Effect<Page<string>, OwnerSetTooLarge | StoreFailure, Transaction>
  >
>;
export type _LeafStoreDistinct = Assert<
  Equals<
    LeafStore<LeafRow, StoreFailure, Transaction>["distinct"],
    (query: DistinctQuery) => Effect.Effect<Page<string>, StoreFailure, Transaction>
  >
>;
export type _OwnersRequest = Assert<
  Equals<
    OwnersRequest,
    {
      readonly limit: number;
      readonly offset: number;
      readonly total?: boolean;
      readonly includeDeleted: boolean;
      readonly among?: ReadonlyArray<string>;
    }
  >
>;
// A list filter over the follower seam: the member leaf's list takes memberFilter's output.
export type _ListRequestWhere = Assert<Equals<ListRequest["where"], ListFilter>>;
export type _ListRequestTotal = Assert<
  Equals<Pick<ListRequest, "total">, { readonly total?: boolean }>
>;
export type _PageTotal = Assert<
  Equals<
    Pick<Page<unknown>, "total" | "more">,
    { readonly total?: number; readonly more?: boolean }
  >
>;
export type _SubtypeOpsListRequest = Assert<
  Equals<Parameters<SubtypeOps<unknown, StoreFailure, Transaction>["list"]>[0], ListRequest>
>;
export type _SubtypeOpsGetManyLocalised = Assert<
  Equals<
    SubtypeOps<string, StoreFailure, Transaction>["getManyLocalised"],
    (
      ids: ReadonlyArray<string>,
      locales: ReadonlyArray<string>,
    ) => Effect.Effect<
      HashMap.HashMap<string, LocalisedResource<string>>,
      StoreFailure,
      Transaction
    >
  >
>;
// The gated compare: the chain's comparison behind `getVersion`'s gate.
export type _SubtypeCompare = Assert<
  Equals<
    ReturnType<typeof posts.compare>,
    Effect.Effect<
      VersionComparison,
      Unauthorized | Forbidden | NodeNotFound | VersionNotFound | StoreFailure,
      Transaction
    >
  >
>;
// List ordering: the request's optional order, the store's
// checked one, and `list`'s typed refusal of an undeclared column.
export type _ListOrder = Assert<
  Equals<ListOrder, { readonly column: string; readonly direction: "asc" | "desc" }>
>;
export type _ListRequestOrder = Assert<
  Equals<Pick<ListRequest, "orderBy">, { readonly orderBy?: ReadonlyArray<ListOrder> }>
>;
// The leaf's optional sortable allow-list, and its declaration error.
export type _SubtypeSortable = Assert<
  Equals<
    Pick<SubtypeDefinition<LeafRow, unknown, never, never>, "sortable">,
    { readonly sortable?: ReadonlyArray<string> }
  >
>;
/* oxlint-disable effect/prefer-option-over-null -- the assertions spell wire shapes exactly: a JSON:API resource object's `meta`, a request header, effect-jsonapi's update presence */
// The head version on the wire.
export type _LeafRowVersion = Assert<Equals<LeafRow["version"], bigint>>;
export type _VersionMeta = Assert<
  Equals<typeof versionMeta, (row: Pick<LeafRow, "version">) => VersionMeta>
>;
export type _VersionMetaFields = Assert<Equals<VersionMeta, { readonly version: string }>>;
export type _VersionEtag = Assert<
  Equals<typeof versionEtag, (resource: VersionedResource) => Option.Option<string>>
>;
export type _VersionedResource = Assert<
  Equals<VersionedResource, { readonly meta?: object | undefined }>
>;
// effect-jsonapi's ResourceHandlers over the handler record.
export type _ResourceHandlerNames = Assert<
  Equals<
    keyof ReturnType<typeof subtypeResourceHandlers>,
    "list" | "get" | "create" | "update" | "delete"
  >
>;
// The locale on the JSON:API wire.
export type _AcceptLanguage = Assert<
  Equals<typeof acceptLanguage, (header: string | undefined) => ReadonlyArray<string>>
>;
export type _LocalePreferences = Assert<
  Equals<
    typeof localePreferences,
    (requested: ReadonlyArray<string>, defaultLocale: string) => ReadonlyArray<string>
  >
>;
export type _LocaleWireKeys = Assert<Equals<keyof LocaleWire, "level" | "defaultLocale">>;
export type _LocaleWireLevel = Assert<Equals<LocaleWire["level"], LocaleLevel>>;
interface PostQuery {
  readonly offset: number;
  readonly limit: number;
}
type PostHandlersConfig = SubtypeResourceHandlersConfig<
  PostQuery,
  { readonly title: string },
  { readonly id: string; readonly title?: string | undefined },
  undefined,
  never,
  never,
  never
>;
export type _ResourceHandlersListRequest = Assert<
  Equals<PostHandlersConfig["listRequest"], (query: PostQuery) => ListRequest>
>;
export type _ResourceHandlersSegment = Assert<Equals<PostHandlersConfig["segment"], string>>;
// Search: the projection, the scope and the gated hydration.
export type _SearchWeight = Assert<Equals<SearchWeight, "A" | "B" | "C" | "D">>;
export type _SearchField = Assert<
  Equals<SearchField, { readonly column: string; readonly weight: SearchWeight }>
>;
export type _SearchProjection = Assert<
  Equals<
    SearchProjection,
    {
      readonly fields: ReadonlyArray<SearchField>;
      readonly languageColumn: Option.Option<string>;
    }
  >
>;
export type _DefineSearchProjection = Assert<
  Equals<ReturnType<typeof defineSearchProjection>, SearchProjection>
>;
export type _SearchScope = Assert<Equals<ReturnType<typeof searchScopeFilter>, ListFilter>>;
export type _SearchScopeRequest = Assert<
  Equals<Parameters<typeof searchScopeFilter>[2], Pick<ListRequest, "includeDeleted" | "where">>
>;
export type _SearchHeadFor = Assert<Equals<ReturnType<typeof searchHeadFor>, ListFilter>>;
export type _HydrateSearchHits = Assert<
  Equals<
    ReturnType<
      typeof hydrateSearchHits<{ readonly id: string }, PostDoc, StoreFailure, Transaction>
    >,
    Effect.Effect<
      ReadonlyArray<{ readonly hit: { readonly id: string }; readonly resource: PostDoc }>,
      StoreFailure,
      Transaction
    >
  >
>;
/* oxlint-enable effect/prefer-option-over-null */
export type _SubtypeSearch = Assert<
  Equals<
    Pick<SubtypeDefinition<LeafRow, unknown, never, never>, "search">,
    { readonly search?: SearchProjection }
  >
>;
export type _SubtypeDeclarationError = Assert<
  Equals<SubtypeDeclarationError["_tag"], "SubtypeDeclarationError">
>;
export type _LeafStoreOrder = Assert<
  Equals<Parameters<(typeof leaves)["list"]>[0]["orderBy"], ReadonlyArray<ListOrder>>
>;
export type _SubtypeList = Assert<
  Equals<
    ReturnType<typeof posts.list>,
    Effect.Effect<Page<PostDoc>, InvalidListOrder | StoreFailure, Transaction>
  >
>;
export const ordered = posts.list({
  limit: 10,
  offset: 0,
  includeDeleted: false,
  where: eq("visibility", "public"),
  orderBy: [{ column: "title", direction: "desc" }],
});
// A caller with no order omits the key.
export const unordered = posts.list({
  limit: 10,
  offset: 0,
  includeDeleted: false,
  where: always,
});
export type _SubtypeCompareParameters = Assert<
  Equals<Parameters<typeof posts.compare>, [id: string, from: bigint, to: bigint]>
>;

// A reference leaf's followers column: an optional field, so
// the bare declaration still compiles, and the list arm takes it as an
// optional `Option`.
export const curatedTerms: LeafAccess = { kind: "reference", followersOfColumn: "curatorId" };
export const bareTerms: LeafAccess = { kind: "reference" };
// The moderated owned leaf: the column is an `Option`, as the draft column is.
export const moderatedComments: Option.Option<string> = ownedAccess({
  moderation: true,
}).moderationColumn;
const closedPolicy = {
  canViewPrivate: () => false,
  canViewDeleted: () => false,
  canModerate: () => false,
  canWriteCorpus: () => false,
};
// The three-argument form still type-checks.
export const bareFilter = referencePrivacyFilter(Option.none(), closedPolicy, leaves.columns);
export type _BareFilter = Assert<Equals<typeof bareFilter, ListFilter>>;
export const curatedFilter = referencePrivacyFilter(
  Option.none(),
  closedPolicy,
  leaves.columns,
  Option.some({
    access: { kind: "reference", followersOfColumn: "curatorId" },
    followers: {
      isFollower: () => Effect.succeed(false),
      following: () => membersWhere("follows", eq("followerId", "v1")),
    },
  }),
);
export type _CuratedFilter = Assert<Equals<typeof curatedFilter, ListFilter>>;

// ── publication ──────────────────────────────────────────────────────────

export const hook = serveablePolicy({ owned: true });
export type _Hook = Assert<Equals<ReturnType<typeof hook>, boolean>>;
export type _HookInput = Assert<Equals<Parameters<typeof hook>, [resource: unknown]>>;
export type _Gate = Assert<Equals<ReturnType<typeof isPubliclyServeable>, boolean>>;

// ── documents ────────────────────────────────────────────────────────────

export type _Hash = Assert<Equals<DocumentHash, string>>;
export type _HashBarrel = Assert<Equals<typeof Documents.DocumentHash, typeof DocumentHash>>;

interface ProseDocument {
  readonly type: "doc";
}
declare const documents: DocumentStore<ProseDocument, StoreFailure, Transaction>;
export type _Put = Assert<
  Equals<ReturnType<typeof documents.put>, Effect.Effect<DocumentPut, StoreFailure, Transaction>>
>;
export type _PutResult = Assert<
  Equals<DocumentPut, { readonly hash: string; readonly inserted: boolean }>
>;
export type _OnInsert = Assert<
  Equals<
    ReturnType<typeof onDocumentInsert<ProseDocument, StoreFailure, Transaction>>,
    DocumentStore<ProseDocument, StoreFailure, Transaction>
  >
>;
// The grammar check: the checked store adds `DocumentViolation`
// to `put`'s failure; the hook is a plain before-write hook of the store's E.
export type _CheckedStore = Assert<
  Equals<
    ReturnType<typeof checkedDocumentStore<ProseDocument, StoreFailure, Transaction, never>>,
    DocumentStore<ProseDocument, StoreFailure | DocumentViolation, Transaction>
  >
>;
export type _DocumentCheck = Assert<
  Equals<ReturnType<DocumentCheck<ProseDocument>>, Effect.Effect<void, DocumentViolation>>
>;
export type _DocumentCheckHook = Assert<
  Equals<
    ReturnType<typeof documentCheckHook<ProseDocument, StoreFailure, Transaction>>,
    BeforeWriteHook<StoreFailure, Transaction>
  >
>;

// ── lifecycle hooks ──────────────────────────────────────────────────────

export type _WriteAction = Assert<
  Equals<
    WriteAction,
    "create" | "update" | "delete" | "restore" | "restoreVersion" | "publish" | "unpublish"
  >
>;
export type _BeforeRun = Assert<
  Equals<
    ReturnType<LifecycleHooks<string, StoreFailure, Transaction>["before"][number]["run"]>,
    Effect.Effect<ChainPatch, WriteRejected | StoreFailure, Transaction>
  >
>;
export type _BeforeEvent = Assert<
  Equals<
    Parameters<LifecycleHooks<string, never, never>["before"][number]["run"]>,
    [event: BeforeWriteEvent]
  >
>;
export type _AfterResource = Assert<
  Equals<AfterWriteEvent<string>["resource"], Option.Option<string>>
>;
export type _Due = Assert<Equals<ReturnType<typeof duePublications>, ListFilter>>;
export type _GetDocument = Assert<
  Equals<
    ReturnType<typeof documents.get>,
    Effect.Effect<Option.Option<ProseDocument>, StoreFailure, Transaction>
  >
>;

// A version row's document reference: the hash, required on the resource
// and at create, optional (carried forward) at update.
export const Note = Resource.make("notes", {
  attributes: { ...documentRef("title"), ...documentRef("body") },
});
export type _NoteAttributes = Assert<
  Equals<typeof Note.Type.attributes, { readonly title: string; readonly body: string }>
>;
/* oxlint-disable effect/prefer-option-over-null -- the assertion must spell the upstream projection exactly, and effect-jsonapi's update presence is `?: T | undefined` */
export type _NoteUpdate = Assert<
  Equals<
    Omit<typeof Note.updateInput.Type, "id">,
    { readonly title?: string | undefined; readonly body?: string | undefined }
  >
>;
/* oxlint-enable effect/prefer-option-over-null */

// ── edges ────────────────────────────────────────────────────────────────

declare const edgeStore: EdgeStore<EdgeRow, StoreFailure, Transaction>;
interface CreateLink {
  readonly postId: string;
  readonly termId: string;
}
interface LinkDoc {
  readonly id: string;
}
export const links = defineEdgeOps({
  type: "links",
  ends: {
    post: { column: "postId", type: "posts", access: ownedAccess(), nodes: leaves, maxEdges: 5 },
    term: { column: "termId", type: "terms", access: { kind: "reference" }, nodes: leaves },
  },
  edges: edgeStore,
  ...anonymousSeams,
  values: (input: CreateLink) => ({ postId: input.postId, termId: input.termId }),
  toResource: (row): LinkDoc => ({ id: row.id }),
  onConflict: "ignore",
  writeGate: rungGate((policy) => policy.canModerate),
});
// Each operation's error channel, spelled out: a tag that degraded to `any`,
// or one that dropped out, fails the assertion.
export type _EdgeCreate = Assert<
  Equals<
    ReturnType<typeof links.create>,
    Effect.Effect<
      EdgeWrite,
      | Unauthorized
      | Forbidden
      | NodeNotFound
      | EdgeConflict
      | EdgeCardinalityExceeded
      | InvalidValidity
      | StoreFailure,
      Transaction
    >
  >
>;
// Validity intervals: the one edge update, and the instant filter.
export type _EdgeCloseValidity = Assert<
  Equals<
    ReturnType<typeof links.closeValidity>,
    Effect.Effect<
      { readonly id: string },
      Unauthorized | Forbidden | NodeNotFound | EdgeNotFound | InvalidValidity | StoreFailure,
      Transaction
    >
  >
>;
export type _EdgeCloseValidityParameters = Assert<
  Equals<Parameters<typeof links.closeValidity>, [id: string, at: Date]>
>;
// The optional members of ./edges, ./publication, ./cache and ./search are
// bare `?: T`: a caller with no value omits the key, and an
// explicit `undefined` does not fit.
export type _EdgeOptionalMembers = Assert<
  Equals<
    [
      Pick<EdgeEnd<never, never>, "maxEdges">,
      Pick<EdgeStore<EdgeRow, never, never>, "closeValidity">,
      Pick<EdgeDefinition<unknown, EdgeRow, unknown, never, never>, "onConflict" | "validity">,
    ],
    [
      { readonly maxEdges?: number },
      { readonly closeValidity?: CloseValidity<never, never> },
      { readonly onConflict?: "fail" | "ignore"; readonly validity?: EdgeValidity },
    ]
  >
>;
export type _ServeabilityOptions = Assert<
  Equals<
    ServeabilityOptions,
    { readonly owned?: boolean; readonly publishGated?: boolean; readonly now?: Date }
  >
>;
export type _CacheTombstoneTtl = Assert<
  Equals<
    Pick<ResourceCacheOptions<unknown, never, never>, "tombstoneTtlSeconds">,
    { readonly tombstoneTtlSeconds?: number }
  >
>;
export type _FusionOptions = Assert<
  Equals<
    FusionOptions,
    { readonly k?: number; readonly limit?: number; readonly perBranch?: number }
  >
>;
export type _HybridSearchOptionalMembers = Assert<
  Equals<
    [
      Pick<HybridSearchDefinition<never, never>, "k" | "perBranch">,
      Pick<SearchBranch<never, never>, "weight">,
    ],
    [{ readonly k?: number; readonly perBranch?: number }, { readonly weight?: number }]
  >
>;
// The remaining modules' optional members are bare `?: T` too: `Bare` is false for a member that still admits an explicit `undefined`.
type Bare<T, K extends keyof T> = Equals<
  Pick<T, K>,
  { readonly [P in K]?: Exclude<T[P], undefined> }
>;
export type _RemainingOptionalMembers = Assert<
  Equals<
    [
      Bare<WriteBudget, "exempt">,
      Bare<CollectionDefinition<never, never, never, never>, "mode">,
      Bare<CommentsDefinition<never, never, never>, "maxDepth">,
      Bare<CommentListRequest, "orderBy">,
      Bare<DiscoveryCursor, "locale">,
      Bare<DiscoveryRequest, "after" | "locale">,
      Bare<DiscoveryDefinition<LeafRow, never, never, never>, "serveable">,
      Bare<ErasureFamily<never, never>, "accountColumns" | "cache">,
      Bare<
        AccountErasureDefinition<never, never, never>,
        | "blobs"
        | "proposals"
        | "reports"
        | "reactions"
        | "social"
        | "workingCopies"
        | "shareLinks"
        | "memberships"
        | "relations"
        | "batchSize"
      >,
      Bare<NonNullable<Parameters<AccountErasureOps<never, never>["erase"]>[1]>, "maxBatches">,
      Bare<Parameters<typeof defineReports>[0], "budget">,
      Bare<ProposalsDefinition<never, never, never>, "forbidden" | "localeAttributes" | "budget">,
      Bare<Parameters<ProposalOps<never, never>["submit"]>[0], "locales">,
      Bare<PurgeDefinition<never, never, never>, "blobs" | "cache">,
      Bare<SocialDefinition<never, never>, "accounts">,
    ],
    [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true]
  >
>;
export type _EdgeValidity = Assert<
  Equals<EdgeValidity, { readonly from: string; readonly to: string }>
>;
export type _ValidAt = Assert<Equals<ReturnType<typeof validAt>, ListFilter>>;
export type _InvalidValidityTag = Assert<Equals<InvalidValidity["_tag"], "InvalidValidity">>;
// Edge membership: a filter over the family's member set.
export type _EdgeMemberFilter = Assert<
  Equals<
    ReturnType<typeof links.memberFilter>,
    Effect.Effect<ListFilter, StoreFailure, Transaction>
  >
>;
// Edge non-membership: the complement, over the same set.
export type _EdgeNonMemberFilter = Assert<
  Equals<
    ReturnType<typeof links.nonMemberFilter>,
    Effect.Effect<ListFilter, StoreFailure, Transaction>
  >
>;
// Readable-edge counts per node: one grouped read, a count per id.
export type _EdgeCountBy = Assert<
  Equals<
    ReturnType<typeof links.countBy>,
    Effect.Effect<HashMap.HashMap<string, number>, StoreFailure, Transaction>
  >
>;
export type _EdgeCountByParameters = Assert<
  Equals<
    Parameters<typeof links.countBy>,
    // oxlint-disable-next-line effect/prefer-option-over-null -- pins the optional `where` parameter's declared `?: T | undefined`
    [end: string, ids: ReadonlyArray<string>, where?: ListFilter | undefined]
  >
>;
export type _EdgeGet = Assert<
  Equals<
    ReturnType<typeof links.get>,
    Effect.Effect<LinkDoc, EdgeNotFound | StoreFailure, Transaction>
  >
>;
export type _EdgeDelete = Assert<
  Equals<
    ReturnType<typeof links.delete>,
    Effect.Effect<
      { readonly id: string },
      Unauthorized | Forbidden | NodeNotFound | EdgeNotFound | StoreFailure,
      Transaction
    >
  >
>;
export type _EdgeCreateInput = Assert<Equals<Parameters<typeof links.create>, [input: CreateLink]>>;
export type _EdgeWrite = Assert<
  Equals<EdgeWrite, { readonly id: string; readonly created: boolean }>
>;
export type _EdgeNotFoundTag = Assert<Equals<EdgeNotFound["_tag"], "EdgeNotFound">>;
export type _CardinalityTag = Assert<
  Equals<EdgeCardinalityExceeded["_tag"], "EdgeCardinalityExceeded">
>;
export type _CardinalityMax = Assert<Equals<EdgeCardinalityExceeded["max"], number>>;
export type _CardinalityEnd = Assert<Equals<EdgeCardinalityExceeded["end"], string>>;
export type _ConflictTag = Assert<Equals<EdgeConflict["_tag"], "EdgeConflict">>;
export type _DeclarationTag = Assert<Equals<EdgeDeclarationError["_tag"], "EdgeDeclarationError">>;
export type _EdgeGate = Assert<
  Equals<
    ReturnType<EdgeWriteGate<StoreFailure, Transaction>>,
    Effect.Effect<unknown, Unauthorized | Forbidden | NodeNotFound | StoreFailure, Transaction>
  >
>;
export type _EndpointColumn = Assert<Equals<ReturnType<typeof endpointColumn>, string>>;
export type _EdgesBarrel = Assert<Equals<typeof Edges.defineEdgeOps, typeof defineEdgeOps>>;

// ── proposals ────────────────────────────────────────────────────────────

export type _ProposalsBarrel = Assert<
  Equals<typeof Proposals.defineProposals, typeof defineProposals>
>;
export type _ProposalStatus = Assert<
  Equals<ProposalStatus, "pending" | "accepted" | "rejected" | "withdrawn">
>;
export type _ProposalBase = Assert<Equals<ProposalRow["baseVersion"], bigint>>;
export type _Accept = Assert<
  Equals<
    Effect.Success<ReturnType<ProposalOps<StoreFailure, Transaction>["accept"]>>,
    { readonly id: string; readonly version: bigint }
  >
>;
export type _Classify = Assert<
  Equals<
    ReturnType<typeof classifyProposalConflict>["conflictingAttributes"],
    ReadonlyArray<string>
  >
>;
// A localised leaf's proposals: the per-locale patch as submitted, and the verdict by locale.
export type _ProposalLocales = Assert<Equals<ProposalRow["locales"], Option.Option<Schema.Json>>>;
export type _ClassifyLocales = Assert<
  Equals<
    ReturnType<typeof classifyProposalConflict>["conflictingLocales"],
    { readonly [locale: string]: ReadonlyArray<string> }
  >
>;
export type _ProposedBy = Assert<Equals<VersionRow["proposedBy"], Option.Option<string>>>;

// ── blobs ────────────────────────────────────────────────────────────────

export type _BlobsBarrel = Assert<Equals<typeof Blobs.defineFileWrites, typeof defineFileWrites>>;
export type _FileUrl = Assert<Equals<ReturnType<typeof fileUrl>, Option.Option<string>>>;
export type _FileWrite = Assert<Equals<FileWrite["bytesPending"], boolean>>;
export type _FileWriteVersion = Assert<Equals<FileWrite["version"], bigint>>;

// ── pages ───────────────────────────────────────────────────

export type _PagesBarrel = Assert<Equals<typeof Pages.resolveLocalised, typeof resolveLocalised>>;
export type _LocaleFallbacks = Assert<
  Equals<
    typeof localeFallbacks,
    (requested: string, defaultLocale: string) => ReadonlyArray<string>
  >
>;
export type _LocalisedResolution = Assert<
  Equals<
    LocalisedResolution<PostDoc>,
    | {
        readonly kind: "node";
        readonly id: string;
        readonly locale: string;
        readonly resource: PostDoc;
      }
    | { readonly kind: "redirect"; readonly id: string; readonly path: string }
  >
>;
export type _ResolveLocalised = Assert<
  Equals<
    ReturnType<typeof resolveLocalised<PostDoc, StoreFailure, Transaction>>,
    (
      path: string,
      locale: string,
    ) => Effect.Effect<LocalisedResolution<PostDoc>, PathNotFound | StoreFailure, Transaction>
  >
>;
export type _RoutableFitsPages = Assert<
  Equals<
    RoutableOps<PostDoc, StoreFailure, Transaction> extends Parameters<
      typeof resolveLocalised<PostDoc, StoreFailure | PathTaken, Transaction>
    >[0]
      ? true
      : false,
    true
  >
>;

// ── paths ────────────────────────────────────────────────────

export type _PathsBarrel = Assert<Equals<typeof Paths.routable, typeof routable>>;
export type _PathEntry = Assert<
  Equals<PathEntry, { readonly nodeId: string; readonly canonical: boolean }>
>;
export type _PathClaim = Assert<
  Equals<
    PathStore<StoreFailure, Transaction>["claim"],
    (nodeId: string, path: string) => Effect.Effect<void, PathTaken | StoreFailure, Transaction>
  >
>;
export type _PathLookup = Assert<
  Equals<
    PathStore<StoreFailure, Transaction>["lookup"],
    (path: string) => Effect.Effect<Option.Option<PathEntry>, StoreFailure, Transaction>
  >
>;
export type _PathCanonicalOfMany = Assert<
  Equals<
    Pick<PathStore<StoreFailure, Transaction>, "canonicalOfMany">,
    {
      readonly canonicalOfMany?: (
        nodeIds: ReadonlyArray<string>,
      ) => Effect.Effect<HashMap.HashMap<string, string>, StoreFailure, Transaction>;
    }
  >
>;
export type _PathTakenTag = Assert<Equals<PathTaken["_tag"], "PathTaken">>;
export type _PathNotFoundTag = Assert<Equals<PathNotFound["_tag"], "PathNotFound">>;
export type _PathTakenPath = Assert<Equals<PathTaken["path"], string>>;
export type _Resolution = Assert<
  Equals<
    Resolution<PostDoc>,
    | { readonly kind: "node"; readonly id: string; readonly resource: PostDoc }
    | { readonly kind: "redirect"; readonly id: string; readonly path: string }
  >
>;
export type _Resolve = Assert<
  Equals<
    RoutableOps<PostDoc, StoreFailure, Transaction>["resolve"],
    (path: string) => Effect.Effect<Resolution<PostDoc>, PathNotFound | StoreFailure, Transaction>
  >
>;
export type _RoutableUpdateError = Assert<
  Equals<
    Extract<
      Effect.Error<ReturnType<RoutableOps<PostDoc, StoreFailure, Transaction>["update"]>>,
      PathTaken
    >,
    PathTaken
  >
>;

// ── moderation ───────────────────────────────────────────────────────────

export type _ModerationBarrel = Assert<
  Equals<typeof Moderation.defineModeration, typeof defineModeration>
>;
export type _Grade = Assert<Equals<ReturnType<typeof gradeScores>, ModerationGrade>>;
export type _GradePriority = Assert<
  Equals<ModerationGrade["priority"], "low" | "medium" | "high" | "urgent">
>;
export type _ReportStatus = Assert<Equals<ReportStatus, "open" | "resolved" | "dismissed">>;
export type _ModerationHook = Assert<
  Equals<ReturnType<typeof moderationHook<StoreFailure, Transaction>>["name"], string>
>;

// ── publication lifecycle ────────────────────────────────────────────────

export type _WorkingCopyBarrel = Assert<
  Equals<typeof WorkingCopy.defineWorkingCopy, typeof defineWorkingCopy>
>;
export type _PublicationOps = Assert<
  Equals<
    SubtypeOps<string, StoreFailure, Transaction>["publication"],
    Option.Option<PublicationOps<StoreFailure, Transaction>>
  >
>;
export type _FactVersion = Assert<Equals<PublicationFact["version"], Option.Option<bigint>>>;
export type _PublicResource = Assert<
  Equals<
    ReturnType<SubtypeOps<string, StoreFailure, Transaction>["publicResource"]>,
    Effect.Effect<Option.Option<string>, StoreFailure, Transaction>
  >
>;

// ── comments ─────────────────────────────────────────────────────────────

export type _CommentsBarrel = Assert<Equals<typeof Comments.defineComments, typeof defineComments>>;
export type _RepliesBarrel = Assert<Equals<typeof Replies.defineReplies, typeof defineReplies>>;
export type _DepthError = Assert<Equals<CommentDepthExceeded["maxDepth"], number>>;

// ── purge ────────────────────────────────────────────────────────────────

export type _PurgeBarrel = Assert<Equals<typeof Purge.definePurge, typeof definePurge>>;
export type _PurgeOp = Assert<
  Equals<
    ReturnType<PurgeOps<StoreFailure, Transaction>["purge"]>,
    Effect.Effect<
      PurgeReport,
      Unauthorized | Forbidden | NodeNotFound | CacheEvictionFailed | StoreFailure,
      Transaction
    >
  >
>;
export type _PurgeReportBytes = Assert<Equals<PurgeReport["bytesLeft"], ReadonlyArray<string>>>;

// ── erasure ─────────────────────────────────────────────────

export type _ExportBarrel = Assert<Equals<typeof Export.defineExport, typeof defineExport>>;
export type _ExportStage = Assert<
  Equals<
    ReturnType<ExportOps<StoreFailure, Transaction>["stage"]>,
    Effect.Effect<
      StageReport,
      Unauthorized | Forbidden | UnknownExportFamily | StoreFailure,
      Transaction
    >
  >
>;
export type _ErasureBarrel = Assert<
  Equals<typeof Erasure.defineAccountErasure, typeof defineAccountErasure>
>;
export type _ErasureOp = Assert<
  Equals<
    ReturnType<AccountErasureOps<StoreFailure, Transaction>["erase"]>,
    Effect.Effect<
      ErasureSummary,
      | Unauthorized
      | Forbidden
      | TombstoneErasure
      | StaleVersion
      | VersionConflict
      | CacheEvictionFailed
      | StoreFailure,
      Transaction
    >
  >
>;
export type _Disposition = Assert<Equals<Disposition, "purge" | "reassign" | "anonymise">>;

// ── search ──────────────────────────────────────────────────

export type _SearchBarrel = Assert<Equals<typeof Search.fuseRankings, typeof fuseRankings>>;
export type _Fused = Assert<Equals<ReturnType<typeof fuseRankings>, ReadonlyArray<FusedHit>>>;
export type _FusedRanks = Assert<Equals<FusedHit["ranks"], { readonly [branch: string]: number }>>;
// The gated branch's heads ride on the request.
export type _BranchRequest = Assert<
  Equals<
    BranchRequest,
    {
      readonly query: string;
      readonly scope: ListFilter;
      readonly headFor: ListFilter;
      readonly limit: number;
    }
  >
>;
declare const branches: ReadonlyArray<SearchBranch<StoreFailure, Transaction>>;
export const searchOver = hybridSearch({ branches });
export type _HybridSearch = Assert<
  Equals<
    ReturnType<typeof searchOver>,
    Effect.Effect<ReadonlyArray<FusedHit>, StoreFailure, Transaction>
  >
>;
export type _EmbedPending = Assert<
  Equals<
    ReturnType<typeof embedPending<string, StoreFailure, Transaction>>,
    Effect.Effect<
      EmbeddingBatch,
      StoreFailure | EmbeddingMismatch | EmbeddingDimensionMismatch | InvalidEmbedding,
      Transaction
    >
  >
>;

// ── image search ─────────────────────────────────────────────────────────

declare const imageEmbedder: ImageEmbedder<StoreFailure, Transaction>;
declare const imageRanking: ImageRanking<StoreFailure, Transaction>;
declare const textBranch: SearchBranch<StoreFailure, Transaction>;
const imageBranch = imageSearchBranch({
  embedder: imageEmbedder,
  ranking: imageRanking,
  minSimilarity: 0.25,
});
export const searchWithImages = hybridSearch({ branches: [textBranch, imageBranch] });
export type _SearchWithImages = Assert<
  Equals<
    ReturnType<typeof searchWithImages>,
    Effect.Effect<ReadonlyArray<FusedHit>, StoreFailure | InvalidQueryEmbedding, Transaction>
  >
>;
export type _SweepImageEmbeddings = Assert<
  Equals<
    ReturnType<typeof sweepImageEmbeddings<StoreFailure, Transaction>>,
    Effect.Effect<
      EmbeddingBatch,
      StoreFailure | EmbeddingMismatch | EmbeddingDimensionMismatch | InvalidEmbedding,
      Transaction
    >
  >
>;

// ── budgets ──────────────────────────────────────────────────────────────

export type _BudgetsBarrel = Assert<Equals<typeof Budgets.bindBudget, typeof bindBudget>>;
export type _BudgetSpend = Assert<
  Equals<
    ReturnType<BoundBudget<StoreFailure, Transaction>["spend"]>,
    Effect.Effect<void, WriteRejected | StoreFailure, Transaction>
  >
>;
export type _BudgetTake = Assert<
  Equals<
    ReturnType<BudgetCounter<StoreFailure, Transaction>["take"]>,
    Effect.Effect<boolean, StoreFailure, Transaction>
  >
>;
export type _BudgetRequestLimit = Assert<Equals<BudgetRequest["limit"], number>>;
export type _BudgetHook = Assert<
  Equals<
    ReturnType<typeof budgetHook<StoreFailure, Transaction>>["run"],
    BeforeWriteHook<StoreFailure, Transaction>["run"]
  >
>;
export type _CountingCounter = Assert<
  Equals<
    ReturnType<typeof countingCounter<StoreFailure, Transaction>>,
    BudgetCounter<StoreFailure, Transaction>
  >
>;
export type _UnlockedCountingCounter = Assert<
  Equals<
    ReturnType<typeof unlockedCountingCounter<StoreFailure, Transaction>>,
    BudgetCounter<StoreFailure, Transaction>
  >
>;
export type _WriteCountStoreLock = Assert<
  Equals<
    ReturnType<WriteCountStore<StoreFailure, Transaction>["lock"]>,
    Effect.Effect<void, StoreFailure, Transaction>
  >
>;
export type _RateLimited = Assert<Equals<typeof RATE_LIMITED, "rate-limited">>;
export type _IsRateLimited = Assert<
  Equals<Parameters<typeof isRateLimited>, [error: WriteRejected]>
>;
export type _ProposalSubmitBudget = Assert<
  WriteRejected extends Effect.Error<ReturnType<ProposalOps<StoreFailure, Transaction>["submit"]>>
    ? true
    : false
>;

// ── share links ─────────────────────────────────────────────

export type _ShareLinksBarrel = Assert<
  Equals<typeof ShareLinks.defineShareLinks, typeof defineShareLinks>
>;
type SharedKinds = {
  readonly albums: { readonly title: string };
  readonly photos: { readonly alt: string };
};
export type _SharedKinds = Assert<
  Equals<
    ReturnType<ShareLinksDefinition<SharedKinds, never, never>["leaves"]["photos"]["hideMetadata"]>,
    { readonly alt: string }
  >
>;
export type _OpenShareLink = Assert<
  Equals<
    Effect.Error<ReturnType<ShareLinkOps<SharedKinds, StoreFailure, Transaction>["open"]>>,
    ShareLinkNotFound | StoreFailure
  >
>;

// ── tags ────────────────────────────────────────────────────

export type _TagsBarrel = Assert<Equals<typeof Tags.defineTags, typeof defineTags>>;
export type _TagKinds = Assert<
  Equals<keyof TagsDefinition<"posts" | "notes", never, never>["leaves"], "posts" | "notes">
>;
export type _SetTags = Assert<
  Equals<
    ReturnType<TagOps<"posts", StoreFailure, Transaction>["set"]>,
    Effect.Effect<
      ReadonlyArray<Tag>,
      InvalidTags | Unauthorized | Forbidden | NodeNotFound | StoreFailure,
      Transaction
    >
  >
>;

// ── reactions ───────────────────────────────────────────────

export type _ReactionsBarrel = Assert<
  Equals<typeof Reactions.defineReactions, typeof defineReactions>
>;
export type _React = Assert<
  Equals<
    ReturnType<ReactionOps<StoreFailure, Transaction>["react"]>,
    Effect.Effect<
      { readonly replaced: Option.Option<string> },
      Unauthorized | InvalidReactionKind | NodeNotFound | StoreFailure,
      Transaction
    >
  >
>;
export type _Tally = Assert<
  Equals<
    ReturnType<ReactionOps<StoreFailure, Transaction>["tally"]>,
    Effect.Effect<HashMap.HashMap<string, Tally>, StoreFailure, Transaction>
  >
>;

// ── cache ───────────────────────────────────────────────────

export type _CacheBarrel = Assert<Equals<typeof Cache.makeResourceCache, typeof makeResourceCache>>;
export type _CacheIsSeam = Assert<
  Equals<
    ResourceCache<string, Transaction> extends ResourceCacheSeam<string, Transaction>
      ? true
      : false,
    true
  >
>;
export type _CacheGet = Assert<
  Equals<
    ReturnType<ResourceCache<string, Transaction>["get"]>,
    Effect.Effect<Option.Option<string>, never, Transaction>
  >
>;

// ── collections ─────────────────────────────────────────────

export type _CollectionsBarrel = Assert<
  Equals<typeof Collections.defineCollection, typeof defineCollection>
>;
export type _CollectionList = Assert<
  Equals<
    ReturnType<CollectionOps<string, StoreFailure, Transaction>["list"]>,
    Effect.Effect<Page<CollectionMember<string>>, NodeNotFound | StoreFailure, Transaction>
  >
>;

// ── social ──────────────────────────────────────────────────

export type _SocialBarrel = Assert<Equals<typeof Social.defineSocial, typeof defineSocial>>;
export type _Follow = Assert<
  Equals<
    ReturnType<SocialOps<StoreFailure, Transaction>["follow"]>,
    Effect.Effect<
      FollowResult,
      Unauthorized | SelfRelationship | AccountNotVisible | InteractionBlocked | StoreFailure,
      Transaction
    >
  >
>;
declare const socialStore: SocialStore<StoreFailure, Transaction>;
export type _SocialFollowers = Assert<
  Equals<
    ReturnType<typeof socialFollowers<StoreFailure, Transaction>>,
    FollowerSeam<StoreFailure, Transaction>
  >
>;
export const socialSeam = socialFollowers(socialStore);

// ── audience ────────────────────────────────────────────────

export type _AreaRolesBarrel = Assert<
  Equals<typeof AreaRoles.defineAreaRoles, typeof defineAreaRoles>
>;
export type _SitesBarrel = Assert<Equals<typeof Sites.siteChain, typeof siteChain>>;
// The site is required by every wrapped store, whatever the store itself needs.
export type _SiteLeaves = Assert<
  Equals<
    ReturnType<typeof siteLeaves<LeafRow, StoreFailure, Transaction>>,
    LeafStore<LeafRow, StoreFailure, Transaction | CurrentSite>
  >
>;
export type _AudienceBarrel = Assert<Equals<typeof Audience.defineAudience, typeof defineAudience>>;
export type _Members = Assert<
  Equals<
    ReturnType<AudienceOps<StoreFailure, Transaction>["members"]>,
    Effect.Effect<
      Page<{ readonly accountId: string; readonly role: "member" | "admin"; readonly at: Date }>,
      Unauthorized | GroupNotFound | StoreFailure,
      Transaction
    >
  >
>;
declare const membershipStore: MembershipStore<StoreFailure, Transaction>;
export type _AudienceSeam = Assert<
  Equals<
    ReturnType<typeof audienceSeam<StoreFailure, Transaction>>,
    AudienceSeam<StoreFailure, Transaction>
  >
>;
// The audience pair spreads into a follower seam, which still type-checks as one.
export const groupAudience: FollowerSeam<StoreFailure, Transaction> = {
  ...socialSeam,
  ...audienceSeam(membershipStore),
};

// ── stores ──────────────────────────────────────────────────

const PostChain = chainService("posts");
export type _StoresBarrel = Assert<Equals<typeof Stores.chain, typeof chainService>>;
export type _StoreService = Assert<
  Equals<Stores.ServiceOf<typeof PostChain>, Store<"VersionChain", "posts">>
>;
// What the store requires, its layer requires.
export const postChainLayer = PostChain.layer(port);
export type _StoreLayer = Assert<
  Equals<typeof postChainLayer, Layer.Layer<Store<"VersionChain", "posts">, never, Transaction>>
>;

// ── links ───────────────────────────────────────────────────

export type _LinksBarrel = Assert<Equals<typeof Links.defineLinkList, typeof defineLinkList>>;
export type _LinkList = Assert<
  Equals<
    ReturnType<LinkListOps<string, StoreFailure, Transaction>["list"]>,
    Effect.Effect<ReadonlyArray<Link<string>>, NodeNotFound | StoreFailure, Transaction>
  >
>;
// Nested lists: a list target, resolved to its never-empty links.
export type _LinkTargetList = Assert<
  Equals<
    Extract<LinkTarget, { readonly kind: "list" }>,
    { readonly kind: "list"; readonly id: string }
  >
>;
export type _FollowedList = Assert<
  Equals<
    Extract<FollowedTarget<string>, { readonly kind: "list" }>["links"],
    Array.NonEmptyReadonlyArray<Link<string>>
  >
>;
export type _LinkDepth = Assert<
  Equals<
    Pick<LinkListDefinition<string, StoreFailure, Transaction>, "maxDepth">,
    { readonly maxDepth?: number }
  >
>;
export const linkDepth: number = DEFAULT_LINK_DEPTH;

// ── discovery ───────────────────────────────────────────────

export type _DiscoveryBarrel = Assert<
  Equals<typeof Discovery.defineDiscovery, typeof defineDiscovery>
>;
export type _DiscoveryFeed = Assert<
  Equals<
    ReturnType<DiscoveryOps<string, StoreFailure, Transaction>["feed"]>,
    Effect.Effect<DiscoveryPage<string>, StoreFailure, Transaction>
  >
>;
export type _PurgeHintEmit = Assert<
  Equals<
    Parameters<typeof purgeHintHook<string, StoreFailure, Transaction>>[0]["emit"],
    (hint: PurgeHint) => Effect.Effect<void, StoreFailure, Transaction>
  >
>;

// ── relations ───────────────────────────────────────────

export type _RelationsBarrel = Assert<
  Equals<typeof Relations.defineReshares, typeof defineReshares>
>;
export type _TargetOf = Assert<
  Equals<
    ReturnType<ReshareOps<string, StoreFailure, Transaction>["targetOf"]>,
    Effect.Effect<Option.Option<ReshareTarget<string>>, NodeNotFound | StoreFailure, Transaction>
  >
>;
export type _TargetsOf = Assert<
  Equals<
    ReturnType<ReshareOps<string, StoreFailure, Transaction>["targetsOf"]>,
    Effect.Effect<HashMap.HashMap<string, ReshareTarget<string>>, StoreFailure, Transaction>
  >
>;
export type _NodeWriteGate = Assert<
  Equals<
    ReturnType<typeof nodeWriteGate<string, StoreFailure, Transaction>>,
    EdgeWriteGate<StoreFailure, Transaction>
  >
>;
export type _AcceptedAnswerGate = Assert<
  Equals<
    ReturnType<typeof acceptedAnswerGate<string, StoreFailure, Transaction>>,
    EdgeWriteGate<StoreFailure | AnswerNotOfQuestion, Transaction>
  >
>;
export type _AnswerTag = Assert<Equals<AnswerNotOfQuestion["_tag"], "AnswerNotOfQuestion">>;

// ── effect-auth as a kernel peer ───────────────────────────

// The gate errors are effect-auth's own classes, re-exported, not look-alikes.
export type _UnauthorizedIsEffectAuths = Assert<Equals<Unauthorized, Guard.Unauthorized>>;
export type _ForbiddenIsEffectAuths = Assert<Equals<Forbidden, Guard.Forbidden>>;
export type _AccessPolicyFromGuards = Assert<
  Equals<ReturnType<typeof accessPolicyFromGuards>, AccessPolicy>
>;

// ── translation ─────────────────────────────────────────────

export type _TranslationBarrel = Assert<
  Equals<typeof Translation.defineTranslation, typeof defineTranslation>
>;
export type _TranslationSweep = Assert<
  Equals<
    ReturnType<TranslationOps<StoreFailure, Transaction>["sweep"]>,
    Effect.Effect<SweepSummary, StoreFailure | TranslatorError, Transaction | Translator>
  >
>;
export type _LineageOf = Assert<
  Equals<ReturnType<typeof lineageOf>, Option.Option<Locale.Lineage>>
>;
export type _HumanLineageHook = Assert<Equals<ReturnType<typeof humanLineageHook>["name"], string>>;

// ── notifications ───────────────────────────────────────────

export type _NotificationsBarrel = Assert<
  Equals<typeof Notifications.defineNotifications, typeof defineNotifications>
>;
export type _NotificationSweep = Assert<
  Equals<
    ReturnType<NotificationOps<"comment.replied", StoreFailure, Transaction>["sweep"]>,
    Effect.Effect<NotificationSweepSummary, StoreFailure, Transaction>
  >
>;
export type _NotificationHookRun = Assert<
  Equals<
    ReturnType<typeof notificationHook<"comment.replied", StoreFailure, Transaction>>["name"],
    string
  >
>;
export type _MentionExtractor = Assert<
  Equals<MentionExtractor<ProseDocument>, (document: ProseDocument) => ReadonlyArray<string>>
>;
export type _MentionCreatedHook = Assert<
  Equals<
    ReturnType<typeof mentionCreatedHook<ProseDocument, StoreFailure, Transaction>>,
    BeforeWriteHook<StoreFailure, Transaction>
  >
>;
export type _MentionDeclaration = Assert<
  Equals<
    keyof MentionDeclaration<ProseDocument, StoreFailure, Transaction>,
    "outbox" | "fields" | "documents" | "extract"
  >
>;
declare const outboxStore: OutboxStore<"comment.replied", StoreFailure, Transaction>;
// `emitting` keeps the write's own result and widens its channels by the outbox's.
export const emitted: Effect.Effect<number, "write" | StoreFailure, Transaction> = emitting(
  outboxStore,
  Effect.fail("write" as const).pipe(Effect.as(1)),
  (_count: number): Effect.Effect<ReadonlyArray<NotificationDraft<"comment.replied">>> =>
    Effect.succeed([]),
);

// ── media ───────────────────────────────────────────────────

export type _MediaBarrel = Assert<Equals<typeof Media.defineRenditions, typeof defineRenditions>>;
export type _RenditionWidth = Assert<
  Equals<
    typeof renditionWidth,
    (widths: readonly [number, ...Array<number>], requested: number) => number
  >
>;
export type _RenditionFormat = Assert<
  Equals<
    typeof renditionFormat,
    // oxlint-disable-next-line effect/prefer-option-over-null -- pins the emitted parameter type exactly: an HTTP header arrives as `string | undefined`
    (formats: readonly [string, ...Array<string>], accept: string | undefined) => string
  >
>;
export type _RenditionServe = Assert<
  Equals<
    ReturnType<RenditionOps<string, StoreFailure, Transaction>["serve"]>,
    Effect.Effect<
      Rendered<string> & { readonly format: string },
      RenditionNotFound | StoreFailure,
      Transaction
    >
  >
>;
export type _AlbumMember = Assert<
  Equals<
    Parameters<
      ReturnType<typeof defineAlbum<PostDoc, PostDoc, StoreFailure, Transaction>>["append"]
    >,
    [parentId: string, memberId: string]
  >
>;
export type _MediaItem = Assert<
  Equals<MediaItem<PostDoc>, { readonly type: string; readonly resource: PostDoc }>
>;
export type _MediaFields = Assert<
  Equals<
    keyof typeof mediaResourceFields,
    | "mediaKind"
    | "altText"
    | "caption"
    | "license"
    | "width"
    | "height"
    | "durationSeconds"
    | "exif"
    | "capturedAt"
    | "capturedOffset"
  >
>;

// ── reference import ────────────────────────────────────────

export type _ReferenceImportBarrel = Assert<
  Equals<typeof ReferenceImport.defineReferenceImport, typeof defineReferenceImport>
>;
export type _ReferenceImportRun = Assert<
  Equals<
    ReturnType<ReferenceImportOps<StoreFailure, Transaction>["run"]>,
    Effect.Effect<
      ImportSummary,
      UnknownAuthority | ImportBatchTooLarge | Unauthorized | Forbidden | StoreFailure,
      Transaction
    >
  >
>;
export type _ExternalIdLink = Assert<
  Equals<
    ReturnType<ExternalIdStore<StoreFailure, Transaction>["link"]>,
    Effect.Effect<"linked" | "present" | "taken", StoreFailure, Transaction>
  >
>;
