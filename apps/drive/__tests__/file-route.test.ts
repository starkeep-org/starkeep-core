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
const { getFileUrl, getRecord, DriveNotInstalledError } = vi.hoisted(() => {
  class DriveNotInstalledError extends Error {
    constructor() {
      super("not installed");
      this.name = "DriveNotInstalledError";
    }
  }
  return { getFileUrl: vi.fn(), getRecord: vi.fn(), DriveNotInstalledError };
});

vi.mock("../src/lib/drive-client", () => ({
  getFileUrl,
  getRecord,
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
  getRecord.mockReset();
  globalThis.fetch = vi.fn() as unknown as typeof fetch;
});

/** The record the data server answers for the opened id. */
function mockRecord(type: string, mimeType: string | null = null) {
  getRecord.mockResolvedValue({ id: "rec-1", type, mime_type: mimeType });
}

function mockUpstream(res: Response) {
  (globalThis.fetch as unknown as Mock).mockResolvedValue(res);
}

describe("GET file route — success path", () => {
  it("streams the bytes inline under a type derived from the record's type", async () => {
    mockRecord("image/png");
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
    mockRecord("archive/zip");
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: null });
    mockUpstream(new Response("PK", { status: 200 }));

    const res = await call("rec-1", "?type=archive%2Fzip&name=Caf%C3%A9+report.zip");

    expect(res.headers.get("Content-Disposition")).toBe(
      `inline; filename="Caf_ report.zip"; filename*=UTF-8''Caf%C3%A9%20report.zip`,
    );
  });

  it("resolves the bytes and the record for the requested record id", async () => {
    mockRecord("image/png");
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: null });
    mockUpstream(new Response("x", { status: 200 }));

    await call("rec-42", "?type=image%2Fpng");

    expect(getFileUrl).toHaveBeenCalledWith("rec-42");
    expect(getRecord).toHaveBeenCalledWith("rec-42");
    expect(globalThis.fetch).toHaveBeenCalledWith("http://lds/token", {
      cache: "no-store",
    });
  });

  it("omits Content-Length when the upstream doesn't supply one", async () => {
    mockRecord("text/txt");
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: null });
    mockUpstream(new Response("hello", { status: 200 }));

    const res = await call("rec-1", "?type=text%2Fplain");

    expect(res.headers.get("Content-Length")).toBeNull();
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
  });

  it("falls back to the record's declared media type when its Starkeep type names none", async () => {
    mockRecord("other/other", "image/gif");
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: "image/gif" });
    mockUpstream(new Response("GIF", { status: 200 }));

    const res = await call("rec-1");

    expect(res.headers.get("Content-Type")).toBe("image/gif");
  });
});

describe("GET file route — no script runs on Drive's address", () => {
  it("serves a text file as text when the link's type names a web page (DRIVE-440)", async () => {
    mockRecord("text/txt", "text/plain");
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: "text/plain" });
    mockUpstream(new Response("<script>alert(1)</script>", { status: 200 }));

    const res = await call("rec-1", "?type=document%2Fhtml&name=notes.txt");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
  });

  it("sends nosniff and a sandbox with a file its app declared a web page (DRIVE-441)", async () => {
    mockRecord("other/other", "text/html");
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: "text/html" });
    mockUpstream(new Response("<script>alert(1)</script>", { status: 200 }));

    const res = await call("rec-1", "?name=report.bin");

    expect(res.headers.get("Content-Type")).toBe("text/html");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
  });

  it("sends nosniff and no sandbox with a video, so it plays in a tab", async () => {
    mockRecord("video/mp4", "video/mp4");
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: "video/mp4" });
    mockUpstream(new Response("mp4", { status: 200 }));

    const res = await call("rec-1", "?name=clip.mp4");

    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBeNull();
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
    mockRecord("image/png");
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: null });
    mockUpstream(new Response("token expired", { status: 403 }));

    const res = await call("rec-1", "?type=image%2Fpng");

    expect(res.status).toBe(502);
    expect(await res.text()).toBe("token expired");
  });
});

describe("GET file route — what the member's browser does with the answer", () => {
  // F181 (Merge-safe) recommends the download; a different answer rewrites
  // DRIVE-036 and this test.
  it("makes the browser save an HTML or SVG file under its own name instead of opening it (DRIVE-036)", async () => {
    for (const [type, name] of [
      ["document/html", "page.html"],
      ["image/svg", "drawing.svg"],
    ] as const) {
      mockRecord(type);
      getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: null });
      mockUpstream(new Response("<svg onload=alert(1)>", { status: 200 }));

      const res = await call("rec-1", `?${new URLSearchParams({ name }).toString()}`);

      expect
        .soft(res.headers.get("Content-Disposition"), name)
        .toMatch(new RegExp(`^attachment;.*filename="${name.replace(".", "\\.")}"`));
      expect.soft(res.headers.get("Content-Security-Policy"), name).toBe("sandbox");
    }
  });

  it("makes the browser save a web page that its app declared under an unknown type", async () => {
    mockRecord("other/other", "text/html");
    getFileUrl.mockResolvedValue({ url: "http://lds/token", mimeType: "text/html" });
    mockUpstream(new Response("<script>alert(1)</script>", { status: 200 }));

    const res = await call("rec-1", "?name=report.bin");

    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment;.*filename="report\.bin"/);
  });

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
      getRecord.mockImplementation(actual.getRecord);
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
