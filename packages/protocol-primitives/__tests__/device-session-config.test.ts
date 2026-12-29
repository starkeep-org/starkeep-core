/**
 * The discovery answer a device signs in with. It arrives over the network
 * from whatever address the person typed, so it is checked before any of it
 * reaches a sign-in request.
 */
import { describe, expect, it } from "vitest";
import {
  AUTH_CONFIG_ROUTE,
  fetchDeviceAuthConfig,
  isCognitoDomain,
  parseDeviceAuthConfig,
  parseMobileAuthConfig,
} from "../src/index.js";

const GOOD = {
  region: "us-east-2",
  userPoolId: "us-east-2_VCdt366lt",
  deviceClientId: "4ai1rbsjq376jp43kst5bdpbg",
};

describe("parseDeviceAuthConfig", () => {
  it("reads a complete answer", () => {
    expect(parseDeviceAuthConfig(GOOD)).toEqual(GOOD);
  });

  it("refuses a pool from another region than the one named", () => {
    expect(parseDeviceAuthConfig({ ...GOOD, userPoolId: "us-east-1_VCdt366lt" })).toBeNull();
  });

  it("refuses a region that could steer the Cognito endpoint elsewhere", () => {
    expect(parseDeviceAuthConfig({ ...GOOD, region: "evil.example.com/x" })).toBeNull();
  });

  it("refuses a missing or malformed client id", () => {
    expect(parseDeviceAuthConfig({ ...GOOD, deviceClientId: "" })).toBeNull();
    expect(parseDeviceAuthConfig({ ...GOOD, deviceClientId: "a b" })).toBeNull();
    expect(parseDeviceAuthConfig({ region: GOOD.region, userPoolId: GOOD.userPoolId })).toBeNull();
  });

  it("refuses anything that is not an object", () => {
    expect(parseDeviceAuthConfig(null)).toBeNull();
    expect(parseDeviceAuthConfig("us-east-2")).toBeNull();
  });
});

describe("isCognitoDomain", () => {
  it("takes every host name, whatever its ending", () => {
    for (const host of [
      "starkeep-123456789012.auth.us-east-2.amazoncognito.com",
      "auth.photos.example.com",
      "auth.example.xn--p1ai",
      "auth.xn--e1afmkfd.xn--80akhbyknj4f",
      "auth.example.a1",
      `${"a".repeat(63)}.example`,
    ]) {
      expect(isCognitoDomain(host), host).toBe(true);
    }
  });

  it("refuses everything that is more, less or other than a host name", () => {
    for (const value of [
      undefined,
      "",
      "localhost",
      "https://auth.example.com",
      "//auth.example.com",
      "auth.example.com/login",
      "auth.example.com?x=1",
      "auth.example.com#x",
      "auth.example.com:8443",
      "person@auth.example.com",
      "auth.example.com ",
      "auth.example.com\n",
      "auth.example.com.",
      "auth..example.com",
      "-auth.example.com",
      "auth-.example.com",
      "AUTH.example.com",
      "auth.example.\u0440\u0444",
      "10.0.0.1",
      "auth.10.0.0.1",
      "auth.0x7f",
      "auth.0x",
      "[::1]",
      "::1",
      `${"a".repeat(64)}.example`,
      `${"a.".repeat(127)}com`,
    ]) {
      expect(isCognitoDomain(value), String(value)).toBe(false);
    }
  });
});

describe("fetchDeviceAuthConfig", () => {
  it("asks the cloud's discovery route", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify(GOOD));
    }) as unknown as typeof fetch;

    expect(await fetchDeviceAuthConfig("https://d1.cloudfront.net/", fetchImpl)).toEqual(GOOD);
    expect(asked).toEqual([`https://d1.cloudfront.net${AUTH_CONFIG_ROUTE}`]);
  });

  it("says when the cloud cannot answer", async () => {
    const fetchImpl = (async () =>
      new Response("nope", { status: 404 })) as unknown as typeof fetch;
    await expect(fetchDeviceAuthConfig("https://d1.cloudfront.net", fetchImpl)).rejects.toThrow(
      /404/,
    );
  });
});

describe("parseMobileAuthConfig", () => {
  const MOBILE = {
    ...GOOD,
    mobileClientId: "7m0b1lec11ent0000000000000",
    cognitoDomain: "starkeep-123456789012.auth.us-east-2.amazoncognito.com",
  };

  it("reads the mobile half of a complete answer", () => {
    expect(parseMobileAuthConfig(MOBILE)).toEqual({
      region: MOBILE.region,
      userPoolId: MOBILE.userPoolId,
      mobileClientId: MOBILE.mobileClientId,
      cognitoDomain: MOBILE.cognitoDomain,
    });
  });

  it("reads a sign-in page on a domain with an international ending (CLOUD-SETUP-901)", () => {
    const cognitoDomain = "auth.example.xn--p1ai";
    expect(parseMobileAuthConfig({ ...MOBILE, cognitoDomain })).toMatchObject({ cognitoDomain });
    expect(parseDeviceAuthConfig({ ...GOOD, cognitoDomain })).toEqual({ ...GOOD, cognitoDomain });
  });

  it("answers null for a cloud with no mobile-apps client yet", () => {
    expect(parseMobileAuthConfig(GOOD)).toBeNull();
  });

  it("refuses a sign-in domain that is not a bare host name", () => {
    for (const cognitoDomain of [
      "https://login.example.com",
      "login.example.com/steal",
      "login.example.com:8443",
      "",
    ]) {
      expect(parseMobileAuthConfig({ ...MOBILE, cognitoDomain })).toBeNull();
    }
  });
});
