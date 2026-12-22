/**
 * @copyright Thomas Foster
 *
 * The one delete of version rows: a node's identity row, scoped to its
 * leaf's level, cascading through every level of its chain.
 *
 * @since 0.5.0
 */

import { and, eq } from "@thomasfosterau/effect-orm/Expr";
import { columnOf, type AnyTables } from "@thomasfosterau/effect-orm-domain/VersionTree";
import type { ClientKey } from "./client.ts";
import { isNodeId } from "./node-id.ts";

/**
 * Delete one node of `level`; a no-op for an id no node of it has.
 *
 * @since 0.5.0
 */
export const purgeNode = <I>(config: {
  readonly level: string;
  readonly tables: AnyTables;
  readonly client: ClientKey<I>;
}) => {
  const { level, tables, client } = config;
  const identity = tables.root.identity;
  const identityId = columnOf(identity, "id");
  const identityType = columnOf(identity, "type");
  return function* (id: string) {
    if (!isNodeId(id)) return;
    const db = yield* client;
    yield* db.deleteFrom(identity).where(and(eq(identityId, id), eq(identityType, level)));
  };
};
