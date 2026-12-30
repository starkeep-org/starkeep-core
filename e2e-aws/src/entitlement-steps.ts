/**
 * Which cloud apps an account may use, end to end on real AWS (STA-351): an
 * operator takes the app from a member's account and gives it back.
 *
 * What the steps hold:
 *
 * - A member of a cloud from before the choices keeps the same session,
 *   computer and token through the update (CLOUD-SETUP-260). The check needs a
 *   kept-up stack that has the app, and skips on any other stack
 *   (`README.md`, section "The apps an account may use").
 * - An account made outside admin-web uses the app (ACCESS-278).
 * - After a removal, a sign-in, an open page, the app's server, a computer, a
 *   token, a job and a public link are all refused, and after a restore each
 *   works again (ACCESS-263, ACCESS-264, ACCESS-265, ACCESS-272,
 *   APP-DATA-180, SHARED-240). Only the job waits to be turned on again.
 * - A computer's open notice connection ends after a removal (ACCESS-275). The
 *   step logs the minutes.
 * - An account without common data keeps the app's own rows, and gets a
 *   forbidden answer for records and files of common data (ACCESS-521,
 *   ACCESS-522, ACCESS-523). A member who loses common data keeps the chosen app
 *   and its outside program (ACCESS-527), and has the photo again afterwards.
 *
 * What they measure, with no threshold, as `[tier3] account-apps` JSON lines:
 * the durations of a computer's exchanges right after the kept answers ran out
 * and right after those, cold starts apart, and the answers to eight sessions
 * that ask for data at once. The lines from before and after the update
 * compare two versions of the cloud data server on one stack.
 *
 * The removal's checks run in one batch, because each container keeps an
 * account's apps for two minutes.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { afterAll, expect, it } from "vitest";
import type { AppCredentials } from "@starkeep/app-client";
import { refreshTokens } from "@starkeep/app-client/auth";
import { solidPng, type LdsApp } from "@starkeep/e2e";
import {
  APP_NOT_ALLOWED,
  DRIVE_CHANNEL_ID,
  NO_COMMON_DATA,
  SYNC_PROTOCOL_VERSION,
  SYNC_VERSION_HEADER,
  USER_TOKEN_HEADER,
  noticeTopic,
  readNoticeTicketPayload,
  type PushTicketResponse,
} from "@starkeep/protocol-primitives";
import { callUsersRoute } from "./admin-web-users.js";
import {
  chromium,
  signInWithBrowser,
  watchPageProblems,
  type Browser,
  type Page,
} from "./browser.js";
import { runCliProcess } from "./cli-process.js";
import { cloudAppTokens, sessionCookieHeader } from "./cloud-app-session.js";
import { adminSql } from "./cloud-database.js";
import {
  callAppTool,
  createDelegationToken,
  openConsentPage,
  signInIfAsked,
} from "./delegation-steps.js";
import { REGION } from "./env.js";
import type { JourneyApp } from "./journey-app.js";
import { utcTimeAhead, wakeDispatcher } from "./job-steps.js";
import { deviceExchangeDurations, readInvocationMessages } from "./lambda-durations.js";
import { passwordSignIn } from "./password-sign-in.js";
import { connectNotices, within } from "./push-steps.js";
import type { AdminCredentials, RunPaths, TestStackConfig } from "./run-state.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MEMBER_EMAIL = "tier3-apps-member@starkeep.test";
/** An account that never has common data. */
const APP_ONLY_EMAIL = "tier3-app-only@starkeep.test";
/** The cloud data server keeps an account's apps for two minutes per container. */
const KEPT_ANSWER_MS = 130_000;
/** The fifteen minutes of the token that names a program's rights, and one more. */
const PROGRAM_RIGHTS_MS = 16 * 60_000;
const RUN = randomBytes(3).toString("hex");
/** The cloud gives no notice ticket on a token that ends in under five minutes, so renew earlier. */
const RENEW_AHEAD_MS = 6 * 60_000;

export interface EntitlementStepsContext {
  readonly app: JourneyApp;
  readonly paths: RunPaths;
  readonly config: () => TestStackConfig;
  readonly admin: () => AdminCredentials;
  readonly cloudAppAs: (app: Pick<AppCredentials, "appId">, idToken: () => string) => LdsApp;
}

interface Member {
  readonly email: string;
  readonly password: string;
  /** The Cognito `sub`, which the cloud's tables name the account by. */
  readonly userId: string;
  /** What a browser sends to the app. The app's server renews it. */
  readonly cookie: string;
  /** What the app's server sends to the cloud data server for the member. */
  readonly appToken: string;
  /** What a signed-in computer sends, renewed from its one sign-in as sync renews it. */
  readonly deviceToken: () => Promise<string>;
  /** An outside program's token, made on the consent page. */
  readonly programToken: string;
  /** The photo in the member's library, by its file name. */
  readonly photo: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function entitlementSteps(e: EntitlementStepsContext): {
  defineBeforeUpdate(): void;
  defineAfterUpdate(): void;
  defineRemoval(): void;
  /** After {@link defineRemoval}, whose member these steps go on with. */
  defineWithoutCommonData(): void;
} {
  const { appId, browser: surface, outsideClient, job = "" } = e.app;
  if (!surface || !outsideClient || !job || !e.app.publicSharing) {
    throw new Error(
      `${appId} sets accountApps, which needs browser, outsideClient, job and publicSharing`,
    );
  }
  const gateway = () => e.config().apiGatewayUrl!.replace(/\/+$/, "");
  const edge = () => e.config().publicBaseUrl!.replace(/\/+$/, "");
  const appUrl = () => `${edge()}/apps/${appId}/`;
  const appName = () =>
    (
      JSON.parse(readFileSync(join(e.app.appDir, "starkeep.manifest.json"), "utf-8")) as {
        name: string;
      }
    ).name;
  const refusal = () => `This account cannot use ${appName()} on this cloud.`;
  const programName = `tier3-apps-${RUN}`;
  const cognito = new CognitoIdentityProviderClient({ region: REGION });

  let browser: Browser | undefined;
  let member: Member | undefined;
  /** Set before Cognito makes the account, so a step that fails halfway leaves none behind. */
  let accountMade = false;
  let appOnlyAccountMade = false;
  let notices: Awaited<ReturnType<typeof connectNotices>> | undefined;
  /** Set once this run found the app on the stack and gave a member a session there. */
  let usedBeforeUpdate = false;

  afterAll(async () => {
    notices?.subscriber.close();
    try {
      await browser?.close();
    } finally {
      try {
        if (accountMade) await deleteAccount(MEMBER_EMAIL);
      } finally {
        if (appOnlyAccountMade) await deleteAccount(APP_ONLY_EMAIL);
      }
    }
  });

  async function deleteAccount(email: string): Promise<void> {
    try {
      await cognito.send(
        new AdminDeleteUserCommand({
          UserPoolId: e.config().userPoolId,
          Username: email,
        }),
      );
    } catch (err) {
      if ((err as { name?: string }).name !== "UserNotFoundException") throw err;
    }
  }

  const newPassword = () => `Tier3-${randomBytes(12).toString("base64url")}!a1`;

  async function setPassword(email: string, password: string): Promise<void> {
    await cognito.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: e.config().userPoolId,
        Username: email,
        Password: password,
        Permanent: true,
      }),
    );
  }

  /** The app in a browser of its own, signed in as the member. */
  async function openApp(who: Pick<Member, "email" | "password">): Promise<Page> {
    browser ??= await chromium.launch();
    const page = await (await browser.newContext()).newPage();
    await signInWithBrowser({
      page,
      appUrl: appUrl(),
      email: who.email,
      password: who.password,
      signedInControl: surface!.signedInControl,
      problemReport: watchPageProblems(page),
    });
    return page;
  }

  /**
   * A member with a photo and a session of each kind. Cognito's own calls make
   * the account, as an operator does in the AWS console, so nothing writes a
   * choice of apps for it.
   */
  async function createMember(beforeUpdate = false): Promise<Member> {
    await deleteAccount(MEMBER_EMAIL);
    const UserPoolId = e.config().userPoolId;
    const Username = MEMBER_EMAIL;
    const password = newPassword();
    accountMade = true;
    const created = await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId,
        Username,
        MessageAction: "SUPPRESS",
        UserAttributes: [
          { Name: "email", Value: MEMBER_EMAIL },
          { Name: "email_verified", Value: "true" },
        ],
      }),
    );
    const userId = created.User!.Attributes!.find((a) => a.Name === "sub")!.Value!;
    await setPassword(Username, password);
    await cognito.send(
      new AdminAddUserToGroupCommand({ UserPoolId, Username, GroupName: "starkeep-users" }),
    );
    const who = { email: MEMBER_EMAIL, password };

    const page = await openApp(who);
    const photo = `apps-member-${randomBytes(3).toString("hex")}.png`;
    await page.getByLabel(surface!.uploadControl ?? "Upload").setInputFiles({
      name: photo,
      mimeType: "image/png",
      buffer: solidPng([...randomBytes(3)] as [number, number, number], 24),
    });
    await page.getByAltText(photo).waitFor({ timeout: 60_000 });
    const programToken = await createDelegationToken(await page.context().newPage(), {
      gatewayUrl: gateway(),
      appId,
      client: programName,
      mode: "read",
      beforeUpdate,
      ...who,
    });
    await page.context().close();

    return {
      ...who,
      userId,
      ...(await signInAgain(who)),
      programToken,
      photo,
    };
  }

  /**
   * One sign-in of a computer. The device client's token lives 15 minutes, and
   * the steps run longer, so the sign-in's refresh token renews it.
   */
  async function signInComputer(
    who: Pick<Member, "email" | "password">,
  ): Promise<() => Promise<string>> {
    const { userPoolId, deviceUserPoolClientId: userPoolClientId } = e.config();
    const signedIn = await passwordSignIn(e.config(), userPoolClientId, who);
    let token = signedIn.idToken;
    let endsAt = Date.now() + signedIn.expiresIn * 1000;
    return async () => {
      if (Date.now() < endsAt - RENEW_AHEAD_MS) return token;
      const renewed = await refreshTokens(
        { region: REGION, userPoolId, userPoolClientId },
        signedIn.refreshToken,
      );
      token = renewed.idToken;
      endsAt = Date.now() + renewed.expiresIn * 1000;
      return token;
    };
  }

  /** The records as the app's page asks for them. */
  const listFromPage = (cookie: string) =>
    fetch(`${edge()}/apps/${appId}/api/local-data/data/records?limit=1`, { headers: { cookie } });

  /** The records as an outside program asks for them. */
  const listFromProgram = (m: Member) =>
    callAppTool(`${edge()}/apps/${appId}${outsideClient!.mcpPath}`, m.programToken, "list_records");

  /** One round of a computer's sync that ships nothing. */
  const exchange = async (m: Member, channel: string) =>
    fetch(`${gateway()}/apps/${channel}/sync/exchange`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [SYNC_VERSION_HEADER]: String(SYNC_PROTOCOL_VERSION),
        [USER_TOKEN_HEADER]: await m.deviceToken(),
      },
      body: JSON.stringify({ watermarks: {}, limit: 1 }),
    });

  async function requestTicket(m: Member): Promise<PushTicketResponse> {
    const res = await fetch(`${gateway()}/apps/${DRIVE_CHANNEL_ID}/push/ticket`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [USER_TOKEN_HEADER]: await m.deviceToken() },
      body: JSON.stringify({ channels: [DRIVE_CHANNEL_ID, appId] }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as PushTicketResponse;
  }

  async function openConnections(m: Member): Promise<Page> {
    browser ??= await chromium.launch();
    const page = await (await browser.newContext()).newPage();
    await page.goto(`${gateway()}/connections`);
    await signInIfAsked(page, m.email, m.password);
    await page.getByRole("cell", { name: programName, exact: true }).waitFor({ timeout: 60_000 });
    return page;
  }

  /** The lines that `starkeep user <args>` prints for the signed-in admin. */
  async function userCommand(...args: string[]): Promise<string[]> {
    const printed = await runCliProcess(
      "pnpm",
      ["tsx", "../packages/cli/src/bin.ts", "user", ...args],
      {
        label: `starkeep user ${args[0]}`,
        timeoutMs: 120_000,
        cwd: resolve(REPO_ROOT, "e2e-aws"),
        env: { ...process.env, STARKEEP_DIR: e.paths.dataDir },
      },
    );
    return printed.split("\n").map((l) => l.trim());
  }

  /** Save the member's apps in admin-web, and read them back with the CLI. */
  async function saveApps(m: Member, apps: "all" | string[], shown: string): Promise<void> {
    const saved = await callUsersRoute(e.paths, "SET_APPS", { username: m.userId, apps });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(await userCommand("apps", m.email)).toContain(shown);
  }

  /** Tick or clear the member's "Common data" box in admin-web. */
  async function setCommonData(m: Member, member: boolean): Promise<void> {
    const saved = await callUsersRoute(e.paths, "SET_GROUP", {
      username: m.userId,
      group: "starkeep-users",
      member,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  }

  /** The app's server and a computer, signed in now, with tokens that name the account's groups of now. */
  async function signInAgain(
    who: Pick<Member, "email" | "password">,
  ): Promise<Pick<Member, "cookie" | "appToken" | "deviceToken">> {
    const tokens = await cloudAppTokens(e.config(), who.email, who.password);
    return {
      cookie: sessionCookieHeader(tokens),
      appToken: tokens.idToken,
      deviceToken: await signInComputer(who),
    };
  }

  /** How often each status came. */
  function tally(statuses: readonly number[]): Record<number, number> {
    const counts: Record<number, number> = {};
    for (const status of statuses) counts[status] = (counts[status] ?? 0) + 1;
    return counts;
  }

  async function measure(cloud: string, m: Member): Promise<void> {
    const adminTokens = await cloudAppTokens(e.config(), e.admin().email, e.admin().password);
    await sleep(KEPT_ANSWER_MS);
    // Each page request holds two of the account's ten functions at once: the
    // app's server and the cloud data server.
    const cookies = [m.cookie, sessionCookieHeader(adminTokens)].flatMap((c) => [c, c, c, c]);
    const atOnce = await Promise.all(cookies.map(async (c) => (await listFromPage(c)).status));
    expect(atOnce.filter((status) => status !== 200 && status !== 503)).toEqual([]);

    // Five exchanges at once, so several containers read, and then five more
    // from memory. Two rounds make ten of each.
    type Window = { fromMs: number; toMs: number; statuses: number[] };
    const five = async (): Promise<Window> => {
      // A renewal inside the window would spread the five requests.
      await m.deviceToken();
      const fromMs = Date.now();
      const statuses = await Promise.all(
        Array.from({ length: 5 }, async () => (await exchange(m, appId)).status),
      );
      // The gap keeps each window's log lines out of the next one.
      await sleep(3_000);
      return { fromMs, toMs: Date.now() - 1_000, statuses };
    };
    const afterPause: Window[] = [];
    const fromMemory: Window[] = [];
    for (let round = 0; round < 2; round += 1) {
      await sleep(KEPT_ANSWER_MS);
      afterPause.push(await five());
      fromMemory.push(await five());
    }

    const logs = new CloudWatchLogsClient({ region: REGION });
    const logGroup = `/aws/lambda/${e.config().stackPrefix}-app-cloud-data-server-api`;
    const summary = async (windows: Window[]) => {
      const statuses = windows.flatMap((w) => w.statuses);
      const answered = statuses.filter((status) => status === 200).length;
      // CloudWatch takes a while to ingest the lines.
      const deadline = Date.now() + 120_000;
      for (;;) {
        const messages: string[] = [];
        for (const w of windows)
          messages.push(...(await readInvocationMessages(logs, logGroup, w.fromMs, w.toMs)));
        const seen = deviceExchangeDurations(messages, { appId, userId: m.userId });
        const count = (seen.warm?.count ?? 0) + (seen.cold?.count ?? 0);
        if (count >= answered || Date.now() > deadline)
          return { answers: tally(statuses), ...seen };
        await sleep(10_000);
      }
    };
    const line = {
      cloud,
      eightSessionsAtOnce: tally(atOnce),
      afterPause: await summary(afterPause),
      fromMemory: await summary(fromMemory),
    };
    console.log(`[tier3] account-apps ${JSON.stringify(line)}`);
    expect(
      line.afterPause.warm ?? line.afterPause.cold,
      `no exchange of the member in ${logGroup}`,
    ).not.toBeNull();
  }

  function defineBeforeUpdate(): void {
    it("a member uses the app on the cloud as it stands, before this run updates it", async (ctx) => {
      if (!e.config().apiGatewayUrl || !e.config().publicBaseUrl) {
        ctx.skip("a cold stack holds no member");
        return;
      }
      const signInPage = await fetch(`${appUrl()}sign-in`).catch(() => undefined);
      if (signInPage?.status !== 200) {
        ctx.skip(`the stack holds no ${appId}; the last run uninstalled it`);
        return;
      }
      const tables = await adminSql(
        e.config().auroraEndpoint!,
        REGION,
      )<{ name: string }>(
        `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'platform' AND c.relname = 'accounts'`,
      );
      const cloud = `before the update, ${tables.length > 0 ? "with" : "without"} the choices`;
      member = await createMember(true);
      expect((await listFromPage(member.cookie)).status).toBe(200);
      expect((await exchange(member, appId)).status).toBe(200);
      expect((await listFromProgram(member)).status).toBe(200);
      await measure(cloud, member);
      usedBeforeUpdate = true;
    });
  }

  function defineAfterUpdate(): void {
    it("the member keeps the session, the computer and the token from before the update (CLOUD-SETUP-260)", async (ctx) => {
      if (!usedBeforeUpdate) {
        ctx.skip("no member used the app before the update");
        return;
      }
      const list = await listFromPage(member!.cookie);
      expect(list.status, await list.clone().text()).toBe(200);
      const synced = await exchange(member!, appId);
      expect(synced.status, await synced.clone().text()).toBe(200);
      const program = await listFromProgram(member!);
      expect(program.status, JSON.stringify(program.body)).toBe(200);
    });
  }

  function defineRemoval(): void {
    let page: Page;
    let linkToken = "";
    /** The smaller copy of the member's photo, which the public link opens. */
    const standInBytes = randomBytes(12_000);
    let ticket: PushTicketResponse;
    let noticesEndedAt = 0;
    let removedAt = 0;
    let jobDueAt = 0;

    /** The link's file, or its refusal, as anyone who holds the link gets it. */
    async function visit(
      token: string,
    ): Promise<{ status: number; body: string; location: string | null }> {
      const res = await fetch(`${edge()}/public-shares/${token}/file/photo.png`, {
        redirect: "manual",
      });
      return {
        status: res.status,
        body: res.status === 302 ? "" : await res.text(),
        location: res.headers.get("location"),
      };
    }

    /** The link redirects to a signed URL, which returns the stand-in's bytes. */
    function defineLinkAnswers(title: string): void {
      it(title, async () => {
        const { status, body, location } = await visit(linkToken);
        expect(status, body).toBe(302);
        const file = await fetch(location!);
        const bytes = Buffer.from(await file.arrayBuffer());
        expect(file.status, bytes.subarray(0, 300).toString()).toBe(200);
        expect(bytes.equals(standInBytes), "the link opens another file").toBe(true);
      });
    }

    const server = () => e.cloudAppAs({ appId }, () => member!.appToken);
    const listFromServer = () => server().fetch("/data/records?limit=1000");

    /**
     * Give a photo its stand-in, because a public link of an app shows a
     * photo's stand-in and never the original. The reported 480 px long edge
     * lets the platform take a stand-in of 320 px.
     */
    async function addStandIn(originalId: string): Promise<void> {
      const upload = await server().fetch("/data/files?type=image%2Favif", {
        method: "POST",
        headers: { "Content-Type": "image/avif" },
        body: standInBytes,
      });
      expect(upload.status, await upload.clone().text()).toBe(200);
      const { contentHash, sizeBytes } = (await upload.json()) as {
        contentHash: string;
        sizeBytes: number;
      };
      const written = await server().fetch("/data/records", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "image/avif",
          contentType: "image/avif",
          contentHash,
          sizeBytes,
          fileName: `account-apps-${RUN}.avif`,
          parentId: originalId,
          parentFidelity: 480,
          standIn: { role: "smaller", fidelity: 320 },
        }),
      });
      expect(written.status, await written.clone().text()).toBe(201);
    }

    it("a member whose account an operator made outside admin-web uses the app (ACCESS-278)", async () => {
      // A new member, because a token from before the update ends after an hour.
      member = await createMember();
      page = await openApp(member);
      await page.getByAltText(member.photo).waitFor({ timeout: 60_000 });

      const listed = (await (await listFromServer()).json()) as {
        records: Array<{ id: string; original_filename?: string }>;
      };
      const record = listed.records.find((r) => r.original_filename === member!.photo);
      expect(record, "the app's server lists no photo of the member").toBeDefined();
      await addStandIn(record!.id);
      const shared = await server().fetch("/data/public-shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: { kind: "record", recordId: record!.id },
          title: `account apps ${RUN}`,
          lifetime: "7d",
        }),
      });
      expect(shared.ok, await shared.clone().text()).toBe(true);
      linkToken = ((await shared.json()) as { publicShare: { linkToken: string } }).publicShare
        .linkToken;
      expect((await exchange(member, appId)).status).toBe(200);
      expect((await listFromProgram(member)).status).toBe(200);
    });

    defineLinkAnswers("the member's public link answers before the removal");

    it("logs the time of the read of the account's apps, and the answers to eight sessions at once", async () => {
      await measure("after the update", member!);
    });

    it("an operator takes every app from the member, whose job is on and whose computer listens", async () => {
      // Due once every container forgot the member's old choice.
      const due = utcTimeAhead(5);
      jobDueAt = due.at;
      const consent = await page.context().newPage();
      const query = new URLSearchParams({ app: appId, job, tz: "UTC", return: `/apps/${appId}/` });
      const link = `${gateway()}/connect/job?${query}`;
      await openConsentPage(consent, link, member!.email, member!.password);
      await consent.locator('input[name="when"][value="time"]').check();
      await consent.locator('input[name="time"]').fill(due.time);
      await consent.getByRole("button", { name: "Turn the job on" }).click();
      await consent
        .getByRole("heading", { name: "Background job on" })
        .waitFor({ timeout: 60_000 });
      await consent.close();

      ticket = await requestTicket(member!);
      expect(ticket.channels).toEqual([DRIVE_CHANNEL_ID, appId]);
      const { p, lib } = readNoticeTicketPayload(ticket.ticket)!;
      notices = await connectNotices(ticket);
      void notices.closed.then(() => (noticesEndedAt = Date.now()));
      await notices.subscriber.subscribe(ticket.channels.map((c) => noticeTopic(p, lib, c)));

      await saveApps(member!, [], "none");
      removedAt = Date.now();
      expect(
        jobDueAt - removedAt,
        "the save took so long that the job may run on the old choice",
      ).toBeGreaterThan(KEPT_ANSWER_MS);
      await sleep(KEPT_ANSWER_MS);
    });

    it("the member's sign-in shows the refusal and leaves no session (ACCESS-264)", async () => {
      const context = await browser!.newContext();
      const signIn = await context.newPage();
      await signIn.goto(appUrl());
      await signIn.getByRole("button", { name: "Sign in" }).click();
      await signInIfAsked(signIn, member!.email, member!.password);
      await signIn.getByText(refusal()).waitFor({ timeout: 60_000 });
      const cookies = (await context.cookies()).map((c) => c.name);
      expect(cookies).not.toContain("sk_session");
      expect(cookies).not.toContain("sk_token");
      await context.close();
    });

    it("the open page shows the refusal and no photo after a reload (ACCESS-265)", async () => {
      await page.reload();
      await page.getByText(refusal()).waitFor({ timeout: 60_000 });
      expect(await page.getByAltText(member!.photo).count()).toBe(0);
    });

    it("the app's server, the computer, the token and the public link get no data (ACCESS-266, ACCESS-272, SHARED-240)", async () => {
      const list = await listFromServer();
      expect(list.status).toBe(403);
      expect(await list.json()).toEqual({ error: refusal(), code: APP_NOT_ALLOWED });

      const synced = await exchange(member!, appId);
      expect(synced.status).toBe(403);
      expect(await synced.json()).toMatchObject({ code: APP_NOT_ALLOWED });
      // The member's own files keep syncing.
      expect((await exchange(member!, DRIVE_CHANNEL_ID)).status).toBe(200);

      const program = await listFromProgram(member!);
      expect(program.status).toBe(403);
      expect(program.body).toMatchObject({ code: APP_NOT_ALLOWED });

      const gone = await visit(linkToken);
      expect(gone.status).toBe(404);
      expect(gone).toEqual(await visit("x".repeat(linkToken.length)));
    });

    it("the job stops at its time, and the connections page says why (APP-DATA-180, ACCESS-272)", async () => {
      await sleep(Math.max(0, jobDueAt + 5_000 - Date.now()));
      await wakeDispatcher(e.config().stackPrefix);
      const connections = await openConnections(member!);
      const program = connections
        .getByRole("row")
        .filter({ has: connections.getByRole("cell", { name: programName, exact: true }) });
      expect(await program.textContent()).toContain("No access");
      expect(await program.getByRole("button", { name: "Revoke" }).count()).toBe(1);
      const shown = await connections.locator("body").textContent();
      expect(shown).toContain(
        `Your account cannot use ${appName()} on this cloud, so the job cannot run.`,
      );
      expect(shown).toContain("Turn it on again");
      await connections.context().close();
    });

    it("the computer's open notice connection ends, and its next ticket leaves the app out (ACCESS-275)", async () => {
      const left = Math.max(0, ticket.exp * 1000 - Date.now());
      expect(await within(notices!.closed, left + 60_000)).not.toBe("open");
      const minutes = ((noticesEndedAt - removedAt) / 60_000).toFixed(1);
      console.log(`[tier3] the notice connection ended ${minutes} min after the removal`);
      expect((await requestTicket(member!)).channels).toEqual([DRIVE_CHANNEL_ID]);
    });

    it("everything but the job works again once the operator gives the apps back (ACCESS-263, ACCESS-265, ACCESS-272)", async () => {
      await saveApps(member!, "all", "all");
      await sleep(KEPT_ANSWER_MS);

      await page.reload();
      await page.getByAltText(member!.photo).waitFor({ timeout: 60_000 });
      const again = await openApp(member!);
      await again.getByAltText(member!.photo).waitFor({ timeout: 60_000 });
      await again.context().close();
      expect((await listFromServer()).status).toBe(200);
      expect((await exchange(member!, appId)).status).toBe(200);
      expect((await listFromProgram(member!)).status).toBe(200);
      expect((await requestTicket(member!)).channels).toEqual([DRIVE_CHANNEL_ID, appId]);

      const res = await fetch(`${edge()}/apps/${appId}/api/jobs`, {
        headers: { cookie: member!.cookie },
      });
      expect(res.status).toBe(200);
      const { jobs } = (await res.json()) as {
        jobs: Array<{ name: string; attention: string | null }>;
      };
      expect(jobs.find((j) => j.name === job)?.attention).toBe("no-app-access");
    });

    defineLinkAnswers("the member's public link answers again after the restore (SHARED-240)");
  }

  function defineWithoutCommonData(): void {
    const NO_DATA = {
      error: "This account has no common data on this cloud",
      code: NO_COMMON_DATA,
    };
    const { name: table, row } = e.app.appTable;
    const rowsPath = `/app-data/db/${table}`;
    const asJson = (body: unknown) => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const as = (appToken: string) => e.cloudAppAs({ appId }, () => appToken);
    /** The keys of the rows that the two accounts write, one each. */
    const appOnlyRow = `none-app-only-${RUN}`;
    const memberRow = `none-member-${RUN}`;
    const addNote = async (appToken: string, rowId: string) => {
      const added = await as(appToken).fetch(rowsPath, asJson({ row: row(rowId) }));
      expect(added.ok, await added.clone().text()).toBe(true);
    };
    const notes = async (appToken: string) => {
      const res = await as(appToken).fetch(rowsPath);
      expect(res.status, await res.clone().text()).toBe(200);
      return JSON.stringify(await res.json());
    };
    /** Records, label keys and an upload of a photo, as the app's server asks for them. */
    const expectNoCommonData = async (appToken: string) => {
      const asked: Array<[string, ReturnType<typeof asJson>?]> = [
        ["/data/records?limit=1"],
        ["/data/label-keys"],
        [
          "/files/presign",
          asJson({
            type: "image/png",
            contentHash: "0".repeat(64),
            contentType: "image/png",
            intent: "instant",
          }),
        ],
      ];
      for (const [path, init] of asked) {
        const res = await as(appToken).fetch(path, init);
        expect(res.status, path).toBe(403);
        expect(await res.json(), path).toEqual(NO_DATA);
      }
    };
    let appOnly: { email: string; password: string };

    it("an account with the app alone, invited from the terminal, keeps a note of its own (ACCESS-521, ACCESS-522)", async () => {
      await deleteAccount(APP_ONLY_EMAIL);
      appOnlyAccountMade = true;
      await userCommand("add", APP_ONLY_EMAIL, "--apps", appId);
      expect(await userCommand("apps", APP_ONLY_EMAIL)).toContain(appId);
      appOnly = { email: APP_ONLY_EMAIL, password: newPassword() };
      await setPassword(appOnly.email, appOnly.password);

      const page = await openApp(appOnly);
      await page.getByText(NO_DATA.error).waitFor({ timeout: 60_000 });
      await page.context().close();

      await addNote((await signInAgain(appOnly)).appToken, appOnlyRow);
      // A second session, as another browser holds it.
      expect(await notes((await signInAgain(appOnly)).appToken)).toContain(appOnlyRow);
    });

    it("the same account gets a forbidden answer for records and files of common data (ACCESS-523)", async () => {
      await expectNoCommonData((await signInAgain(appOnly)).appToken);
    });

    it("a member who loses common data keeps the chosen app and its program (ACCESS-527)", async () => {
      member = { ...member!, ...(await signInAgain(member!)) };
      await addNote(member.appToken, memberRow);
      await saveApps(member, [appId], appId);
      await setCommonData(member, false);
      const clearedAt = Date.now();
      expect(await userCommand("apps", member.email)).toContain(appId);
      await sleep(KEPT_ANSWER_MS);

      // A new sign-in stands in for the fifteen minutes that an ID token of a
      // computer lives. A page's own session ends its old token within the hour.
      member = { ...member, ...(await signInAgain(member)) };
      await expectNoCommonData(member.appToken);
      const synced = await exchange(member, DRIVE_CHANNEL_ID);
      expect(synced.status).toBe(403);
      expect(await synced.json()).toMatchObject({ code: NO_COMMON_DATA });
      const page = await openApp(member);
      await page.getByText(NO_DATA.error).waitFor({ timeout: 60_000 });
      expect(await page.getByAltText(member.photo).count()).toBe(0);
      await page.context().close();

      const kept = await notes(member.appToken);
      expect(kept).toContain(memberRow);
      expect(kept).not.toContain(appOnlyRow);

      // Each container keeps a program's rights for up to fifteen minutes, so one
      // refusal says nothing about the next answer. After the wait, no container
      // still holds the rights from before the change.
      await sleep(Math.max(0, clearedAt + PROGRAM_RIGHTS_MS - Date.now()));
      const records = await listFromProgram(member);
      expect(records.status, JSON.stringify(records.body)).toBe(403);
      expect(records.body).toMatchObject({ code: NO_COMMON_DATA });
      const program = await callAppTool(
        `${edge()}/apps/${appId}${outsideClient!.mcpPath}`,
        member.programToken,
        "list_notes",
      );
      expect(program.status, JSON.stringify(program.body)).toBe(200);
      expect(JSON.stringify(program.body)).toContain(memberRow);
    });

    it("the member sees the photo again once common data is back", async () => {
      await setCommonData(member!, true);
      member = { ...member!, ...(await signInAgain(member!)) };
      const page = await openApp(member);
      await page.getByAltText(member.photo).waitFor({ timeout: 60_000 });
      await page.context().close();
      expect((await exchange(member, DRIVE_CHANNEL_ID)).status).toBe(200);
      expect(await notes(member.appToken)).toContain(memberRow);
    });
  }

  return { defineBeforeUpdate, defineAfterUpdate, defineRemoval, defineWithoutCommonData };
}
