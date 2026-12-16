/**
 * `setCloudAppAddressOp`: moving an installed web app between addresses
 * (APP-LIFE-292). The move records the address, then publishes the edge's
 * address map through a fake CloudFront and waits for the distribution
 * (STA-409).
 */
import { describe, expect, it } from "vitest";
import { setCloudAppAddressOp } from "../../src/operations/set-cloud-app-address.js";
import type { OwnAddressReadiness } from "../../src/own-address-readiness.js";
import type { InstalledApp, OwnAddressRow } from "../../src/registry.js";
import { FakeCloudFront } from "../helpers/fake-cloudfront.js";
import {
  fullAddressRows,
  INSTALLED_CONFIG,
  starkeepDirWith,
  testContext,
  withCode,
} from "./helpers.js";

const STORE = "arn:aws:cloudfront::123456789012:key-value-store/abc";
const ROUTER = "sktest-signed-out-redirect";
/** Apps on their own addresses that leave no room for "dice" on its own. */
const FULL = fullAddressRows("dice", "cloud.example.com");
const NO_ROOM =
  "dice did not move, and nothing changed. " +
  "The cloud's edge has no room for more web apps. This limit was anticipated. " +
  "Contact the maintainer, or file an issue at https://github.com/starkeep-org/starkeep-core/issues, " +
  "and the maintainers will resolve it.\nAs a quick workaround, uninstall a web app.";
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
  distributionId: "E1DIST",
  cloudfrontDomain: "d123.cloudfront.net",
  customDomainStatus: DOMAIN_STATUS,
};

function setup(
  options: {
    config?: Record<string, unknown>;
    app?: Partial<InstalledApp> | null;
    foreignRecords?: (opts: { name: string }) => Promise<string[]>;
    readiness?: OwnAddressReadiness;
    others?: OwnAddressRow[];
  } = {},
) {
  const cf = new FakeCloudFront("sktest");
  const recorded: { choice?: unknown; ownAddress?: unknown } = {};
  const moves: unknown[] = [];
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
    edgeCloudFront: cf,
    edgeWait: { sleep: async () => {}, fetch: cf.edgeFetch },
    // This computer holds the app's folder at the commit the cloud runs.
    appReadiness: async () => options.readiness ?? { state: "ready", version: "0.17.0" },
    ...(options.foreignRecords ? { findForeignRecords: options.foreignRecords } : {}),
    createDsqlRegistry: (() => ({
      listInstalledApps: async () => (app ? [app] : []),
      recordAddressChoice: async (_id: string, choice: unknown) => void (recorded.choice = choice),
      recordOwnAddress: async (_id: string, host: string | null, movedAt?: Date) => {
        recorded.ownAddress = host;
        moves.push(movedAt);
      },
      ownAddressRows: async () => [
        ...(options.others ?? []),
        ...(app
          ? [
              {
                appId: app.appId,
                ownAddress:
                  "ownAddress" in recorded
                    ? (recorded.ownAddress as string | null)
                    : app.ownAddress,
                movedAt: null,
              },
            ]
          : []),
      ],
      close: async () => void closed++,
    })) as never,
  });
  /** The map line the live router carries. */
  const line = () => cf.liveLine(ROUTER);
  return { t, cf, line, recorded, moves, closed: () => closed };
}

describe("setCloudAppAddressOp", () => {
  it("moves a shared-address app to its own address, and says members sign in again", async () => {
    const { t, cf, line, recorded, moves } = setup();
    const result = await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit);
    expect(result).toEqual({
      appId: "dice",
      choice: "own",
      ownAddress: "dice.cloud.example.com",
      url: "https://dice.cloud.example.com/apps/dice",
    });
    expect(line()).toBe('var OWN=",dice,",SHARED=",",MOVED={};');
    expect(recorded).toEqual({ choice: "own", ownAddress: "dice.cloud.example.com" });
    // A move records its time, and the command waits for the edge.
    expect(moves).toEqual([expect.any(Date)]);
    // The wait read the live maps and asked the nearest edge.
    expect(cf.calls.slice(-2)).toEqual(["GetFunction", "GetFunction"]);
    expect(cf.edgeRequests).toHaveLength(2);
    expect(cf.calls.some((c) => /KeyValueStore|Key$/.test(c))).toBe(false);
    expect(t.progress()).toContain("sign in to dice once more");
  });

  it("moves an own-address app back to the shared address, whose old name then forwards", async () => {
    const { t, line, recorded } = setup({
      app: { addressChoice: "own", ownAddress: "dice.cloud.example.com" },
    });
    const result = await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "shared" }, t.emit);
    expect(result.url).toBe("https://cloud.example.com/apps/dice");
    expect(line()).toBe('var OWN=",",SHARED=",dice,",MOVED={};');
    expect(recorded).toEqual({ choice: "shared", ownAddress: null });
  });

  it("keeps the record when the publish fails, so the next write or platform update publishes it", async () => {
    const { t, cf, recorded } = setup({
      app: { addressChoice: "own", ownAddress: "dice.cloud.example.com" },
    });
    cf.send = async () => {
      throw new Error("CloudFront unavailable");
    };
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "shared" }, t.emit),
    ).rejects.toThrow("CloudFront unavailable");
    expect(recorded).toEqual({ choice: "shared", ownAddress: null });
  });

  it("returns an app to the default, which is its own address on a custom domain", async () => {
    const { t, recorded } = setup({ app: { addressChoice: "shared" } });
    await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "default" }, t.emit);
    expect(recorded).toEqual({ choice: null, ownAddress: "dice.cloud.example.com" });
  });

  it("refuses an own address for a site-only app, and writes nothing (SITES-039)", async () => {
    const { t, cf, line, recorded } = setup({ app: { siteOnly: true } });
    const refused = setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit);
    await expect(refused).rejects.toEqual(withCode("INVALID_INPUT"));
    await expect(refused).rejects.toThrow(
      "dice has only a public site, which answers on the main address.",
    );
    expect(cf.calls).toEqual([]);
    expect(recorded).toEqual({});
  });

  it("keeps a site-only app on the shared address when it returns to the default (SITES-039)", async () => {
    const { t, cf, line, recorded } = setup({ app: { siteOnly: true, addressChoice: "shared" } });
    await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "default" }, t.emit);
    expect(line()).toBe('var OWN=",",SHARED=",dice,",MOVED={};');
    expect(recorded).toEqual({ choice: null, ownAddress: null });
  });

  it("says so when the app already answers there", async () => {
    const { t } = setup({ app: { ownAddress: "dice.cloud.example.com" } });
    await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit);
    expect(t.progress()).toContain("already answers at https://dice.cloud.example.com/apps/dice");
  });

  it("refuses a move to an own address that a Route53 record at <appId>.<domain> hides", async () => {
    const shadow = "CNAME dice.cloud.example.com (elsewhere.example.net)";
    const { t, cf, line, recorded } = setup({
      foreignRecords: async ({ name }) => (name === "dice.cloud.example.com" ? [shadow] : []),
    });
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit),
    ).rejects.toThrow(`Route53 already has ${shadow}`);
    expect(cf.calls).toEqual([]);
    expect(recorded).toEqual({});
  });

  it("refuses an own address for an app on an app client from before own addresses, and changes nothing (APP-LIFE-341)", async () => {
    const { t, cf, line, recorded } = setup({
      readiness: { state: "not-ready", version: "0.12.0" },
    });
    const move = setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit);
    await expect(move).rejects.toThrow(
      "dice cannot answer on its own address: its @starkeep/app-client 0.12.0 predates 0.16.0.",
    );
    await expect(move).rejects.toEqual(withCode("REFUSED"));
    expect(cf.calls).toEqual([]);
    expect(recorded).toEqual({});
  });

  it("refuses an own address for an app whose code this computer cannot check, and names the command that checks it", async () => {
    const { t, cf } = setup({ readiness: { state: "unknown" } });
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit),
    ).rejects.toThrow(
      "dice keeps its address until `starkeep update dice --cloud --own-address` checks its code.",
    );
    expect(cf.calls).toEqual([]);
  });

  it("keeps an app on an old app client on the shared address when it returns to the default, and says why", async () => {
    const { t, cf, line, recorded } = setup({
      app: { addressChoice: "shared" },
      readiness: { state: "not-ready", version: "0.12.0" },
    });
    const result = await setCloudAppAddressOp(t.ctx, { appId: "dice", address: "default" }, t.emit);
    expect(result.ownAddress).toBeNull();
    expect(line()).toBe('var OWN=",",SHARED=",dice,",MOVED={};');
    expect(recorded).toEqual({ choice: null, ownAddress: null });
    expect(t.progress()).toContain(
      "dice stays on the shared address: its @starkeep/app-client 0.12.0 predates 0.16.0.",
    );
  });

  it("refuses an own address the cloud cannot serve, before signing in", async () => {
    const { t, cf } = setup({
      config: { ...INSTALLED_CONFIG, distributionId: "E1DIST" },
    });
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit),
    ).rejects.toEqual(withCode("REFUSED"));
    expect(cf.calls).toEqual([]);
  });

  it("refuses on a cloud data server that predates own addresses", async () => {
    const { t } = setup({ config: INSTALLED_CONFIG });
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "shared" }, t.emit),
    ).rejects.toEqual(withCode("REFUSED"));
  });

  // APP-LIFE-384: the edge of a cloud from before STA-409 reads the old store.
  it("refuses on a cloud that still holds the old own-address store, before any change", async () => {
    const { t, cf, recorded } = setup({
      config: { ...ON_DOMAIN, distributionId: undefined, ownAddressStoreArn: STORE },
    });
    for (const address of ["own", "shared", "default"] as const) {
      const move = setCloudAppAddressOp(t.ctx, { appId: "dice", address }, t.emit);
      await expect(move).rejects.toEqual(withCode("REFUSED"));
      await expect(move).rejects.toThrow(
        "This cloud predates the current own addresses. Update the platform first: starkeep update --all.",
      );
    }
    expect(t.lanes).toEqual([]);
    expect(cf.calls).toEqual([]);
    expect(recorded).toEqual({});
  });

  // F141, APP-LIFE-385: the edge's functions hold at most 10 KB.
  it("refuses a move to an own address when the edge's map has no room, and changes nothing", async () => {
    const { t, cf, recorded } = setup({ others: FULL });
    const move = setCloudAppAddressOp(t.ctx, { appId: "dice", address: "own" }, t.emit);
    await expect(move).rejects.toEqual(withCode("REFUSED"));
    await expect(move).rejects.toThrow(NO_ROOM);
    expect(cf.calls).toEqual([]);
    expect(recorded).toEqual({});
  });

  it("refuses a move to the shared address too when the map has no room, since a move takes room", async () => {
    const { t, cf, recorded } = setup({
      app: { ownAddress: "dice.cloud.example.com" },
      others: FULL,
    });
    const move = setCloudAppAddressOp(t.ctx, { appId: "dice", address: "shared" }, t.emit);
    await expect(move).rejects.toEqual(withCode("REFUSED"));
    await expect(move).rejects.toThrow(NO_ROOM);
    expect(cf.calls).toEqual([]);
    expect(recorded).toEqual({});
  });

  it("refuses an app without a web app in the cloud, and closes the registry", async () => {
    const { t, cf, closed } = setup({ app: { webApp: false } });
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "shared" }, t.emit),
    ).rejects.toEqual(withCode("INVALID_INPUT"));
    expect(cf.calls).toEqual([]);
    expect(closed()).toBe(1);
  });

  it("refuses an unknown address", async () => {
    const { t } = setup();
    await expect(
      setCloudAppAddressOp(t.ctx, { appId: "dice", address: "elsewhere" as never }, t.emit),
    ).rejects.toEqual(withCode("INVALID_INPUT"));
  });
});
