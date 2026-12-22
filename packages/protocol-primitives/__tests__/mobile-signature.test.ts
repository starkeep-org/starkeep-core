/**
 * How a mobile app signs a data-plane request. The broker verifies exactly
 * this message, so a drift here is every phone refused.
 */
import { describe, expect, it } from "vitest";
import {
  MOBILE_KEY_ID_HEADER,
  MOBILE_KEY_SIG_HEADER,
  MOBILE_TS_HEADER,
  NoAttestedKeyError,
  mobileSignedMessage,
  withMobileKeySignature,
  withUserToken,
} from "../src/index.js";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const CHANNEL = "https://d1.cloudfront.net/apps/starkeep-drive";

function recordingFetch() {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response("{}");
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("mobileSignedMessage", () => {
  it("signs the app, method, decoded path, time and body, as the app HMAC does", () => {
    const message = mobileSignedMessage(
      "starkeep-drive",
      "post",
      "/files/common-data%2Fa?x=1",
      1700,
      new TextEncoder().encode('{"a":1}'),
    );
    expect(decode(message)).toBe('starkeep-drive:POST:/files/common-data/a:1700:{"a":1}');
  });

  it("signs an empty body for GET and HEAD", () => {
    const body = new TextEncoder().encode("ignored");
    expect(decode(mobileSignedMessage("d", "GET", "/x", 1, body))).toBe("d:GET:/x:1:");
    expect(decode(mobileSignedMessage("d", "HEAD", "/x", 1, body))).toBe("d:HEAD:/x:1:");
  });
});

describe("withMobileKeySignature", () => {
  const signed: Uint8Array[] = [];
  const signer = {
    keyId: async () => "k".repeat(64),
    sign: async (message: Uint8Array) => {
      signed.push(message);
      return "c2ln";
    },
    now: () => 42,
  };

  it("signs a data-plane request with the path below the channel", async () => {
    const { calls, fetchImpl } = recordingFetch();
    await withMobileKeySignature(
      fetchImpl,
      CHANNEL,
      signer,
    )(`${CHANNEL}/sync/exchange?x=1`, {
      method: "POST",
      body: "{}",
    });
    expect(decode(signed.at(-1)!)).toBe("starkeep-drive:POST:/sync/exchange:42:{}");
    expect(calls[0]!.headers.get(MOBILE_KEY_ID_HEADER)).toBe("k".repeat(64));
    expect(calls[0]!.headers.get(MOBILE_KEY_SIG_HEADER)).toBe("c2ln");
    expect(calls[0]!.headers.get(MOBILE_TS_HEADER)).toBe("42");
  });

  it("keeps the caller's own headers", async () => {
    const { calls, fetchImpl } = recordingFetch();
    await withMobileKeySignature(
      fetchImpl,
      CHANNEL,
      signer,
    )(`${CHANNEL}/health`, {
      headers: { "X-Starkeep-User-Token": "t" },
    });
    expect(calls[0]!.headers.get("X-Starkeep-User-Token")).toBe("t");
  });

  it("never signs a presigned S3 or CloudFront URL, nor a lookalike channel", async () => {
    const { calls, fetchImpl } = recordingFetch();
    const wrapped = withMobileKeySignature(fetchImpl, CHANNEL, signer);
    await wrapped("https://bucket.s3.amazonaws.com/common-data/a?X-Amz-Signature=x");
    await wrapped("https://d1.cloudfront.net/common-data/a?Signature=x");
    await wrapped(`${CHANNEL}-evil/sync/exchange`);
    for (const call of calls) expect(call.headers.get(MOBILE_KEY_SIG_HEADER)).toBeNull();
  });

  it("refuses to send a data-plane request with no registered key", async () => {
    const { fetchImpl } = recordingFetch();
    const wrapped = withMobileKeySignature(fetchImpl, CHANNEL, {
      ...signer,
      keyId: async () => null,
    });
    await expect(
      wrapped(`${CHANNEL}/sync/exchange`, { method: "POST", body: "{}" }),
    ).rejects.toThrow(NoAttestedKeyError);
  });
});

/**
 * A phone and a cloud in simulated time. The cloud's clock is right, the
 * phone's runs `phoneOffsetMs` away from it, and the cloud refuses a signed
 * time more than five minutes from its own, as the cloud data server does.
 */
function phoneAndCloud(phoneOffsetMs: number) {
  let time = Date.UTC(2026, 11, 22, 12);
  const world = {
    phoneOffsetMs,
    answers: [] as number[],
    requests: [] as Array<{ headers: Headers; body: string }>,
    signed: [] as string[],
    pass: (ms: number) => {
      time += ms;
    },
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const signedAt = Number(request.headers.get(MOBILE_TS_HEADER));
      const status = Math.abs(time - signedAt) > 5 * 60_000 ? 401 : 200;
      world.requests.push({ headers: request.headers, body: await request.text() });
      world.answers.push(status);
      return new Response(status === 200 ? "{}" : '{"error":"Stale"}', {
        status,
        headers: { Date: new Date(time).toUTCString() },
      });
    }) as typeof fetch,
    signer: {
      keyId: async () => "k".repeat(64),
      sign: async (message: Uint8Array) => {
        world.signed.push(decode(message));
        return `signature-${world.signed.length}`;
      },
      now: () => time + world.phoneOffsetMs,
    },
  };
  return world;
}

const HOUR = 60 * 60_000;
const EXCHANGE = { method: "POST", body: '{"a":1}' };

describe("a phone whose clock is wrong", () => {
  it("keeps syncing after one refused request, an hour ahead or behind (SYNC-490)", async () => {
    for (const offset of [HOUR, -HOUR]) {
      const world = phoneAndCloud(offset);
      const send = withMobileKeySignature(world.fetchImpl, CHANNEL, world.signer);
      const seen: number[] = [];
      for (let i = 0; i < 3; i++) {
        seen.push((await send(`${CHANNEL}/sync/exchange`, EXCHANGE)).status);
        world.pass(10 * 60_000);
      }
      // SYNC-493: the app sees the accepted answers alone, so no error reaches a screen.
      expect(seen, `offset ${offset}`).toEqual([200, 200, 200]);
      expect(world.answers, `offset ${offset}`).toEqual([401, 200, 200, 200]);
    }
  });

  it("keeps syncing when the clock is set right while the app runs, after one more refused request (SYNC-492)", async () => {
    const world = phoneAndCloud(-HOUR);
    const send = withMobileKeySignature(world.fetchImpl, CHANNEL, world.signer);
    expect((await send(`${CHANNEL}/sync/exchange`, EXCHANGE)).status).toBe(200);
    world.phoneOffsetMs = 0;
    world.answers.length = 0;
    for (let i = 0; i < 3; i++) {
      expect((await send(`${CHANNEL}/sync/exchange`, EXCHANGE)).status).toBe(200);
      world.pass(60_000);
    }
    expect(world.answers).toEqual([401, 200, 200, 200]);
  });

  it("sends the refused request again unchanged but for its time and signature", async () => {
    const world = phoneAndCloud(HOUR);
    const send = withMobileKeySignature(world.fetchImpl, CHANNEL, world.signer);
    const headers = {
      "Content-Type": "application/json",
      "Starkeep-Sync-Version": "3",
      "X-Starkeep-User-Token": "t",
    };
    await send(`${CHANNEL}/sync/exchange`, { ...EXCHANGE, headers });
    await send(new Request(`${CHANNEL}/sync/exchange`, { ...EXCHANGE, headers }));
    // The offset holds after the first call, so a fresh wrapper shows the
    // second try of a `Request`, whose body one send consumes.
    const fresh = withMobileKeySignature(world.fetchImpl, CHANNEL, world.signer);
    await fresh(new Request(`${CHANNEL}/sync/exchange`, { ...EXCHANGE, headers }));
    expect(world.answers).toEqual([401, 200, 200, 401, 200]);
    for (const request of world.requests) {
      expect(request.body).toBe(EXCHANGE.body);
      for (const [name, value] of Object.entries(headers)) {
        expect(request.headers.get(name), name).toBe(value);
      }
    }
    const [refused, accepted] = world.requests;
    for (const name of [MOBILE_TS_HEADER, MOBILE_KEY_SIG_HEADER]) {
      expect(accepted!.headers.get(name), name).not.toBe(refused!.headers.get(name));
    }
    expect(world.signed[1]).toBe(
      `starkeep-drive:POST:/sync/exchange:${accepted!.headers.get(MOBILE_TS_HEADER)}:{"a":1}`,
    );
  });

  it("hands over a refusal for another cause with its answer, after one second try with a wrong clock and none with a right one", async () => {
    for (const [offset, requests] of [
      [HOUR, 2],
      [0, 1],
    ] as const) {
      const world = phoneAndCloud(offset);
      let sent = 0;
      const cloud = (async (input: RequestInfo | URL, init?: RequestInit) => {
        sent++;
        const answer = await world.fetchImpl(input, init);
        if (answer.status === 401) return answer;
        return new Response('{"error":"Unknown key for this user"}', {
          status: 401,
          headers: answer.headers,
        });
      }) as typeof fetch;
      const send = withMobileKeySignature(cloud, CHANNEL, world.signer);
      const refused = await send(`${CHANNEL}/sync/exchange`, EXCHANGE);
      expect(refused.status, `offset ${offset}`).toBe(401);
      expect(await refused.json(), `offset ${offset}`).toEqual({
        error: "Unknown key for this user",
      });
      expect(sent, `offset ${offset}`).toBe(requests);
    }
  });

  it("renews no user token for the refused request", async () => {
    const world = phoneAndCloud(HOUR);
    let asked = 0;
    const send = withUserToken(
      withMobileKeySignature(world.fetchImpl, CHANNEL, world.signer),
      CHANNEL,
      { current: async () => `token-${++asked}` },
    );
    expect((await send(`${CHANNEL}/sync/exchange`, EXCHANGE)).status).toBe(200);
    expect(world.answers).toEqual([401, 200]);
    expect(asked).toBe(1);
  });
});
