/**
 * `installerPool`: the operator's connection to the cloud cluster as the
 * installer role. It opens through the installer's DSQL pool, so a connect or
 * a statement the cluster never answers fails within a bounded time instead
 * of hanging the command (STA-308). The token is signed locally; nothing
 * connects.
 */
import { describe, expect, it } from "vitest";
import {
  DSQL_CONNECT_TIMEOUT_MS,
  DSQL_QUERY_TIMEOUT_MS,
} from "@starkeep/admin-installer/dsql-pool";
import { installerPool } from "../src/installer-db";

describe("installerPool", () => {
  it("sets the DSQL connect and statement timeouts (STA-308)", async () => {
    const pool = await installerPool({
      hostname: "cluster.dsql.us-east-2.on.aws",
      region: "us-east-2",
      stackPrefix: "sktest",
      credentials: { accessKeyId: "AK", secretAccessKey: "SK", sessionToken: "ST" },
    });
    const options = (pool as unknown as { options: Record<string, unknown> }).options;
    expect(options.connectionTimeoutMillis).toBe(DSQL_CONNECT_TIMEOUT_MS);
    expect(options.query_timeout).toBe(DSQL_QUERY_TIMEOUT_MS);
    await pool.end();
  });
});
