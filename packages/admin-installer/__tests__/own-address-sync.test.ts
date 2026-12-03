/**
 * Which address each cloud web app answers on, and the edge's store entry
 * that says so (STA-95, PR 5). The store here is an in-memory map; the edge
 * reads the same values in edge-router.test.ts.
 */
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({
  resolveCname: vi.fn<(name: string) => Promise<string[]>>(),
  resolve4: vi.fn<(name: string) => Promise<string[]>>(),
  reverse: vi.fn<(address: string) => Promise<string[]>>(),
}));
vi.mock("node:dns", () => ({ promises: dns }));

import {
  addressTarget,
  effectiveOwnAddress,
  keyValueStore,
  forgetAppAddress,
  servableOwnAddress,
  syncAllAddresses,
  writeAppAddress,
  type AddressDeployment,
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
    async update(key, decide) {
      const want = await decide(map.get(key));
      if (want === undefined || want === map.get(key)) return;
      writes.push(`put ${key}=${want}`);
      map.set(key, want);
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

describe("the target of an own address (STA-95 PR 6)", () => {
  /** A cloud without a custom domain whose platform makes own distributions. */
  const distributions: AddressDeployment = { ownDistributions: true };
  const CF = "d222dice.cloudfront.net";

  it("gives an own choice a distribution of its own on a cloud without a custom domain", async () => {
    expect(await servableOwnAddress("dice", distributions)).toEqual({ distribution: true });
    expect(await addressTarget("dice", "own", distributions, null)).toEqual({ distribution: true });
  });

  it("keeps the default and a shared choice on the shared address there", async () => {
    expect(await addressTarget("dice", null, distributions, null)).toBeNull();
    expect(await addressTarget("dice", "shared", distributions, CF)).toBeNull();
  });

  it("names a domain host when the domain serves own addresses, whatever the app answers on now", async () => {
    expect(
      await addressTarget("dice", "own", { ...onDomain, ownDistributions: true }, CF),
    ).toEqual({ host: "dice.cloud.example.com" });
  });

  it("keeps an app on its distribution while the domain awaits DNS (APP-LIFE-307)", async () => {
    const pending: AddressDeployment = {
      customDomainStatus: { ...ACTIVE, mode: "external" },
      pointsAt: async () => false,
      ownDistributions: true,
    };
    expect(await addressTarget("dice", "own", pending, CF)).toEqual({ distribution: true });
    // An app not on a distribution gets none while a domain is configured.
    expect(await servableOwnAddress("dice", pending, null)).toEqual({
      refusal: expect.stringContaining("does not point at the cloud"),
    });
    const noWildcard = {
      customDomainStatus: { ...ACTIVE, wildcard: false },
      ownDistributions: true,
    };
    expect(await addressTarget("dice", "own", noWildcard, CF)).toEqual({ distribution: true });
    expect(await addressTarget("dice", "own", noWildcard, null)).toBeNull();
  });

  it("refuses an own address on a cloud without a custom domain whose platform predates own distributions", async () => {
    expect(await servableOwnAddress("dice", cloudfrontOnly)).toEqual({
      refusal: expect.stringContaining("starkeep update --platform"),
    });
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
  interface AddressedApp {
    appId: string;
    webApp: boolean;
    addressChoice: "own" | "shared" | null;
    ownAddress: string | null;
    siteOnly?: true;
  }
  /** The sync's view of the registry: its web apps and their recorded rows. */
  // ownDistribution stays out of the sync's view: the platform ensures the
  // distributions before the sync and hands it their hosts.
  const fromRows = (rows: AddressedApp[]) => ({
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
  });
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
      ...fromRows(apps),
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

  it("keeps a site-only app on the shared address, and moves one that dropped its compute there (SITES-039)", async () => {
    const { store, map } = memoryStore({ "app:notes": "notes.cloud.example.com" });
    const recorded: Record<string, string | null> = {};
    const { moves } = await syncAllAddresses({
      ...fromRows([
        { appId: "blog", webApp: true, addressChoice: null, ownAddress: null, siteOnly: true },
        {
          appId: "notes",
          webApp: true,
          addressChoice: "own",
          ownAddress: "notes.cloud.example.com",
          siteOnly: true,
        },
      ]),
      store,
      deployment: onDomain,
      record: async (appId, ownAddress) => {
        recorded[appId] = ownAddress;
      },
    });
    expect(Object.fromEntries(map)).toEqual({ "app:blog": "shared", "app:notes": "shared" });
    expect(recorded).toEqual({ notes: null });
    expect(moves).toEqual([{ appId: "notes", from: "notes.cloud.example.com", to: null }]);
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
      ...fromRows(onOwn),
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

  it("keeps every app's entry when DNS cannot answer, and names the apps", async () => {
    dns.resolveCname.mockRejectedValue(dnsError("ESERVFAIL"));
    dns.resolve4.mockRejectedValue(dnsError("ESERVFAIL"));
    const onOwn = apps.map((a) =>
      a.webApp && a.addressChoice !== "shared"
        ? { ...a, ownAddress: `${a.appId}.cloud.example.com` }
        : a,
    );
    const before = {
      "app:dice": "dice.cloud.example.com",
      "app:notes": "notes.cloud.example.com",
      "app:chess": "shared",
    };
    const { store, map, writes } = memoryStore(before);
    const result = await syncAllAddresses({
      ...fromRows(onOwn),
      store,
      deployment: onExternal,
      record: async () => {
        throw new Error("nothing to record");
      },
    });
    expect(Object.fromEntries(map)).toEqual(before);
    expect(writes).toEqual([]);
    expect(result.moves).toEqual([]);
    expect(result.unchecked.map((u) => u.appId)).toEqual(["dice", "notes"]);
  });

  it("decides on the choice recorded when it writes, not when it started", async () => {
    const rows = apps.map((a) => ({ ...a }));
    const { store, map } = memoryStore();
    const { moves } = await syncAllAddresses({
      ...fromRows(rows),
      store: {
        ...store,
        // A move to the shared address lands just before the sync writes.
        update: async (key, decide) => {
          if (key === "app:dice") rows[0]!.addressChoice = "shared";
          await store.update(key, decide);
        },
      },
      deployment: onDomain,
      record: async () => {},
    });
    expect(map.get("app:dice")).toBe("shared");
    expect(moves.map((m) => m.appId)).toEqual(["notes"]);
  });

  it("keeps an app off an own address that a record hides, and names it, while the others move (APP-LIFE-301)", async () => {
    const { store, map } = memoryStore({ "app:notes": "notes.old.example.com" });
    const recorded: Record<string, string | null> = {};
    const looked: string[] = [];
    const { moves, hidden } = await syncAllAddresses({
      ...fromRows(
        apps.map((a) => (a.appId === "notes" ? { ...a, ownAddress: "notes.old.example.com" } : a)),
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

  it("gives an own-choice app its distribution after a domain removal (APP-LIFE-295, APP-LIFE-306)", async () => {
    const onOwn = apps.map((a) =>
      a.webApp && a.addressChoice !== "shared"
        ? { ...a, ownAddress: `${a.appId}.cloud.example.com` }
        : a,
    );
    const { store, map } = memoryStore();
    const recorded: Record<string, string | null> = {};
    const { moves, unchecked } = await syncAllAddresses({
      ...fromRows(onOwn),
      store,
      deployment: { ownDistributions: true },
      distributionHosts: new Map([["notes", "d444notes.cloudfront.net"]]),
      record: async (appId, ownAddress) => {
        recorded[appId] = ownAddress;
      },
    });
    expect(Object.fromEntries(map)).toEqual({
      "app:dice": "shared",
      "app:notes": "d444notes.cloudfront.net",
      "app:chess": "shared",
    });
    expect(recorded).toEqual({ dice: null, notes: "d444notes.cloudfront.net" });
    expect(moves.map((m) => m.appId)).toEqual(["dice", "notes"]);
    expect(unchecked).toEqual([]);
  });

  it("moves an app from its distribution to its name under a new domain (APP-LIFE-305)", async () => {
    const rows = [{ appId: "notes", webApp: true, addressChoice: "own" as const, ownAddress: "d444notes.cloudfront.net" }];
    const { store, map } = memoryStore({ "app:notes": "d444notes.cloudfront.net" });
    const { moves } = await syncAllAddresses({
      ...fromRows(rows),
      store,
      deployment: { ...onDomain, ownDistributions: true },
      record: async () => {},
    });
    expect(map.get("app:notes")).toBe("notes.cloud.example.com");
    expect(moves).toEqual([
      { appId: "notes", from: "d444notes.cloudfront.net", to: "notes.cloud.example.com" },
    ]);
  });

  it("keeps an app on its distribution while the domain awaits DNS (APP-LIFE-307)", async () => {
    const rows = [{ appId: "notes", webApp: true, addressChoice: "own" as const, ownAddress: "d444notes.cloudfront.net" }];
    const { store, writes } = memoryStore({ "app:notes": "d444notes.cloudfront.net" });
    const { moves, unchecked } = await syncAllAddresses({
      ...fromRows(rows),
      store,
      deployment: {
        customDomainStatus: { ...ACTIVE, mode: "external" },
        pointsAt: async () => false,
        ownDistributions: true,
      },
      record: async () => {
        throw new Error("nothing to record");
      },
    });
    expect(writes).toEqual([]);
    expect(moves).toEqual([]);
    expect(unchecked).toEqual([]);
  });

  it("keeps an app's address and names it when its distribution could not be ensured", async () => {
    const rows = [{ appId: "notes", webApp: true, addressChoice: "own" as const, ownAddress: null }];
    const { store, writes } = memoryStore({ "app:notes": "shared" });
    const { unchecked } = await syncAllAddresses({
      ...fromRows(rows),
      store,
      deployment: { ownDistributions: true },
      distributionHosts: new Map(),
      record: async () => {
        throw new Error("nothing to record");
      },
    });
    expect(writes).toEqual([]);
    expect(unchecked).toEqual([
      { appId: "notes", reason: expect.stringContaining("own cloudfront.net address") },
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
      ...fromRows(settled),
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

/** The request the store's client hands its handler, signed. */
interface HttpRequest {
  method: string;
  hostname: string;
  path: string;
  headers: Record<string, string>;
}

describe("the store's client (SigV4A)", () => {
  const ARN = "arn:aws:cloudfront::123456789012:key-value-store/0123abcd";
  const CREDS = {
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secret",
    sessionToken: "session-token",
    expiration: new Date(Date.now() + 3_600_000),
  };

  /** A handler that answers each request from `answer` and keeps what it was sent. */
  function handler(
    answer: (req: HttpRequest) => {
      status: number;
      headers?: Record<string, string>;
      body?: object;
    },
  ) {
    const sent: HttpRequest[] = [];
    return {
      sent,
      requestHandler: {
        async handle(req: HttpRequest) {
          sent.push(req);
          const a = answer(req);
          return {
            response: {
              statusCode: a.status,
              headers: { "content-type": "application/json", ...a.headers },
              body: Readable.from([Buffer.from(JSON.stringify(a.body ?? {}))]),
            },
          };
        },
      },
    };
  }

  it("signs every call with SigV4A for every region, the store's service and the session token", async () => {
    const h = handler((req) =>
      req.method === "GET"
        ? {
            status: 200,
            headers: { etag: "e1" },
            body: { KvsARN: ARN, Created: 0, ItemCount: 0, TotalSizeInBytes: 0 },
          }
        : { status: 200, headers: { etag: "e2" }, body: { ItemCount: 1, TotalSizeInBytes: 1 } },
    );
    await keyValueStore(ARN, CREDS, h.requestHandler).put("app:dice", "shared");
    expect(h.sent).toHaveLength(2);
    for (const req of h.sent) {
      expect(req.hostname).toBe("123456789012.cloudfront-kvs.global.api.aws");
      expect(req.headers["authorization"]).toMatch(
        /^AWS4-ECDSA-P256-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/cloudfront-keyvaluestore\/aws4_request, SignedHeaders=[^,]*host[^,]*x-amz-region-set[^,]*x-amz-security-token[^,]*, Signature=[0-9a-f]+$/,
      );
      expect(req.headers["x-amz-region-set"]).toBe("*");
      expect(req.headers["x-amz-security-token"]).toBe("session-token");
    }
    expect(h.sent[1]!.method).toBe("PUT");
    expect(h.sent[1]!.headers["if-match"]).toBe("e1");
  });

  it("reads the ETag again and writes once more when another write replaced it", async () => {
    let describes = 0;
    let puts = 0;
    const h = handler((req) => {
      if (req.method === "GET") {
        describes++;
        return {
          status: 200,
          headers: { etag: `e${describes}` },
          body: { KvsARN: ARN, Created: 0, ItemCount: 0, TotalSizeInBytes: 0 },
        };
      }
      puts++;
      return puts === 1
        ? {
            status: 409,
            headers: { "x-amzn-errortype": "ConflictException" },
            body: { Message: "stale" },
          }
        : { status: 200, headers: { etag: "e9" }, body: { ItemCount: 1, TotalSizeInBytes: 1 } };
    });
    await keyValueStore(ARN, CREDS, h.requestHandler).put("app:dice", "dice.cloud.example.com");
    expect(h.sent.filter((r) => r.method === "PUT").map((r) => r.headers["if-match"])).toEqual([
      "e1",
      "e2",
    ]);
  });

  it("decides an update's value again after another write replaced the ETag", async () => {
    let describes = 0;
    let puts = 0;
    const h = handler((req) => {
      if (req.method === "GET" && req.path.includes("/keys/")) {
        return { status: 404, headers: { "x-amzn-errortype": "ResourceNotFoundException" } };
      }
      if (req.method === "GET") {
        describes++;
        return {
          status: 200,
          headers: { etag: `e${describes}` },
          body: { KvsARN: ARN, Created: 0, ItemCount: 0, TotalSizeInBytes: 0 },
        };
      }
      puts++;
      return puts === 1
        ? {
            status: 409,
            headers: { "x-amzn-errortype": "ConflictException" },
            body: { Message: "stale" },
          }
        : { status: 200, headers: { etag: "e9" }, body: { ItemCount: 1, TotalSizeInBytes: 1 } };
    });
    const decided: (string | undefined)[] = [];
    await keyValueStore(ARN, CREDS, h.requestHandler).update("app:dice", async (current) => {
      decided.push(current);
      return decided.length === 1 ? "dice.cloud.example.com" : "shared";
    });
    expect(decided).toEqual([undefined, undefined]);
    expect(h.sent.filter((r) => r.method === "PUT").map((r) => r.headers["if-match"])).toEqual([
      "e1",
      "e2",
    ]);
  });
});
