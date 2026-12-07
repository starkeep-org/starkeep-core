/**
 * The consent words for the permissions only a cloud install creates: the
 * public website, background jobs and the offline copy (F13a). A local install
 * shows none of them; a cloud install shows each, and the offline copy's lines
 * name the shared address's exposure.
 */
import { describe, expect, it } from "vitest";
import {
  cloudOnlyPermissions,
  consentDiffers,
  consentLines,
  offlineConsent,
  OFFLINE_COPY_CONSENT,
  SHARED_ADDRESS_COPY_CONSENT,
  SHARED_ADDRESS_MOVE_CONSENT,
  type ConsentManifest,
} from "../src/consent-text";

const offline: ConsentManifest = {
  id: "tally",
  name: "Tally",
  infraRequirements: {
    fileAccess: [{ types: ["image/png"], access: "read" }],
    offline: { replica: true },
  },
};

const everything: ConsentManifest = {
  id: "tally",
  name: "Tally",
  infraRequirements: {
    fileAccess: [{ types: ["image/png"], access: "read" }],
    publicSite: { bundleDir: "site" },
    jobs: [{ name: "digest", mode: "read", description: "Sends a digest." }],
    offline: { replica: true },
  },
};

const noInstall = { kind: "skip" } as const;

describe("offlineConsent (APP-LIFE-297)", () => {
  it("says the copy's sentence on an own address, and adds the exposure on the shared one", () => {
    expect(offlineConsent(offline, "own")).toEqual([OFFLINE_COPY_CONSENT]);
    expect(offlineConsent(offline, "shared")).toEqual([
      OFFLINE_COPY_CONSENT,
      SHARED_ADDRESS_COPY_CONSENT,
    ]);
    expect(OFFLINE_COPY_CONSENT).toBe(
      "Keeps a copy of your data for this app in each browser you use it in, so it works offline.",
    );
    expect(SHARED_ADDRESS_COPY_CONSENT).toBe(
      "Other apps on the shared address can read this copy.",
    );
    // The move question stands alone, so it names the copies itself (APP-LIFE-312).
    expect(SHARED_ADDRESS_MOVE_CONSENT).toBe(
      "Other apps on the shared address can read members' offline copies.",
    );
  });

  it("leaves out the exposure when no address is in view", () => {
    expect(offlineConsent(offline, undefined)).toEqual([OFFLINE_COPY_CONSENT]);
  });

  it("says nothing for an app without the copy, or with replica false", () => {
    expect(offlineConsent({ id: "dice", infraRequirements: {} }, "shared")).toEqual([]);
    expect(
      offlineConsent({ id: "dice", infraRequirements: { offline: { replica: false } } }, "shared"),
    ).toEqual([]);
  });
});

describe("cloudOnlyPermissions (APP-LIFE-311, APP-LIFE-097)", () => {
  it("names each permission only a cloud install creates", () => {
    expect(cloudOnlyPermissions(everything)).toEqual([
      "public-website",
      "background-jobs",
      "offline-copy",
    ]);
    expect(cloudOnlyPermissions(offline)).toEqual(["offline-copy"]);
  });

  it("names none for an app that asks only for files and public links", () => {
    expect(
      cloudOnlyPermissions({
        id: "dice",
        infraRequirements: {
          fileAccess: [{ types: ["image/png"], access: "read" }],
          publicSharing: true,
          jobs: [],
          offline: { replica: false },
        },
      }),
    ).toEqual([]);
  });
});

describe("consentLines", () => {
  // APP-LIFE-019, SITES-023
  it("leaves every cloud-only line out of a local install", () => {
    const text = consentLines(everything, noInstall, { target: "local" }).join("\n");
    expect(text).toContain("Tally asks for access to these files.");
    expect(text).not.toContain("Public website");
    expect(text).not.toContain("Background jobs");
    expect(text).not.toContain("Offline copy");
    expect(text).not.toContain(OFFLINE_COPY_CONSENT);
  });

  // APP-LIFE-297
  it("prints the offline lines under Offline copy: for a cloud install", () => {
    const shared = consentLines(offline, noInstall, { target: "cloud", address: "shared" });
    expect(shared.slice(-4)).toEqual([
      "",
      "Offline copy:",
      `  - ${OFFLINE_COPY_CONSENT}`,
      `  - ${SHARED_ADDRESS_COPY_CONSENT}`,
    ]);
    const own = consentLines(offline, noInstall, { target: "cloud", address: "own" });
    expect(own.slice(-3)).toEqual(["", "Offline copy:", `  - ${OFFLINE_COPY_CONSENT}`]);
  });

  it("shows the public website and the jobs for a cloud install", () => {
    const text = consentLines(everything, noInstall, { target: "cloud", address: "own" }).join(
      "\n",
    );
    expect(text).toContain("Public website: When installed in the cloud, Tally publishes");
    expect(text).toContain("Background jobs:\n  - digest: Sends a digest.");
  });
});

describe("consentDiffers on the offline copy (APP-LIFE-090)", () => {
  const without: ConsentManifest = { ...offline, infraRequirements: { fileAccess: [] } };
  const withCopy: ConsentManifest = {
    ...without,
    infraRequirements: { offline: { replica: true } },
  };

  it("asks again when an update adds or removes the copy", () => {
    expect(consentDiffers(without, withCopy)).toBe(true);
    expect(consentDiffers(withCopy, without)).toBe(true);
  });

  it("asks nothing when the copy stays, or replica false stands for no copy", () => {
    expect(consentDiffers(withCopy, { ...withCopy })).toBe(false);
    expect(
      consentDiffers(without, { ...without, infraRequirements: { offline: { replica: false } } }),
    ).toBe(false);
  });
});
