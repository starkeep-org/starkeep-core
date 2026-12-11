/**
 * Adversarial tests for the public-share signer.
 *
 * A visitor of a public share is anonymous, so `signPublicShareCloudFrontUrl`
 * has no grants to check. What stands between the internet and the owner's
 * bytes is the page's `PublicDisplaySet`: the key must be a display child the
 * fixed query returned, under the owner's own prefix, and never a member's own
 * key. These tests treat the key as hostile — an original, another user's
 * key, a key the page never returned, traversal, and other namespaces.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import type { StarkeepId } from "@starkeep/protocol-primitives";
import {
  PublicDisplaySet,
  PublicFileGrant,
  expiresAtFor,
  publicFileResponse,
  publicFileToken,
  publicItemId,
  publicItemsToken,
  newLinkToken,
} from "../src/public-shares.js";

const ssmMock = mockClient(SSMClient);
const cfKeyPair = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

type HandlerModule = typeof import("../src/api-handler.js");
let sign: HandlerModule["signPublicShareCloudFrontUrl"];
let signFile: HandlerModule["signPublicFileCloudFrontUrl"];

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AWS_REGION = "us-east-1";
  process.env.CLOUDFRONT_SIGNING_PARAM = "/teststack/app-creds/_cloudfront-signing";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const mod = await import("../src/api-handler.js");
  sign = mod.signPublicShareCloudFrontUrl;
  signFile = mod.signPublicFileCloudFrontUrl;
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  ssmMock.reset();
  ssmMock.on(GetParameterCommand).resolves({
    Parameter: {
      Value: JSON.stringify({
        keyPairId: "KTESTPAIR",
        domain: "dtestcdn.cloudfront.net",
        privateKey: cfKeyPair.privateKey,
      }),
    },
  });
});

const OWNER = "owner-1";
const ORIGINAL = `common-data/${OWNER}/image/aa/${"a".repeat(64)}`;
const STAND_IN = `common-data/${OWNER}/image/cc/${"c".repeat(64)}`;
const ELSEWHERE = `common-data/${OWNER}/image/ee/${"e".repeat(64)}`;

function page(): PublicDisplaySet {
  const display = new PublicDisplaySet(OWNER);
  display.addMember({ objectStorageKey: ORIGINAL, parentId: null });
  display.admit({ objectStorageKey: STAND_IN, parentId: "rec-original" });
  return display;
}

describe("signPublicShareCloudFrontUrl", () => {
  it("signs a display child the page admitted", async () => {
    const result = await sign(page(), STAND_IN, 3600);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(
        result.url.startsWith(
          `https://dtestcdn.cloudfront.net/common-data/${OWNER}/image/${"c".repeat(64)}?`,
        ),
      ).toBe(true);
      expect(result.url).toContain("Signature=");
    }
  });

  it("refuses a member's own key", async () => {
    expect(await sign(page(), ORIGINAL, 3600)).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses a member's key even when a child with the same bytes was admitted", async () => {
    const display = page();
    display.admit({ objectStorageKey: ORIGINAL, parentId: "rec-original" });
    expect(await sign(display, ORIGINAL, 3600)).toMatchObject({ ok: false, status: 403 });
  });

  it("never admits a parentless record", async () => {
    const display = page();
    expect(display.admit({ objectStorageKey: ELSEWHERE, parentId: null })).toBe(false);
    expect(await sign(display, ELSEWHERE, 3600)).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses a key the page never returned", async () => {
    expect(await sign(page(), ELSEWHERE, 3600)).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses another user's key, even one admitted by mistake", async () => {
    const other = `common-data/owner-2/image/cc/${"c".repeat(64)}`;
    const display = page();
    display.admit({ objectStorageKey: other, parentId: "rec-x" });
    expect(await sign(display, other, 3600)).toMatchObject({ ok: false, status: 403 });
  });

  it.each([
    `common-data/${OWNER}/image/../video/${"c".repeat(64)}`,
    `common-data/${OWNER}/image/cd/../../../apps/photos/x`,
    `apps/photos/${OWNER}/syncable/albums.json`,
    `${STAND_IN}/`,
    `/${STAND_IN}`,
    `common-data/${OWNER}/image/cd/${"c".repeat(64)}%2F..`,
    "",
  ])("refuses a malformed or foreign key: %s", async (key) => {
    const display = page();
    display.admit({ objectStorageKey: key, parentId: "rec-x" });
    const result = await sign(display, key, 3600);
    expect(result.ok).toBe(false);
  });

  it("reads no signing config for a refused key", async () => {
    await sign(page(), ORIGINAL, 3600);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });
});

describe("signPublicFileCloudFrontUrl", () => {
  const PDF = `common-data/${OWNER}/document/ff/${"f".repeat(64)}`;
  const RESPONSE = {
    contentType: "application/pdf",
    disposition: 'inline; filename="Notes.pdf"',
  };
  const recordShare = (serves: "stand-in" | "original") => ({
    owner_user_id: OWNER,
    source_kind: "record" as const,
    record_id: "rec-1",
    serves,
  });
  const photo = { id: "rec-1", type: "image/jpeg", objectStorageKey: ORIGINAL, parentId: null };
  const pdf = { id: "rec-1", type: "application/pdf", objectStorageKey: PDF, parentId: null };

  it("signs a file member's original, with its pinned type and download name", async () => {
    const grant = PublicFileGrant.forRecord(recordShare("original"), pdf)!;
    const result = await signFile(grant, PDF, 3600, RESPONSE);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(
        result.url.startsWith(
          `https://dtestcdn.cloudfront.net/common-data/${OWNER}/document/${"f".repeat(64)}?`,
        ),
      ).toBe(true);
      const params = new URL(result.url).searchParams;
      expect(params.get("response-content-type")).toBe(RESPONSE.contentType);
      expect(params.get("response-content-disposition")).toBe(RESPONSE.disposition);
      expect(result.url).toContain("Signature=");
    }
  });

  it("admits a file member whatever the share's serves column says", () => {
    expect(PublicFileGrant.forRecord(recordShare("stand-in"), pdf)).not.toBeNull();
  });

  it("admits a photo's original only when the share says original", async () => {
    expect(PublicFileGrant.forRecord(recordShare("stand-in"), photo)).toBeNull();
    const grant = PublicFileGrant.forRecord(recordShare("original"), photo)!;
    expect((await signFile(grant, ORIGINAL, 3600, RESPONSE)).ok).toBe(true);
  });

  it("admits nothing for a label share, a child record or another record", () => {
    expect(
      PublicFileGrant.forRecord({ ...recordShare("original"), source_kind: "label" }, pdf),
    ).toBeNull();
    expect(
      PublicFileGrant.forRecord(recordShare("original"), { ...pdf, parentId: "rec-0" }),
    ).toBeNull();
    expect(PublicFileGrant.forRecord(recordShare("original"), { ...pdf, id: "rec-2" })).toBeNull();
  });

  it("admits a video's original to play only while nothing lighter can, and never for Drive", () => {
    const album = { owner_user_id: OWNER, app_id: "photos" };
    const video = {
      type: "video/mp4",
      objectStorageKey: `common-data/${OWNER}/video/aa/${"a".repeat(64)}`,
      parentId: null,
    };
    expect(PublicFileGrant.forPlayback(album, video, false)).not.toBeNull();
    expect(PublicFileGrant.forPlayback(album, video, true)).toBeNull();
    expect(
      PublicFileGrant.forPlayback({ ...album, app_id: "starkeep-drive" }, video, false),
    ).toBeNull();
    expect(PublicFileGrant.forPlayback(album, { ...video, parentId: "rec-0" }, false)).toBeNull();
    // A photo's original stays out of reach, and so does a format no browser plays.
    expect(PublicFileGrant.forPlayback(album, photo, false)).toBeNull();
    expect(PublicFileGrant.forPlayback(album, { ...video, type: "video/mkv" }, false)).toBeNull();
  });

  it("refuses a second key, even a display child of the same record", async () => {
    const grant = PublicFileGrant.forRecord(recordShare("original"), photo)!;
    expect(await signFile(grant, STAND_IN, 3600, RESPONSE)).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it("refuses another user's key", async () => {
    const other = `common-data/owner-2/document/ff/${"f".repeat(64)}`;
    const grant = PublicFileGrant.forRecord(recordShare("original"), {
      ...pdf,
      objectStorageKey: other,
    })!;
    expect(await signFile(grant, other, 3600, RESPONSE)).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it.each([
    `common-data/${OWNER}/document/../image/${"f".repeat(64)}`,
    `apps/photos/${OWNER}/syncable/albums.json`,
    `/${PDF}`,
  ])("refuses a malformed or foreign key even as the record's own: %s", async (key) => {
    const grant = PublicFileGrant.forRecord(recordShare("original"), {
      ...pdf,
      objectStorageKey: key,
    })!;
    expect((await signFile(grant, key, 3600, RESPONSE)).ok).toBe(false);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });
});

describe("publicFileResponse", () => {
  const original = (type: string) => ({ type, isOriginal: true });

  it("adds the original's extension to the title", () => {
    expect(
      publicFileResponse("Trip notes", "notes-2026.md", original("document/markdown")),
    ).toEqual({
      contentType: "text/plain; charset=utf-8",
      disposition: `inline; filename="Trip notes.md"; filename*=UTF-8''Trip%20notes.md`,
    });
  });

  it("keeps a title that already ends in the extension", () => {
    expect(
      publicFileResponse("Report.PDF", "r.pdf", original("document/pdf")).disposition,
    ).toContain('filename="Report.PDF"');
  });

  it("names a stand-in with its own format in place of the original's extension", () => {
    expect(
      publicFileResponse("IMG_0001.HEIC", "IMG_0001.HEIC", {
        type: "image/jpeg",
        isOriginal: false,
      }),
    ).toEqual({
      contentType: "image/jpeg",
      disposition: `inline; filename="IMG_0001.jpeg"; filename*=UTF-8''IMG_0001.jpeg`,
    });
  });

  it("keeps quotes, slashes and control characters out of the header", () => {
    const { disposition } = publicFileResponse('a"b/c\\d\r\ne', null, original("other/other"));
    expect(disposition).toContain('filename="a_b_c_d__e"');
    expect(disposition).not.toMatch(/[\r\n]/);
  });

  it("gives a non-ASCII title an ASCII fallback and the UTF-8 form", () => {
    const { disposition } = publicFileResponse("Fête", "x.jpg", original("image/jpeg"));
    expect(disposition).toContain('filename="F_te.jpg"');
    expect(disposition).toContain("filename*=UTF-8''F%C3%AAte.jpg");
  });

  it("percent-encodes the characters RFC 8187 leaves out of filename*", () => {
    const { disposition } = publicFileResponse("Mom's photo (1)*", "a.png", original("image/png"));
    expect(disposition).toContain("filename*=UTF-8''Mom%27s%20photo%20%281%29%2A.png");
  });

  it.each([
    ["image/jpeg", "image/jpeg"],
    ["image/png", "image/png"],
    ["image/heic", "image/heic"],
    ["video/mov", "video/quicktime"],
    ["audio/mp3", "audio/mpeg"],
    ["document/pdf", "application/pdf"],
    ["document/markdown", "text/plain; charset=utf-8"],
    ["text/json", "text/plain; charset=utf-8"],
    ["code/js", "text/plain; charset=utf-8"],
    ["example/plaintext", "text/plain; charset=utf-8"],
  ])("shows %s in the browser as %s", (type, contentType) => {
    const response = publicFileResponse("f", null, original(type));
    expect(response.contentType).toBe(contentType);
    expect(response.disposition.startsWith("inline;")).toBe(true);
  });

  it.each(["image/svg", "document/html", "document/docx", "image/dng", "other/other"])(
    "downloads %s as an opaque file, never shown",
    (type) => {
      const response = publicFileResponse("f", null, original(type));
      expect(response.contentType).toBe("application/octet-stream");
      expect(response.disposition.startsWith("attachment;")).toBe(true);
    },
  );
});

describe("public-share identifiers", () => {
  it("accepts only a well-formed link token in the items path", () => {
    const token = newLinkToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(publicItemsToken(`/public-shares/${token}/items`)).toBe(token);
    expect(publicItemsToken(`/public-shares/${token}`)).toBeNull();
    expect(publicItemsToken(`/public-shares/${token}/items/x`)).toBeNull();
    expect(publicItemsToken(`/public-shares/short/items`)).toBeNull();
    expect(publicItemsToken(`/public-shares/${token.slice(0, 21)}%2F/items`)).toBeNull();
    expect(publicItemsToken(`/apps/photos/public-shares/${token}/items`)).toBeNull();
  });

  it("accepts only a well-formed link token in the file path, whatever the name", () => {
    const token = newLinkToken();
    expect(publicFileToken(`/public-shares/${token}/file/notes.md`)).toBe(token);
    expect(publicFileToken(`/public-shares/${token}/file/Trip%20notes.md`)).toBe(token);
    expect(publicFileToken(`/public-shares/${token}/file`)).toBeNull();
    expect(publicFileToken(`/public-shares/${token}/file/`)).toBeNull();
    expect(publicFileToken(`/public-shares/${token}/file/a/b`)).toBeNull();
    expect(publicFileToken(`/public-shares/${token}/items`)).toBeNull();
    expect(publicItemsToken(`/public-shares/${token}/file/notes.md`)).toBeNull();
    expect(publicFileToken(`/public-shares/short/file/notes.md`)).toBeNull();
  });

  it("derives item ids stable within a share and unlinkable across shares", () => {
    const id = "rec-1" as StarkeepId;
    const a = publicItemId("salt-a", id);
    expect(publicItemId("salt-a", id)).toBe(a);
    expect(publicItemId("salt-b", id)).not.toBe(a);
    expect(a).not.toContain("rec-1");
  });

  it("turns a lifetime into an expiry, and refuses anything else", () => {
    const now = 1_000_000;
    expect(expiresAtFor("never", now)).toEqual({ ok: true, expiresAtMs: null });
    expect(expiresAtFor("7d", now)).toEqual({ ok: true, expiresAtMs: now + 7 * 86_400_000 });
    expect(expiresAtFor("toString", now)).toEqual({ ok: false });
    expect(expiresAtFor(30, now)).toEqual({ ok: false });
  });
});
