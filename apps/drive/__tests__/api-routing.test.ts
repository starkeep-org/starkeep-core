/**
 * The route table: which path and method reaches which handler.
 *
 * Every other file in this suite calls a handler directly, which says nothing
 * about whether a request can get to it. `src/api.ts` decides that, and a change
 * to it can silently reroute a path, or hand a handler a dynamic segment that is
 * still percent-encoded and so matches no id.
 *
 * The handlers are replaced by spies. What is under test is the dispatch, and a
 * real handler would open a SQLite registry and talk to the data server for
 * assertions that are about neither.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Records which route module ran, and with what. */
const seen: Array<{ module: string; url: string; id?: string }> = [];

function spy(moduleName: string) {
  return {
    GET: (req?: Request, id?: string) => {
      seen.push({ module: moduleName, url: req?.url ?? "", id });
      return Response.json({ module: moduleName });
    },
    // The Trash's restore: the one write Drive serves, and the only handler whose
    // export is not `GET`.
    RESTORE: (id: string) => {
      seen.push({ module: `${moduleName}:restore`, url: "", id });
      return Response.json({ module: moduleName });
    },
  };
}

vi.mock("../src/routes/events", () => spy("events"));
vi.mock("../src/routes/records", () => ({
  ...spy("records"),
  ...Object.fromEntries(
    ["MORE", "REFRESH", "STATES"].map((name) => [
      name,
      (req: Request) => {
        seen.push({ module: `records:${name.toLowerCase()}`, url: req.url });
        return Response.json({});
      },
    ]),
  ),
}));
vi.mock("../src/routes/record-file", () => spy("record-file"));
vi.mock("../src/routes/types", () => spy("types"));
vi.mock("../src/routes/trash", () => spy("trash"));
vi.mock("../src/routes/public-links", () => ({
  GET: () => {
    seen.push({ module: "public-links", url: "" });
    return Response.json({});
  },
  POST: (req: Request) => {
    seen.push({ module: "public-links:create", url: req.url });
    return Response.json({});
  },
  PATCH: (req: Request, id: string) => {
    seen.push({ module: "public-links:change", url: req.url, id });
    return Response.json({});
  },
  DELETE: (id: string) => {
    seen.push({ module: "public-links:delete", url: "", id });
    return Response.json({});
  },
}));

const { api } = await import("../src/api");

const ORIGIN = "http://localhost:9830";

async function call(method: string, path: string): Promise<Response> {
  return api.request(new Request(`${ORIGIN}${path}`, { method }));
}

beforeEach(() => {
  seen.length = 0;
});

/** Every route the browser half calls, and the module each must reach. */
const ROUTES: Array<[string, string, string]> = [
  ["GET", "/api/events", "events"],
  ["GET", "/api/records", "records"],
  ["POST", "/api/records/more", "records:more"],
  ["POST", "/api/records/refresh", "records:refresh"],
  ["POST", "/api/records/states", "records:states"],
  ["GET", "/api/records/rec-1/file", "record-file"],
  ["GET", "/api/types", "types"],
  ["GET", "/api/trash", "trash"],
  ["POST", "/api/trash/rec-1/restore", "trash:restore"],
  ["GET", "/api/public-links", "public-links"],
  ["POST", "/api/public-links", "public-links:create"],
  ["PATCH", "/api/public-links/rec-1", "public-links:change"],
  ["DELETE", "/api/public-links/rec-1", "public-links:delete"],
];

describe("every declared route reaches its handler", () => {
  it.each(ROUTES)("%s %s → %s", async (method, path, module) => {
    const res = await call(method, path);

    expect(res.status).toBe(200);
    expect(seen).toEqual([expect.objectContaining({ module })]);
  });

  it("covers every route the app mounts", () => {
    // A route added to `src/api.ts` and not to the list above would otherwise
    // go untested, which is the drift this file exists to prevent. The
    // catch-all is excluded: it is asserted separately below.
    const mounted = api.routes
      .filter((r) => r.path !== "/api/*")
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    const declared = ROUTES.map(
      ([method, path]) => `${method} ${path.replace(/\/rec-1(\/|$)/, "/:id$1")}`,
    ).sort();
    expect(mounted).toEqual(declared);
  });
});

describe("the dynamic segment", () => {
  it("reaches the handler as its own argument, decoded", () => {
    // A record id is signed and looked up as itself, so an id that stays
    // encoded names no record.
    return call("GET", "/api/records/rec%2Fwith%2Fslashes/file").then(() => {
      expect(seen[0].id).toBe("rec/with/slashes");
    });
  });

  it("carries the query string through to the handler", async () => {
    await call("GET", "/api/records/rec-1/file?name=holiday.png");

    expect(seen[0].url).toContain("name=holiday.png");
  });
});

describe("an unrouted path", () => {
  it("answers JSON rather than falling through to the client", async () => {
    // A 404 that rendered the shell would be parsed as JSON by the caller and
    // fail somewhere else entirely.
    const res = await call("GET", "/api/nope");

    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toContain("GET /api/nope");
    expect(seen).toEqual([]);
  });

  it("reaches the Trash's restore with the id decoded", async () => {
    await call("POST", "/api/trash/rec%2Fwith%2Fslashes/restore");
    expect(seen).toEqual([
      expect.objectContaining({ module: "trash:restore", id: "rec/with/slashes" }),
    ]);
  });

  it("answers 404 for a method no route declares", async () => {
    const res = await call("POST", "/api/records");

    expect(res.status).toBe(404);
    expect(seen).toEqual([]);
  });
});
