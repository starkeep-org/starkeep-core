/**
 * The platform's refusal page (STA-351). The gateway's session authorizer
 * passes a page load of an app that the account may not use, with the reason
 * in its context, and the Lambda adapter answers it before any app code runs.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLambdaEntry } from "../src/lambda.js";
import { createWebAppHandler, type ApiGatewayV2Event } from "../src/web.js";

const SENTENCE = "This account cannot use Planner on this cloud.";

/** A page load of Planner, with the context the session authorizer sends. */
function pageLoad(context: Record<string, string>, path = "/settings"): ApiGatewayV2Event {
  return {
    rawPath: `/apps/planner${path}`,
    headers: { host: "cloud.example.com" },
    requestContext: { http: { method: "GET" }, authorizer: { lambda: context } },
  };
}

const REFUSED = { sub: "user-1", appRefusal: SENTENCE };

describe("a page load of an app that the account may not use (ACCESS-265)", () => {
  let assets: string;
  beforeEach(() => {
    assets = mkdtempSync(join(tmpdir(), "refusal-"));
    writeFileSync(join(assets, "index.html"), "<title>Planner</title>");
  });
  afterEach(() => rmSync(assets, { recursive: true, force: true }));

  it("gets the platform's sentence and a way to sign out, and runs no app code", async () => {
    const app = vi.fn(async () => new Response("the app's own page"));
    const handler = await createWebAppHandler({
      basePath: "/apps/planner",
      assetsDir: assets,
      immutablePaths: [],
      shellPaths: ["/settings"],
      requestUpstream: Promise.resolve({ handler: app }),
    });
    for (const path of ["/settings", "/notes/1"]) {
      const res = await handler(pageLoad(REFUSED, path));
      expect(res.statusCode, path).toBe(403);
      expect(res.headers["Content-Type"]).toBe("text/html; charset=utf-8");
      expect(res.headers["Cache-Control"]).toBe("no-store");
      expect(res.body).toContain(`<p>${SENTENCE}</p>`);
      expect(res.body).toContain('<a href="/auth/sign-out?app=planner">Sign out</a>');
    }
    expect(app).not.toHaveBeenCalled();

    // An account that may use the app gets the app.
    const allowed = { sub: "user-1" };
    expect((await handler(pageLoad(allowed))).body).toContain("<title>Planner</title>");
    expect((await handler(pageLoad(allowed, "/notes/1"))).body).toBe("the app's own page");
  });

  it("gets the same page from an app that wraps its own event handler", async () => {
    const app = vi.fn(async (_event: ApiGatewayV2Event) => ({ statusCode: 200, headers: {} }));
    const handler = await createLambdaEntry({ upstream: Promise.resolve({ handler: app }) });
    expect(await handler(pageLoad(REFUSED))).toMatchObject({
      statusCode: 403,
      body: expect.stringContaining(SENTENCE),
    });
    expect(app).not.toHaveBeenCalled();
    expect(await handler(pageLoad({ sub: "user-1" }))).toMatchObject({ statusCode: 200 });
  });

  it("shows an app's name as text, never as markup", async () => {
    const handler = await createLambdaEntry({
      upstream: Promise.resolve({ handler: (_event: ApiGatewayV2Event) => undefined }),
    });
    const res = (await handler(
      pageLoad({ appRefusal: "This account cannot use <b>R&D</b> on this cloud." }),
    )) as unknown as { body: string };
    expect(res.body).toContain(
      "<p>This account cannot use &lt;b>R&amp;D&lt;/b> on this cloud.</p>",
    );
  });

  it("takes the reason from the gateway alone, never from a header", async () => {
    const handler = await createLambdaEntry({
      upstream: Promise.resolve({ handler: (_event: ApiGatewayV2Event) => "the app" }),
    });
    const event = pageLoad({});
    event.headers = { appRefusal: SENTENCE };
    expect(await handler(event)).toBe("the app");
  });
});
