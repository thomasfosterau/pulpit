/**
 * **A collection's order and its gated page**, shared by `./Collections` and
 * `./ShareLinks`: the members a reader can't see are left out of the page and
 * of its total (`EDGE-001`) in one place.
 *
 * Internal: not a package entry point (absent from `package.json`
 * `exports`) and excluded from the generated API docs (`docgen.json`).
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import type { CollectionEntry, CollectionMember, CollectionStore } from "../Collections.ts";
import { MAX_PAGE_LIMIT, pageWindow } from "../Filter.ts";
import { byCodePoint } from "./list-order.ts";

/** `./Collections`' `MAX_COLLECTION_SIZE`. */
export const MAX_MEMBERS = MAX_PAGE_LIMIT;

/** By position, then member id: the store's total order. */
const entryOrder: Order.Order<CollectionEntry> = Order.combine(
  Order.mapInput(Order.Number, (entry: CollectionEntry) => entry.position),
  Order.mapInput(byCodePoint, (entry: CollectionEntry) => entry.memberId),
);

/** The whole order: one bounded read, one past the limit when over-full. */
export const orderOf = <E, R>(store: Pick<CollectionStore<E, R>, "entries">, parentId: string) =>
  Effect.map(store.entries(parentId, MAX_MEMBERS + 1), (entries) =>
    Array.sort(entries, entryOrder),
  );

/** One page of the members `getMany` answers, in order. The caller has gated the parent. */
export const membersPage = Effect.fnUntraced(function* <Member, E, R>(
  store: Pick<CollectionStore<E, R>, "entries">,
  getMany: (ids: ReadonlyArray<string>) => Effect.Effect<HashMap.HashMap<string, Member>, E, R>,
  parentId: string,
  request: { readonly limit: number; readonly offset: number },
) {
  const order = Array.take(yield* orderOf(store, parentId), MAX_MEMBERS);
  const ids = Array.map(order, (entry) => entry.memberId);
  const readable = Array.isReadonlyArrayNonEmpty(ids)
    ? yield* getMany(ids)
    : HashMap.empty<string, Member>();

  const shown = Array.getSomes(
    Array.map(order, ({ memberId, data }) =>
      Option.map(HashMap.get(readable, memberId), (resource) => ({ memberId, resource, data })),
    ),
  );
  const { limit, offset } = pageWindow(request);
  return {
    rows: Array.map(
      shown.slice(offset, offset + limit),
      (member, at): CollectionMember<Member> => ({
        ...member,
        index: offset + at,
      }),
    ),
    total: shown.length,
  };
});
