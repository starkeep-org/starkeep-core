/**
 * How the package's three readers of a `Cookie` header match a name. A browser
 * keeps every character of a name except the spaces and tabs around it, so a
 * name with any other character in front is another cookie.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCookieHeader, readCookie, type HostMode } from "../src/auth/session.js";
import { sessionCookieName } from "../src/auth/cookies.js";
import { createOriginGate } from "../src/edge.js";

const savedMode = process.env.STARKEEP_APP_CLIENT_MODE;

beforeEach(() => {
  process.env.STARKEEP_APP_CLIENT_MODE = "cloud";
});

afterEach(() => {
  if (savedMode === undefined) delete process.env.STARKEEP_APP_CLIENT_MODE;
  else process.env.STARKEEP_APP_CLIENT_MODE = savedMode;
});

/** The characters that `String.trim` removes and a browser keeps, and their UTF-8 bytes read as Latin-1. */
const OTHER_CHARACTERS: [string, string][] = ["\u00a0", "\u2000", "\ufeff"].flatMap((c) => {
  const code = `U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
  return [
    [code, c],
    [`the bytes of ${code}`, Buffer.from(c, "utf8").toString("latin1")],
  ] as [string, string][];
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
    const name = sessionCookieName(mode);

    it("finds the name, also between spaces and tabs", () => {
      expect(finds(`${name}=v`, mode)).toBe(true);
      expect(finds(`a=1; ${name}=v; b=2`, mode)).toBe(true);
      expect(finds(`a=1; \t ${name}=v \t; b=2`, mode)).toBe(true);
    });

    it.each(OTHER_CHARACTERS)("takes a name with %s in front as another name", (_label, c) => {
      expect(finds(`${c}${name}=v`, mode)).toBe(false);
      expect(finds(`a=1; ${c}${name}=v`, mode)).toBe(false);
      expect(finds(`a=1; ${c} ${name}=v`, mode)).toBe(false);
    });

    it.each(OTHER_CHARACTERS)("takes a name with %s behind as another name", (_label, c) => {
      expect(finds(`${name}${c}=v`, mode)).toBe(false);
    });

    it.each(OTHER_CHARACTERS)("finds the name beside one with %s in front", (_label, c) => {
      expect(finds(`${c}${name}=other; ${name}=v`, mode)).toBe(true);
      expect(finds(`${name}=v; ${c}${name}=other`, mode)).toBe(true);
    });
  });

  it("takes a `__Host-` name that arrives twice as absent", () => {
    const name = sessionCookieName("own");
    expect(finds(`${name}=a; ${name}=b`, "own")).toBe(false);
    expect(finds(`${name}=a; x=1; ${name}=a`, "own")).toBe(false);
    expect(finds(`${name}=%; ${name}=b`, "own")).toBe(false);
  });

  it("finds a plain name that arrives twice, as two paths can hold one each", () => {
    const name = sessionCookieName("shared");
    expect(finds(`${name}=a; ${name}=b`, "shared")).toBe(true);
  });
});

describe("the value", () => {
  it.each(OTHER_CHARACTERS)("keeps %s at both ends", (_label, c) => {
    expect(parseCookieHeader(`x= ${c}v${c}\t`).x).toBe(`${c}v${c}`);
  });

  it("is the last one for a plain name that arrives twice", () => {
    expect(parseCookieHeader("sk_token=a; sk_token=b").sk_token).toBe("b");
  });
});
