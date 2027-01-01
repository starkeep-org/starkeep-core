/**
 * The CLOUD line of `starkeep status`: the address phones and other computers
 * sign in with. A stand-in data server answers with the address this computer
 * itself syncs through, which on the computer that deployed the cloud is the
 * API gateway's.
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-status-"));
process.env.STARKEEP_DIR = dir;

const GATEWAY = "https://abc123.execute-api.us-east-2.amazonaws.com";
const CLOUDFRONT = "https://d123.cloudfront.net";
const CUSTOM_DOMAIN = "https://photos.example.com";

/** What the stand-in data server answers, or null when it does not answer. */
let sync: {
  cloudUrl: string | null;
  state: string;
  email: string | null;
  library?: { syncs: boolean };
} | null = null;
let server: Server;
let main: typeof import("../src/main").main;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(sync ? 200 : 503, { "Content-Type": "application/json" });
    res.end(JSON.stringify(sync ?? {}));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as { port: number };
  process.env.STARKEEP_LOCAL_DATA_SERVER_URL = `http://127.0.0.1:${port}`;
  ({ main } = await import("../src/main"));
});

beforeEach(() => {
  rmSync(join(dir, "config.json"), { force: true });
  sync = { cloudUrl: null, state: "signed-out", email: null };
});

afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(config: Record<string, unknown>): void {
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
}

async function status(...flags: string[]): Promise<string> {
  let out = "";
  const code = await main(["status", ...flags], {
    cwd: dir,
    interactive: false,
    stdout: (t) => (out += t),
    stderr: () => {},
  });
  expect(code).toBe(0);
  return out;
}

const cloudLine = (out: string) => out.split("\n").find((l) => l.startsWith("CLOUD"));

describe("the CLOUD line of starkeep status", () => {
  it("shows the address other devices sign in with, not the gateway's (CLOUD-SETUP-174)", async () => {
    writeConfig({ apiGatewayUrl: GATEWAY, publicBaseUrl: CLOUDFRONT });
    sync = { cloudUrl: GATEWAY, state: "signed-in", email: "ana@example.com" };
    expect(cloudLine(await status())).toBe(`CLOUD     ${CLOUDFRONT}`);
    const json = JSON.parse((await status("--json")).trim()) as { data: { cloudUrl: string } };
    expect(json.data.cloudUrl).toBe(CLOUDFRONT);
  });

  it("shows the custom domain once one is attached (CLOUD-SETUP-174)", async () => {
    writeConfig({ apiGatewayUrl: GATEWAY, publicBaseUrl: CUSTOM_DOMAIN });
    sync = { cloudUrl: GATEWAY, state: "signed-in", email: "ana@example.com" };
    expect(cloudLine(await status())).toBe(`CLOUD     ${CUSTOM_DOMAIN}`);
  });

  it("shows the address while the data server is stopped (CLOUD-SETUP-174)", async () => {
    writeConfig({ apiGatewayUrl: GATEWAY, publicBaseUrl: CLOUDFRONT });
    sync = null;
    const out = await status();
    expect(cloudLine(out)).toBe(`CLOUD     ${CLOUDFRONT}`);
    expect(out).toContain("SYNC      unknown (the data server is not answering)");
    expect(out).toContain("ADMIN     signed out");
  });

  it("shows a joined computer the address it joined by, and its sync sign-in (LDS-111)", async () => {
    writeConfig({ apiGatewayUrl: CUSTOM_DOMAIN });
    sync = { cloudUrl: CUSTOM_DOMAIN, state: "signed-in", email: "ana@example.com" };
    const out = await status();
    expect(cloudLine(out)).toBe(`CLOUD     ${CUSTOM_DOMAIN}`);
    expect(out).toContain("SYNC      signed in as ana@example.com");
  });

  it("says that the computer syncs without a library (ACCESS-1133)", async () => {
    writeConfig({ apiGatewayUrl: CUSTOM_DOMAIN });
    const signedIn = { cloudUrl: CUSTOM_DOMAIN, state: "signed-in", email: "sam@example.com" };
    sync = { ...signedIn, library: { syncs: false } };
    expect(await status()).toContain(
      "SYNC      signed in as sam@example.com, syncs without a library\n",
    );
    // A data server from before the field names no library.
    for (const more of [{ library: { syncs: true } }, {}]) {
      sync = { ...signedIn, ...more };
      expect(await status()).toContain("SYNC      signed in as sam@example.com\n");
    }
  });

  it("says not joined on a computer with no cloud", async () => {
    const out = await status();
    expect(cloudLine(out)).toBe("CLOUD     not joined");
    expect(out).not.toContain("ADMIN");
  });
});
