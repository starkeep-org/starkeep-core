/**
 * The edge's address map, built from the registry's rows (STA-409). The edge
 * reads the map from its functions' first line, so these tests hold the
 * builder to the store's old meaning, key for key, and the functions to
 * CloudFront's 10 KB cap (F141, APP-LIFE-385).
 */
import { describe, expect, it } from "vitest";
import { addressMapLine, edgeRouterFunctionCode } from "../src/builtin-programs/edge-functions";
import {
  AddressMapMissingError,
  FUNCTION_SIZE_LIMIT,
  addressMapFits,
  buildAddressMap,
  addressRoomFits,
  edgeFullMessage,
  noRoomMessage,
  replaceAddressMapLine,
} from "../src/edge-address-map";
import type { OwnAddressRow } from "../src/registry";

const DOMAIN = "cloud.example.com";
const NOW = 1_766_000_000;
const DAY = 24 * 60 * 60;

function row(
  appId: string,
  ownAddress: string | null,
  movedAt: number | null = null,
): OwnAddressRow {
  return { appId, ownAddress, movedAt };
}

describe("the map from the registry", () => {
  it("holds no app for no row", () => {
    expect(addressMapLine(buildAddressMap([], DOMAIN, NOW))).toBe(
      'var OWN=",",SHARED=",",MOVED={};',
    );
  });

  it("lists an app on its own address under the domain, and a shared one", () => {
    const map = buildAddressMap(
      [row("photos", null), row("dice", "dice.cloud.example.com"), row("chess", null)],
      DOMAIN,
      NOW,
    );
    expect(map).toEqual({ own: ["dice"], shared: ["chess", "photos"], moved: {} });
    expect(addressMapLine(map)).toBe('var OWN=",dice,",SHARED=",chess,photos,",MOVED={};');
  });

  it("lists a site-only app as shared, whatever its row holds (SITES-039)", () => {
    const site: OwnAddressRow = { ...row("site", "site.cloud.example.com"), siteOnly: true };
    expect(buildAddressMap([site], DOMAIN, NOW)).toMatchObject({ own: [], shared: ["site"] });
  });

  it("counts an address under another domain, or with no domain, as no entry", () => {
    const rows = [row("dice", "dice.old.example.com"), row("chess", "chess.cloud.example.com")];
    expect(buildAddressMap(rows, DOMAIN, NOW)).toMatchObject({ own: ["chess"], shared: [] });
    expect(buildAddressMap(rows, "", NOW)).toMatchObject({ own: [], shared: [] });
  });

  it("keeps a move for 30 days, and drops it after", () => {
    const map = buildAddressMap(
      [row("dice", null, NOW - 29 * DAY), row("chess", null, NOW - 30 * DAY - 1)],
      DOMAIN,
      NOW,
    );
    expect(map.moved).toEqual({ dice: NOW - 29 * DAY });
  });
});

describe("the live code's first line", () => {
  const map = buildAddressMap([row("dice", "dice.cloud.example.com")], DOMAIN, NOW);
  const opts = { ownAddressDomain: DOMAIN };

  it("is replaced by the new map, and the rules stay as they are", () => {
    const live = edgeRouterFunctionCode(buildAddressMap([], DOMAIN, NOW), opts);
    const patched = replaceAddressMapLine("sk1-signed-out-redirect", live, addressMapLine(map));
    expect(patched).toBe(edgeRouterFunctionCode(map, opts));
  });

  it("is refused when the code predates the map", () => {
    const old = "import cf from 'cloudfront';\nvar kvs = cf.kvs(\"id\");\n";
    expect(() =>
      replaceAddressMapLine("sk1-signed-out-redirect", old, addressMapLine(map)),
    ).toThrow(AddressMapMissingError);
    expect(() => replaceAddressMapLine("sk1-app-asset-host", old, "")).toThrow(
      /Update the platform first: starkeep update --all\./,
    );
  });
});

describe("the room for web apps (F141, APP-LIFE-385)", () => {
  const long = (i: number) => `${String(i).padStart(2, "0")}${"a".repeat(61)}`;
  const host = (id: string) => `${id}.${DOMAIN}`;
  /** As many 63-character ids as the room holds under `domain`. */
  const fill = (domain: string) => {
    const ids: string[] = [];
    while (addressRoomFits([...ids, long(ids.length)], domain)) ids.push(long(ids.length));
    return ids;
  };

  it("holds 23 apps with 63-character ids", () => {
    expect(
      addressRoomFits(
        Array.from({ length: 23 }, (_, i) => long(i)),
        DOMAIN,
      ),
    ).toBe(true);
  });

  it("keeps room for every map the apps can reach: on either address, each moved now", () => {
    const ids = fill(DOMAIN);
    for (const own of [true, false]) {
      const rows = ids.map((id) => row(id, own ? host(id) : null, NOW));
      const map = buildAddressMap(rows, DOMAIN, NOW);
      expect(addressMapFits(map, DOMAIN)).toBe(true);
      const router = edgeRouterFunctionCode(map, { ownAddressDomain: DOMAIN });
      expect(Buffer.byteLength(router)).toBeLessThanOrEqual(FUNCTION_SIZE_LIMIT);
    }
    expect(addressRoomFits([...ids, long(ids.length)], DOMAIN)).toBe(false);
  });

  it("counts the domain, which the functions carry", () => {
    const ids = fill("");
    expect(addressRoomFits(ids, "")).toBe(true);
    expect(addressRoomFits(ids, `${"d".repeat(200)}.example.com`)).toBe(false);
  });

  it("counts an app id once", () => {
    const ids = fill(DOMAIN);
    expect(addressRoomFits([...ids, ids[0]!], DOMAIN)).toBe(true);
  });

  it("names the reason in words the cloud operator acts on", () => {
    expect(noRoomMessage("dice")).toBe(
      "The cloud's edge has no room for dice: every web app takes room in the edge's 10 KB address map. " +
        "Uninstall a web app to make room.",
    );
    expect(edgeFullMessage("cloud.example.com")).toBe(
      "The cloud's edge has no room for its web apps under cloud.example.com: every web app takes room " +
        "in the edge's 10 KB address map. Nothing was deployed. Uninstall a web app, then run the update again.",
    );
    expect(edgeFullMessage("")).toBe(
      "The cloud's edge has no room for its web apps: every web app takes room " +
        "in the edge's 10 KB address map. Nothing was deployed. Uninstall a web app, then run the update again.",
    );
  });
});
