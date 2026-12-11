/**
 * Tests for GET /api/records/[id]/file — the route that streams a record's
 * bytes back to the browser inline so the Drive Name link opens the file as its
 * native kind.
 *
 * `getFileUrl` (which talks to the local-data-server, signed as Drive) and the
 * upstream `fetch` of the resolved URL are both mocked, so these tests pin the
 * route's own behaviour: how it derives headers and how it maps failures to
 * status codes — without standing up an LDS or real object storage.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";

// Hoisted so the (also-hoisted) vi.mock factory can close over them. The route
// distinguishes "not installed" with `instanceof`, so a hand-rolled stand-in
// must be the *same* class the route imports — hence it lives in the mock.
const { getFileUrl, DriveNotInstalledError } = vi.hoisted(() => {
  class DriveNotInstalledError extends Error {
    constructor() {
      super("not installed");
      this.name = "DriveNotInstalledError";
    }
  }
  return { getFileUrl: vi.fn(), DriveNotInstalledError };
});

vi.mock("../src/lib/drive-client", () => ({
  getFileUrl,
  DriveNotInstalledError,
}));

import { GET } from "../src/routes/record-file";
import {
  FakeLds,
  fakeRecord,
  installDriveRegistry,
  removeCloudConfig,
  removeDriveRegistry,
  writeCloudConfig,
} from "./fake-lds";

/**
 * Call the route the way the Hono mount does: a plain `Request`, and the
 * dynamic segment as its own argument. The id is passed rather than parsed
 * back out of the URL, so a route that reached for the wrong segment would
 * fail here rather than agree with itself.
 */
function call(id: string, query = "") {
  const req = new Request(`http://drive.local/api/records/${encodeURIComponent(id)}/file${query}`);
  return GET(req, id);
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  getFileUrl.mockReset();
  globalThis.fetch = vi.fn() as unknown as typeof fetch;
});

function mockUpstream(res: Response) {
  (globalThis.fetch as unknown as Mock).mockResolvedValue(res);
}

describe("GET file route — success path", () => {
  it("streams the bytes inline under a type derived from the record's type", async () => {
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: null });
    mockUpstream(new Response("PNGDATA", { status: 200, headers: { "content-length": "7" } }));

    const res = await call("rec-1", "?type=image%2Fpng");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Content-Disposition")).toBe("inline");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Content-Length")).toBe("7");
    expect(await res.text()).toBe("PNGDATA");
  });

  it("names the file from the listing's filename, so a download keeps its name", async () => {
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: null });
    mockUpstream(new Response("PK", { status: 200 }));

    const res = await call("rec-1", "?type=archive%2Fzip&name=Caf%C3%A9+report.zip");

    expect(res.headers.get("Content-Disposition")).toBe(
      `inline; filename="Caf_ report.zip"; filename*=UTF-8''Caf%C3%A9%20report.zip`,
    );
  });

  it("resolves the bytes for the requested record id", async () => {
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: null });
    mockUpstream(new Response("x", { status: 200 }));

    await call("rec-42", "?type=image%2Fpng");

    expect(getFileUrl).toHaveBeenCalledWith("rec-42");
    expect(globalThis.fetch).toHaveBeenCalledWith("http://lds/token", {
      cache: "no-store",
    });
  });

  it("omits Content-Length when the upstream doesn't supply one", async () => {
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: null });
    mockUpstream(new Response("hello", { status: 200 }));

    const res = await call("rec-1", "?type=text%2Fplain");

    expect(res.headers.get("Content-Length")).toBeNull();
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
  });

  it("falls back to the advisory mime when no type is supplied", async () => {
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: "image/gif" });
    mockUpstream(new Response("GIF", { status: 200 }));

    const res = await call("rec-1");

    expect(res.headers.get("Content-Type")).toBe("image/gif");
  });
});

describe("GET file route — failure mapping", () => {
  it("returns 503 when Drive isn't installed locally", async () => {
    getFileUrl.mockRejectedValue(new DriveNotInstalledError());

    const res = await call("rec-1", "?type=image%2Fpng");

    expect(res.status).toBe(503);
    expect(await res.text()).toContain("not installed");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("returns 502 for any other resolve error (e.g. no attached file)", async () => {
    getFileUrl.mockRejectedValue(new Error("Record has no attached file"));

    const res = await call("rec-1", "?type=image%2Fpng");

    expect(res.status).toBe(502);
    expect(await res.text()).toContain("no attached file");
  });

  it("returns 502 with the upstream body when the byte fetch fails", async () => {
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: null });
    mockUpstream(new Response("token expired", { status: 403 }));

    const res = await call("rec-1", "?type=image%2Fpng");

    expect(res.status).toBe(502);
    expect(await res.text()).toBe("token expired");
  });
});

describe("GET file route — what the member's browser does with the answer", () => {
  it.fails(
    "makes the browser save an HTML or SVG file under its own name instead of opening it (DRIVE-036)",
    async () => {
      // STA-181: Drive serves an HTML file as a web page and an SVG file as an
      // image, inline on Drive's own address, so a script inside runs there.
      for (const [type, name] of [
        ["document/html", "page.html"],
        ["image/svg", "drawing.svg"],
      ] as const) {
        getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: null });
        mockUpstream(new Response("<svg onload=alert(1)>", { status: 200 }));

        const res = await call("rec-1", `?${new URLSearchParams({ type, name }).toString()}`);

        expect
          .soft(res.headers.get("Content-Disposition"), name)
          .toMatch(new RegExp(`^attachment;.*filename="${name.replace(".", "\\.")}"`));
      }
    },
  );

  it.fails(
    "says in plain words that the bytes are not on this computer and could not be fetched from the cloud (DRIVE-037)",
    async () => {
      // STA-182: the new tab shows the client's raw error, such as
      // `local-data-server /data/records/<id>/file-url → 502 Bad Gateway {…}`.
      // The real client asks a fake data server, which answers as the real one
      // does for a file that left this computer before it reached the cloud.
      const actual =
        await vi.importActual<typeof import("../src/lib/drive-client")>("../src/lib/drive-client");
      const lds = new FakeLds();
      lds.cloud = "signed-in";
      lds.local = [
        fakeRecord({ id: "rec-1", type: "document/pdf", original_filename: "gone.pdf" }),
      ];
      installDriveRegistry();
      writeCloudConfig();
      getFileUrl.mockImplementation(actual.getFileUrl);
      (globalThis.fetch as unknown as Mock).mockImplementation(
        (input: string, init?: RequestInit) => lds.handle(input, init),
      );
      try {
        const res = await call("rec-1", "?type=document%2Fpdf&name=gone.pdf");
        const text = await res.text();

        expect(text).toMatch(/not on this computer/i);
        expect(text).toMatch(/(could not|couldn't) be fetched from the cloud/i);
      } finally {
        removeDriveRegistry();
        removeCloudConfig();
      }
    },
  );
});

// Restore the real fetch so this suite doesn't leak its mock into others.
afterEach(() => {
  globalThis.fetch = realFetch;
});
