/**
 * `starkeep cloud cost`'s table and month flag, and `starkeep doctor`'s
 * checks, each with its fix.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-cost-doctor-"));
process.env.STARKEEP_DIR = dir;

type Answer = import("@starkeep/operator/costs").CostsAnswer;
const costs = vi.hoisted(() => ({
  answer: null as null | Answer | Error,
  calls: [] as Array<{ month?: Date; ask: boolean }>,
}));
vi.mock("@starkeep/operator/costs", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/costs")>()),
  readCosts: async (options: { month?: Date; ask: boolean }) => {
    costs.calls.push({ month: options.month, ask: options.ask });
    if (costs.answer instanceof Error) throw costs.answer;
    return costs.answer;
  },
}));
vi.mock("@starkeep/operator/admin-session", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/admin-session")>()),
  adminCredentials: async () => ({
    stsCredentials: { accessKeyId: "A", secretAccessKey: "s", sessionToken: "t", expiration: "" },
    sub: "sub-admin",
    region: "us-east-2",
    email: "admin@example.com",
  }),
}));

const { main } = await import("../src/main");
const { asOfLabel, costLines, monthOf } = await import("../src/commands/costs");
const { checkConfig, checkNode, checkPorts, checkTool, portInUse } =
  await import("../src/commands/doctor");

async function run(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    cwd: dir,
    interactive: false,
    stdout: (t) => void (out += t),
    stderr: (t) => void (err += t),
  });
  return { code, out, err };
}

describe("cloud cost", () => {
  it("lists each service from the largest cost down, with the projection and the totals", () => {
    const lines = costLines(
      [
        { service: "S3", amount: 0.3 },
        { service: "Lambda", amount: 1.2 },
      ],
      [
        { service: "S3", amount: 0.6 },
        { service: "Lambda", amount: 2.4 },
      ],
    );
    expect(lines[0]).toMatch(/^SERVICE\s+MONTH-TO-DATE\s+PROJECTED$/);
    expect(lines[1]).toMatch(/^Lambda\s+\$1\.20\s+\$2\.40$/);
    expect(lines[2]).toMatch(/^S3\s+\$0\.30\s+\$0\.60$/);
    expect(lines[3]).toMatch(/^Total\s+\$1\.50\s+\$3\.00$/);
  });

  it("leaves the projection out for a past month", () => {
    expect(costLines([{ service: "Lambda", amount: 1 }], null)[0]).not.toContain("PROJECTED");
  });

  it("reads the month --month names, and refuses a malformed one with exit status 2", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ stackPrefix: "sk" }));
    costs.answer = {
      kind: "rows",
      source: "report",
      costs: [{ service: "Lambda", amount: 1 }],
      projection: null,
    };
    const { code, out } = await run("cloud", "cost", "--month", "2026-10");
    expect(code).toBe(0);
    expect(costs.calls.at(-1)).toEqual({ month: new Date(2026, 9, 1), ask: true });
    expect(out).toContain("Includes both Starkeep and non-Starkeep service costs.");
    expect(out).not.toContain("PROJECTED");
    expect(monthOf("2026-11")).toEqual(new Date(2026, 10, 1));
    const bad = await run("cloud", "cost", "--month", "2026-13");
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("--month takes a month as YYYY-MM");
  });

  it("says the report has not arrived yet", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ stackPrefix: "sk" }));
    costs.answer = { kind: "not-arrived", source: "report" };
    expect((await run("cloud", "cost")).out).toContain(
      "Cost report configured — data arrives within 24 hours.",
    );
  });

  it("says a past month has no report, rather than that one is on its way", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ stackPrefix: "sk" }));
    costs.answer = { kind: "not-arrived", source: "report" };
    const { code, out } = await run("cloud", "cost", "--month", "2025-01");
    expect(code).toBe(0);
    expect(out).toContain("No cost report covers 2025-01.");
    expect(out).not.toContain("data arrives within 24 hours");
  });
});

describe("cloud cost from Cost Explorer", () => {
  const asOf = new Date(2026, 11, 7, 14, 5);

  it("always asks, and shows the table with the projection, the totals and As of", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ stackPrefix: "sk" }));
    costs.answer = {
      kind: "rows",
      source: "cost-explorer",
      costs: [
        { service: "Lambda", amount: 1.2 },
        { service: "S3", amount: 0.3 },
      ],
      projection: [
        { service: "Lambda", amount: 2.4 },
        { service: "S3", amount: 0.6 },
      ],
      asOf: asOf.toISOString(),
    };
    const { code, out } = await run("cloud", "cost");
    expect(code).toBe(0);
    expect(costs.calls.at(-1)?.ask).toBe(true);
    expect(out).toContain("Includes both Starkeep and non-Starkeep service costs.");
    expect(out).toMatch(/Lambda\s+\$1\.20\s+\$2\.40\n\s*S3\s+\$0\.30/);
    expect(out).toMatch(/Total\s+\$1\.50\s+\$3\.00/);
    // The command labels against the real clock, so the expectation does too.
    expect(out).toContain(`As of ${asOfLabel(asOf.toISOString())}`);
  });

  it("adds source and asOf to the --json result", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ stackPrefix: "sk" }));
    costs.answer = {
      kind: "rows",
      source: "cost-explorer",
      costs: [{ service: "Lambda", amount: 1 }],
      projection: null,
      asOf: asOf.toISOString(),
    };
    const { out } = await run("cloud", "cost", "--json");
    const result = JSON.parse(out.trim().split("\n").at(-1)!) as { ok: boolean; data: unknown };
    expect(result).toEqual({
      type: "result",
      ok: true,
      data: {
        source: "cost-explorer",
        asOf: asOf.toISOString(),
        costs: [{ service: "Lambda", amount: 1 }],
        projection: null,
      },
    });
  });

  it("says this month has no cost data yet, and names a past month with none", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ stackPrefix: "sk" }));
    costs.answer = { kind: "no-data", source: "cost-explorer", asOf: asOf.toISOString() };
    expect((await run("cloud", "cost")).out).toContain("No cost data yet.");
    costs.answer = { kind: "no-data", source: "cost-explorer" };
    const past = await run("cloud", "cost", "--month", "2024-01");
    expect(past.code).toBe(0);
    expect(past.out).toContain("No cost data for 2024-01.");
  });

  it.each([
    [
      "bootstrap",
      "This deployment's bootstrap predates cost reads; run starkeep update --platform --bootstrap as the AWS account owner.",
    ],
    ["not-enabled", "Open Cost Explorer once in the AWS console."],
    ["other", "Rate exceeded"],
  ] as const)("prints the %s error's message and exits with status 1", async (error, message) => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ stackPrefix: "sk" }));
    costs.answer = { kind: "error", source: "cost-explorer", error, message };
    const { code, err, out } = await run("cloud", "cost");
    expect(code).toBe(1);
    expect(err).toContain(message);
    expect(out).not.toContain("Total");
  });

  it("dates As of when the answer is from another day", () => {
    const now = new Date(2026, 11, 7, 9, 0);
    expect(asOfLabel(new Date(2026, 11, 7, 8, 5).toISOString(), now)).toBe("08:05");
    expect(asOfLabel(new Date(2026, 11, 6, 23, 30).toISOString(), now)).toBe("2026-12-06 23:30");
  });
});

describe("doctor", () => {
  it("fails a Node older than 24 and names the fix", () => {
    expect(checkNode("22.1.0")).toMatchObject({ level: "fail", fix: "nvm install 24" });
    expect(checkNode("24.3.0").level).toBe("ok");
  });

  it("fails a missing tool and names the fix", () => {
    expect(checkTool("pnpm", "pnpm", "npm install -g pnpm@10", null)).toMatchObject({
      level: "fail",
      detail: "no `pnpm` on PATH",
      fix: "npm install -g pnpm@10",
    });
  });

  it("fails a port another program holds, and passes one a Starkeep service holds", async () => {
    const results = await checkPorts(
      async (id) => ({ running: id === "drive" }),
      async () => true,
    );
    expect(results.find((r) => r.detail.includes("drive"))).toMatchObject({
      level: "ok",
      detail: "drive runs on it",
    });
    expect(results.find((r) => r.detail.includes("data-server"))).toMatchObject({
      level: "fail",
      detail: "another program holds data-server's port",
    });
    expect(results.find((r) => r.detail.includes("data-server"))?.fix).toContain("STARKEEP_PORT");
  });

  it("sees a port held by another program", async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    expect(await portInUse(port)).toBe(true);
    await new Promise<void>((r) => server.close(() => r()));
    expect(await portInUse(port)).toBe(false);
  });

  it("fails a config.json that does not parse, or whose cloud fields disagree", () => {
    const path = join(dir, "doctor-config.json");
    writeFileSync(path, "{ not json");
    expect(checkConfig(path, () => null)).toMatchObject({ level: "fail" });
    writeFileSync(path, "{}");
    expect(checkConfig(path, () => ({ userPoolId: "us-east-2_abc" }))).toMatchObject({
      level: "fail",
      detail:
        "a user pool but no stackPrefix; a user pool but no userPoolClientId; a user pool but no identityPoolId",
      fix: "run `starkeep setup --cloud` again, which records the missing fields",
    });
    expect(
      checkConfig(path, () => ({
        stackPrefix: "sk",
        userPoolId: "us-east-2_abc",
        userPoolClientId: "c",
        identityPoolId: "i",
      })),
    ).toMatchObject({ level: "ok", detail: "names the cloud sk in us-east-2" });
  });

  it("exits 1 when a check fails, with every check in the --json result", async () => {
    writeFileSync(join(dir, "config.json"), "{ not json");
    const { code, out } = await run("doctor", "--json");
    expect(code).toBe(1);
    const result = JSON.parse(out.trim().split("\n").at(-1)!) as {
      ok: boolean;
      data: { checks: Array<{ name: string; level: string }> };
    };
    expect(result.ok).toBe(false);
    expect(result.data.checks.find((c) => c.name === "config.json")?.level).toBe("fail");
    expect(result.data.checks.map((c) => c.name)).toEqual(
      expect.arrayContaining(["Node", "pnpm", "git", "Install"]),
    );
  });
});
