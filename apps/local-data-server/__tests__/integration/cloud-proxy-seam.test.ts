/**
 * Integration coverage for the local-data-server's forwards to the cloud — the
 * `/cloud/data/*` proxy and the `/data/public-shares` forward: the wired chain
 * app → LDS forward → cloud verifier, exercised as one path with a *real*
 * credential check.
 *
 * Why this earns its keep:
 *   The proxy once shipped `Authorization: Bearer <idToken>` instead of the
 *   credential the cloud verifier requires — fully breaking the Drive cloud
 *   view — and CI never caught it, because no test drove a real check
 *   *through the proxy*. The fake cloud verifies the device token against its
 *   fake pool exactly as the real cloud's device-token branch does, and these
 *   cases hit `/cloud/data/*` through the proxy.
 *
 * A machine that is not signed in is characterized too: it neither syncs nor
 * proxies, and says why, rather than forwarding requests that can only come
 * back 401.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { rm } from "node:fs/promises";
import {
  startLocalDataServer,
  startFakeCloud,
  type LocalDataServer,
  type FakeCloud,
} from "@starkeep/testkit";
import { builtinAppCreds, createRecordWithBytes, type InstalledApp } from "../helpers.js";

const DRIVE = "starkeep-drive";

function serverConfig(cloudUrl: string) {
  return { apiGatewayUrl: cloudUrl, pullIntervalMs: 600_000, pushDebounceMs: 50 };
}

describe("LDS /cloud/data proxy with a real device-token check", () => {
  let cloud: FakeCloud;
  let server: LocalDataServer;
  let drive: InstalledApp;

  beforeAll(async () => {
    cloud = await startFakeCloud();
    // The harness signs the machine in to the fake pool; the cloud then checks
    // the token on the sync exchange *and* the proxy.
    server = await startLocalDataServer({ config: serverConfig(cloud.url) });
    drive = await builtinAppCreds(server, DRIVE);
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    await cloud?.close();
  });

  it("ships a record up under a real token, then reads the cloud view back through the proxy", async () => {
    // Push a record to the cloud. The exchange and file requests are checked
    // by the fake cloud, so this also proves the sync credential.
    await createRecordWithBytes(drive, { bytes: "proxy-bytes", fileName: "proxy-1.jpg" });
    const now = await drive.fetch("/sync/now", { method: "POST" });
    expect(now.status).toBe(200);

    // No swallowed auth error on the exchange path.
    const status = await drive.fetch("/sync/status");
    const { perApp } = (await status.json()) as {
      perApp: Array<{ appId: string; lastError: string | null }>;
    };
    expect(perApp.find((e) => e.appId === DRIVE)?.lastError).toBeNull();

    // The Drive cloud view, fetched *through the LDS proxy* (drive → LDS →
    // cloud), succeeds and reflects what was pushed.
    const res = await drive.fetch("/cloud/data/types");
    expect(res.status).toBe(200);
    const { types, total } = (await res.json()) as {
      types: Array<{ record_type: string; count: number }>;
      total: number;
    };
    expect(total).toBeGreaterThanOrEqual(1);
    expect(types.map((t) => t.record_type)).toContain("image/jpeg");
  });

  it("reads records through the proxy under the same check", async () => {
    const res = await drive.fetch(
      `/cloud/data/records?where=${encodeURIComponent(JSON.stringify({ type: "image/jpeg" }))}`,
    );
    expect(res.status).toBe(200);
    const { records } = (await res.json()) as { records: Array<{ type?: string }> };
    expect(records.length).toBeGreaterThanOrEqual(1);
  });

  it("creates, changes, lists and stops a public link in the cloud, on the app's own channel", async () => {
    const created = await drive.fetch("/data/public-shares", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: { kind: "label", key: "album", value: "a1" },
        title: "Summer",
      }),
    });
    expect(created.status).toBe(201);
    const { publicShare } = (await created.json()) as { publicShare: { id: string } };
    expect(cloud.publicShares(DRIVE).map((s) => s.title)).toEqual(["Summer"]);

    const changed = await drive.fetch(`/data/public-shares/${publicShare.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Summer 2026" }),
    });
    expect(changed.status).toBe(200);
    const listed = (await (await drive.fetch("/data/public-shares")).json()) as {
      publicShares: Array<{ title: string }>;
    };
    expect(listed.publicShares.map((s) => s.title)).toEqual(["Summer 2026"]);

    const stopped = await drive.fetch(`/data/public-shares/${publicShare.id}`, {
      method: "DELETE",
    });
    expect(stopped.status).toBe(200);
    expect(cloud.publicShares(DRIVE)).toEqual([]);
  });

  it("reads the cloud again by itself after the cloud refuses its token as expired (SYNC-474)", async () => {
    expect((await drive.fetch("/cloud/data/types")).status).toBe(200);

    cloud.pool.expireIdTokens();
    // The cloud refuses the old token here, unless a background request of the
    // server met the refusal first.
    await drive.fetch("/cloud/data/types");

    expect((await drive.fetch("/cloud/data/types")).status).toBe(200);
  });

  it("passes the cloud's answer through, status and all", async () => {
    const res = await drive.fetch("/data/public-shares/11111111-2222-3333-4444-555555555555");
    expect(res.status).toBe(404);
  });
});

describe("a signed-in machine that cannot reach the pool", () => {
  let cloud: FakeCloud;
  let server: LocalDataServer;
  let drive: InstalledApp;

  beforeAll(async () => {
    cloud = await startFakeCloud();
    server = await startLocalDataServer({ config: serverConfig(cloud.url) });
    cloud.pool.reachable = false;
    // A restarted server holds the sign-in and no token.
    await server.stopKeepData();
    server = await startLocalDataServer({
      starkeepDir: server.starkeepDir,
      signIn: false,
      env: { STARKEEP_COGNITO_ENDPOINT: cloud.cognitoEndpoint },
    });
    drive = await builtinAppCreds(server, DRIVE);
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    await cloud?.close();
    if (server) await rm(server.starkeepDir, { recursive: true, force: true });
  });

  it("says so for the cloud view, and serves the view once the pool answers", async () => {
    const res = await drive.fetch("/cloud/data/types");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toMatch(/cannot reach the pool/);

    cloud.pool.reachable = true;
    expect((await drive.fetch("/cloud/data/types")).status).toBe(200);
  });
});

describe("a machine that is not signed in", () => {
  let cloud: FakeCloud;
  let server: LocalDataServer;
  let drive: InstalledApp;

  beforeAll(async () => {
    cloud = await startFakeCloud();
    server = await startLocalDataServer({ config: serverConfig(cloud.url), signIn: false });
    drive = await builtinAppCreds(server, DRIVE);
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    await cloud?.close();
  });

  it("does not sync", async () => {
    const status = (await (await drive.fetch("/sync/status")).json()) as { enabled: boolean };
    expect(status.enabled).toBe(false);
  });

  it("refuses the cloud view locally rather than forwarding a request the cloud must reject", async () => {
    const before = cloud.exchangeLog.length;
    const res = await drive.fetch("/cloud/data/types");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toMatch(/not signed in to the cloud/);
    expect(cloud.exchangeLog.length).toBe(before);
  });

  it("refuses a public link locally, and the cloud holds none", async () => {
    const res = await drive.fetch("/data/public-shares", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: { kind: "label", key: "album", value: "a1" },
        title: "Summer",
      }),
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toMatch(/not signed in to the cloud/);
    expect(cloud.publicShares(DRIVE)).toEqual([]);
  });
});
