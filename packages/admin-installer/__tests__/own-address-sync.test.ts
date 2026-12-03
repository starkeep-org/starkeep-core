/**
 * Which address each cloud web app answers on, and the edge's store entry
 * that says so (STA-95, PR 5). The store here is an in-memory map; the edge
 * reads the same values in edge-router.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  effectiveOwnAddress,
  forgetAppAddress,
  servableOwnAddress,
  syncAllAddresses,
  writeAppAddress,
  type AddressDeployment,
  type AddressedApp,
  type OwnAddressStore,
} from "../src/own-address-sync";

function memoryStore(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  const writes: string[] = [];
  const store: OwnAddressStore = {
    async get(key) {
      return map.get(key);
    },
    async put(key, value) {
      writes.push(`put ${key}=${value}`);
      map.set(key, value);
    },
    async delete(key) {
      writes.push(`delete ${key}`);
      map.delete(key);
    },
  };
  return { store, map, writes };
}

const ACTIVE = {
  name: "cloud.example.com",
  mode: "route53" as const,
  status: "active" as const,
  aliasTarget: "d123.cloudfront.net",
  wildcard: true,
};
const onDomain: AddressDeployment = { customDomainStatus: ACTIVE };
const cloudfrontOnly: AddressDeployment = {};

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

describe("the store entry", () => {
  it("names the host for an own address and `shared` for the shared address", async () => {
    const { store, map } = memoryStore();
    await writeAppAddress(store, "dice", "dice.cloud.example.com");
    await writeAppAddress(store, "chess", null);
    expect(Object.fromEntries(map)).toEqual({
      "app:dice": "dice.cloud.example.com",
      "app:chess": "shared",
    });
  });

  it("writes nothing when the entry already holds the value", async () => {
    const { store, writes } = memoryStore({ "app:dice": "dice.cloud.example.com" });
    await writeAppAddress(store, "dice", "dice.cloud.example.com");
    expect(writes).toEqual([]);
  });

  it("goes with the web app, and a second removal writes nothing", async () => {
    const { store, map, writes } = memoryStore({ "app:dice": "shared" });
    await forgetAppAddress(store, "dice");
    await forgetAppAddress(store, "dice");
    expect(map.size).toBe(0);
    expect(writes).toEqual(["delete app:dice"]);
  });
});

describe("the platform's sync (APP-LIFE-294, APP-LIFE-295)", () => {
  const apps: AddressedApp[] = [
    { appId: "dice", webApp: true, addressChoice: null, ownAddress: null },
    { appId: "notes", webApp: true, addressChoice: "own", ownAddress: null },
    { appId: "chess", webApp: true, addressChoice: "shared", ownAddress: null },
    { appId: "starkeep-drive", webApp: false, addressChoice: null, ownAddress: null },
  ];

  it("moves apps that follow the default onto own addresses after a domain setup, and keeps chosen ones", async () => {
    const { store, map } = memoryStore();
    const recorded: Record<string, string | null> = {};
    const { moves } = await syncAllAddresses({
      apps,
      store,
      deployment: onDomain,
      record: async (appId, ownAddress) => {
        recorded[appId] = ownAddress;
      },
    });
    expect(Object.fromEntries(map)).toEqual({
      "app:dice": "dice.cloud.example.com",
      "app:notes": "notes.cloud.example.com",
      "app:chess": "shared",
    });
    expect(recorded).toEqual({
      dice: "dice.cloud.example.com",
      notes: "notes.cloud.example.com",
    });
    expect(moves.map((m) => m.appId)).toEqual(["dice", "notes"]);
  });

  it("moves every app back to the shared address after a domain removal, keeping the choices", async () => {
    const onOwn = apps.map((a) =>
      a.webApp && a.addressChoice !== "shared"
        ? { ...a, ownAddress: `${a.appId}.cloud.example.com` }
        : a,
    );
    const { store, map } = memoryStore({
      "app:dice": "dice.cloud.example.com",
      "app:notes": "notes.cloud.example.com",
      "app:chess": "shared",
    });
    const recorded: Record<string, string | null> = {};
    const { moves } = await syncAllAddresses({
      apps: onOwn,
      store,
      deployment: cloudfrontOnly,
      record: async (appId, ownAddress) => {
        recorded[appId] = ownAddress;
      },
    });
    expect(Object.fromEntries(map)).toEqual({
      "app:dice": "shared",
      "app:notes": "shared",
      "app:chess": "shared",
    });
    expect(recorded).toEqual({ dice: null, notes: null });
    expect(moves).toEqual([
      { appId: "dice", from: "dice.cloud.example.com", to: null },
      { appId: "notes", from: "notes.cloud.example.com", to: null },
    ]);
  });

  it("keeps an app off an own address that a record hides, and names it, while the others move (APP-LIFE-301)", async () => {
    const { store, map } = memoryStore({ "app:notes": "notes.old.example.com" });
    const recorded: Record<string, string | null> = {};
    const looked: string[] = [];
    const { moves, hidden } = await syncAllAddresses({
      apps: apps.map((a) =>
        a.appId === "notes" ? { ...a, ownAddress: "notes.old.example.com" } : a,
      ),
      store,
      deployment: onDomain,
      record: async (appId, ownAddress) => {
        recorded[appId] = ownAddress;
      },
      hiddenBy: async (host) => {
        looked.push(host);
        return host.startsWith("chess.") || host.startsWith("dice.")
          ? []
          : [`CNAME ${host} (other.example.net)`];
      },
    });
    // Only a move onto an own address looks the name up.
    expect(looked).toEqual(["dice.cloud.example.com", "notes.cloud.example.com"]);
    expect(Object.fromEntries(map)).toEqual({
      "app:dice": "dice.cloud.example.com",
      "app:notes": "shared",
      "app:chess": "shared",
    });
    expect(recorded).toEqual({ dice: "dice.cloud.example.com", notes: null });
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

  it("records nothing and moves nothing when every app already answers where it should", async () => {
    const settled = apps.map((a) =>
      a.webApp && a.addressChoice !== "shared"
        ? { ...a, ownAddress: `${a.appId}.cloud.example.com` }
        : a,
    );
    const { store, writes } = memoryStore({
      "app:dice": "dice.cloud.example.com",
      "app:notes": "notes.cloud.example.com",
      "app:chess": "shared",
    });
    const { moves } = await syncAllAddresses({
      apps: settled,
      store,
      deployment: onDomain,
      record: async () => {
        throw new Error("nothing to record");
      },
    });
    expect(moves).toEqual([]);
    expect(writes).toEqual([]);
  });
});
