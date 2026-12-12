/**
 * scripts/clear-user-cloud-data.ts deletes one member's rows and files. It
 * reads the rows under this checkout's names, so a cloud that awaits its
 * upgrade must stop it before it deletes the files and leaves the rows.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const USER = "11111111-2222-3333-4444-555555555555";
const cloud = vi.hoisted(() => ({
  /** The upgrades that finished, and one that still runs. */
  finished: [] as string[],
  running: [] as string[],
  keys: [] as string[],
  deleted: [] as string[],
}));

vi.mock("@starkeep/app-client/load-env", () => ({}));
vi.mock("@aws-sdk/client-cognito-identity-provider", async (original) => {
  const real = await original<typeof import("@aws-sdk/client-cognito-identity-provider")>();
  class CognitoIdentityProviderClient {
    async send(command: unknown) {
      return command instanceof real.ListUsersCommand
        ? { Users: [{ Username: "member", Attributes: [] }] }
        : { Groups: [] };
    }
  }
  return { ...real, CognitoIdentityProviderClient };
});
vi.mock("@aws-sdk/client-s3", async (original) => {
  const real = await original<typeof import("@aws-sdk/client-s3")>();
  class S3Client {
    async send(command: { input: { Prefix?: string; Delete?: { Objects: { Key: string }[] } } }) {
      if (command instanceof real.DeleteObjectsCommand) {
        cloud.deleted.push(...command.input.Delete!.Objects!.map((o) => o.Key!));
        return {};
      }
      const prefix = command.input.Prefix!;
      return { Contents: cloud.keys.filter((k) => k.startsWith(prefix)).map((Key) => ({ Key })) };
    }
  }
  return { ...real, S3Client };
});
vi.mock("@aws-sdk/dsql-signer", () => ({
  DsqlSigner: class {
    getDbConnectAdminAuthToken = async () => "token";
  },
}));
vi.mock("pg", () => ({
  default: {
    Client: class {
      async connect() {}
      async end() {}
      async query(text: string, values: unknown[] = []) {
        if (/information_schema\.tables/.test(text)) return { rows: [{ n: 1 }] };
        if (/schema_migrations/.test(text)) {
          const row = (id: string, finished_at: string | null) => ({ id, finished_at });
          return {
            rows: [
              ...cloud.finished.map((id) => row(id, "2026-12-12T00:00:00Z")),
              ...cloud.running.map((id) => row(id, null)),
            ],
          };
        }
        if (/information_schema\.columns/.test(text)) {
          return { rows: [{ t: "common_data.records" }, { t: "app_data.2do__tasks" }] };
        }
        if (/^SELECT count/.test(text)) return { rows: [{ n: 2 }] };
        return { rows: [], rowCount: 2 };
      }
    },
  },
}));

const dir = mkdtempSync(join(tmpdir(), "clear-user-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
beforeEach(() => {
  vi.resetModules();
  cloud.deleted = [];
});

/** Runs the script with --yes, and answers what it printed and its exit status. */
async function run(): Promise<{ out: string; status: number }> {
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ auroraEndpoint: "db", s3Bucket: "files", userPoolId: "pool" }),
  );
  vi.stubEnv("STARKEEP_DIR", dir);
  const argv = process.argv;
  process.argv = ["node", "clear-user-cloud-data.ts", "--user", USER, "--yes"];
  const lines: string[] = [];
  const hear = (...args: unknown[]) => void lines.push(args.join(" "));
  vi.spyOn(console, "log").mockImplementation(hear);
  vi.spyOn(console, "error").mockImplementation(hear);
  let status = 0;
  const ended = new Promise<void>((resolve) => {
    vi.spyOn(process, "exit").mockImplementation((code) => {
      status = Number(code);
      resolve();
      return undefined as never;
    });
  });
  try {
    await import("../scripts/clear-user-cloud-data");
    await Promise.race([
      ended,
      vi.waitFor(() =>
        expect(lines.some((l) => l.startsWith("deleted") && l.includes("objects"))).toBe(true),
      ),
    ]);
  } finally {
    process.argv = argv;
    vi.restoreAllMocks();
  }
  return { out: lines.join("\n"), status };
}

it("deletes the member's rows and files on an upgraded cloud", async () => {
  cloud.finished = ["0001_baseline", "0002_common_data", "0003_app_data"];
  cloud.running = [];
  cloud.keys = [`common-data/${USER}/image/a`, `shared/${USER}/image/a`];
  const { out, status } = await run();
  expect(status).toBe(0);
  expect(out).toContain("deleted 2 rows from common_data.records");
  expect(out).toContain("deleted 2 rows from app_data.2do__tasks");
  expect(cloud.deleted).toEqual(cloud.keys);
});

it.each([
  ["both upgrades", ["0001_baseline"], []],
  ["the move of the apps' tables", ["0001_baseline", "0002_common_data"], []],
  ["the rest of that move", ["0001_baseline", "0002_common_data"], ["0003_app_data"]],
])("deletes nothing on a cloud that awaits %s, and names the command", async (_, done, running) => {
  cloud.finished = done;
  cloud.running = running;
  cloud.keys = [`shared/${USER}/image/a`];
  const { out, status } = await run();
  expect(out).toContain("Run `starkeep update --platform`.");
  expect(status).toBe(1);
  expect(cloud.deleted).toEqual([]);
});
