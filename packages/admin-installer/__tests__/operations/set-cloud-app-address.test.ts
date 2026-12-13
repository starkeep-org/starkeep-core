/** `setCloudAppAddressOp`: moving an installed web app between addresses (APP-LIFE-292). */
import { describe, expect, it } from "vitest";
import { setCloudAppAddressOp } from "../../src/operations/set-cloud-app-address.js";
import type { OwnAddressReadiness } from "../../src/own-address-readiness.js";
import type { OwnAddressStore } from "../../src/own-address-sync.js";
import type { InstalledApp } from "../../src/registry.js";
import { INSTALLED_CONFIG, starkeepDirWith, testContext, withCode } from "./helpers.js";

const STORE = "arn:aws:cloudfront::123456789012:key-value-store/abc";
const DOMAIN_STATUS = {
  name: "cloud.example.com",
  mode: "route53",
  status: "active",
  hostedZoneId: "Z1",
  aliasTarget: "d123.cloudfront.net",
  wildcard: true,
};
const ON_DOMAIN = {
  ...INSTALLED_CONFIG,
  publicBaseUrl: "https://cloud.example.com",
  ownAddressStoreArn: STORE,
  customDomainStatus: DOMAIN_STATUS,
};

function setup(
  options: {
    config?: Record<string, unknown>;
    app?: Partial<InstalledApp> | null;
    foreignRecords?: (opts: { name: string }) => Promise<string[]>;
    readiness?: OwnAddressReadiness;
  } = {},
) {
  const entries = new Map<string, string>();
  const store: OwnAddressStore = {
    get: async (k) => entries.get(k),
    put: async (k, v) => void entries.set(k, v),
    delete: async (k) => void entries.delete(k),
    update: async (k, decide) => {
      const current = entries.get(k);
      const next = await decide(current);
      if (next !== undefined && next !== current) entries.set(k, next);
    },
  };
  const recorded: { choice?: unknown; ownAddress?: unknown } = {};
  const app: InstalledApp | null =
    options.app === null
      ? null
      : {
          appId: "dice",
          version: "1.0.0",
          name: "Dice",
          installedAt: "",
          updatedAt: "",
          webApp: true,
          mobileApp: false,
          addressChoice: null,
          ownAddress: null,
          ...options.app,
        };
  let closed = 0;
  const t = testContext(starkeepDirWith(options.config ?? ON_DOMAIN), {
    ownAddressStore: store,
    // This computer holds the app's folder at the commit the cloud runs.
    appReadiness: async () => options.readiness ?? { state: "ready", version: "0.17.0" },
    ...(options.foreignRecords ? { findForeignRecords: options.foreignRecords } : {}),
    createDsqlRegistry: (() => ({
      listInstalledApps: async () => (app ? [app] : []),
      recordAddressChoice: async (_id: string, choice: unknown) => void (recorded.choice = choice),
      recordOwnAddress: async (_id: string, host: unknown) => void (recorded.ownAddress = host),
      close: async () => void closed++,
    })) as never,
  });
  return { t, entries, recorded, closed: () => closed };
}

describe("setCloudAppAddressOp", () => {
  it("moves a shared-address app to its own address, and says members sign in again", async () => {
    const { t, entries, recorded } = setup();
    const result = await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit);
    expect(result).toEqual({
      appId: "dice",
      choice: "own",
      ownAddress: "dice.cloud.example.com",
      url: "https://dice.cloud.example.com/apps/dice",
    });
    expect(entries.get("app:dice")).toBe("dice.cloud.example.com");
    expect(recorded).toEqual({ choice: "own", ownAddress: "dice.cloud.example.com" });
    expect(t.progress()).toContain("sign in to dice once more");
  });

  it("moves an own-address app back to the shared address, whose old name then forwards", async () => {
    const { t, entries, recorded } = setup({
      app: { addressChoice: "own", ownAddress: "dice.cloud.example.com" },
    });
    const result = await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "shared" }, t.emit);
    expect(result.url).toBe("https://cloud.example.com/apps/dice");
    expect(entries.get("app:dice")).toBe("shared");
    expect(recorded).toEqual({ choice: "shared", ownAddress: null });
  });

  it("keeps the choice when the store write fails, so the next platform update applies it", async () => {
    const { t, recorded } = setup({
      app: { addressChoice: "own", ownAddress: "dice.cloud.example.com" },
    });
    t.ctx.overrides!.ownAddressStore = {
      get: async () => "dice.cloud.example.com",
      put: async () => {
        throw new Error("store unavailable");
      },
      delete: async () => {},
      update: async () => {
        throw new Error("store unavailable");
      },
    };
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "shared" }, t.emit),
    ).rejects.toThrow("store unavailable");
    expect(recorded).toEqual({ choice: "shared" });
  });

  it("returns an app to the default, which is its own address on a custom domain", async () => {
    const { t, recorded } = setup({ app: { addressChoice: "shared" } });
    await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "default" }, t.emit);
    expect(recorded).toEqual({ choice: null, ownAddress: "dice.cloud.example.com" });
  });

  it("refuses an own address for a site-only app, and writes nothing (SITES-039)", async () => {
    const { t, entries, recorded } = setup({ app: { siteOnly: true } });
    const refused = setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit);
    await expect(refused).rejects.toEqual(withCode("INVALID_INPUT"));
    await expect(refused).rejects.toThrow(
      "dice has only a public site, which answers on the main address.",
    );
    expect(entries.size).toBe(0);
    expect(recorded).toEqual({});
  });

  it("keeps a site-only app on the shared address when it returns to the default (SITES-039)", async () => {
    const { t, entries, recorded } = setup({ app: { siteOnly: true, addressChoice: "shared" } });
    await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "default" }, t.emit);
    expect(entries.get("app:dice")).toBe("shared");
    expect(recorded).toEqual({ choice: null, ownAddress: null });
  });

  it("says so when the app already answers there", async () => {
    const { t } = setup({ app: { ownAddress: "dice.cloud.example.com" } });
    await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit);
    expect(t.progress()).toContain("already answers at https://dice.cloud.example.com/apps/dice");
  });

  it("refuses a move to an own address that a Route53 record at <appId>.<domain> hides", async () => {
    const shadow = "CNAME dice.cloud.example.com (elsewhere.example.net)";
    const { t, entries, recorded } = setup({
      foreignRecords: async ({ name }) => (name === "dice.cloud.example.com" ? [shadow] : []),
    });
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit),
    ).rejects.toThrow(`Route53 already has ${shadow}`);
    expect(entries.size).toBe(0);
    expect(recorded).toEqual({});
  });

  it("refuses an own address for an app on an app client from before own addresses, and changes nothing (APP-LIFE-341)", async () => {
    const { t, entries, recorded } = setup({
      readiness: { state: "not-ready", version: "0.12.0" },
    });
    const move = setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit);
    await expect(move).rejects.toThrow(
      "dice cannot answer on its own address: its @starkeep/app-client 0.12.0 cannot sign members in there. Rebuild it on 0.16.0 or later.",
    );
    await expect(move).rejects.toEqual(withCode("REFUSED"));
    expect(entries.size).toBe(0);
    expect(recorded).toEqual({});
  });

  it("refuses an own address for an app whose code this computer cannot check, and names the command that checks it", async () => {
    const { t, entries } = setup({ readiness: { state: "unknown" } });
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit),
    ).rejects.toThrow(
      "dice keeps its address until `starkeep update dice --cloud --own-address` checks its code.",
    );
    expect(entries.size).toBe(0);
  });

  it("keeps an app on an old app client on the shared address when it returns to the default, and says why", async () => {
    const { t, entries, recorded } = setup({
      app: { addressChoice: "shared" },
      readiness: { state: "not-ready", version: "0.12.0" },
    });
    const result = await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "default" }, t.emit);
    expect(result.ownAddress).toBeNull();
    expect(entries.get("app:dice")).toBe("shared");
    expect(recorded).toEqual({ choice: null, ownAddress: null });
    expect(t.progress()).toContain(
      "dice stays on the shared address: its @starkeep/app-client 0.12.0 cannot sign members in on an own address. Rebuild it on 0.16.0 or later.",
    );
  });

  it("refuses an own address the cloud cannot serve, before signing in", async () => {
    const { t, entries } = setup({
      config: { ...INSTALLED_CONFIG, ownAddressStoreArn: STORE },
    });
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit),
    ).rejects.toEqual(withCode("REFUSED"));
    expect(entries.size).toBe(0);
  });

  it("refuses on a cloud data server that predates the store", async () => {
    const { t } = setup({ config: INSTALLED_CONFIG });
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "shared" }, t.emit),
    ).rejects.toEqual(withCode("REFUSED"));
  });

  it("refuses an app without a web app in the cloud, and closes the registry", async () => {
    const { t, entries, closed } = setup({ app: { webApp: false } });
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "shared" }, t.emit),
    ).rejects.toEqual(withCode("INVALID_INPUT"));
    expect(entries.size).toBe(0);
    expect(closed()).toBe(1);
  });

  it("refuses an unknown address", async () => {
    const { t } = setup();
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "elsewhere" as never }, t.emit),
    ).rejects.toEqual(withCode("INVALID_INPUT"));
  });
});
