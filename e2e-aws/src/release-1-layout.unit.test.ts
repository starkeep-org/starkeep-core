import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  release1Checkout,
  release1LayoutProblems,
  type Release1LayoutReads,
} from "./release-1-layout.js";

/** A stack on release 1's layout, with `change` applied. */
function stack(
  change: Partial<Omit<Release1LayoutReads, "stackPrefix">> = {},
): Release1LayoutReads {
  return {
    stackPrefix: "sktestunit",
    hasBootstrapStack: async () => true,
    gatewayUrl: () => "https://gateway.invalid",
    syncProtocolVersion: async () => 1,
    objectsUnderNewLayout: async () => 0,
    migrationLedger: async () => ["0001_baseline"],
    ...change,
  };
}

describe("the conditions of release 1's layout", () => {
  it("finds nothing wrong with a stack on release 1's layout", async () => {
    expect(await release1LayoutProblems(stack())).toEqual([]);
  });

  it("names each failed condition alone", async () => {
    const cases: Array<[Partial<Omit<Release1LayoutReads, "stackPrefix">>, string]> = [
      [{ hasBootstrapStack: async () => false }, "sktestunit has no bootstrap stack."],
      [
        { gatewayUrl: () => undefined },
        "The saved configuration of sktestunit names no gateway address.",
      ],
      [{ syncProtocolVersion: async () => 2 }, "The cloud answers sync protocol version 2, not 1."],
      [
        { objectsUnderNewLayout: async () => 1 },
        "The bucket holds objects under common-data/, the common data layout's prefix.",
      ],
      [
        { migrationLedger: async () => ["0001_baseline", "0002_common_data"] },
        "The migration ledger holds 0001_baseline, 0002_common_data, not 0001_baseline alone.",
      ],
    ];
    for (const [change, problem] of cases) {
      expect(await release1LayoutProblems(stack(change))).toEqual([problem]);
    }
  });

  it("reads nothing of the cloud when the stack holds none", async () => {
    const read = () => {
      throw new Error("the check read a cloud that does not exist");
    };
    const problems = await release1LayoutProblems(
      stack({
        hasBootstrapStack: async () => false,
        gatewayUrl: () => undefined,
        syncProtocolVersion: read,
        objectsUnderNewLayout: read,
        migrationLedger: read,
      }),
    );
    expect(problems).toHaveLength(2);
  });
});

describe("the checkout of release 1", () => {
  it("resolves a checkout against the repository root, and refuses a folder without one", () => {
    const root = mkdtempSync(join(tmpdir(), "release-1-"));
    try {
      mkdirSync(join(root, "release-1", "apps", "local-data-server"), { recursive: true });
      writeFileSync(join(root, "release-1", "apps", "local-data-server", "server.ts"), "");
      mkdirSync(join(root, "empty"));

      expect(release1Checkout("release-1", root)).toBe(join(root, "release-1"));
      expect(() => release1Checkout("empty", root)).toThrow(
        "STARKEEP_AWS_RELEASE_1_DIR=empty holds no Starkeep checkout.",
      );
      expect(() => release1Checkout(undefined, root)).toThrow(
        "STARKEEP_AWS_RELEASE_1_DIR is not set.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
