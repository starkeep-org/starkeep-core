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

/** The store's address entries, without the move times. */
function appEntries(map: Map<string, string>): Record<string, string> {
  return Object.fromEntries([...map].filter(([key]) => key.startsWith("app:")));
}

/** The store's move times. */
function moveTimes(map: Map<string, string>): Record<string, string> {
  return Object.fromEntries([...map].filter(([key]) => key.startsWith("moved:")));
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
    expect(appEntries(map)).toEqual({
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

// F4, APP-LIFE-293: the edge passes an old address's drain for 30 days after a move.
describe("the move time", () => {
  const clock = () => 1_700_000_000;

  it("records a move in each direction, and a move between two own addresses", async () => {
    const { store, map } = memoryStore({
      "app:dice": "dice.cloud.example.com",
      "app:chess": "shared",
      "app:notes": "notes.old.example.com",
    });
    await writeAppAddress(store, "dice", null, clock);
    await writeAppAddress(store, "chess", "chess.cloud.example.com", clock);
    await writeAppAddress(store, "notes", "notes.cloud.example.com", clock);
    expect(moveTimes(map)).toEqual({
      "moved:dice": "1700000000",
      "moved:chess": "1700000000",
      "moved:notes": "1700000000",
    });
  });

  it("records nothing at a first install or an unchanged write", async () => {
    const { store, map } = memoryStore({ "app:dice": "shared" });
    await writeAppAddress(store, "chess", "chess.cloud.example.com", clock);
    await writeAppAddress(store, "dice", null, clock);
    expect(moveTimes(map)).toEqual({});
  });

  it("goes with the entry at an uninstall", async () => {
    const { store, map } = memoryStore({ "app:dice": "shared", "moved:dice": "1" });
    await forgetAppAddress(store, "dice");
    expect(map.size).toBe(0);
  });

  it("is recorded by the platform's sync for each app it moves, and for no other", async () => {
    const { store, map } = memoryStore({
      "app:dice": "dice.cloud.example.com",
      "app:chess": "shared",
    });
    await syncAllAddresses({
      appIds: ["dice", "chess", "notes"],
      store,
      deployment: cloudfrontOnly,
      recorded: async (appId) => ({
        choice: null,
        ownAddress: appId === "dice" ? "dice.cloud.example.com" : null,
      }),
      record: async () => {},
      clock,
    });
    expect(appEntries(map)).toEqual({
      "app:dice": "shared",
      "app:chess": "shared",
      "app:notes": "shared",
    });
    expect(moveTimes(map)).toEqual({ "moved:dice": "1700000000" });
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
    expect(appEntries(map)).toEqual({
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
    expect(appEntries(map)).toEqual({ "app:blog": "shared", "app:notes": "shared" });
    expect(recorded).toEqual({ notes: null });
    expect(moves).toEqual([{ appId: "notes", from: "notes.cloud.example.com", to: null }]);
  });

  // STA-95: after a domain removal, an app with a chosen own address lands on the shared address.
  it.fails(
    "moves apps that follow the default to the shared address after a domain removal, and keeps chosen ones (APP-LIFE-295)",
    async () => {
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
      // "dice" follows the default, which is now the shared address.
      expect(map.get("app:dice")).toBe("shared");
      expect(recorded.dice).toBeNull();
      // "chess" chose the shared address and stays there.
      expect(map.get("app:chess")).toBe("shared");
      expect(recorded).not.toHaveProperty("chess");
      // "notes" chose an own address and keeps one.
      expect(map.get("app:notes")).not.toBe("shared");
      expect(recorded.notes).toEqual(map.get("app:notes"));
      expect(moves.map((m) => m.appId)).toEqual(["dice", "notes"]);
      expect(moves[0]).toEqual({ appId: "dice", from: "dice.cloud.example.com", to: null });
    },
  );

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
    expect(appEntries(map)).toEqual(before);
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

  describe("apps whose code cannot sign members in on an own address (STA-392)", () => {
    const on = (rows: AddressedApp[]) => rows.map((a) => ({ ...a }));

    it("keeps an app it cannot check on the shared address, and names the command that checks it (APP-LIFE-343)", async () => {
      const { store, map } = memoryStore();
      const recorded: Record<string, string | null> = {};
      const { moves, keptShared } = await syncAllAddresses({
        ...fromRows(on(apps)),
        store,
        deployment: onDomain,
        record: async (appId, ownAddress) => void (recorded[appId] = ownAddress),
        readiness: async (appId) =>
          appId === "dice" ? { state: "unknown" } : { state: "ready", version: "0.17.0" },
      });
      expect(map.get("app:dice")).toBe("shared");
      expect(map.get("app:notes")).toBe("notes.cloud.example.com");
      expect(moves.map((m) => m.appId)).toEqual(["notes"]);
      expect(recorded).toEqual({ notes: "notes.cloud.example.com" });
      expect(keptShared).toEqual([
        {
          appId: "dice",
          reason:
            "dice stays on the shared address until `starkeep update dice --cloud` checks its code.",
        },
      ]);
    });

    it("keeps an app on an old app client on the shared address, whether it follows the default or chose its own (APP-LIFE-340)", async () => {
      const { store, map } = memoryStore();
      const { moves, keptShared } = await syncAllAddresses({
        ...fromRows(on(apps)),
        store,
        deployment: onDomain,
        record: async () => {},
        readiness: async () => ({ state: "not-ready", version: "0.12.0" }),
      });
      expect(map.get("app:dice")).toBe("shared");
      expect(map.get("app:notes")).toBe("shared");
      expect(moves).toEqual([]);
      expect(keptShared.map((k) => k.reason)).toEqual([
        "dice stays on the shared address: its @starkeep/app-client 0.12.0 predates 0.16.0.",
        "notes stays on the shared address: its @starkeep/app-client 0.12.0 predates 0.16.0.",
      ]);
    });

    it("leaves an app on an own address its app client cannot use where it is, and names it (APP-LIFE-342)", async () => {
      const rows = on([
        {
          appId: "photos",
          webApp: true,
          addressChoice: null,
          ownAddress: "photos.cloud.example.com",
        },
        { appId: "dice", webApp: true, addressChoice: null, ownAddress: "dice.cloud.example.com" },
      ]);
      const { store, map } = memoryStore();
      map.set("app:photos", "photos.cloud.example.com");
      map.set("app:dice", "dice.cloud.example.com");
      const { moves, unusable } = await syncAllAddresses({
        ...fromRows(rows),
        store,
        deployment: onDomain,
        record: async () => {},
        readiness: async (appId) =>
          appId === "photos" ? { state: "not-ready", version: "0.12.0" } : { state: "unknown" },
      });
      expect(map.get("app:photos")).toBe("photos.cloud.example.com");
      expect(map.get("app:dice")).toBe("dice.cloud.example.com");
      expect(moves).toEqual([]);
      expect(unusable).toEqual([{ appId: "photos", version: "0.12.0" }]);
    });

    it("moves an app it cannot check from one own address to the next, as the domain changes", async () => {
      const rows = on([
        { appId: "dice", webApp: true, addressChoice: null, ownAddress: "dice.old.example.com" },
      ]);
      const { store, map } = memoryStore();
      map.set("app:dice", "dice.old.example.com");
      const { keptShared } = await syncAllAddresses({
        ...fromRows(rows),
        store,
        deployment: onDomain,
        record: async () => {},
        readiness: async () => ({ state: "unknown" }),
      });
      expect(map.get("app:dice")).toBe("dice.cloud.example.com");
      expect(keptShared).toEqual([]);
    });

    it("checks each app's code once, though another write makes the sync decide again", async () => {
      const rows = on(apps);
      const { store } = memoryStore();
      const checks: string[] = [];
      let raced = false;
      await syncAllAddresses({
        ...fromRows(rows),
        store: {
          ...store,
          // Another write lands once, so the sync decides "dice" twice.
          update: async (key, decide) => {
            if (key === "app:dice" && !raced) {
              raced = true;
              await decide(undefined);
            }
            await store.update(key, decide);
          },
        },
        deployment: onDomain,
        record: async () => {},
        readiness: async (appId) => {
          checks.push(appId);
          return { state: "ready", version: "0.17.0" };
        },
      });
      expect(checks).toEqual(["dice", "notes"]);
    });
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
    expect(appEntries(map)).toEqual({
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

  type Answer = { status: number; headers?: Record<string, string>; body?: object };

  /** A handler that answers each request from `answer` and keeps what it was sent. */
  function handler(answer: (req: HttpRequest) => Answer) {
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
    const h = handler((req): Answer => {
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
    const h = handler((req): Answer => {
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
