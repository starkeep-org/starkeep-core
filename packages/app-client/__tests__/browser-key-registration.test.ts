/**
 * Registering the browser key (STA-95): how `registerKey` reads each answer
 * of the app's key route, and its time limit. The worker's round turns
 * `signed-out` and `offline` into the round's outcome, so a hung
 * registration never holds a round or a sign-out.
 */
import { describe, expect, it } from "vitest";
import { registerKey, type StoredBrowserKey } from "../src/browser/key.js";

const key = { privateKey: {} as CryptoKey, publicKey: "spki", keyId: null } as StoredBrowserKey;

const answering =
  (status: number, body: unknown): typeof fetch =>
  async () =>
    new Response(JSON.stringify(body), { status });

describe("registerKey", () => {
  it("answers the key's id from the app's key route", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ keyId: "key-1" }), { status: 200 });
    };
    expect(await registerKey("/apps/dice/api/session", "user-1", key, fetchImpl)).toEqual({
      status: "registered",
      keyId: "key-1",
    });
    expect(calls).toEqual([
      { url: "/apps/dice/api/session/browser-key", body: { publicKey: "spki", userId: "user-1" } },
    ]);
  });

  it.each([401, 403, 409])("answers signed-out for a %i", async (status) => {
    expect(
      await registerKey("/s", "user-1", key, answering(status, { error: "Not authenticated" })),
    ).toEqual({ status: "signed-out" });
  });

  it("answers offline for a network error", async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await registerKey("/s", "user-1", key, fetchImpl)).toEqual({ status: "offline" });
  });

  it("answers offline at the time limit for a route that never answers", async () => {
    const fetchImpl: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        // A fetch rejects when its signal ends, as the engines do.
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    const started = Date.now();
    expect(await registerKey("/s", "user-1", key, fetchImpl, 200)).toEqual({ status: "offline" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("answers offline at the time limit in an engine that rejects with an error of its own", async () => {
    const fetchImpl: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("The operation was aborted.")),
        );
      });
    expect(await registerKey("/s", "user-1", key, fetchImpl, 50)).toEqual({ status: "offline" });
  });

  it.each([500, 502, 503, 504])(
    "answers offline for a %i, as from a gateway the server behind did not answer",
    async (status) => {
      expect(await registerKey("/s", "user-1", key, answering(status, { error: "x" }))).toEqual({
        status: "offline",
      });
    },
  );

  it("answers failed when the app's server itself says that nobody can check the session", async () => {
    const answer = answering(503, { error: "x", code: "SESSION_UNKNOWN" });
    expect(await registerKey("/s", "user-1", key, answer)).toEqual({ status: "failed" });
  });

  it("throws for another failure, naming the status", async () => {
    await expect(
      registerKey("/s", "user-1", key, answering(400, { error: "boom" })),
    ).rejects.toThrow("browser key registration failed: 400 boom");
    await expect(registerKey("/s", "user-1", key, answering(200, { nope: 1 }))).rejects.toThrow(
      "browser key registration failed: 200",
    );
  });
});
