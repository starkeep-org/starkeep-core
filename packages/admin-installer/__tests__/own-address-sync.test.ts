/**
 * Which address each cloud web app answers on, and how the platform's sync
 * records it (STA-95, then STA-409). The registry here is an in-memory list
 * of rows with the registry's conditional write; the edge's map comes from
 * the same rows in edge-address-map.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({
  resolveCname: vi.fn<(name: string) => Promise<string[]>>(),
  resolve4: vi.fn<(name: string) => Promise<string[]>>(),
  reverse: vi.fn<(address: string) => Promise<string[]>>(),
}));
vi.mock("node:dns", () => ({ promises: dns }));

import {
  effectiveOwnAddress,
  servableOwnAddress,
  syncAllAddresses,
  type AddressChoice,
  type AddressDeployment,
} from "../src/own-address-sync";

const ACTIVE = {
  name: "cloud.example.com",
  mode: "route53" as const,
  status: "active" as const,
  aliasTarget: "d123.cloudfront.net",
  wildcard: true,
};
const onDomain: AddressDeployment = { customDomainStatus: ACTIVE };
const cloudfrontOnly: AddressDeployment = {};
/** An external domain whose wildcard name only DNS can confirm. */
const onExternal: AddressDeployment = { customDomainStatus: { ...ACTIVE, mode: "external" } };

/** A resolver error as `node:dns` rejects with it. */
function dnsError(code: string): Error {
  return Object.assign(new Error(`query ${code} dice.cloud.example.com`), { code });
}

beforeEach(() => {
  dns.resolveCname.mockReset();
  dns.resolve4.mockReset();
  dns.reverse.mockReset();
});

describe("the effective address", () => {
  it("follows the default: own on a custom domain, shared without one", async () => {
    expect(await effectiveOwnAddress("dice", null, onDomain)).toBe("dice.cloud.example.com");
    expect(await effectiveOwnAddress("dice", null, cloudfrontOnly)).toBeNull();
  });

  it("keeps a shared choice on a custom domain", async () => {
    expect(await effectiveOwnAddress("dice", "shared", onDomain)).toBeNull();
  });

  it("answers on the shared address for an own choice the cloud cannot serve", async () => {
    expect(await effectiveOwnAddress("dice", "own", cloudfrontOnly)).toBeNull();
    const noWildcard = { customDomainStatus: { ...ACTIVE, wildcard: false } };
    expect(await effectiveOwnAddress("dice", "own", noWildcard)).toBeNull();
  });

  it("names the record that keeps the wildcard name out (CLOUD-SETUP-177)", async () => {
    const blocked = {
      customDomainStatus: {
        ...ACTIVE,
        wildcard: false,
        wildcardRecord: "CNAME *.cloud.example.com (other.example.net)",
      },
    };
    expect(await effectiveOwnAddress("dice", null, blocked)).toBeNull();
    expect(await servableOwnAddress("dice", blocked)).toEqual({
      refusal:
        "Route53 already has CNAME *.cloud.example.com (other.example.net), which the cloud " +
        "did not create. Remove it and update the cloud to give apps their own addresses.",
    });
  });

  it("asks DNS on an external domain, and serves the own address once it points at the cloud", async () => {
    const external = { ...ACTIVE, mode: "external" as const };
    const asked: string[] = [];
    const deployment = (answer: boolean): AddressDeployment => ({
      customDomainStatus: external,
      pointsAt: async (host) => {
        asked.push(host);
        return answer;
      },
    });
    expect(await effectiveOwnAddress("dice", null, deployment(false))).toBeNull();
    expect(await effectiveOwnAddress("dice", null, deployment(true))).toBe(
      "dice.cloud.example.com",
    );
    expect(asked).toEqual(["dice.cloud.example.com", "dice.cloud.example.com"]);
  });
});

describe("the DNS check on an external domain", () => {
  it("refuses when the wildcard name has no record", async () => {
    dns.resolveCname.mockRejectedValue(dnsError("ENODATA"));
    dns.resolve4.mockRejectedValue(dnsError("ENOTFOUND"));
    const servable = await servableOwnAddress("dice", onExternal);
    expect(servable).toEqual({ refusal: expect.stringContaining("does not point at the cloud") });
  });

  it("reports a lookup that could not answer, rather than a name that does not point", async () => {
    dns.resolveCname.mockRejectedValue(dnsError("ETIMEOUT"));
    dns.resolve4.mockRejectedValue(dnsError("ETIMEOUT"));
    const servable = await servableOwnAddress("dice", onExternal);
    expect(servable).toEqual({
      refusal: expect.stringContaining("Could not check that dice.cloud.example.com points"),
      unchecked: true,
    });
    await expect(effectiveOwnAddress("dice", null, onExternal)).rejects.toThrow(/Could not check/);
  });

  it("keeps a shared choice without asking DNS", async () => {
    expect(await effectiveOwnAddress("dice", "shared", onExternal)).toBeNull();
    expect(dns.resolveCname).not.toHaveBeenCalled();
  });
});

describe("the platform's sync (APP-LIFE-294, APP-LIFE-295)", () => {
  interface AddressedApp {
    appId: string;
    webApp: boolean;
    addressChoice: AddressChoice | null;
    ownAddress: string | null;
    siteOnly?: true;
  }

  /**
   * The registry as the sync reads and writes it. `record` writes only over
   * the choice and the address the sync read, as `recordSyncedAddress` does.
   */
  function registryOf(rows: AddressedApp[]) {
    const recorded: Record<string, string | null> = {};
    return {
      recorded,
      rows,
      sync: {
        appIds: rows.filter((r) => r.webApp).map((r) => r.appId),
        recorded: async (appId: string) => {
          const row = rows.find((r) => r.appId === appId);
          return row
            ? {
                choice: row.addressChoice,
                ownAddress: row.ownAddress,
                ...(row.siteOnly ? { siteOnly: row.siteOnly } : {}),
              }
            : null;
        },
        record: async (
          appId: string,
          read: { choice: AddressChoice | null; ownAddress: string | null },
          ownAddress: string | null,
        ) => {
          const row = rows.find((r) => r.appId === appId);
          if (!row || row.addressChoice !== read.choice || row.ownAddress !== read.ownAddress) {
            return false;
          }
          row.ownAddress = ownAddress;
          recorded[appId] = ownAddress;
          return true;
        },
      },
    };
  }

  const apps = (): AddressedApp[] => [
    { appId: "dice", webApp: true, addressChoice: null, ownAddress: null },
    { appId: "notes", webApp: true, addressChoice: "own", ownAddress: null },
    { appId: "chess", webApp: true, addressChoice: "shared", ownAddress: null },
    { appId: "starkeep-drive", webApp: false, addressChoice: null, ownAddress: null },
  ];

  /** Every web app on the address its choice gives on the custom domain. */
  const settled = () =>
    apps().map((a) =>
      a.webApp && a.addressChoice !== "shared"
        ? { ...a, ownAddress: `${a.appId}.cloud.example.com` }
        : a,
    );

  it("moves apps that follow the default onto own addresses after a domain setup, and keeps chosen ones", async () => {
    const registry = registryOf(apps());
    const { moves } = await syncAllAddresses({ ...registry.sync, deployment: onDomain });
    expect(registry.recorded).toEqual({
      dice: "dice.cloud.example.com",
      notes: "notes.cloud.example.com",
    });
    expect(moves.map((m) => m.appId)).toEqual(["dice", "notes"]);
  });

  it("keeps a site-only app on the shared address, and moves one that dropped its compute there (SITES-039)", async () => {
    const registry = registryOf([
      { appId: "blog", webApp: true, addressChoice: null, ownAddress: null, siteOnly: true },
      {
        appId: "notes",
        webApp: true,
        addressChoice: "own",
        ownAddress: "notes.cloud.example.com",
        siteOnly: true,
      },
    ]);
    const { moves } = await syncAllAddresses({ ...registry.sync, deployment: onDomain });
    expect(registry.recorded).toEqual({ notes: null });
    expect(moves).toEqual([{ appId: "notes", from: "notes.cloud.example.com", to: null }]);
  });

  // STA-95: after a domain removal, an app with a chosen own address lands on the shared address.
  it.fails(
    "moves apps that follow the default to the shared address after a domain removal, and keeps chosen ones (APP-LIFE-295)",
    async () => {
      const registry = registryOf(settled());
      const { moves } = await syncAllAddresses({ ...registry.sync, deployment: cloudfrontOnly });
      // "dice" follows the default, which is now the shared address.
      expect(registry.recorded.dice).toBeNull();
      // "chess" chose the shared address and stays there.
      expect(registry.recorded).not.toHaveProperty("chess");
      // "notes" chose an own address and keeps one.
      expect(registry.recorded.notes).not.toBeNull();
      expect(moves.map((m) => m.appId)).toEqual(["dice", "notes"]);
      expect(moves[0]).toEqual({ appId: "dice", from: "dice.cloud.example.com", to: null });
    },
  );

  it("keeps every app's address when DNS cannot answer, and names the apps", async () => {
    dns.resolveCname.mockRejectedValue(dnsError("ESERVFAIL"));
    dns.resolve4.mockRejectedValue(dnsError("ESERVFAIL"));
    const registry = registryOf(settled());
    const result = await syncAllAddresses({
      ...registry.sync,
      record: async () => {
        throw new Error("nothing to record");
      },
      deployment: onExternal,
    });
    expect(result.moves).toEqual([]);
    expect(result.unchecked.map((u) => u.appId)).toEqual(["dice", "notes"]);
  });

  it("decides on the choice recorded when it writes, not when it started", async () => {
    const registry = registryOf(apps());
    let raced = false;
    const { moves } = await syncAllAddresses({
      ...registry.sync,
      // A move to the shared address lands just before the sync writes.
      record: async (appId, read, ownAddress) => {
        if (appId === "dice" && !raced) {
          raced = true;
          registry.rows[0]!.addressChoice = "shared";
        }
        return registry.sync.record(appId, read, ownAddress);
      },
      deployment: onDomain,
    });
    expect(registry.rows[0]!.ownAddress).toBeNull();
    expect(registry.recorded).not.toHaveProperty("dice");
    expect(moves.map((m) => m.appId)).toEqual(["notes"]);
  });

  it("gives up with a message when the app's row keeps changing", async () => {
    const registry = registryOf(apps());
    await expect(
      syncAllAddresses({ ...registry.sync, record: async () => false, deployment: onDomain }),
    ).rejects.toThrow(
      "dice's address kept changing while the update moved it. Run the update again.",
    );
  });

  it("leaves an app whose row is gone, as after a concurrent uninstall", async () => {
    const registry = registryOf(apps());
    const { moves } = await syncAllAddresses({
      ...registry.sync,
      appIds: ["ghost", "dice"],
      deployment: onDomain,
    });
    expect(moves.map((m) => m.appId)).toEqual(["dice"]);
  });

  describe("apps whose code cannot sign members in on an own address (STA-392)", () => {
    it("keeps an app it cannot check on the shared address, and names the command that checks it (APP-LIFE-343)", async () => {
      const registry = registryOf(apps());
      const { moves, keptShared } = await syncAllAddresses({
        ...registry.sync,
        deployment: onDomain,
        readiness: async (appId) =>
          appId === "dice" ? { state: "unknown" } : { state: "ready", version: "0.17.0" },
      });
      expect(moves.map((m) => m.appId)).toEqual(["notes"]);
      expect(registry.recorded).toEqual({ notes: "notes.cloud.example.com" });
      expect(keptShared).toEqual([
        {
          appId: "dice",
          reason:
            "dice stays on the shared address until `starkeep update dice --cloud` checks its code.",
        },
      ]);
    });

    it("keeps an app on an old app client on the shared address, whether it follows the default or chose its own (APP-LIFE-340)", async () => {
      const registry = registryOf(apps());
      const { moves, keptShared } = await syncAllAddresses({
        ...registry.sync,
        deployment: onDomain,
        readiness: async () => ({ state: "not-ready", version: "0.12.0" }),
      });
      expect(moves).toEqual([]);
      expect(registry.recorded).toEqual({});
      expect(keptShared.map((k) => k.reason)).toEqual([
        "dice stays on the shared address: its @starkeep/app-client 0.12.0 predates 0.16.0.",
        "notes stays on the shared address: its @starkeep/app-client 0.12.0 predates 0.16.0.",
      ]);
    });

    it("leaves an app on an own address its app client cannot use where it is, and names it (APP-LIFE-342)", async () => {
      const registry = registryOf([
        {
          appId: "photos",
          webApp: true,
          addressChoice: null,
          ownAddress: "photos.cloud.example.com",
        },
        { appId: "dice", webApp: true, addressChoice: null, ownAddress: "dice.cloud.example.com" },
      ]);
      const { moves, unusable } = await syncAllAddresses({
        ...registry.sync,
        deployment: onDomain,
        readiness: async (appId) =>
          appId === "photos" ? { state: "not-ready", version: "0.12.0" } : { state: "unknown" },
      });
      expect(registry.recorded).toEqual({});
      expect(moves).toEqual([]);
      expect(unusable).toEqual([{ appId: "photos", version: "0.12.0" }]);
    });

    it("moves an app it cannot check from one own address to the next, as the domain changes", async () => {
      const registry = registryOf([
        { appId: "dice", webApp: true, addressChoice: null, ownAddress: "dice.old.example.com" },
      ]);
      const { keptShared } = await syncAllAddresses({
        ...registry.sync,
        deployment: onDomain,
        readiness: async () => ({ state: "unknown" }),
      });
      expect(registry.recorded).toEqual({ dice: "dice.cloud.example.com" });
      expect(keptShared).toEqual([]);
    });

    it("checks each app's code once, though another write makes the sync decide again", async () => {
      const registry = registryOf(apps());
      const checks: string[] = [];
      let raced = false;
      await syncAllAddresses({
        ...registry.sync,
        // Another write lands once, so the sync decides "dice" twice.
        record: async (appId, read, ownAddress) => {
          if (appId === "dice" && !raced) {
            raced = true;
            return false;
          }
          return registry.sync.record(appId, read, ownAddress);
        },
        deployment: onDomain,
        readiness: async (appId) => {
          checks.push(appId);
          return { state: "ready", version: "0.17.0" };
        },
      });
      expect(checks).toEqual(["dice", "notes"]);
      expect(registry.recorded.dice).toBe("dice.cloud.example.com");
    });
  });

  it("keeps an app off an own address that a record hides, and names it, while the others move (APP-LIFE-301)", async () => {
    const registry = registryOf(
      apps().map((a) => (a.appId === "notes" ? { ...a, ownAddress: "notes.old.example.com" } : a)),
    );
    const looked: string[] = [];
    const { moves, hidden } = await syncAllAddresses({
      ...registry.sync,
      deployment: onDomain,
      hiddenBy: async (host) => {
        looked.push(host);
        return host.startsWith("chess.") || host.startsWith("dice.")
          ? []
          : [`CNAME ${host} (other.example.net)`];
      },
    });
    // Only a move onto an own address looks the name up.
    expect(looked).toEqual(["dice.cloud.example.com", "notes.cloud.example.com"]);
    expect(registry.recorded).toEqual({ dice: "dice.cloud.example.com", notes: null });
    expect(moves).toEqual([
      { appId: "dice", from: null, to: "dice.cloud.example.com" },
      { appId: "notes", from: "notes.old.example.com", to: null },
    ]);
    expect(hidden).toEqual([
      {
        appId: "notes",
        host: "notes.cloud.example.com",
        records: ["CNAME notes.cloud.example.com (other.example.net)"],
      },
    ]);
  });

  // F141, APP-LIFE-385: the edge's functions hold at most 10 KB.
  it("keeps an app on the shared address when the edge's map has no room, and says why", async () => {
    const registry = registryOf(apps());
    const asked: string[] = [];
    const { moves, keptShared } = await syncAllAddresses({
      ...registry.sync,
      deployment: onDomain,
      fits: async (appId, host) => {
        asked.push(host);
        return appId !== "notes";
      },
    });
    expect(asked).toEqual(["dice.cloud.example.com", "notes.cloud.example.com"]);
    expect(registry.recorded).toEqual({ dice: "dice.cloud.example.com" });
    expect(moves.map((m) => m.appId)).toEqual(["dice"]);
    expect(keptShared).toEqual([
      {
        appId: "notes",
        reason:
          "notes stays on the shared address: the cloud's edge has no room for another own address. " +
          "Move an app to the shared address or uninstall one to make room.",
      },
    ]);
  });

  it("keeps an app already on its own address without asking for room", async () => {
    const registry = registryOf(settled());
    const { moves } = await syncAllAddresses({
      ...registry.sync,
      deployment: onDomain,
      fits: async () => {
        throw new Error("no app moves");
      },
    });
    expect(moves).toEqual([]);
  });

  it("records nothing and moves nothing when every app already answers where it should", async () => {
    const registry = registryOf(settled());
    const { moves } = await syncAllAddresses({
      ...registry.sync,
      record: async () => {
        throw new Error("nothing to record");
      },
      deployment: onDomain,
    });
    expect(moves).toEqual([]);
  });
});
