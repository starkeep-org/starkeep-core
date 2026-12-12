/**
 * `starkeep update --cleanup`: the question and the refusals around the
 * deletion of the old layout's originals (STA-295). The cloud's runs and its
 * database are stood in for.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-cleanup-"));
process.env.STARKEEP_DIR = dir;

const state = vi.hoisted(() => ({
  runs: [] as { name: string; input: Record<string, unknown> }[],
  survey: {} as { files: number; bytes: number; archivedKeys: string[]; withoutCopy: number },
}));
vi.mock("../src/cloud", async (original) => ({
  ...(await original<typeof import("../src/cloud")>()),
  runCloud: async (_io: unknown, run: { name: string; input: Record<string, unknown> }) => {
    state.runs.push({ name: run.name, input: run.input });
    return run.name === "survey-old-layout"
      ? state.survey
      : { deleted: 1204, copied: 0, withoutCopy: 0 };
  },
}));

const { main } = await import("../src/main");
const { currentLedger, fakeCloudDatabase } = await import("./fake-cloud-database");

async function cleanup(argv: string[] = [], answers?: string[]) {
  let out = "";
  const code = await main(["update", "--cleanup", ...argv], {
    cwd: dir,
    interactive: answers !== undefined,
    ...(answers ? { answers } : {}),
    stdout: (t: string) => void (out += t),
    stderr: (t: string) => void (out += t),
  });
  return { code, out };
}
const names = () => state.runs.map((r) => r.name);

beforeEach(() => {
  state.runs = [];
  state.survey = { files: 1204, bytes: 3_456_000_000, archivedKeys: [], withoutCopy: 0 };
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      stackPrefix: "sk",
      userPoolId: "us-east-2_abc",
      apiGatewayUrl: "https://c.example",
      auroraEndpoint: "abc.dsql.us-east-2.on.aws",
    }),
  );
});

describe("starkeep update --cleanup", () => {
  it("says what it deletes, deletes after a yes, and names the bootstrap update (CLOUD-SETUP-224)", async () => {
    const { code, out } = await cleanup([], ["y"]);
    expect(out).toContain("The cleanup deletes 1,204 files (3.5 GB) under shared/.\n");
    expect(out).toContain("Delete them? They can be recovered for 30 days. [y/N]");
    expect(state.runs).toEqual([
      { name: "survey-old-layout", input: { forCleanUp: true } },
      { name: "clean-up-old-layout", input: { confirmed: true } },
    ]);
    expect(out.trimEnd()).toMatch(
      /Next: run `starkeep update --bootstrap` to remove shared\/ from the permission boundaries\.$/,
    );
    expect(code).toBe(0);
  });

  it.each([
    [1, "1 of them has no copy, because no record names it."],
    [12, "12 of them have no copy, because no record names them."],
  ])("says before the question that %i files have no copy", async (withoutCopy, line) => {
    state.survey.withoutCopy = withoutCopy;
    const { out } = await cleanup([], ["n"]);
    expect(out).toContain(`under shared/. ${line}\n`);
    expect(names()).toEqual(["survey-old-layout"]);
  });

  it("deletes nothing after a no, and exits 1", async () => {
    const { code, out } = await cleanup([], ["n"]);
    expect(out).toContain("The cleanup was declined. Nothing was deleted.");
    expect(names()).toEqual(["survey-old-layout"]);
    expect(code).toBe(1);
  });

  it("finishes a cleanup that stopped after its last delete, without a question", async () => {
    state.survey = { files: 0, bytes: 0, archivedKeys: [], withoutCopy: 0 };
    const { code } = await cleanup();
    expect(names()).toEqual(["survey-old-layout", "clean-up-old-layout"]);
    expect(code).toBe(0);
  });

  it.each([
    ["the upgrade has not run", () => void (fakeCloudDatabase.ledger = currentLedger([]))],
    [
      "an update has not finished",
      () =>
        void (fakeCloudDatabase.maintenance = {
          upgradingSince: "2026-12-11T00:00:00Z",
          migrationId: "0002_common_data",
          build: "abc",
        }),
    ],
  ])("refuses while %s (CLOUD-SETUP-225)", async (_, given) => {
    given();
    const { code, out } = await cleanup(["--yes"]);
    expect(out).toContain(
      "Nothing to clean up yet: the cloud has not finished the move to the common data layout.",
    );
    expect(names()).toEqual([]);
    expect(code).toBe(1);
  });

  it("says that nothing is left on a cloud that never held the old layout (MIGRATE-030)", async () => {
    fakeCloudDatabase.ledger = [
      ...currentLedger(),
      ...currentLedger([{ id: "cleanup/0002_common_data", kind: "additive" }]),
    ];
    const { code, out } = await cleanup();
    expect(out).toContain(
      "Nothing to clean up: the cloud never held the old layout, or the cleanup already ran.",
    );
    expect(names()).toEqual([]);
    expect(code).toBe(0);
  });

  it.each([[["--platform"]], [["photos"]], [["--cloud"]]])("goes alone: %j", async (others) => {
    const { code, out } = await cleanup(others);
    expect(out).toContain("--cleanup updates nothing, so it goes alone or with --yes.");
    expect(code).toBe(2);
  });
});
