/**
 * The offline client's session probe (STA-95): which of three kinds each
 * answer of `GET <basePath>/api/session?include=access` is. The client opens
 * a member's copy, reports a sign-out, or opens the remembered member's copy
 * with no network, by the kind.
 */
import { describe, expect, it } from "vitest";
import { probeSession } from "../src/browser/client.js";

const answering =
  (status: number, body: string, type = "application/json"): typeof fetch =>
  async () =>
    new Response(body, { status, headers: { "content-type": type } });

describe("probeSession", () => {
  it("names the member, with the answer the copy reads the app's access from", async () => {
    const body = { signedIn: true, userId: "user-1", grants: [], labelKeys: ["faces"] };
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify(body), { status: 200 });
    };
    expect(await probeSession("/apps/dice", fetchImpl)).toEqual({
      kind: "member",
      userId: "user-1",
      access: body,
    });
    expect(urls).toEqual(["/apps/dice/api/session?include=access"]);
  });

  it("answers signed-out for signedIn: false", async () => {
    expect(await probeSession("/a", answering(200, JSON.stringify({ signedIn: false })))).toEqual({
      kind: "signed-out",
    });
  });

  it("answers signed-out for a 401", async () => {
    expect(await probeSession("/a", answering(401, JSON.stringify({ error: "no" })))).toEqual({
      kind: "signed-out",
    });
  });

  it("answers unreachable for a network error", async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await probeSession("/a", fetchImpl)).toEqual({ kind: "unreachable" });
  });

  it("answers unreachable at the time limit for a probe that never answers", async () => {
    const fetchImpl: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    const started = Date.now();
    expect(await probeSession("/a", fetchImpl, 100)).toEqual({ kind: "unreachable" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("waits five seconds by default", async () => {
    let limit = 0;
    const fetchImpl: typeof fetch = (_url, init) => {
      const started = Date.now();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          limit = Date.now() - started;
          reject(init.signal!.reason);
        });
      });
    };
    expect(await probeSession("/a", fetchImpl)).toEqual({ kind: "unreachable" });
    expect(limit).toBeGreaterThanOrEqual(4_900);
  }, 10_000);

  it.each([500, 502, 503, 504])("answers unreachable for a %i", async (status) => {
    expect(await probeSession("/a", answering(status, JSON.stringify({ error: "x" })))).toEqual({
      kind: "unreachable",
    });
  });

  it("answers unreachable for the edge's plain-text 404, as on an app's old address", async () => {
    expect(await probeSession("/a", answering(404, "Not found", "text/plain"))).toEqual({
      kind: "unreachable",
    });
  });

  it("answers unreachable for a 200 whose body is not JSON, as a captive portal's page", async () => {
    expect(await probeSession("/a", answering(200, "<html></html>", "text/html"))).toEqual({
      kind: "unreachable",
    });
  });

  it("answers unreachable for a signed-in answer without the member's id", async () => {
    expect(await probeSession("/a", answering(200, JSON.stringify({ signedIn: true })))).toEqual({
      kind: "unreachable",
    });
  });
});
