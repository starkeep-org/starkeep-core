/**
 * A member lets another member view the photos, end to end on real AWS (STA-461):
 *
 * ```bash
 * STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 \
 *   pnpm --filter @starkeep/e2e-aws library-view-steps
 * ```
 *
 * The test cloud needs Photos and Probe (`app-cloud-run.ts install`). Three
 * accounts take part: the owner of the photos, the viewer and a stranger. The
 * steps hold ACCESS-590 to ACCESS-598, ACCESS-602, ACCESS-603, ACCESS-608 and
 * ACCESS-609 against the deployed data server, STS, S3 and DSQL, which no local
 * test has:
 *
 * - The viewer reads the list, a photo that arrives later, a caption, the albums
 *   and a file. The names of people and a crop stay closed.
 * - No request of the viewer changes the owner's library.
 * - The stranger, and Probe for the viewer, get the answer of an unknown view.
 * - A link ends after an hour at most, and the view ends within two minutes in
 *   every container of the data server.
 * - The accept page works in Chromium through the real sign-in page.
 * - The operator lists and ends a view in Admin and with `starkeep user views`.
 * - A deleted account leaves no view, as the owner and as the viewer. The step
 *   makes an account of its own for this.
 * - An uninstall of Photos that keeps the data ends every view and link. The
 *   step installs Photos again, which also ends a view that the uninstall of an
 *   older build would have left.
 *
 * The accounts and the photos stay for a try by hand, and no view does. The
 * passwords are in `library-view-accounts.json` in the run state of the prefix.
 * A second run uses the same accounts.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminDisableUserCommand,
  AdminRemoveUserFromGroupCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { regionFromUserPoolId } from "@starkeep/admin-installer";
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import { compiler } from "../../packages/operator/src/installer-db.js";
import { signInTestAdmin } from "./admin-user.js";
import { appHasViews, callLibraryViewsRoute } from "./admin-web-users.js";
import { chromium, isSignInPage, watchPageProblems } from "./browser.js";
import { CliFailure, runCliProcess } from "./cli-process.js";
import { cloudAppTokens, sessionCookieHeader } from "./cloud-app-session.js";
import { adminSql } from "./cloud-database.js";
import { refusalMessage, refuseUnlessDisposable, whyNotDisposable } from "./disposable-stack.js";
import { AWS_TESTS_ENABLED, REGION, STACK_PREFIX } from "./env.js";
import { runInstallCli, type AdminSession } from "./installers.js";
import { liveDeployments } from "./region.js";
import {
  acquireRunLock,
  readConfig,
  releaseRunLock,
  runPaths,
  type RunPaths,
  type TestStackConfig,
} from "./run-state.js";
import { stackDatabase } from "./stack-database.js";

const E2E_AWS = resolve(fileURLToPath(import.meta.url), "../..");
const APP = "photos";
const OTHER_APP = "probe";
const VIEWS = "/api/library-views";
/** How long a container keeps a view, with room for the clocks and the last request. */
const ENDS_WITHIN_MS = 130_000;

type Person = "owner" | "viewer" | "stranger";
export interface Account {
  readonly email: string;
  readonly password: string;
}

export function accountsPath(paths: RunPaths): string {
  return join(paths.dataDir, "library-view-accounts.json");
}

/** The three accounts, made on the first run and kept for the next ones. */
async function accountsOf(
  paths: RunPaths,
  config: TestStackConfig,
): Promise<Record<Person, Account>> {
  const path = accountsPath(paths);
  if (existsSync(path)) {
    return JSON.parse(readFileSync(path, "utf-8")) as Record<Person, Account>;
  }
  const accounts = {} as Record<Person, Account>;
  const run = randomBytes(2).toString("hex");
  for (const person of ["owner", "viewer", "stranger"] as const) {
    accounts[person] = await addAccount(config, `photos-${person}-${run}@starkeep.test`);
  }
  writeFileSync(path, JSON.stringify(accounts, null, 2), { mode: 0o600 });
  return accounts;
}

const cognitoOf = (config: TestStackConfig) =>
  new CognitoIdentityProviderClient({ region: regionFromUserPoolId(config.userPoolId) });

/** A member with a library, whose password works at once. */
export async function addAccount(
  config: TestStackConfig,
  email: string,
): Promise<Account & { readonly sub: string }> {
  const cognito = cognitoOf(config);
  const password = `View-${randomBytes(9).toString("base64url")}!a1`;
  const pool = { UserPoolId: config.userPoolId, Username: email };
  const { User } = await cognito.send(
    new AdminCreateUserCommand({
      ...pool,
      MessageAction: "SUPPRESS",
      UserAttributes: [
        { Name: "email", Value: email },
        { Name: "email_verified", Value: "true" },
      ],
    }),
  );
  await cognito.send(
    new AdminSetUserPasswordCommand({ ...pool, Password: password, Permanent: true }),
  );
  await cognito.send(new AdminAddUserToGroupCommand({ ...pool, GroupName: "starkeep-users" }));
  const sub = User?.Attributes?.find((a) => a.Name === "sub")?.Value;
  assert.ok(sub, `${email} has no sub`);
  return { email, password, sub };
}

/** A picture of a sun over hills, so that a person can tell the photos of a try apart. */
export function landscapePng(seed: number, width = 1200, height = 800): Buffer {
  const hue = (seed * 47) % 360;
  const colour = (h: number, light: number): [number, number, number] => {
    const at = (n: number) => {
      const k = (n + h / 30) % 12;
      const a = 0.55 * Math.min(light, 1 - light);
      return Math.round(255 * (light - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return [at(0), at(8), at(4)];
  };
  const sun = { x: width * (0.2 + ((seed * 0.17) % 0.6)), y: height * 0.32, r: height * 0.11 };
  const hill = (x: number, n: number) =>
    height * (0.55 + n * 0.13) + Math.sin((x / width) * (4 + n) + seed + n * 2) * height * 0.07;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const n = [2, 1, 0].find((i) => y > hill(x, i));
      const rgb =
        n !== undefined
          ? colour(hue + 120 + n * 25, 0.42 - n * 0.1)
          : Math.hypot(x - sun.x, y - sun.y) < sun.r
            ? colour(48, 0.75)
            : colour(hue, 0.45 + (y / height) * 0.45);
      raw.set(rgb, y * (1 + width * 3) + 1 + x * 3);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The body of an answer. The assertions check what they read from it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = Record<string, any>;

interface Answer {
  readonly status: number;
  readonly body: Body;
}

/** One person's signed-in page, as requests with its session cookie. */
export class Session {
  constructor(
    private readonly origin: string,
    private readonly cookie: string,
  ) {}

  /** A request to an app's own server. */
  async app(method: string, path: string, body?: unknown, app = APP): Promise<Answer> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${this.origin}/apps/${app}${path}`, {
        method,
        headers: {
          cookie: this.cookie,
          origin: this.origin,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      // The test cloud runs few functions at once, so a busy answer is no result.
      if ((res.status === 429 || res.status === 503) && attempt < 4) {
        await sleep(1_000 * (attempt + 1));
        continue;
      }
      let parsed: Body = {};
      try {
        parsed = JSON.parse(text || "{}") as Body;
      } catch {
        parsed = { text: text.slice(0, 200) };
      }
      return { status: res.status, body: parsed };
    }
  }

  /** A request to the data server, through the app's proxy. */
  data(method: string, path: string, body?: unknown, app = APP): Promise<Answer> {
    return this.app(method, `/api/local-data${path}`, body, app);
  }

  async ok(answer: Promise<Answer>): Promise<Body> {
    const { status, body } = await answer;
    assert.ok(status >= 200 && status < 300, `${status}: ${JSON.stringify(body)}`);
    return body;
  }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Add a photo as the page does: presign, PUT, record, metadata. */
async function addPhoto(
  person: Session,
  seed: number,
  fileName: string,
  over: { parentId?: string; capturedAt?: string } = {},
): Promise<{ id: string; contentHash: string }> {
  const bytes = landscapePng(seed);
  const contentHash = sha256(bytes);
  const contentType = "image/png";
  const presign = await person.ok(
    person.data("POST", "/files/presign", { type: "image", contentHash, contentType }),
  );
  const tagging = new URLSearchParams((presign.tagging ?? {}) as Record<string, string>).toString();
  const put = await fetch(presign.url as string, {
    method: "PUT",
    headers: {
      "Content-Type": contentType,
      ...(presign.checksumSha256 ? { "x-amz-checksum-sha256": presign.checksumSha256 } : {}),
      ...(presign.storageClass ? { "x-amz-storage-class": presign.storageClass } : {}),
      ...(tagging ? { "x-amz-tagging": tagging } : {}),
    },
    body: new Uint8Array(bytes),
  });
  assert.equal(put.status, 200, await put.text());
  const { record } = await person.ok(
    person.data("POST", "/data/records", {
      type: contentType,
      fileName,
      contentType,
      contentHash,
      sizeBytes: bytes.byteLength,
      // Only an original has a fidelity.
      ...(over.parentId ? { parentId: over.parentId } : { fidelity: 1200 }),
    }),
  );
  const metadata = {
    width: 1200,
    height: 800,
    ...(over.capturedAt ? { captured_at: over.capturedAt } : {}),
  };
  const id = (record as { id: string }).id;
  await person.ok(
    person.data("POST", `/data/records/${id}/metadata`, { typeId: "image", metadata }),
  );
  return { id, contentHash };
}

const libraryOf = async (person: Session, base = "/api/photos") =>
  (await person.ok(person.app("GET", `${base}/library`))).records as Array<{
    id: string;
    original_filename?: string;
  }>;

const ALBUM = "Summer by the lake";
const LAST_ALBUM = "Best of July";

/**
 * Photos, a caption, an album, a named person and a crop. The second album comes
 * last and marks a full library, so a run after a broken one starts afresh.
 */
async function fillLibraries(owner: Session, viewer: Session): Promise<void> {
  const { albums } = await owner.ok(owner.app("GET", "/api/albums"));
  if ((albums as { title: string }[]).some((a) => a.title === LAST_ALBUM)) return;
  for (const person of [owner, viewer]) {
    for (const { id } of await libraryOf(person)) {
      await person.ok(person.data("DELETE", `/data/records/${id}`));
    }
  }
  for (let i = 0; i < 3; i++) {
    await addPhoto(viewer, 70 + i, `garden-${i + 1}.png`, {
      capturedAt: `2026-07-1${i}T09:00:00.000Z`,
    });
  }
  const ids: string[] = [];
  for (let i = 0; i < 8; i++) {
    const { id } = await addPhoto(owner, 11 + i, `lake-${i + 1}.png`, {
      capturedAt: `2026-07-1${i}T1${i}:00:00.000Z`,
    });
    ids.push(id);
  }
  for (const [i, caption] of ["The first evening at the lake", "Rain all day"].entries()) {
    await owner.ok(owner.app("PUT", `/api/photos/captions/${ids[i]!}`, { caption }));
  }
  const crop = await addPhoto(owner, 40, "lake-crop.png", { parentId: ids[0]! });
  await owner.ok(
    owner.data("POST", "/data/labels", {
      labels: [
        { recordId: crop.id, key: "crop", value: "user" },
        { recordId: ids[0]!, key: "faces", value: "Grandma" },
      ],
    }),
  );
  for (const [title, add] of [
    [ALBUM, ids.slice(0, 5)],
    [LAST_ALBUM, ids.slice(3, 6)],
  ] as const) {
    const { album } = await owner.ok(owner.app("POST", "/api/albums", { title }));
    await owner.ok(owner.app("POST", `/api/albums/${album.id as string}/members`, { add }));
  }
}

const NO_VIEW = { status: 404, code: "NO_LIBRARY_VIEW" };
const refusal = ({ status, body }: Answer) => ({ status, code: body.code as unknown });

/** End every view and invitation of the pair, so a run starts without one. */
async function endAll(person: Session): Promise<void> {
  const { given, received } = await person.ok(person.app("GET", VIEWS));
  for (const { id } of [...given, ...received] as { id: string }[]) {
    await person.ok(person.app("DELETE", `${VIEWS}/${id}`));
  }
}

/** Give a view, and accept it. Returns the ID of the view. */
async function connect(from: Session, to: Session): Promise<string> {
  const { id, code } = await from.ok(from.app("POST", VIEWS));
  await to.ok(to.app("POST", `${VIEWS}/accept`, { code }));
  return id as string;
}

async function steps(
  paths: RunPaths,
  config: TestStackConfig,
  accounts: Record<Person, Account>,
  admin: AdminSession,
): Promise<void> {
  const origin = config.publicBaseUrl!.replace(/\/+$/, "");
  const signIn = async ({ email, password }: Account) =>
    new Session(origin, sessionCookieHeader(await cloudAppTokens(config, email, password)));
  const owner = await signIn(accounts.owner);
  const viewer = await signIn(accounts.viewer);
  const stranger = await signIn(accounts.stranger);
  const step = async (name: string, work: () => Promise<string | void>) => {
    const started = Date.now();
    const said = await work();
    console.log(`ok   ${name} (${Date.now() - started} ms)${said ? `: ${said}` : ""}`);
  };

  await step("fill both libraries", () => fillLibraries(owner, viewer));
  await endAll(owner);
  await endAll(viewer);
  const viewersPhotos = (await libraryOf(viewer)).map((r) => r.id);
  const crop = (await owner.ok(owner.data("GET", "/data/records?label=photos/crop&limit=10")))
    .records[0] as { id: string };
  // The own list shows a crop as a photo, and a view opens originals alone.
  const ownersPhotos = (await libraryOf(owner)).filter((r) => r.id !== crop.id);
  const first = ownersPhotos.find((r) => r.original_filename === "lake-1.png")!;

  let view = "";
  await step("accept a link once", async () => {
    const { id, code } = await owner.ok(owner.app("POST", VIEWS));
    assert.deepEqual(refusal(await viewer.app("GET", `${VIEWS}/${id}/library`)), NO_VIEW);
    assert.equal((await owner.app("POST", `${VIEWS}/accept`, { code })).status, 409);
    const accepted = await viewer.ok(viewer.app("POST", `${VIEWS}/accept`, { code }));
    assert.deepEqual(accepted, { id, ownerEmail: accounts.owner.email });
    assert.equal((await stranger.app("POST", `${VIEWS}/accept`, { code })).status, 404);
    const { given } = await owner.ok(owner.app("GET", VIEWS));
    assert.deepEqual(given, [{ id, viewerEmail: accounts.viewer.email, expiresAt: null }]);
    view = `${VIEWS}/${id as string}`;
  });
  const viewData = () => `/data/library-views/${view.slice(VIEWS.length + 1)}`;

  await step("read the list and a photo that arrives later", async () => {
    const list = await libraryOf(viewer, view);
    assert.deepEqual(new Set(list.map((r) => r.id)), new Set(ownersPhotos.map((r) => r.id)));
    const start = await viewer.ok(
      viewer.data("POST", `${viewData()}/records/changes`, { since: null }),
    );
    const later = await addPhoto(owner, 100 + ownersPhotos.length, `lake-later-${Date.now()}.png`);
    const { records } = await viewer.ok(
      viewer.data("POST", `${viewData()}/records/changes`, { since: start.next }),
    );
    assert.deepEqual(
      (records as { id: string }[]).map((r) => r.id),
      [later.id],
    );
    assert.ok((await libraryOf(viewer, view)).some((r) => r.id === later.id));
    ownersPhotos.push(later);
  });

  await step("read a caption and the albums", async () => {
    const caption = await viewer.ok(viewer.app("GET", `${view}/captions/${first.id}`));
    assert.equal(caption.caption, "The first evening at the lake");
    const { albums } = await viewer.ok(viewer.app("GET", `${view}/albums`));
    assert.ok((albums as { title: string }[]).some((a) => a.title === ALBUM));
    const labelled = await viewer.ok(
      viewer.data("GET", `${viewData()}/records?include=labels&limit=100`),
    );
    const keys = (labelled.records as { labels?: { label: string }[] }[]).flatMap((r) =>
      (r.labels ?? []).map((l) => l.label),
    );
    assert.deepEqual([...new Set(keys)], ["photos/album"]);
  });

  await step("open a file for an hour at most, and no crop", async () => {
    const { urls } = await viewer.ok(
      viewer.data("POST", `${viewData()}/records/file-urls`, {
        ids: [first.id, crop.id],
        expiresIn: 21_600,
      }),
    );
    assert.deepEqual(Object.keys(urls), [first.id]);
    const { url } = urls[first.id] as { url: string };
    const seconds = Number(new URL(url).searchParams.get("Expires")) - Date.now() / 1000;
    assert.ok(seconds > 3_000 && seconds <= 3_610, `${seconds} s`);
    const file = await fetch(url);
    assert.equal(file.status, 200);
    const bytes = new Uint8Array(await file.arrayBuffer());
    assert.equal(sha256(bytes), sha256(landscapePng(11)));
    for (const expiresIn of [0, -5, "60"]) {
      const body = { ids: [first.id], expiresIn };
      const res = await viewer.data("POST", `${viewData()}/records/file-urls`, body);
      assert.equal(res.status, 400, String(expiresIn));
    }
    // The database itself refuses the character, and only a real one shows its code.
    const odd = { ids: ["a\u0000b"] };
    const refused = await viewer.data("POST", `${viewData()}/records/file-urls`, odd);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    return `${bytes.length} bytes, ends in ${Math.round(seconds)} s`;
  });

  await step("change and delete nothing", async () => {
    const before = await libraryOf(owner);
    const labels = { labels: [{ recordId: first.id, key: "album", value: "x" }] };
    for (const [method, path, body] of [
      ["DELETE", `/records/${first.id}`],
      ["POST", `/records/${first.id}/metadata`, { typeId: "image", metadata: { width: 1 } }],
      ["POST", "/records", { type: "image/png" }],
      ["POST", "/labels", labels],
      ["POST", "/public-shares", {}],
      ["PATCH", "/app-rows/image_enriched", { where: { record_id: first.id }, patch: {} }],
      ["POST", "/files/presign", { type: "image", contentHash: "a".repeat(64) }],
      ["GET", `/app-rows/image_enriched?record=${first.id}&select=title`],
      ["GET", "/records?label=photos/faces"],
    ] as const) {
      const { status } = await viewer.data(method, `${viewData()}${path}`, body);
      assert.equal(status, method === "GET" ? 400 : 404, `${method} ${path}: ${status}`);
    }
    // The same photo at the viewer's own address is a photo that the viewer does not have.
    await viewer.data("DELETE", `/data/records/${first.id}`);
    await viewer.data("POST", "/data/labels", labels);
    assert.deepEqual(await libraryOf(owner), before);
    assert.deepEqual(
      (await libraryOf(viewer)).map((r) => r.id),
      viewersPhotos,
    );
  });

  await step("answer a stranger and another app as for an unknown view", async () => {
    assert.deepEqual(refusal(await stranger.app("GET", `${view}/library`)), NO_VIEW);
    assert.deepEqual(refusal(await owner.app("GET", `${view}/library`)), NO_VIEW);
    assert.deepEqual(await stranger.ok(stranger.app("GET", VIEWS)), { given: [], received: [] });
    await stranger.ok(stranger.app("DELETE", view));
    const probe = await viewer.data("GET", `${viewData()}/records?limit=1`, undefined, OTHER_APP);
    assert.deepEqual(refusal(probe), NO_VIEW);
    assert.ok((await libraryOf(viewer, view)).length > 0);
  });

  await step("end the view for every container within two minutes", async () => {
    // Several requests at once warm several containers with the view.
    const atOnce = () =>
      Promise.all([0, 1, 2, 3].map(() => viewer.data("GET", `${viewData()}/records?limit=1`)));
    assert.ok((await atOnce()).every((a) => a.status === 200));
    await owner.ok(owner.app("DELETE", view));
    const ended = Date.now();
    let lastOpen = 0;
    while (Date.now() - ended < ENDS_WITHIN_MS) {
      if ((await atOnce()).some((a) => a.status === 200)) lastOpen = Date.now() - ended;
      await sleep(5_000);
    }
    for (const answer of await atOnce()) assert.deepEqual(refusal(answer), NO_VIEW);
    assert.ok(lastOpen < 121_000, `${lastOpen} ms`);
    return `the last open answer came ${Math.round(lastOpen / 1000)} s after the end`;
  });

  await step("accept in a browser through the real sign-in page", async () => {
    const { code } = await owner.ok(owner.app("POST", VIEWS));
    const browser = await chromium.launch();
    try {
      const page = await (await browser.newContext()).newPage();
      const problems = watchPageProblems(page);
      const seen = (what: string, found: Promise<unknown>) =>
        found.catch((cause: unknown) => {
          throw new Error(`${what}. Landed on ${page.url()}.${problems()}`, { cause });
        });
      await page.goto(`${origin}/apps/${APP}/#view=${code as string}`, { waitUntil: "load" });
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.waitForURL(isSignInPage, { timeout: 30_000 });
      const password = page.locator('input[type="password"]').first();
      const submit = page.locator('button[type="submit"], input[type="submit"]').first();
      const email = page.locator('input[name="username"], input[type="email"]').first();
      await email.fill(accounts.viewer.email);
      if (!(await password.isVisible())) {
        await submit.click();
        await password.waitFor({ state: "visible", timeout: 30_000 });
      }
      await password.fill(accounts.viewer.password);
      await submit.click();
      const accept = page.getByRole("button", { name: "Accept" });
      await seen("no question after the sign-in", accept.waitFor({ timeout: 60_000 }));
      assert.ok(!page.url().includes(code as string), "the address still holds the code");
      await accept.click();
      await seen(
        "the owner's photos did not appear",
        page.getByText(accounts.owner.email).first().waitFor({ timeout: 60_000 }),
      );
      await seen(
        "no photo of the owner loaded",
        page.waitForFunction(
          () => [...document.images].some((i) => i.complete && i.naturalWidth > 0),
          undefined,
          { timeout: 60_000 },
        ),
      );
    } finally {
      await browser.close();
    }
  });

  /** The views that name this person, as Admin's list shows them. */
  const listedFor = async (email: string) =>
    (await callLibraryViewsRoute(paths, "LIST", {})).filter((v) =>
      [v.ownerEmail, v.viewerEmail].includes(email),
    );
  const userViews = (...args: string[]) =>
    runCliProcess("pnpm", ["tsx", "../packages/cli/src/bin.ts", "user", "views", ...args], {
      label: `starkeep user views ${args.join(" ")}`.trim(),
      timeoutMs: 180_000,
      cwd: E2E_AWS,
      // The command needs no data server, and this port has none.
      env: {
        ...process.env,
        STARKEEP_DIR: paths.dataDir,
        STARKEEP_PORT: "9",
        STARKEEP_LOCAL_DATA_SERVER_URL: "http://127.0.0.1:9",
      },
    });

  await step("list and end a view as the operator", async () => {
    await endAll(owner);
    const pair = { ownerEmail: accounts.owner.email, viewerEmail: accounts.viewer.email };
    const inAdmin = await connect(owner, viewer);
    // A link that waits is no view, so the operator's list leaves it out.
    await owner.ok(owner.app("POST", VIEWS));
    const app = { id: APP, name: "Photos" };
    assert.deepEqual(await listedFor(pair.ownerEmail), [{ id: inAdmin, ...pair, app }]);
    // The consent of an update asks for this. A link that waits does not count.
    assert.equal(await appHasViews(paths, APP), true);
    await callLibraryViewsRoute(paths, "END", { id: inAdmin });
    assert.deepEqual(await listedFor(pair.ownerEmail), []);
    assert.equal(await appHasViews(paths, APP), false);

    const inTerminal = await connect(owner, viewer);
    const table = await userViews();
    const line = table.split("\n").find((l) => l.startsWith(inTerminal));
    assert.deepEqual(line?.split(/ {2,}/), [inTerminal, pair.ownerEmail, pair.viewerEmail, APP]);
    await userViews("--end", inTerminal);
    assert.ok(!(await userViews()).includes(inTerminal));
    assert.deepEqual((await viewer.ok(viewer.app("GET", VIEWS))).received, []);
  });

  await step("a deleted account leaves no view on either side", async () => {
    const email = `photos-leaver-${randomBytes(3).toString("hex")}@starkeep.test`;
    const pool = { UserPoolId: config.userPoolId, Username: email };
    const cognito = cognitoOf(config);
    const { sub, ...account } = await addAccount(config, email);
    try {
      const leaver = await signIn(account);
      await addPhoto(leaver, 90, "leaver.png");
      await connect(leaver, viewer);
      await connect(owner, leaver);
      assert.equal((await listedFor(email)).length, 2);
      await cognito.send(new AdminDisableUserCommand(pool));
      await cognito.send(
        new AdminRemoveUserFromGroupCommand({ ...pool, GroupName: "starkeep-users" }),
      );
      const said = await runCliProcess(
        "pnpm",
        ["tsx", "scripts/clear-user-cloud-data.ts", "--user", sub, "--yes"],
        {
          label: "clear-user-cloud-data",
          timeoutMs: 180_000,
          cwd: resolve(E2E_AWS, "../packages/admin-installer"),
          env: { ...process.env, STARKEEP_DIR: paths.dataDir },
        },
      ).catch((err: unknown) => {
        // The bucket refuses the person's files of an app to a run without the app's
        // tag. The script then finishes everything else and ends with status 1.
        const onlyAppFiles =
          err instanceof CliFailure &&
          err.exitCode === 1 &&
          err.output.includes("files of the user are still in the storage.") &&
          !err.output.includes("for the files of the library.");
        if (onlyAppFiles) return err.output;
        throw err;
      });
      assert.match(said, /deleted 2 rows from platform\.library_views/);
      assert.deepEqual(await listedFor(email), []);
      for (const person of [owner, viewer]) {
        const { given, received } = await person.ok(person.app("GET", VIEWS));
        assert.ok(!JSON.stringify([given, received]).includes(email));
      }
      await cognito.send(new AdminDeleteUserCommand(pool));
      const again = await signIn(await addAccount(config, email));
      assert.deepEqual(await again.ok(again.app("GET", VIEWS)), { given: [], received: [] });
    } finally {
      // A failed step says more than an account that is already gone.
      await cognito
        .send(new AdminDeleteUserCommand(pool))
        .catch((err: unknown) => console.error(`${email} may still exist:`, err));
    }
  });

  await step("an uninstall that keeps the data ends every view and link", async () => {
    await endAll(owner);
    const before = await libraryOf(owner);
    const old = await connect(owner, viewer);
    const { code } = await owner.ok(owner.app("POST", VIEWS));
    const sql = adminSql(config.auroraEndpoint!, REGION);
    const rowOf = compiler
      .selectFrom(CLOUD_TABLES.libraryViews)
      .selectAll()
      .where("id", "=", old)
      .compile();
    const [row] = await sql(rowOf.sql, [...rowOf.parameters]);
    assert.ok(row, "the database holds no row of the view");
    await runInstallCli("cli-uninstall-app", [APP], paths, admin);
    assert.deepEqual(await listedFor(accounts.owner.email), []);
    // The uninstall of a build from before the views leaves the row.
    const left = compiler.insertInto(CLOUD_TABLES.libraryViews).values(row).compile();
    await sql(left.sql, [...left.parameters]);
    assert.equal((await listedFor(accounts.owner.email)).length, 1);
    await runInstallCli("cli-install-app", [APP], paths, admin);
    assert.deepEqual(await sql(rowOf.sql, [...rowOf.parameters]), []);

    const [ownerAgain, viewerAgain] = [await signIn(accounts.owner), await signIn(accounts.viewer)];
    assert.deepEqual(await libraryOf(ownerAgain), before);
    assert.deepEqual(await ownerAgain.ok(ownerAgain.app("GET", VIEWS)), {
      given: [],
      received: [],
    });
    assert.deepEqual(refusal(await viewerAgain.app("GET", `${VIEWS}/${old}/library`)), NO_VIEW);
    assert.equal((await viewerAgain.app("POST", `${VIEWS}/accept`, { code })).status, 404);
    assert.deepEqual(
      (await libraryOf(viewerAgain)).map((r) => r.id),
      viewersPhotos,
    );
    const next = await connect(ownerAgain, viewerAgain);
    assert.ok((await libraryOf(viewerAgain, `${VIEWS}/${next}`)).length > 0);
    // The try by hand starts without a view.
    await endAll(ownerAgain);
  });
}

/** Run `work` on the disposable test cloud of the prefix, and let no other run in meanwhile. */
export async function onTestCloud(
  work: (paths: RunPaths, config: TestStackConfig, admin: AdminSession) => Promise<void>,
): Promise<void> {
  if (!AWS_TESTS_ENABLED) throw new Error("Set STARKEEP_AWS_TESTS=1 to run against AWS.");
  refuseUnlessDisposable(STACK_PREFIX);
  const paths = runPaths(STACK_PREFIX);
  const takeover = acquireRunLock(paths, resolve(fileURLToPath(import.meta.url), "../../.."));
  if (takeover) console.log(takeover);
  try {
    const config = readConfig(paths);
    if (!config?.publicBaseUrl) throw new Error(`${paths.configPath} names no installed cloud.`);
    const database = await stackDatabase(STACK_PREFIX, REGION);
    const reason = whyNotDisposable(STACK_PREFIX, liveDeployments(), database);
    if (reason) throw new Error(refusalMessage(reason));
    const { session } = await signInTestAdmin(paths, config);
    await work(paths, config, session);
  } finally {
    releaseRunLock(paths);
  }
}

const main = () =>
  onTestCloud(async (paths, config, admin) => {
    await steps(paths, config, await accountsOf(paths, config), admin);
    console.log(`The accounts for a try by hand are in ${accountsPath(paths)}`);
  });

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
