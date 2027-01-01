/**
 * Tests for Drive's `/api/public-links` routes.
 *
 * The platform owns every rule a public link obeys, so what the route adds is
 * small and all of it is here: the browser names a record, the platform's
 * answers (a refused switch, an archived original) reach the page with their
 * status, a link's address is the platform's direct link under the cloud's
 * address, and a write from another site's page is refused before it reaches
 * the platform.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class DriveNotInstalledError extends Error {}
  class LdsResponseError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    listPublicShares: vi.fn(),
    createPublicShare: vi.fn(),
    updatePublicShare: vi.fn(),
    deletePublicShare: vi.fn(),
    localRecordsByIds: vi.fn(),
    ID_BATCH: 100,
    DriveNotInstalledError,
    LdsResponseError,
  };
});

vi.mock("../src/lib/drive-client", () => mocks);

import { cloudBaseUrl } from "../src/lib/cloud-address";
import { DELETE, GET, linkFileName, PATCH, POST } from "../src/routes/public-links";
import { PUBLIC_SHARE_TITLE_MAX } from "../../../packages/admin-installer/builtin-apps/cloud-data-server/src/public-shares";
import { ADDRESS_LENGTH_LIMIT } from "../../../packages/admin-installer/src/builtin-programs/edge-functions";

const SHARE_ID = "0b9c7c58-6a43-4b37-9f6e-0f5f1a7c2a11";

function share(over: Record<string, unknown> = {}) {
  return {
    id: SHARE_ID,
    linkToken: "T".repeat(22),
    source: { kind: "record", recordId: "rec-1" },
    serves: "original",
    title: "Trip notes",
    createdAtMs: 1,
    expiresAtMs: null,
    ...over,
  };
}

function json(method: string, body: unknown, type = "application/json") {
  return new Request("http://localhost:9830/api/public-links", {
    method,
    headers: { "content-type": type },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  for (const fn of [
    mocks.listPublicShares,
    mocks.createPublicShare,
    mocks.updatePublicShare,
    mocks.deletePublicShare,
  ]) {
    fn.mockReset();
  }
  mocks.localRecordsByIds.mockReset();
  mocks.localRecordsByIds.mockResolvedValue([]);
});

describe("cloudBaseUrl", () => {
  it("prefers the CloudFront address and trims a trailing slash", () => {
    const read = () =>
      JSON.stringify({ publicBaseUrl: "https://d1.cloudfront.net/", apiGatewayUrl: "https://gw" });
    expect(cloudBaseUrl(read)).toBe("https://d1.cloudfront.net");
  });

  it("is null without a cloud, or with an address that is not https", () => {
    expect(
      cloudBaseUrl(() => {
        throw new Error("ENOENT");
      }),
    ).toBeNull();
    expect(cloudBaseUrl(() => JSON.stringify({ publicBaseUrl: "http://x" }))).toBeNull();
  });
});

describe("GET /api/public-links", () => {
  it("names each link's file, and leaves out the name of a file this computer does not know", async () => {
    mocks.listPublicShares.mockResolvedValue({
      mayPublish: true,
      publicShares: ["rec-1", "rec-2", "rec-3"].map((recordId) =>
        share({ id: recordId, source: { kind: "record", recordId } }),
      ),
    });
    mocks.localRecordsByIds.mockResolvedValue([
      { id: "rec-1", original_filename: "notes.txt" },
      { id: "rec-2", original_filename: null },
    ]);
    const { links } = (await (await GET()).json()) as { links: Array<{ fileName: string | null }> };
    expect(links.map((l) => l.fileName)).toEqual(["notes.txt", "rec-2", null]);
  });

  it("lists record links only, with the switch's state", async () => {
    mocks.listPublicShares.mockResolvedValue({
      mayPublish: false,
      publicShares: [share(), share({ id: "x", source: { kind: "label", key: "k", value: "v" } })],
    });
    const body = (await (await GET()).json()) as {
      available: boolean;
      mayPublish: boolean;
      links: Array<{ recordId: string; serves: string }>;
    };
    expect(body.available).toBe(true);
    expect(body.mayPublish).toBe(false);
    expect(body.links).toEqual([
      expect.objectContaining({ recordId: "rec-1", serves: "original" }),
    ]);
  });

  it("says why links are unavailable rather than failing the page", async () => {
    mocks.listPublicShares.mockRejectedValue(new Error("This computer is not signed in"));
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      available: false,
      reason: "This computer is not signed in",
    });
  });
});

describe("POST /api/public-links", () => {
  it("names the record and passes the choice through", async () => {
    mocks.createPublicShare.mockResolvedValue({ publicShare: share() });
    const res = await POST(
      json("POST", { recordId: "rec-1", serves: "original", title: "Trip notes", lifetime: "7d" }),
    );
    expect(res.status).toBe(201);
    expect(mocks.createPublicShare).toHaveBeenCalledWith({
      recordId: "rec-1",
      serves: "original",
      title: "Trip notes",
      lifetime: "7d",
    });
    const { link } = (await res.json()) as { link: { url: string | null } };
    expect(
      link.url === null || link.url.endsWith(`/public-shares/${"T".repeat(22)}/file/Trip%20notes`),
    ).toBe(true);
  });

  it("defaults to the stand-in", async () => {
    mocks.createPublicShare.mockResolvedValue({ publicShare: share({ serves: "stand-in" }) });
    await POST(json("POST", { recordId: "rec-1", serves: "anything", title: "x" }));
    expect(mocks.createPublicShare).toHaveBeenCalledWith(
      expect.objectContaining({ serves: "stand-in", lifetime: "30d" }),
    );
  });

  it("passes the platform's refusal through with its status", async () => {
    mocks.createPublicShare.mockRejectedValue(
      new mocks.LdsResponseError(
        409,
        "This original is archived. Share the largest stand-in instead.",
      ),
    );
    const res = await POST(json("POST", { recordId: "rec-1", serves: "original", title: "x" }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("archived");
  });

  it("refuses a body another site's page could send without asking", async () => {
    const res = await POST(json("POST", { recordId: "rec-1", title: "x" }, "text/plain"));
    expect(res.status).toBe(415);
    expect(mocks.createPublicShare).not.toHaveBeenCalled();
  });

  it("requires a record", async () => {
    expect((await POST(json("POST", { title: "x" }))).status).toBe(400);
  });
});

describe("the address of a link", () => {
  const JOINED = "https://d1.cloudfront.net";
  const path = `/public-shares/${"T".repeat(22)}/file/Trip%20notes`;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "drive-links-"));
    vi.stubEnv("STARKEEP_DIR", dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ publicBaseUrl: JOINED }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The addresses that list, create and change answer when the cloud names `mainBaseUrl`. */
  async function urls(mainBaseUrl?: unknown): Promise<Array<string | null>> {
    const named = mainBaseUrl === undefined ? {} : { mainBaseUrl };
    mocks.listPublicShares.mockResolvedValue({
      publicShares: [share()],
      mayPublish: true,
      ...named,
    });
    mocks.createPublicShare.mockResolvedValue({ publicShare: share(), ...named });
    mocks.updatePublicShare.mockResolvedValue({ publicShare: share(), ...named });
    type Link = { url: string | null };
    const listed = (await (await GET()).json()) as { links: Link[] };
    const created = (await (
      await POST(json("POST", { recordId: "rec-1", title: "Trip notes" }))
    ).json()) as { link: Link };
    const changed = (await (await PATCH(json("PATCH", { rotateLink: true }), SHARE_ID)).json()) as {
      link: Link;
    };
    return [listed.links[0]!.url, created.link.url, changed.link.url];
  }

  const all = (base: string) => Array(3).fill(`${base}${path}`) as string[];

  it("is the main address that the cloud names, on a computer that joined at the cloudfront.net address (DRIVE-1076)", async () => {
    expect(await urls("https://files.example.com")).toEqual(all("https://files.example.com"));
  });

  it("is the address this computer joined at when the cloud names none", async () => {
    expect(await urls()).toEqual(all(JOINED));
  });

  it.each(["http://files.example.com", "javascript:alert(1)", "", null, 7])(
    "ignores a main address that is no https address: %j",
    async (value) => {
      expect(await urls(value)).toEqual(all(JOINED));
    },
  );
});

describe("PATCH and DELETE /api/public-links/:id", () => {
  it("change only what was asked", async () => {
    mocks.updatePublicShare.mockResolvedValue({ publicShare: share() });
    await PATCH(json("PATCH", { lifetime: "1d", rotateLink: true, serves: "original" }), SHARE_ID);
    expect(mocks.updatePublicShare).toHaveBeenCalledWith(SHARE_ID, {
      lifetime: "1d",
      rotateLink: true,
    });
  });

  it("refuse a cross-site body and an id that is not a share's", async () => {
    expect((await PATCH(json("PATCH", { lifetime: "1d" }, "text/plain"), SHARE_ID)).status).toBe(
      415,
    );
    expect((await PATCH(json("PATCH", { lifetime: "1d" }), "../x")).status).toBe(404);
    expect((await DELETE("../x")).status).toBe(404);
    expect(mocks.updatePublicShare).not.toHaveBeenCalled();
    expect(mocks.deletePublicShare).not.toHaveBeenCalled();
  });

  it("stop sharing", async () => {
    mocks.deletePublicShare.mockResolvedValue(undefined);
    expect(await (await DELETE(SHARE_ID)).json()).toEqual({ deleted: SHARE_ID });
  });
});

describe("linkFileName", () => {
  it("names the file in the link's last segment", () => {
    expect(linkFileName("Trip notes.pdf")).toBe("Trip%20notes.pdf");
    expect(linkFileName("Fête.jpg")).toBe("F%C3%AAte.jpg");
  });

  it("keeps the name to one path segment", () => {
    expect(linkFileName("a/b\\c")).toBe("a-b-c");
    expect(linkFileName("x?y#z")).toBe("x%3Fy%23z");
    expect(linkFileName("  ")).toBe("file");
  });

  it("keeps the longest link within what the cloud's edge takes (DRIVE-1171)", () => {
    // No character takes more room in an address than one of these: nine for one of the title.
    const title = "写".repeat(PUBLIC_SHARE_TITLE_MAX);
    const path = `/public-shares/${"T".repeat(22)}/file/${linkFileName(title)}`;
    expect(path).toHaveLength(1843);
    expect(path.length).toBeLessThanOrEqual(ADDRESS_LENGTH_LIMIT);
  });

  it("writes a percent sign as a hyphen, so the link opens (DRIVE-1170)", () => {
    expect(linkFileName("100%")).toBe("100-");
    expect(linkFileName("100%25")).toBe("100-25");
    expect(linkFileName("50%30")).toBe("50-30");
  });
});
