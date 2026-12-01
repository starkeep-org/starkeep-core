/**
 * A public site over its whole life, on real AWS: a site-only app is installed,
 * changed and removed the ways an app developer and a cloud operator change
 * one. The journey's own step covers a site beside a web app's compute.
 *
 * The app lives in a temporary folder, because each step installs another
 * manifest or other files. It has compute in one step alone, so most installs
 * build no Lambda and take a minute each.
 *
 * These steps are the only ones that show what S3 and CloudFront do with an
 * unsandboxed site's objects: that S3 accepts the one-part upload, that the two
 * settings give the same bytes two ETags, and that CloudFront hands the marker
 * to the function that reads it.
 */

import { afterAll, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SITE_SANDBOX_POLICY } from "@starkeep/admin-installer";
import { LambdaClient, ListFunctionsCommand } from "@aws-sdk/client-lambda";
import { REGION, STACK_PREFIX } from "./env.js";
import { runInstallCli, type AdminSession } from "./installers.js";
import type { RunPaths, TestStackConfig } from "./run-state.js";

const APP_ID = "probe-site";

const HOME = "<!doctype html><title>Version one</title><h1>Version one</h1>";
const FILES: Record<string, string> = {
  "index.html": HOME,
  "old.html": "<!doctype html><title>Old</title>",
  "404.html": "<!doctype html><title>The site's own not-found page</title>",
};

/** Behind the gateway's JWT authorizer, so a signed-out call answers 401 while the route exists. */
const HANDLER = {
  name: "api",
  handler: "api.handler",
  memoryMb: 128,
  timeoutSeconds: 10,
  routes: ["POST /api/hello"],
};

export interface SiteStepsContext {
  readonly paths: RunPaths;
  readonly config: () => TestStackConfig;
  readonly session: () => AdminSession;
}

export function defineSiteSteps(s: SiteStepsContext): void {
  const dir = mkdtempSync(join(tmpdir(), "starkeep-probe-site-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const site = () => `${s.config().publicBaseUrl!.replace(/\/+$/, "")}/sites/${APP_ID}/`;

  /** Write the app's folder: its manifest, its site's files, and a handler when it has compute. */
  function writeApp(
    publicSite: { sandbox?: boolean } | null,
    files = FILES,
    { compute = false }: { compute?: boolean } = {},
  ): void {
    rmSync(join(dir, "site"), { recursive: true, force: true });
    const write = (name: string, text: string): void => {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    };
    for (const [name, text] of Object.entries(files)) write(`site/${name}`, text);
    write("api.mjs", 'export const handler = async () => ({ statusCode: 200, body: "hello" });');
    write(
      "package.json",
      JSON.stringify({
        name: APP_ID,
        private: true,
        scripts: { bundle: 'zip -rq "$STARKEEP_BUNDLE_OUT" site api.mjs' },
      }),
    );
    write(
      "starkeep.manifest.json",
      JSON.stringify({
        id: APP_ID,
        name: "Probe site",
        version: "0.1.0",
        description: "Platform test fixture: a public site with no app behind it.",
        tier: "official",
        targets: ["cloud"],
        infraRequirements: {
          ...(publicSite ? { publicSite: { bundleDir: "site", ...publicSite } } : {}),
          ...(compute ? { compute: { enabled: true, handlers: [HANDLER] } } : {}),
        },
      }),
    );
  }

  const run = (script: "cli-install-app" | "cli-uninstall-app", flags: string[] = []) =>
    runInstallCli(script, [APP_ID, "--app-dir", dir, ...flags], s.paths, s.session());

  /**
   * Fetch the site until `ready` accepts the answer, or a minute passes: the
   * edge may hold a copy for its one-second minimum, and an upload can lag.
   */
  async function visit(
    path: string,
    ready: (res: Response, body: string) => boolean,
    headers: Record<string, string> = {},
  ): Promise<{ res: Response; body: string }> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${site()}${path}`, { redirect: "manual", headers });
      const body = await res.text();
      if (ready(res, body) || attempt >= 20) return { res, body };
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  const gone = async (path: string): Promise<void> => {
    const { res } = await visit(path, (r) => r.status === 404);
    expect(res.status, `${path || "the home page"} of ${site()}`).toBe(404);
  };
  const sandboxOf = (res: Response) => res.headers.get("content-security-policy");

  /** The app's Lambda functions, as the AWS console lists them. */
  async function lambdas(): Promise<string[]> {
    const lambda = new LambdaClient({ region: REGION });
    const names: string[] = [];
    let marker: string | undefined;
    do {
      const page = await lambda.send(new ListFunctionsCommand({ Marker: marker }));
      names.push(...(page.Functions ?? []).map((f) => f.FunctionName ?? ""));
      marker = page.NextMarker;
    } while (marker);
    return names.filter((n) => n.startsWith(`${STACK_PREFIX}-app-${APP_ID}-`));
  }

  let sandboxedEtag: string;
  let unsandboxedEtag: string;

  // SITES-008, SITES-014
  it("installs a site-only app: its site answers, and the app has no Lambda", async () => {
    writeApp({});
    const out = await run("cli-install-app");
    expect(out).toContain(`Public site: ${site()} answered 200.`);

    const { res, body } = await visit("", (r) => r.status === 200);
    expect(res.status).toBe(200);
    expect(body).toBe(HOME);
    expect(sandboxOf(res)).toBe(SITE_SANDBOX_POLICY);
    sandboxedEtag = res.headers.get("etag")!;
    expect(sandboxedEtag).not.toMatch(/-1"$/);

    expect(await lambdas()).toEqual([]);
  });

  // SITES-019
  it("a page the site does not have answers the platform's 404, not the site's own", async () => {
    const { res, body } = await visit("missing.html", (r) => r.status === 404);
    expect(res.status).toBe(404);
    expect(body).not.toContain("The site's own not-found page");
  });

  // SITES-028
  it("turning the sandbox off reaches a visitor who holds the sandboxed page", async () => {
    writeApp({ sandbox: false });
    await run("cli-install-app");
    const { res, body } = await visit("", (r) => r.status === 200 && sandboxOf(r) === null, {
      "if-none-match": sandboxedEtag,
    });
    // Not a 304, which would keep the headers of the copy the visitor holds.
    expect(res.status).toBe(200);
    expect(sandboxOf(res)).toBeNull();
    expect(body).toBe(HOME);
    // S3 ends a multipart object's ETag in the number of its parts.
    unsandboxedEtag = res.headers.get("etag")!;
    expect(unsandboxedEtag).toMatch(/-1"$/);
    // The marker is the platform's own, and no visitor sees it.
    expect(res.headers.get("x-amz-meta-starkeep-site-sandbox")).toBeNull();
  });

  // SITES-029
  it("turning the sandbox back on reaches a visitor who holds the unsandboxed page", async () => {
    writeApp({});
    await run("cli-install-app");
    const { res, body } = await visit("", (r) => r.status === 200 && sandboxOf(r) !== null, {
      "if-none-match": unsandboxedEtag,
    });
    expect(res.status).toBe(200);
    expect(sandboxOf(res)).toBe(SITE_SANDBOX_POLICY);
    expect(body).toBe(HOME);
    expect(res.headers.get("etag")).toBe(sandboxedEtag);
  });

  // SITES-010, SITES-011
  it("a reinstall shows the new version and drops the page it removed", async () => {
    const { "old.html": _dropped, ...kept } = FILES;
    const next = HOME.replaceAll("one", "two");
    writeApp({}, { ...kept, "index.html": next });
    await run("cli-install-app");
    const { body } = await visit("", (_r, text) => text.includes("Version two"));
    expect(body).toBe(next);
    await gone("old.html");
  });

  // SITES-012
  it("removing the web app alone takes the site down, and an install brings it back", async () => {
    await run("cli-uninstall-app", ["--web"]);
    await gone("");
    await run("cli-install-app");
    const { res } = await visit("", (r) => r.status === 200);
    expect(res.status).toBe(200);
  });

  // SITES-021
  it("a reinstall whose manifest drops compute removes the Lambda and keeps the site", async () => {
    const route = `${s.config().publicBaseUrl!.replace(/\/+$/, "")}/apps/${APP_ID}/api/hello`;
    const answers = async (status: number): Promise<number> => {
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(route, { method: "POST" });
        await res.arrayBuffer();
        if (res.status === status || attempt >= 20) return res.status;
        await new Promise((r) => setTimeout(r, 3000));
      }
    };
    writeApp({}, FILES, { compute: true });
    await run("cli-install-app");
    expect(await lambdas()).toHaveLength(1);
    expect(await answers(401)).toBe(401);

    writeApp({});
    await run("cli-install-app");
    expect(await lambdas()).toEqual([]);
    // The gateway holds no such route any more.
    expect(await answers(404)).toBe(404);
    const { res } = await visit("", (r) => r.status === 200);
    expect(res.status).toBe(200);
  });

  // SITES-013
  it("a reinstall whose manifest drops the site takes it down", async () => {
    // The manifest now offers no surface at all.
    writeApp(null);
    await run("cli-install-app");
    await gone("");
  });

  // SITES-012
  it("uninstalls the site-only app", async () => {
    await run("cli-uninstall-app");
    await gone("");
  });
}
