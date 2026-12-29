/**
 * How the package's three readers of a `Cookie` header match a name, by the
 * shared table of headers. Each header takes the form that CloudFront and the
 * gateway give it, sorted by name, without the edge function's work. The tests
 * of the edge function (edge-router.test.ts) cover the rows that need it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCookieHeader, readCookie, type HostMode } from "../src/auth/session.js";
import { sessionCookieName } from "../src/auth/cookies.js";
import { createOriginGate } from "../src/edge.js";
import { behindCloudFront, cookieCases } from "./cookie-cases.js";

const savedMode = process.env.STARKEEP_APP_CLIENT_MODE;

beforeEach(() => {
  process.env.STARKEEP_APP_CLIENT_MODE = "cloud";
});

afterEach(() => {
  if (savedMode === undefined) delete process.env.STARKEEP_APP_CLIENT_MODE;
  else process.env.STARKEEP_APP_CLIENT_MODE = savedMode;
});

/** A request with exactly this header, which the `Headers` class would refuse for some characters. */
function requestWith(cookie: string, mode: HostMode): Request {
  const headers = new Map([
    ["cookie", cookie],
    ["x-starkeep-host-mode", mode],
  ]);
  return {
    url: "https://notes.example.com/apps/notes/private",
    method: "GET",
    headers: { get: (name: string) => headers.get(name) ?? null },
  } as unknown as Request;
}

const gate = createOriginGate({ publicPaths: [], signInPath: "/sign-in", basePath: "/apps/notes" });

/** Each reader's answer to whether the session cookie of `mode` is in `header`. */
const READERS: [string, (header: string, mode: HostMode) => boolean][] = [
  ["parseCookieHeader", (h, mode) => parseCookieHeader(h)[sessionCookieName(mode)] !== undefined],
  ["readCookie", (h, mode) => readCookie(requestWith(h, mode), sessionCookieName(mode)) !== null],
  ["the origin gate", (h, mode) => gate(requestWith(h, mode)) === undefined],
];

describe.each(READERS)("%s", (_reader, finds) => {
  describe.each(["own", "shared"] as const)("on the %s address", (mode) => {
    const cases = cookieCases(sessionCookieName(mode), "v").filter((c) => !c.edgeOnly);
    it.each(cases)("$label: $reads", ({ header, reads }) => {
      expect(finds(behindCloudFront(header), mode)).toBe(reads !== null);
    });
  });

  it("finds a plain name that arrives twice, as two paths can hold one each", () => {
    const name = sessionCookieName("shared");
    expect(finds(`${name}=a; ${name}=b`, "shared")).toBe(true);
  });
});

describe("the value", () => {
  it("is the one that the shared table names, also in the browser's order, which the gateway alone keeps", () => {
    for (const { label, header, reads } of cookieCases("__Host-sk_token", "v")) {
      expect(parseCookieHeader(header)["__Host-sk_token"] ?? null, label).toBe(reads);
    }
  });

  it("keeps every character but the spaces and tabs around it", () => {
    expect(parseCookieHeader("x= \u00a0v\u2000\t").x).toBe("\u00a0v\u2000");
  });

  it("is the last one for a plain name that arrives twice", () => {
    expect(parseCookieHeader("sk_token=a; sk_token=b").sk_token).toBe("b");
  });
});
