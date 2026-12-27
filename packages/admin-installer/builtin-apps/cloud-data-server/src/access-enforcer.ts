/**
 * Cloud-side loader for the per-type access gate on `common_data.records`.
 *
 * The grant model and the `can*` predicates live in `@starkeep/protocol-
 * primitives` (`access/grants.ts`) and are shared with the local-data-server —
 * this file supplies only the cloud's grant *source* (the `platform.access_grants`
 * DSQL table) and the cloud's all-access policy (Starkeep Drive by app id). See
 * that module for why an application-layer gate is needed (DSQL has no RLS and
 * `common_data.records` is one flat table for every type).
 */

import {
  buildAccessGrants,
  type GrantAccess,
  CLOUD_TABLES,
  typeCategory,
} from "@starkeep/protocol-primitives";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";

export type { AccessGrants } from "@starkeep/protocol-primitives";
export {
  canRead,
  canWrite,
  canReadCategory,
  canWriteCategory,
} from "@starkeep/protocol-primitives";
import type { AccessGrants } from "@starkeep/protocol-primitives";
import { postgresCompiler, withOccRetry } from "@starkeep/storage-aurora-dsql";
import type { OwnScope, ViewScope } from "./request-scope.js";

/** The User-Data-Owner app id — granted all-access by id, not by grant rows. */
export const USER_DATA_OWNER_APP_ID = "starkeep-drive";

/**
 * Load the per-type grants of the scope's app from `platform.access_grants`.
 *
 * A scope without common data gets no type at all, whatever its app declares.
 * A route that checks types then finds nothing that such a scope may read or
 * write, also when the decision let the request through by mistake.
 *
 * Every install (see dsql-ddl.ts) writes one row per declared type, so this
 * query needs no client-side expansion — the rows are concrete type ids. Drive
 * (fileAccessAll) writes no rows and is flagged all-access by app id.
 *
 * A view of another person's library (STA-461) reads and never writes, whatever
 * the app may do in the person's own library, and only the categories that the
 * view opens. Drive gets nothing through a view, because its "all access"
 * would be a right to write.
 */
export async function loadAccessGrants(
  client: DatabaseClient,
  scope: OwnScope | ViewScope,
): Promise<AccessGrants> {
  const { appId, commonData } = scope;
  if (commonData !== true) return buildAccessGrants([], { allAccess: false });
  if (appId === USER_DATA_OWNER_APP_ID) {
    return buildAccessGrants([], { allAccess: scope.reaches === "own" });
  }
  const grantsQuery = postgresCompiler
    .selectFrom(CLOUD_TABLES.accessGrants)
    .select(["type_id", "access"])
    .where("app_id", "=", appId)
    .compile();
  const result = await withOccRetry("access-grants", () =>
    client.query(grantsQuery.sql, [...grantsQuery.parameters]),
  );
  const rows = (result.rows as Array<{ type_id: string; access: string }>).map((r) => ({
    typeId: r.type_id,
    access: r.access as GrantAccess,
  }));
  if (scope.reaches === "own") return buildAccessGrants(rows, { allAccess: false });
  const { categories } = scope.opens;
  return buildAccessGrants(
    rows
      .filter(({ typeId }) => categories.includes(typeCategory(typeId)))
      .map(({ typeId }) => ({ typeId, access: "read" as const })),
    { allAccess: false },
  );
}

/**
 * Load the label keys the caller's manifest declared, from
 * `platform.app_label_keys`. The label write path rejects anything absent from
 * this set, which is what makes the per-app key-cardinality cap enforceable.
 *
 * A small per-request lookup on a table of tens of rows — the same shape and
 * cost as `loadAccessGrants` above, and loaded alongside it.
 *
 * Note there is no all-access shortcut here, unlike grants. Drive reads
 * everything but writes only its own namespace, and "all access" says nothing
 * about which keys an app declared; an app with no declared keys can write no
 * labels, Drive included.
 */
export async function loadDeclaredLabelKeys(
  client: DatabaseClient,
  appId: string,
): Promise<Set<string>> {
  const query = postgresCompiler
    .selectFrom(CLOUD_TABLES.appLabelKeys)
    .select("key")
    .where("app_id", "=", appId)
    .compile();
  const result = await withOccRetry("label-keys", () =>
    client.query(query.sql, [...query.parameters]),
  );
  return new Set((result.rows as Array<{ key: string }>).map((r) => r.key));
}
