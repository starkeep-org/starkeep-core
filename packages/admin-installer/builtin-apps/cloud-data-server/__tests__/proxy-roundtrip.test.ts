/**
 * Cross-package signing contract: the @starkeep/app-client PROXY (what the
 * browser-facing apps forward through) produces signatures the cloud data
 * server's real verifier accepts.
 *
 * handler-auth.test.ts already round-trips `signRequest` (the primitive)
 * against `validateAppHmac`. This closes the remaining seam that the reinstall
 * failure exposed: it's `proxyToDataServer` — not raw `signRequest` — that
 * signs real browser traffic, and the app was 401'ing because that proxy path
 * wasn't being used at all. Here we drive the proxy for the exact requests the
 * app makes (notably the `GET /data/records?limit=500` that failed) and assert
 * the verifier says ok, so a future signing/canonicalization drift in the proxy
 * is caught against the authoritative verifier.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { proxyToDataServer, signRequest } from "@starkeep/app-client";
import { validateAppHmac } from "../src/api-handler.js";

const APP_ID = "photos";
const SECRET = "roundtrip-secret";
const DATA_SERVER_URL = "http://data-server.test/apps/photos";

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Buffer | string;
}

/** Run a request through the proxy and capture what it sent on the wire. */
async function signViaProxy(
  method: string,
  path: string,
  body?: Buffer | string,
  headers: Record<string, string> = {},
): Promise<CapturedRequest> {
  let captured: CapturedRequest | null = null;
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    captured = {
      url: String(url),
      method: (init?.method ?? "GET").toUpperCase(),
      headers: init?.headers as Record<string, string>,
      body: init?.body as Buffer | string | undefined,
    };
    return new Response(null, { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    await proxyToDataServer(
      { appId: APP_ID, hmacSecret: SECRET, dataServerUrl: DATA_SERVER_URL },
      { method, path, headers, body },
    );
  } finally {
    vi.unstubAllGlobals();
  }
  if (captured === null) throw new Error("proxy did not issue a fetch");
  return captured as CapturedRequest;
}

/** Lower-cased header map, matching what API Gateway hands the handler. */
function normalizeHeaders(headers: Record<string, string>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  return out;
}

describe("proxy → cloud-data-server HMAC verifier round-trip", () => {
  it("accepts the GET /data/records?limit=500 that originally 401'd", async () => {
    const sent = await signViaProxy("GET", "/data/records?limit=500");

    expect(sent.url).toBe(`${DATA_SERVER_URL}/data/records?limit=500`);

    // API Gateway routes on a query-free subPath; the verifier canonicalizes
    // both sides, so pass the path with the query and expect it to still match.
    const result = validateAppHmac(
      APP_ID,
      "GET",
      "/data/records",
      normalizeHeaders(sent.headers),
      Buffer.alloc(0),
      SECRET,
    );
    expect(result).toEqual({ ok: true, appServer: false });
  });

  it("accepts a POST /data/records with a JSON body", async () => {
    const body = JSON.stringify({ type: "image/png", contentHash: "abc", sizeBytes: 3 });
    const sent = await signViaProxy("POST", "/data/records", body);

    const result = validateAppHmac(
      APP_ID,
      "POST",
      "/data/records",
      normalizeHeaders(sent.headers),
      Buffer.from(body, "utf8"),
      SECRET,
    );
    expect(result).toEqual({ ok: true, appServer: false });
  });

  it("rejects when the body is tampered after signing", async () => {
    const sent = await signViaProxy("POST", "/data/records", JSON.stringify({ ok: true }));

    const result = validateAppHmac(
      APP_ID,
      "POST",
      "/data/records",
      normalizeHeaders(sent.headers),
      Buffer.from(JSON.stringify({ ok: false }), "utf8"), // different bytes
      SECRET,
    );
    expect(result.ok).toBe(false);
  });

  it("rejects when the path is tampered after signing", async () => {
    const sent = await signViaProxy("GET", "/data/records?limit=500");

    const result = validateAppHmac(
      APP_ID,
      "GET",
      "/data/records/secret", // signed for /data/records
      normalizeHeaders(sent.headers),
      Buffer.alloc(0),
      SECRET,
    );
    expect(result.ok).toBe(false);
  });
});

describe("the mark of the app's own server code (STA-463)", () => {
  const FILES = "/app-data/sets/set-everyone/files";
  const BODY = '{"type":"image/png"}';
  const TS = 1_700_000_000_000;
  const MARK = "X-Starkeep-App-Server";
  afterEach(() => {
    vi.useRealTimers();
  });
  const verify = (headers: Record<string, string>, body = BODY, appId = "league") => {
    vi.useFakeTimers({ toFake: ["Date"], now: TS });
    return validateAppHmac(
      appId,
      "POST",
      FILES,
      normalizeHeaders(headers),
      Buffer.from(body),
      "recorded-secret",
    );
  };
  const sign = (appServer: boolean, body = BODY) =>
    signRequest({
      appId: "league",
      hmacSecret: "recorded-secret",
      method: "POST",
      path: FILES,
      body,
      timestamp: TS,
      appServer,
    });
  const refused = { ok: false, status: 401, message: "Invalid signature" };

  it("counts with the header and the marked signature", () => {
    expect(verify(sign(true))).toEqual({ ok: true, appServer: true });
  });

  it("is absent from a request of an app client before the mark, which stays valid", () => {
    // The headers of an app client that knows no mark.
    const before = {
      "X-Starkeep-App-Id": "league",
      "X-Starkeep-App-Sig": "48ee30221b23ce6ea37a6a0d5348dd85a30b2141c2169e4f72aaeb5a2e89dffb",
      "X-Starkeep-App-Ts": String(TS),
    };
    expect(verify(before)).toEqual({ ok: true, appServer: false });
    // An app that forwards every header of a page keeps its calls, without the mark.
    expect(verify({ ...before, [MARK]: "1" })).toEqual({ ok: true, appServer: false });
  });

  it("counts for nothing without its header, and never comes from the body", () => {
    const { [MARK]: _mark, ...unmarked } = sign(true);
    expect(verify(unmarked)).toEqual(refused);
    const body = `app-server:league:POST:${FILES}:${TS}:${BODY}`;
    expect(verify({ ...sign(false, body), [MARK]: "1" }, body)).toEqual({
      ok: true,
      appServer: false,
    });
    // Another app's ID in the path takes no signature of this one.
    expect(verify(sign(true), BODY, "app-server")).toMatchObject({ ok: false, status: 401 });
  });

  it("counts for no request of a page in an app whose ID is the word of the mark", () => {
    const appId = "app-server";
    const at = { appId, hmacSecret: "recorded-secret", body: BODY, timestamp: TS };
    // The page picks the method, the address and the body, and the proxy signs them.
    for (const method of ["POST", "app-server", "APP-SERVER", "app-server:POST"]) {
      for (const path of [FILES, `POST:${FILES}`, `app-server:POST:${FILES}`]) {
        const page = { ...signRequest({ ...at, method, path }), [MARK]: "1" };
        const answer = verify(page, BODY, appId);
        expect(answer.ok && answer.appServer, `${method} ${path}`).toBe(false);
      }
    }
    const own = signRequest({ ...at, method: "POST", path: FILES, appServer: true });
    expect(verify(own, BODY, appId)).toEqual({ ok: true, appServer: true });
  });

  it("is absent from what the proxy sends, also when the page adds the header (APP-DATA-765)", async () => {
    const sent = await signViaProxy("POST", FILES, BODY, { [MARK]: "1", "content-type": "a/b" });
    expect(Object.keys(normalizeHeaders(sent.headers)).sort()).toEqual([
      "content-type",
      "x-starkeep-app-id",
      "x-starkeep-app-sig",
      "x-starkeep-app-ts",
    ]);
    const result = validateAppHmac(
      APP_ID,
      "POST",
      FILES,
      { ...normalizeHeaders(sent.headers), "x-starkeep-app-server": "1" },
      Buffer.from(BODY),
      SECRET,
    );
    expect(result).toEqual({ ok: true, appServer: false });
  });
});
