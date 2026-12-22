/**
 * The browser key's exchange signature (STA-95), checked the way the cloud
 * data server checks it (`verifyBrowserSignature` in the cloud data server's
 * `browser-keys.ts`): the public key as a base64 SubjectPublicKeyInfo, and an
 * IEEE P1363 ECDSA P-256 signature over `mobileSignedMessage`. WebCrypto in
 * Node signs as a browser's does.
 */
import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCloudClock, mobileSignedMessage } from "@starkeep/protocol-primitives";
import {
  signingHeaders,
  withBrowserKeySignature,
  type StoredBrowserKey,
} from "../src/browser/key.js";

async function browserKey(): Promise<StoredBrowserKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  return {
    privateKey: pair.privateKey,
    publicKey: Buffer.from(spki).toString("base64"),
    keyId: "a".repeat(64),
  };
}

function cloudAccepts(
  key: StoredBrowserKey,
  headers: Record<string, string>,
  args: { channel: string; body: string },
): boolean {
  const message = mobileSignedMessage(
    args.channel,
    "POST",
    "/sync/exchange",
    Number(headers["X-Starkeep-App-Ts"]),
    Buffer.from(args.body),
  );
  return verify(
    "sha256",
    message,
    {
      key: createPublicKey({
        key: Buffer.from(key.publicKey, "base64"),
        format: "der",
        type: "spki",
      }),
      dsaEncoding: "ieee-p1363",
    },
    Buffer.from(headers["X-Starkeep-Key-Sig"]!, "base64"),
  );
}

describe("the browser key's exchange headers", () => {
  it("sign the app's own channel as the cloud verifies it, with no channel header", async () => {
    const key = await browserKey();
    const body = JSON.stringify({ watermarks: {}, records: [] });
    const headers = await signingHeaders(
      { key, channel: "dice", appId: "dice", path: "/sync/exchange" },
      body,
      1_700_000_000_000,
    );
    expect(headers).toMatchObject({
      "X-Starkeep-Browser-Key-Id": key.keyId,
      "X-Starkeep-App-Ts": "1700000000000",
    });
    expect(headers).not.toHaveProperty("X-Starkeep-Sync-Channel");
    expect(cloudAccepts(key, headers, { channel: "dice", body })).toBe(true);
    // The signature names the channel, so the cloud refuses it on Drive's.
    expect(cloudAccepts(key, headers, { channel: "starkeep-drive", body })).toBe(false);
  });

  it("sign Drive's channel as the cloud verifies it, and name the channel", async () => {
    const key = await browserKey();
    const body = JSON.stringify({ watermarks: {}, labels: [] });
    const headers = await signingHeaders(
      { key, channel: "starkeep-drive", appId: "dice", path: "/sync/exchange" },
      body,
      Date.now(),
    );
    expect(headers["X-Starkeep-Sync-Channel"]).toBe("starkeep-drive");
    expect(cloudAccepts(key, headers, { channel: "starkeep-drive", body })).toBe(true);
    expect(cloudAccepts(key, headers, { channel: "starkeep-drive", body: `${body} ` })).toBe(false);
  });

  it("refuse to sign with a key the cloud has not registered", async () => {
    const key = { ...(await browserKey()), keyId: null };
    await expect(
      signingHeaders(
        { key, channel: "dice", appId: "dice", path: "/sync/exchange" },
        "",
        Date.now(),
      ),
    ).rejects.toThrow("not registered");
  });
});

describe("the browser key's fetch", () => {
  it("refuses a Request, whose method and headers the signature would not carry over", async () => {
    let sent = 0;
    const cloud = (async () => {
      sent++;
      return new Response("{}");
    }) as typeof fetch;
    const signed = withBrowserKeySignature(
      cloud,
      { key: await browserKey(), appId: "dice", channel: "dice", path: "/sync/exchange" },
      createCloudClock(),
    );
    const request = new Request("https://dice.cloud.example.com/apps/dice/sync/exchange", {
      method: "POST",
      headers: { "Starkeep-Sync-Version": "3" },
    });
    await expect(signed(request, { body: "{}" })).rejects.toThrow("a URL and a string body only");
    expect(sent).toBe(0);
  });
});

describe("a browser whose clock is wrong", () => {
  it("signs a refused request again with the cloud's time, and every later request on any route", async () => {
    const key = await browserKey();
    const browserTime = 1_700_000_000_000;
    const cloudTime = browserTime + 60 * 60_000;
    const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const cloud = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = Object.fromEntries(new Headers(init?.headers));
      sent.push({ url: String(input), headers, body: String(init?.body) });
      const accepted = Number(headers["x-starkeep-app-ts"]) === cloudTime;
      return new Response("{}", {
        status: accepted ? 200 : 401,
        headers: { Date: new Date(cloudTime).toUTCString() },
      });
    }) as typeof fetch;
    const clock = createCloudClock(() => browserTime);
    const base = "https://dice.cloud.example.com/apps/dice";
    const post = (channel: string, path: string) =>
      withBrowserKeySignature(
        cloud,
        { key, appId: "dice", channel, path },
        clock,
      )(`${base}${path}`, {
        method: "POST",
        headers: { "Starkeep-Sync-Version": "3" },
        body: '{"a":1}',
      });
    expect((await post("dice", "/sync/exchange")).status).toBe(200);
    expect((await post("starkeep-drive", "/sync/exchange")).status).toBe(200);
    expect((await post("dice", "/push/ticket")).status).toBe(200);
    expect(sent.map((r) => Number(r.headers["x-starkeep-app-ts"]) - browserTime)).toEqual([
      0,
      ...Array<number>(3).fill(60 * 60_000),
    ]);
    for (const request of sent) {
      expect(request.body).toBe('{"a":1}');
      expect(request.headers["starkeep-sync-version"]).toBe("3");
    }
    const second = sent[1]!;
    expect(
      cloudAccepts(
        key,
        {
          "X-Starkeep-App-Ts": second.headers["x-starkeep-app-ts"]!,
          "X-Starkeep-Key-Sig": second.headers["x-starkeep-key-sig"]!,
        },
        { channel: "dice", body: second.body },
      ),
    ).toBe(true);
  });
});
