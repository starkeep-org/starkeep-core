/**
 * `starkeep cloud cost report [on|off]` (STA-148): the switch's state, the
 * account check before any update, and the update it runs. The account
 * check, the cloud reads and the install are stood in for.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-cost-report-"));
process.env.STARKEEP_DIR = dir;

const state = vi.hoisted(() => ({
  runs: [] as { name: string; command: string; input: unknown; refuseRunning?: boolean }[],
  check: { on: true, allowed: true, bootstrapPredates: false } as {
    on: boolean;
    allowed: boolean | null;
    bootstrapPredates: boolean;
  },
  /** Thrown by the install's stand-in, as a failed operation would. */
  runError: null as Error | null,
  /** Thrown by the report check's stand-in, as a failed or timed-out read would. */
  checkError: null as Error | null,
  platform: { kind: "current", record: {} } as Record<string, unknown>,
}));

vi.mock("../src/cloud", async (original) => ({
  ...(await original<typeof import("../src/cloud")>()),
  cloudInstalled: () => true,
  adminCredentialsOrSignIn: async () => ({
    stsCredentials: { accessKeyId: "a", secretAccessKey: "s", sessionToken: "t" },
    credentials: { accessKeyId: "a", secretAccessKey: "s", sessionToken: "t" },
    region: "us-east-2",
  }),
  runCloud: async (
    _io: unknown,
    run: { name: string; command: string; input: unknown; refuseRunning?: boolean },
  ) => {
    state.runs.push({
      name: run.name,
      command: run.command,
      input: run.input,
      ...(run.refuseRunning ? { refuseRunning: true } : {}),
    });
    if (state.runError) throw state.runError;
    return {};
  },
}));
vi.mock("../src/commands/cloud", async (original) => ({
  ...(await original<typeof import("../src/commands/cloud")>()),
  readCloudState: async () => ({ platform: state.platform, drive: true, apps: [] }),
}));
vi.mock("@starkeep/operator/costs", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/costs")>()),
  readCostReportSwitch: async () => {
    if (state.checkError) throw state.checkError;
    return state.check;
  },
}));

const { main } = await import("../src/main");
const { fakeCloudDatabase } = await import("./fake-cloud-database");
const { CliError } = await import("../src/errors");

async function run(argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    cwd: dir,
    interactive: false,
    stdout: (t) => void (out += t),
    stderr: (t) => void (err += t),
  });
  const lines = out.split("\n").filter((l) => l.startsWith("{"));
  const result = lines.length > 0 ? (JSON.parse(lines.at(-1)!) as Record<string, any>) : null;
  return { code, out, err, result };
}

/** Another cloud data server update, held by this live process, as `runStatus` reads it. */
function busySlot(owner: string) {
  const slot = join(dir, "installs", "cloud-data-server");
  mkdirSync(slot, { recursive: true });
  writeFileSync(join(slot, "pid"), String(process.pid));
  writeFileSync(join(slot, "id"), "abc123");
  writeFileSync(join(slot, "owner"), owner);
}

beforeEach(() => {
  rmSync(join(dir, "installs"), { recursive: true, force: true });
  state.runs = [];
  state.check = { on: true, allowed: true, bootstrapPredates: false };
  state.runError = null;
  state.checkError = null;
  state.platform = { kind: "current", record: {} };
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ stackPrefix: "sk", userPoolId: "us-east-2_abc", auroraEndpoint: "db" }),
  );
});

describe("starkeep cloud cost report", () => {
  it("says whether the report is on and changes nothing (CLOUD-SETUP-201)", async () => {
    const on = await run(["cloud", "cost", "report"]);
    expect(on.code).toBe(0);
    expect(on.out).toContain("The cost report is on.");
    state.check = { on: false, allowed: true, bootstrapPredates: false };
    const off = await run(["cloud", "cost", "report"]);
    expect(off.out).toContain("The cost report is off.");
    expect(state.runs).toEqual([]);
  });

  it("turns the report on with an update that names the request (CLOUD-SETUP-202)", async () => {
    state.check = { on: false, allowed: true, bootstrapPredates: false };
    const { code, out } = await run(["cloud", "cost", "report", "on"]);
    expect(code).toBe(0);
    expect(state.runs).toEqual([
      {
        name: "install-cloud-data-server",
        command: "starkeep cloud cost report on",
        input: { costReport: "on" },
        // The run refuses an update that starts after this command's check (CLOUD-SETUP-209).
        refuseRunning: true,
      },
    ]);
    expect(out).toContain("The cost report is on.");
  });

  it("refuses while the cloud database awaits an upgrade that changes stored data, and runs nothing (CLOUD-SETUP-218)", async () => {
    state.check = { on: false, allowed: true, bootstrapPredates: false };
    // An earlier `starkeep update --platform` stopped during such an upgrade.
    fakeCloudDatabase.maintenance = {
      upgradingSince: "2026-12-09T00:00:00Z",
      migrationId: "0002_rename_shared_tables",
      build: "abc",
    };
    const { code, err } = await run(["cloud", "cost", "report", "on"]);
    expect(code).toBe(1);
    expect(err).toContain("This update changes stored data. Run `starkeep update --platform`.");
    expect(state.runs).toEqual([]);
  });

  it("turns the report off with an update that names the request (CLOUD-SETUP-204)", async () => {
    const { code, out } = await run(["cloud", "cost", "report", "off"]);
    expect(code).toBe(0);
    expect(state.runs.map((r) => r.input)).toEqual([{ costReport: "off" }]);
    expect(out).toContain("The cost report is off.");
  });

  it("says the report is already on, or already off, runs no update and exits 0", async () => {
    const on = await run(["cloud", "cost", "report", "on"]);
    expect(on.code).toBe(0);
    expect(on.out).toContain("The cost report is already on.");
    state.check = { on: false, allowed: false, bootstrapPredates: false };
    const off = await run(["cloud", "cost", "report", "off"]);
    expect(off.code).toBe(0);
    expect(off.out).toContain("The cost report is already off.");
    expect(state.runs).toEqual([]);
  });

  it("refuses to turn the report on in an account that does not allow it, runs no update and exits 1 (CLOUD-SETUP-203)", async () => {
    state.check = { on: false, allowed: false, bootstrapPredates: false };
    const { code, err } = await run(["cloud", "cost", "report", "on"]);
    expect(code).toBe(1);
    expect(err).toContain("This AWS account does not allow cost reports.");
    expect(state.runs).toEqual([]);
  });

  it("names the bootstrap update on a bootstrap that predates the read, and exits 1", async () => {
    state.check = { on: true, allowed: null, bootstrapPredates: true };
    const { code, err } = await run(["cloud", "cost", "report", "off"]);
    expect(code).toBe(1);
    expect(err).toContain(
      "This deployment's bootstrap predates cost reads; run starkeep update --platform --bootstrap as the AWS account owner.",
    );
    expect(state.runs).toEqual([]);
  });

  it("ends with the refusal when the update's report creation fails, and exits 1 (CLOUD-SETUP-205)", async () => {
    state.check = { on: false, allowed: true, bootstrapPredates: false };
    state.runError = new CliError(
      "This AWS account does not allow cost reports.",
      1,
      "COST_REPORT_DENIED",
    );
    const { code, err, out } = await run(["cloud", "cost", "report", "on"]);
    expect(code).toBe(1);
    expect(err).toContain("This AWS account does not allow cost reports.");
    expect(out).not.toContain("The cost report is on.");
  });

  it.each([
    ["on", "Rate exceeded"],
    ["off", "AWS did not answer in time."],
  ] as const)(
    "says it could not check the report when the check fails, runs no update and exits 1 (report %s, CLOUD-SETUP-208)",
    async (value, reason) => {
      state.checkError = new Error(reason);
      const { code, err, out } = await run(["cloud", "cost", "report", value]);
      expect(code).toBe(1);
      expect(err).toContain(`Could not check the cost report: ${reason}`);
      expect(out).not.toContain(`The cost report is ${value}.`);
      expect(state.runs).toEqual([]);
    },
  );

  it.each(["on", "off"] as const)(
    "refuses to turn the report %s while another cloud data server update runs, runs no update and exits 1 (CLOUD-SETUP-209)",
    async (value) => {
      state.check = { on: value === "off", allowed: true, bootstrapPredates: false };
      busySlot("cloud data server install");
      const { code, err, out } = await run(["cloud", "cost", "report", value]);
      expect(code).toBe(1);
      expect(err).toContain(
        "Another cloud install is running (cloud data server install). Try again once it ends.",
      );
      expect(out).not.toContain(`The cost report is ${value}.`);
      expect(state.runs).toEqual([]);
    },
  );

  it("still says the report's state while another update runs", async () => {
    busySlot("cloud data server install");
    const shown = await run(["cloud", "cost", "report"]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("The cost report is on.");
  });

  it("says the update also deploys this checkout when the cloud runs other code", async () => {
    state.platform = {
      kind: "behind",
      record: { commit: "abcdef12", dirty: false, branch: "main" },
      cloudLacks: [{ commit: "c", subject: "s" }],
    };
    const { out } = await run(["cloud", "cost", "report", "off"]);
    expect(out).toContain("The update also deploys this checkout's cloud data server");
    expect(state.runs).toHaveLength(1);
  });

  it("refuses a value other than on or off as a usage error", async () => {
    const { code, err } = await run(["cloud", "cost", "report", "maybe"]);
    expect(code).toBe(2);
    expect(err).toContain("cost report takes on, off, or nothing.");
    expect(state.runs).toEqual([]);
  });

  it("gives a script the state and whether it changed", async () => {
    state.check = { on: false, allowed: true, bootstrapPredates: false };
    const shown = await run(["cloud", "cost", "report", "--json"]);
    expect(shown.result).toMatchObject({
      type: "result",
      ok: true,
      data: { costReport: "off", changed: false },
    });
    const turned = await run(["cloud", "cost", "report", "on", "--json"]);
    expect(turned.result).toMatchObject({ ok: true, data: { costReport: "on", changed: true } });
  });
});
