/**
 * The deny-by-default origin gate.
 *
 * The property worth stating plainly: the assertions below are mostly about
 * what the gate *refuses*. A gate tested only on the paths it allows is a gate
 * whose default nobody has checked, and the default is the whole design.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createOriginGate } from "../src/edge.js";

const DEFAULT_PUBLIC = ["/", "/_immutable/*", "/starkeep-runtime-config"];
const savedMode = process.env.STARKEEP_APP_CLIENT_MODE;

const gate = createOriginGate({
  publicPaths: [...DEFAULT_PUBLIC, "/sign-in", "/api/session/*"],
  signInPath: "/sign-in",
  basePath: "/apps/notes",
});

function req(
  path: string,
  init: { cookie?: string; dest?: string; method?: string; hostMode?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (init.hostMode) headers["x-starkeep-host-mode"] = init.hostMode;
  if (init.cookie) headers.cookie = init.cookie;
  if (init.dest) headers["sec-fetch-dest"] = init.dest;
  return new Request(`https://cdn.example.com${path}`, {
    method: init.method ?? "GET",
    headers,
  });
}

beforeEach(() => {
  process.env.STARKEEP_APP_CLIENT_MODE = "cloud";
});

afterEach(() => {
  if (savedMode === undefined) delete process.env.STARKEEP_APP_CLIENT_MODE;
  else process.env.STARKEEP_APP_CLIENT_MODE = savedMode;
});

describe("createOriginGate", () => {
  it("allows each of the three platform defaults with no cookie", () => {
    expect(gate(req("/apps/notes/"))).toBeUndefined();
    expect(gate(req("/apps/notes/_immutable/chunks/main.js"))).toBeUndefined();
    expect(gate(req("/apps/notes/starkeep-runtime-config"))).toBeUndefined();
  });

  it("allows the sign-in page and the session routes, or nobody could sign in", () => {
    expect(gate(req("/apps/notes/sign-in"))).toBeUndefined();
    expect(gate(req("/apps/notes/api/session/sign-in", { method: "POST" }))).toBeUndefined();
    expect(gate(req("/apps/notes/api/session"))).toBeUndefined();
  });

  it("denies an undeclared path", () => {
    const res = gate(req("/apps/notes/api/local-data/app-data/db/projects", { dest: "empty" }));
    expect(res?.status).toBe(401);
  });

  it("denies an undeclared SSR route, not only the API surface", () => {
    expect(gate(req("/apps/notes/projects", { dest: "document" }))?.status).toBe(302);
  });

  it("redirects a document request to the app's own sign-in page", () => {
    const res = gate(req("/apps/notes/projects", { dest: "document" }));
    // Absolute, because the edge runtimes this gate mounts in parse `Location`
    // with `new URL(...)`, where a path-only value throws — a 500 where a 302
    // was meant.
    expect(res?.headers.get("location")).toBe("https://cdn.example.com/apps/notes/sign-in");
  });

  it("gives an XHR a 401 rather than an HTML redirect it cannot parse", () => {
    const res = gate(req("/apps/notes/api/local-data/x", { dest: "empty" }));
    expect(res?.status).toBe(401);
    expect(res?.headers.get("content-type")).toContain("application/json");
  });

  it("lets a request carrying a session cookie through to the real gate", () => {
    expect(gate(req("/apps/notes/api/local-data/x", { cookie: "sk_session=abc" }))).toBeUndefined();
  });

  it("matches /_immutable/* as a prefix, not as a literal", () => {
    expect(gate(req("/apps/notes/_immutable/css/a/b/c.css"))).toBeUndefined();
    // The prefix must not leak to a sibling that merely starts with the text.
    expect(gate(req("/apps/notes/_immutableky", { dest: "empty" }))?.status).toBe(401);
  });

  it("does not let the root entry match every path", () => {
    expect(gate(req("/apps/notes/anything", { dest: "empty" }))?.status).toBe(401);
  });

  it("is inert outside cloud mode — local-first means no sign-in on local data", () => {
    delete process.env.STARKEEP_APP_CLIENT_MODE;
    expect(gate(req("/apps/notes/api/local-data/app-data/db/projects"))).toBeUndefined();
    process.env.STARKEEP_APP_CLIENT_MODE = "local";
    expect(gate(req("/apps/notes/api/local-data/app-data/db/projects"))).toBeUndefined();
  });

  it("works with no basePath, for an app served at the root", () => {
    const rootGate = createOriginGate({
      publicPaths: DEFAULT_PUBLIC,
      signInPath: "/sign-in",
    });
    expect(rootGate(req("/"))).toBeUndefined();
    expect(rootGate(req("/projects", { dest: "document" }))?.headers.get("location")).toBe(
      "https://cdn.example.com/sign-in",
    );
  });
});

describe("createOriginGate on an app's own address", () => {
  it("lets a request with __Host-sk_session through to the real gate", () => {
    expect(
      gate(req("/apps/notes/api/x", { cookie: "__Host-sk_session=abc", hostMode: "own" })),
    ).toBeUndefined();
  });

  it("sends a document request with only a plain sk_session to sign-in, as it could be planted", () => {
    const res = gate(
      req("/apps/notes/projects/1", {
        cookie: "sk_session=abc",
        dest: "document",
        hostMode: "own",
      }),
    );
    expect(res?.status).toBe(302);
  });

  it("ignores a __Host- cookie on the shared address", () => {
    expect(
      gate(req("/apps/notes/api/x", { cookie: "__Host-sk_session=abc", dest: "empty" }))?.status,
    ).toBe(401);
  });
});
