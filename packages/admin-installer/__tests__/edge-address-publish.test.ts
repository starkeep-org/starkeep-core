/**
 * The address map's writer (STA-409): it rebuilds the map from the registry,
 * replaces the first line of both live functions, publishes them, and waits
 * for the distribution. Every call is a free CloudFront control-plane call on
 * functions and distributions; none touches a KeyValueStore.
 */
import { describe, expect, it } from "vitest";
import { addressMapLine } from "../src/builtin-programs/edge-functions";
import { buildAddressMap } from "../src/edge-address-map";
import { publishAddressMap, waitUntilDeployed } from "../src/edge-address-publish";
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
    // A shared entry takes the same room as an own one, and a move adds
    // room, so only an uninstall makes room.
    await expect(publish(cf, async () => many)).rejects.toThrow(
      /10 KB limit\. Uninstall a web app to make room\.$/,
    );
    expect(cf.calls).not.toContain("UpdateFunction");
  });
});

describe("waiting for the edge", () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };

  it("polls every 10 s until the distribution reports Deployed", async () => {
    const cf = new FakeCloudFront();
    cf.statuses = ["InProgress", "InProgress", "Deployed"];
    sleeps.length = 0;
    await waitUntilDeployed(cf, "E1DIST", { sleep });
    expect(cf.calls).toEqual(["GetDistribution", "GetDistribution", "GetDistribution"]);
    expect(sleeps).toEqual([10_000, 10_000]);
  });

  it("gives up after 20 minutes with a message", async () => {
    const cf = new FakeCloudFront();
    cf.statuses = ["InProgress"];
    await expect(waitUntilDeployed(cf, "E1DIST", { sleep })).rejects.toThrow(
      "The cloud's edge did not finish deploying within 20 minutes.",
    );
    expect(cf.calls).toHaveLength(121);
  });
});

describe("the temp policy for an address write", () => {
  it("grants the four function calls on the two functions and the distribution's read, and nothing on a store", () => {
    const policy = JSON.parse(buildTempEdgeAddressPolicy("sk1", "111122223333", "E1DIST")) as {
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
      expect.objectContaining({
        Action: "cloudfront:GetDistribution",
        Resource: "arn:aws:cloudfront::111122223333:distribution/E1DIST",
      }),
    ]);
    expect(JSON.stringify(policy)).not.toMatch(/KeyValueStore|keyvaluestore/);
  });
});
