import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stackDatabase, type AwsJson } from "../stack-database.js";
import { emulatorCloud, emulatorsFile, writeEmulatorCloudRecord } from "./index.js";

describe("a test cloud prepared for emulators", () => {
  let dataDir: string;
  const record = {
    stackPrefix: "sktestunit",
    bundleSha256: "emulator-build",
    publicBaseUrl: "https://example.invalid",
    preparedAt: "2026-12-21T00:00:00Z",
  };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "emulator-cloud-"));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it("answers the preparation's record while the cloud runs the build it deployed", async () => {
    writeEmulatorCloudRecord({ dataDir }, record);
    await expect(
      emulatorCloud({ dataDir }, "sktestunit", "us-west-2", async () => "emulator-build"),
    ).resolves.toEqual(record);
  });

  it("names the missing preparation when no preparation ran", async () => {
    await expect(
      emulatorCloud({ dataDir }, "sktestunit", "us-west-2", async () => "emulator-build"),
    ).rejects.toThrow(
      `This test cloud is not prepared for emulators: ${emulatorsFile({ dataDir })} does not exist. Run STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktestunit`,
    );
  });

  it("names the missing preparation once the cloud runs another build, as after an ordinary update", async () => {
    writeEmulatorCloudRecord({ dataDir }, record);
    await expect(
      emulatorCloud({ dataDir }, "sktestunit", "us-west-2", async () => "ordinary-build"),
    ).rejects.toThrow(
      "This test cloud is not prepared for emulators: the cloud runs another build of the cloud data server than the preparation deployed.",
    );
  });

  it("names the missing preparation for a record of another prefix", async () => {
    writeFileSync(
      emulatorsFile({ dataDir }),
      JSON.stringify({ ...record, stackPrefix: "sktest95" }),
    );
    await expect(
      emulatorCloud({ dataDir }, "sktestunit", "us-west-2", async () => "emulator-build"),
    ).rejects.toThrow("names sktest95");
  });
});

describe("a stack's database", () => {
  const CLUSTERS = {
    clusters: [
      { identifier: "other", arn: "arn:other" },
      { identifier: "untagged", arn: "arn:untagged" },
      { identifier: "mine", arn: "arn:mine" },
    ],
  };
  const TAGS: Record<string, Record<string, string>> = {
    "arn:other": { "starkeep:appId": "cloud-data-server", "starkeep:stackPrefix": "sktest95" },
    "arn:untagged": {},
    "arn:mine": { "starkeep:appId": "cloud-data-server", "starkeep:stackPrefix": "sktestunit" },
  };
  const aws =
    (protectedCluster: boolean): AwsJson =>
    async (args) => {
      if (args[1] === "list-clusters") return CLUSTERS;
      if (args[1] === "list-tags-for-resource") return { tags: TAGS[args[3]!] };
      if (args[1] === "get-cluster") return { deletionProtectionEnabled: protectedCluster };
      throw new Error(`unexpected ${args.join(" ")}`);
    };

  it("finds the cluster tagged with the stack's prefix, and reads its deletion protection", async () => {
    await expect(stackDatabase("sktestunit", "us-west-2", aws(true))).resolves.toEqual({
      identifier: "mine",
      deletionProtectionEnabled: true,
      tags: TAGS["arn:mine"],
    });
  });

  it("finds the protected database when another one also carries the stack's prefix (APP-DEV-462)", async () => {
    const tags = TAGS["arn:mine"]!;
    for (const order of [
      ["leftover", "live"],
      ["live", "leftover"],
    ]) {
      const both: AwsJson = async (args) => {
        if (args[1] === "list-clusters")
          return { clusters: order.map((id) => ({ identifier: id, arn: `arn:${id}` })) };
        if (args[1] === "list-tags-for-resource") return { tags };
        return { deletionProtectionEnabled: args[3] === "live" };
      };
      await expect(stackDatabase("sktestunit", "us-west-2", both), order.join()).resolves.toEqual({
        identifier: "live",
        deletionProtectionEnabled: true,
        tags,
      });
    }
  });

  it("answers undefined for a stack without a database", async () => {
    await expect(stackDatabase("sktestnone", "us-west-2", aws(false))).resolves.toBeUndefined();
  });
});
