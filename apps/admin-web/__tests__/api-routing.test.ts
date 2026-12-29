/**
 * The route table: which path and method reaches which handler.
 *
 * Every other file in this suite calls a handler directly, which says nothing
 * about whether a request can get to it. `src/api.ts` decides that, and a change
 * to it can silently reroute a path, or hand a handler a dynamic segment that is
 * still percent-encoded and so matches no id.
 *
 * The handlers are replaced by spies. What is under test is the dispatch, and a
 * real handler would drag in the filesystem, AWS and child processes for
 * assertions that are about none of those.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeDataDir } from "./helpers";

process.env.STARKEEP_DIR = makeDataDir("adminweb-api-routing-");

/** Records which route module ran, and with what. */
const seen: Array<{ module: string; export: string; url: string; params?: unknown }> = [];

function spy(moduleName: string, exportNames: string[]) {
  const mod: Record<string, unknown> = {};
  for (const name of exportNames) {
    mod[name] = (req?: Request, ctx?: { params: Promise<Record<string, string>> }) => {
      seen.push({
        module: moduleName,
        export: name,
        url: req?.url ?? "",
        params: ctx?.params,
      });
      return Response.json({ module: moduleName, export: name });
    };
  }
  return mod;
}

vi.mock("../src/routes/apps-list", () => spy("apps-list", ["GET"]));
vi.mock("../src/routes/apps-install", () => spy("apps-install", ["POST"]));
vi.mock("../src/routes/apps-uninstall", () => spy("apps-uninstall", ["POST"]));
vi.mock("../src/routes/apps-cloud-list", () => spy("apps-cloud-list", ["POST"]));
vi.mock("../src/routes/apps-cloud-install", () => spy("apps-cloud-install", ["POST"]));
vi.mock("../src/routes/apps-cloud-address", () => spy("apps-cloud-address", ["POST"]));
vi.mock("../src/routes/apps-install-status", () => spy("apps-install-status", ["GET"]));
vi.mock("../src/routes/apps-data", () => spy("apps-data", ["GET", "POST"]));
vi.mock("../src/routes/apps-dependencies", () => spy("apps-dependencies", ["GET", "POST"]));
vi.mock("../src/routes/cloud-data-server-install", () =>
  spy("cloud-data-server-install", ["POST"]),
);
vi.mock("../src/routes/cloud-deploy-status", () => spy("cloud-deploy-status", ["GET"]));
vi.mock("../src/routes/cognito-outputs", () => spy("cognito-outputs", ["POST"]));
vi.mock("../src/routes/config", () => spy("config", ["GET", "PATCH"]));
vi.mock("../src/routes/costs", () => spy("costs", ["POST"]));
vi.mock("../src/routes/cost-report", () => spy("cost-report", ["POST"]));
vi.mock("../src/routes/custom-domain", () => spy("custom-domain", ["PUT", "CHECK", "ZONE"]));
vi.mock("../src/routes/auth", () => spy("auth", ["SESSION", "SIGN_OUT", "START", "CALLBACK"]));
vi.mock("../src/routes/this-machine", () =>
  spy("this-machine", ["GET", "POST_CONFIRM", "POST_SIGN_OUT", "POST_CLOUD"]),
);
vi.mock("../src/routes/library-views", () => spy("library-views", ["LIST", "END"]));
vi.mock("../src/routes/users", () =>
  spy("users", [
    "LIST",
    "CREATE",
    "SET_GROUP",
    "SET_APPS",
    "SET_NAME",
    "SET_ENABLED",
    "RESET_PASSWORD",
    "SIGN_OUT_EVERYWHERE",
  ]),
);
vi.mock("../src/routes/drive-install", () => spy("drive-install", ["POST"]));
vi.mock("../src/routes/exec-daemon", () => spy("exec-daemon", ["POST"]));
vi.mock("../src/routes/exec-daemon-status", () => spy("exec-daemon-status", ["GET"]));
vi.mock("../src/routes/exec-deploy-outputs", () => spy("exec-deploy-outputs", ["GET"]));
vi.mock("../src/routes/exec-stream", () => spy("exec-stream", ["POST"]));
vi.mock("../src/routes/stand-ins", () =>
  spy("stand-ins", [
    "GET",
    "PUT",
    "POST_FREE_UP_SPACE",
    "POST_REAP",
    "POST_VERIFY",
    "GET_NOT_STORED",
    "GET_LIBRARY_STANDARDS",
  ]),
);
vi.mock("../src/routes/deployment-settings", () => spy("deployment-settings", ["GET", "PUT"]));
vi.mock("../src/routes/runtime-config", () => spy("runtime-config", ["GET"]));
vi.mock("../src/routes/public-shares", () =>
  spy("public-shares", ["list", "revoke", "driveCapability"]),
);

const { api } = await import("../src/api");

const ORIGIN = "http://localhost:3000";

async function call(method: string, path: string): Promise<Response> {
  return api.request(new Request(`${ORIGIN}${path}`, { method }));
}

beforeEach(() => {
  seen.length = 0;
});

/** Every route the browser half calls, and the module each must reach. */
const ROUTES: Array<[string, string, string, string]> = [
  ["GET", "/api/apps/list", "apps-list", "GET"],
  ["POST", "/api/apps/install", "apps-install", "POST"],
  ["POST", "/api/apps/uninstall", "apps-uninstall", "POST"],
  ["POST", "/api/apps/cloud/list", "apps-cloud-list", "POST"],
  ["POST", "/api/public-shares/list", "public-shares", "list"],
  ["POST", "/api/public-shares/revoke", "public-shares", "revoke"],
  ["POST", "/api/public-shares/drive-capability", "public-shares", "driveCapability"],
  ["POST", "/api/apps/photos/cloud-install", "apps-cloud-install", "POST"],
  ["POST", "/api/apps/photos/cloud-address", "apps-cloud-address", "POST"],
  ["GET", "/api/apps/photos/install-status", "apps-install-status", "GET"],
  ["GET", "/api/apps/photos/data", "apps-data", "GET"],
  ["POST", "/api/apps/photos/delete-data", "apps-data", "POST"],
  ["GET", "/api/apps/photos/dependencies", "apps-dependencies", "GET"],
  ["POST", "/api/apps/photos/dependencies", "apps-dependencies", "POST"],
  ["POST", "/api/cloud-data-server/install", "cloud-data-server-install", "POST"],
  ["GET", "/api/config", "config", "GET"],
  ["PATCH", "/api/config", "config", "PATCH"],
  ["POST", "/api/cognito-outputs", "cognito-outputs", "POST"],
  ["POST", "/api/costs", "costs", "POST"],
  ["POST", "/api/costs/report", "cost-report", "POST"],
  ["GET", "/api/this-machine", "this-machine", "GET"],
  ["POST", "/api/users/list", "users", "LIST"],
  ["POST", "/api/users", "users", "CREATE"],
  ["POST", "/api/users/group", "users", "SET_GROUP"],
  ["POST", "/api/users/apps", "users", "SET_APPS"],
  ["POST", "/api/users/name", "users", "SET_NAME"],
  ["POST", "/api/users/enabled", "users", "SET_ENABLED"],
  ["POST", "/api/users/password", "users", "RESET_PASSWORD"],
  ["POST", "/api/users/sign-out", "users", "SIGN_OUT_EVERYWHERE"],
  ["POST", "/api/users/views/list", "library-views", "LIST"],
  ["POST", "/api/users/views/end", "library-views", "END"],
  ["GET", "/api/admin-session", "auth", "SESSION"],
  ["POST", "/api/admin-session/sign-out", "auth", "SIGN_OUT"],
  ["POST", "/api/this-machine/confirm", "this-machine", "POST_CONFIRM"],
  ["POST", "/api/this-machine/sign-out", "this-machine", "POST_SIGN_OUT"],
  ["POST", "/api/this-machine/cloud", "this-machine", "POST_CLOUD"],
  ["POST", "/api/drive/install", "drive-install", "POST"],
  ["GET", "/api/cloud-deploy/status", "cloud-deploy-status", "GET"],
  ["POST", "/api/exec/daemon", "exec-daemon", "POST"],
  ["GET", "/api/exec/daemon/status", "exec-daemon-status", "GET"],
  ["GET", "/api/exec/deploy-outputs", "exec-deploy-outputs", "GET"],
  ["PUT", "/api/custom-domain", "custom-domain", "PUT"],
  ["POST", "/api/custom-domain/check", "custom-domain", "CHECK"],
  ["POST", "/api/custom-domain/zone", "custom-domain", "ZONE"],
  ["POST", "/api/exec/stream", "exec-stream", "POST"],
  ["GET", "/api/residency/stand-ins", "stand-ins", "GET"],
  ["PUT", "/api/residency/stand-ins", "stand-ins", "PUT"],
  ["POST", "/api/residency/free-up-space", "stand-ins", "POST_FREE_UP_SPACE"],
  ["POST", "/api/residency/reap", "stand-ins", "POST_REAP"],
  ["POST", "/api/sync/verify", "stand-ins", "POST_VERIFY"],
  ["GET", "/api/sync/not-stored", "stand-ins", "GET_NOT_STORED"],
  ["GET", "/api/library/stand-in-standards", "stand-ins", "GET_LIBRARY_STANDARDS"],
  ["GET", "/api/deployment-settings", "deployment-settings", "GET"],
  ["PUT", "/api/deployment-settings", "deployment-settings", "PUT"],
  ["GET", "/api/runtime-config", "runtime-config", "GET"],
];

describe("every route reaches its handler", () => {
  it.each(ROUTES)("%s %s → %s.%s", async (method, path, module, exportName) => {
    const res = await call(method, path);
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ module, export: exportName });
  });

  it("covers the whole route table, so a route added without a case is visible", () => {
    // `api.routes` is Hono's own list. The catch-all is excluded: it is the
    // absence of a route rather than one.
    const mounted = api.routes
      .filter((r) => r.path !== "/api/*")
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    expect(mounted).toHaveLength(ROUTES.length);
  });
});

describe("paths that must not collide", () => {
  it("prefers the static /apps/cloud/list over the :appId route of the same depth", async () => {
    // `/api/apps/:appId/install-status` is four segments and so is
    // `/api/apps/cloud/list`. A router that matched on shape rather than on the
    // literal would send the registry read to the install-status handler.
    await call("POST", "/api/apps/cloud/list");
    expect(seen[0]).toMatchObject({ module: "apps-cloud-list" });
  });

  it("prefers /apps/list over :appId", async () => {
    await call("GET", "/api/apps/list");
    expect(seen[0]).toMatchObject({ module: "apps-list" });
  });

  it("keeps /exec/daemon and /exec/daemon/status apart", async () => {
    await call("POST", "/api/exec/daemon");
    await call("GET", "/api/exec/daemon/status");
    expect(seen.map((s) => s.module)).toEqual(["exec-daemon", "exec-daemon-status"]);
  });
});

describe("the dynamic segment", () => {
  it("hands the handler the app id from the path", async () => {
    await call("POST", "/api/apps/notes/cloud-install");
    expect(await (seen[0]!.params as Promise<{ appId: string }>)).toEqual({ appId: "notes" });
  });

  it("decodes a percent-encoded id", async () => {
    // An id that stays encoded matches no app.
    await call("GET", `/api/apps/${encodeURIComponent("my app")}/install-status`);
    expect(await (seen[0]!.params as Promise<{ appId: string }>)).toEqual({ appId: "my app" });
  });
});

describe("what is not a route", () => {
  it("answers an unknown /api path with JSON, not the SPA shell", async () => {
    // A client route falls through to index.html. An /api path must not: an
    // XHR handed HTML parses it as a corrupt response rather than as a 404.
    const res = await call("GET", "/api/nope");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(((await res.json()) as { error: string }).error).toContain("/api/nope");
    expect(seen).toHaveLength(0);
  });

  it("answers a known path with the wrong method as an unrouted API path", async () => {
    const res = await call("DELETE", "/api/apps/list");
    expect(res.status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it("claims nothing outside /api", async () => {
    const res = await api.request(new Request(`${ORIGIN}/storage`));
    expect(res.status).toBe(404);
    expect(seen).toHaveLength(0);
  });
});

describe("the sign-in pages outside /api", () => {
  it.each([
    ["/auth/start?client=admin", "START"],
    ["/auth/callback?code=c&state=s", "CALLBACK"],
  ])("GET %s → auth.%s", async (path, exportName) => {
    const { authPages } = await import("../src/api");
    const res = await authPages.request(new Request(`${ORIGIN}${path}`));
    expect(res.status).toBe(200);
    expect(seen).toEqual([expect.objectContaining({ module: "auth", export: exportName })]);
  });
});
