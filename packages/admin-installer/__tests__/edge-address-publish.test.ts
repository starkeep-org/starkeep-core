/**
 * The address map's writer (STA-409): it rebuilds the map from the registry,
 * replaces the first line of both live functions, publishes them, and waits
 * until the nearest edge serves them. Every CloudFront call is a free
 * control-plane call on the two functions; none touches a KeyValueStore.
 */
import { describe, expect, it } from "vitest";
import { addressMapLine } from "../src/builtin-programs/edge-functions";
import { buildAddressMap } from "../src/edge-address-map";
import { publishAddressMap, waitUntilEdgeServes } from "../src/edge-address-publish";
import { buildTempEdgeAddressPolicy } from "../src/temp-policies";
import type { OwnAddressRow } from "../src/registry";
import { FakeCloudFront } from "./helpers/fake-cloudfront";

const DOMAIN = "cloud.example.com";
const NOW = 1_766_000_000;
const ROUTER = "sk1-signed-out-redirect";
const ASSETS = "sk1-app-asset-host";

const rows: OwnAddressRow[] = [
  { appId: "dice", ownAddress: "dice.cloud.example.com", movedAt: NOW - 60 },
  { appId: "photos", ownAddress: null, movedAt: null },
];
const wanted = addressMapLine(buildAddressMap(rows, DOMAIN, NOW));

function publish(cf: FakeCloudFront, read: () => Promise<OwnAddressRow[]> = async () => rows) {
  return publishAddressMap({ client: cf, stackPrefix: "sk1", rows: read, now: () => NOW });
}

describe("publishing the address map", () => {
  it("replaces the first line of both live functions, with 2 reads, 2 updates and 2 publishes per function pair", async () => {
    const cf = new FakeCloudFront();
    await publish(cf);
    expect(cf.liveLine(ROUTER)).toBe(wanted);
    expect(cf.liveLine(ASSETS)).toBe(wanted);
    expect(cf.calls).toEqual([
      "GetFunction",
      "DescribeFunction",
      "UpdateFunction",
      "PublishFunction",
      "GetFunction",
      "DescribeFunction",
      "UpdateFunction",
      "PublishFunction",
    ]);
    expect(cf.calls.some((c) => /KeyValueStore|Key$/.test(c))).toBe(false);
  });

  it("writes nothing when both functions already serve the map, so the distribution does not deploy again", async () => {
    const cf = new FakeCloudFront("sk1", buildAddressMap(rows, DOMAIN, NOW), DOMAIN);
    await publish(cf);
    expect(cf.calls).toEqual(["GetFunction", "GetFunction", "GetFunction", "GetFunction"]);
    expect(cf.liveLine(ROUTER)).toBe(wanted);
  });

  it("publishes the development code when an earlier publish failed after its update", async () => {
    const cf = new FakeCloudFront("sk1", undefined, DOMAIN);
    const router = cf.functions.get(ROUTER)!;
    router.development = wanted + router.development.slice(router.development.indexOf("\n"));
    cf.touch(ROUTER);
    await publish(cf);
    expect(cf.liveLine(ROUTER)).toBe(wanted);
    expect(cf.liveLine(ASSETS)).toBe(wanted);
    expect(cf.calls.slice(0, 3)).toEqual(["GetFunction", "GetFunction", "PublishFunction"]);
  });

  it("keeps the rules and the domain the live code holds", async () => {
    const cf = new FakeCloudFront("sk1", undefined, "other.example.org");
    const before = cf.functions.get(ROUTER)!.live;
    await publish(cf);
    const after = cf.functions.get(ROUTER)!.live;
    expect(after.slice(after.indexOf("\n"))).toBe(before.slice(before.indexOf("\n")));
    // dice's recorded address names cloud.example.com, so it gets no entry here.
    expect(cf.liveLine(ROUTER)).toBe(
      addressMapLine(buildAddressMap(rows, "other.example.org", NOW)),
    );
  });

  it("starts again from the read after a conflicting write, and lands the registry's latest state", async () => {
    const cf = new FakeCloudFront();
    let latest = rows;
    cf.beforeUpdate = (name) => {
      // Another writer recorded chess and published first.
      latest = [...rows, { appId: "chess", ownAddress: null, movedAt: null }];
      cf.touch(name);
    };
    await publish(cf, async () => latest);
    expect(cf.liveLine(ROUTER)).toBe(addressMapLine(buildAddressMap(latest, DOMAIN, NOW)));
    expect(cf.calls.filter((c) => c === "GetFunction")).toHaveLength(3);
  });

  it("fails with a message after five conflicts in a row", async () => {
    const cf = new FakeCloudFront();
    const original = cf.send.bind(cf);
    cf.send = async (command) => {
      if ((command as object).constructor.name === "UpdateFunctionCommand") cf.touch(ROUTER);
      return original(command);
    };
    await expect(publish(cf)).rejects.toThrow(
      `Other changes to ${ROUTER} replaced the address map 5 times in a row. Run the command again.`,
    );
    expect(cf.calls.filter((c) => c === "UpdateFunction")).toHaveLength(5);
  });

  it("refuses code that holds no map, as before the platform update", async () => {
    const cf = new FakeCloudFront();
    cf.touch(ROUTER, "import cf from 'cloudfront';\nvar kvs = cf.kvs(\"id\");\n");
    await expect(publish(cf)).rejects.toThrow(/Update the platform first: starkeep update --all\./);
    expect(cf.calls).not.toContain("UpdateFunction");
  });

  it("refuses a map that would pass CloudFront's 10 KB limit, and changes nothing", async () => {
    const cf = new FakeCloudFront();
    const many: OwnAddressRow[] = Array.from({ length: 60 }, (_, i) => {
      const id = `${String(i).padStart(2, "0")}${"a".repeat(61)}`;
      return { appId: id, ownAddress: `${id}.${DOMAIN}`, movedAt: NOW };
    });
    await expect(publish(cf, async () => many)).rejects.toThrow(
      "The edge's address map was not updated. The cloud's edge has no room for more web apps. " +
        "This limit was anticipated.",
    );
    expect(cf.calls).not.toContain("UpdateFunction");
  });
});

describe("waiting for the edge", () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  const CF_NAME = "d111.cloudfront.net";
  function wait(cf: FakeCloudFront, fetch: typeof globalThis.fetch = cf.edgeFetch) {
    sleeps.length = 0;
    return waitUntilEdgeServes(
      { client: cf, stackPrefix: "sk1", cloudfrontDomain: CF_NAME },
      { sleep, fetch },
    );
  }

  it("polls the nearest edge every 2 s until both functions serve the live map", async () => {
    const cf = new FakeCloudFront();
    cf.edgeLag = 2;
    await publish(cf);
    cf.calls.length = 0;
    await wait(cf);
    expect(sleeps).toEqual([2_000, 2_000]);
    expect(cf.edgeRequests.every((u) => u.startsWith(`https://${CF_NAME}/apps/_starkeep/`))).toBe(
      true,
    );
    // The live maps, read once, and again only while the edge differs.
    expect(cf.calls.every((c) => c === "GetFunction")).toBe(true);
    expect(cf.calls.some((c) => /Distribution|KeyValueStore/.test(c))).toBe(false);
  });

  it("returns at once when the edge already serves the live map, after the two live reads", async () => {
    const cf = new FakeCloudFront();
    await wait(cf);
    expect(sleeps).toEqual([]);
    expect(cf.calls).toEqual(["GetFunction", "GetFunction"]);
    expect(cf.edgeRequests).toHaveLength(2);
  });

  it("counts a failed request as not served yet", async () => {
    const cf = new FakeCloudFront();
    let failures = 4; // Two rounds of the two requests.
    await wait(cf, (async (url: string) => {
      if (failures-- > 0) throw new Error("ECONNRESET");
      return cf.edgeFetch(url);
    }) as typeof fetch);
    expect(sleeps).toEqual([2_000, 2_000]);
  });

  it("abandons a request that hangs and counts it as not served yet, so the wait stays bounded", async () => {
    const cf = new FakeCloudFront();
    let hangs = 2; // One round of the two requests.
    sleeps.length = 0;
    await waitUntilEdgeServes(
      { client: cf, stackPrefix: "sk1", cloudfrontDomain: CF_NAME },
      {
        sleep,
        requestTimeoutMs: 10,
        fetch: (async (url: string, init?: RequestInit) => {
          if (hangs-- > 0) {
            // Settles only when the wait aborts the request.
            return new Promise<Response>((_, reject) =>
              init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
            );
          }
          return cf.edgeFetch(url);
        }) as typeof fetch,
      },
    );
    expect(sleeps).toEqual([2_000]);
  });

  it("follows a newer map that another writer published meanwhile", async () => {
    const cf = new FakeCloudFront();
    cf.edgeLag = 1;
    await publish(cf);
    // Another writer publishes the next map before the edge serves ours.
    await publish(cf, async () => [...rows, { appId: "notes", ownAddress: null, movedAt: null }]);
    await wait(cf);
    expect(cf.liveLine(ROUTER)).toContain("notes");
  });

  it("gives up after 2 minutes and says the change may not have reached members yet", async () => {
    const cf = new FakeCloudFront();
    cf.edgeLag = Infinity;
    await publish(cf);
    await expect(wait(cf)).rejects.toThrow(
      "The cloud's edge did not serve the new addresses within 2 minutes. " +
        "They are recorded and reach members once it does. Run the command again to check.",
    );
    expect(sleeps).toHaveLength(60);
  });
});

describe("the temp policy for an address write", () => {
  it("grants the four function calls on the two functions, and nothing on the distribution or a store", () => {
    const policy = JSON.parse(buildTempEdgeAddressPolicy("sk1", "111122223333")) as {
      Statement: Array<{ Action: string | string[]; Resource: string | string[] }>;
    };
    expect(policy.Statement).toEqual([
      expect.objectContaining({
        Action: [
          "cloudfront:GetFunction",
          "cloudfront:DescribeFunction",
          "cloudfront:UpdateFunction",
          "cloudfront:PublishFunction",
        ],
        Resource: [
          "arn:aws:cloudfront::111122223333:function/sk1-signed-out-redirect",
          "arn:aws:cloudfront::111122223333:function/sk1-app-asset-host",
        ],
      }),
    ]);
    expect(JSON.stringify(policy)).not.toMatch(/Distribution|distribution\//);
    expect(JSON.stringify(policy)).not.toMatch(/KeyValueStore|keyvaluestore/);
  });
});
