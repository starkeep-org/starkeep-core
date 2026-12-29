import { describe, expect, it } from "vitest";
import type { Look } from "./connect.js";
import {
  pageCookieDeletions,
  plantedLeft,
  plantedPageCookies,
  signInPageHost,
  watchSignInPage,
} from "./sign-in.js";

const GATEWAY = "https://abc.execute-api.us-east-2.amazonaws.com";
const CONNECT = "https://connect.photos.example.com/connections";
const HOST = "auth.photos.example.com";
const AUTHORIZE = `https://${HOST}/oauth2/authorize?state=secret`;

const answers =
  (pages: Record<string, { status: number; location?: string }>): Look =>
  async (url) => {
    const page = pages[url];
    if (!page) throw new Error(`nothing answers at ${new URL(url).host}`);
    return { status: page.status, location: page.location ?? null };
  };

const toSignIn = {
  [`${GATEWAY}/connections`]: { status: 302, location: CONNECT },
  [CONNECT]: { status: 302, location: AUTHORIZE },
};

describe("signInPageHost", () => {
  it("names the host whose sign-in form answers, from either address of the pages", async () => {
    const page = { [AUTHORIZE]: { status: 302, location: `https://${HOST}/login?state=secret` } };
    expect(await signInPageHost(GATEWAY, answers({ ...toSignIn, ...page }))).toBe(HOST);
    const direct = { [`${GATEWAY}/connections`]: { status: 302, location: AUTHORIZE } };
    expect(await signInPageHost(GATEWAY, answers({ ...direct, ...page }))).toBe(HOST);
  });

  it("fails on an answer that is not this cloud's sign-in page, and names no query", async () => {
    const cases: [{ status: number; location?: string }, string][] = [
      [{ status: 403 }, `${HOST}/oauth2/authorize answered 403`],
      [{ status: 200 }, `${HOST}/oauth2/authorize answered 200`],
      [{ status: 302, location: "/error?x=secret" }, `${HOST} led a sign-in to ${HOST}/error`],
    ];
    for (const [answer, message] of cases) {
      const failed = signInPageHost(GATEWAY, answers({ ...toSignIn, [AUTHORIZE]: answer }));
      const err = await failed.then(
        () => new Error("no failure"),
        (e: Error) => e,
      );
      expect(err.message).toBe(message);
    }
  });
});

describe("watchSignInPage", () => {
  it("starts one sign-in at a time and names the pages in their order", async () => {
    let live = "https://pool.auth.us-east-2.amazoncognito.com";
    let open = 0;
    let most = 0;
    let asked = 0;
    let done = () => {};
    const enough = new Promise<void>((resolve) => (done = resolve));
    const watch = watchSignInPage(GATEWAY, {
      open: async (url) => {
        most = Math.max(most, ++open);
        await new Promise((r) => setTimeout(r, 1));
        open--;
        if (url.startsWith(GATEWAY)) {
          if (++asked === 4) live = `https://${HOST}`;
          if (asked === 8) done();
          return { status: 302, location: `${live}/oauth2/authorize` };
        }
        return { status: 302, location: "/login" };
      },
      everyMs: 1,
      lingerMs: 5,
    });
    await enough;
    expect(await watch.stop()).toEqual({
      failures: [],
      lost: [],
      hosts: ["pool.auth.us-east-2.amazoncognito.com", HOST],
    });
    expect(most).toBe(1);
  });
});

describe("the planted cookies and their deletion", () => {
  it("counts the deletions that name a domain, with their header names", () => {
    const deletion = "cognito=; Domain=example.com; Path=/; Max-Age=0";
    const own = ["sk_auth=x; Path=/auth; Max-Age=600", "sk_old=; Path=/auth; Max-Age=0"];
    expect(pageCookieDeletions([...own, deletion])).toEqual({
      count: 1,
      bytes: `set-cookie: ${deletion}\r\n`.length,
    });
  });

  it("names a cookie that is left without its value", () => {
    expect(plantedPageCookies(["example.com"])).toHaveLength(20);
    const cookie = { name: "cognito", domain: ".example.com", path: "/login" };
    expect(
      plantedLeft([
        { ...cookie, value: "planted" },
        { ...cookie, value: "planted", partitionKey: "https://example.com" } as typeof cookie & {
          value: string;
        },
        { ...cookie, value: "real" },
      ]),
    ).toEqual(["cognito .example.com/login plain", "cognito .example.com/login partitioned"]);
  });
});
