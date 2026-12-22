/**
 * Change notices on real AWS (STA-353): the ticket
 * route, AWS IoT Core's custom authorizer, the broker's publish and the
 * computer's notice connection, end to end.
 *
 * What the steps hold:
 *
 * - The settings offer notices, and a computer's ticket names Drive's channel
 *   and the installed app's of the member's own library, and nothing it did
 *   not ask for (ACCESS-411).
 * - IoT Core refuses a CONNECT with an altered ticket (ACCESS-416), and
 *   closes a connection that subscribes to another library's or another
 *   prefix's channel (ACCESS-415) or that publishes (ACCESS-417).
 * - The journey's computer holds its notice connection and makes no timed
 *   exchange between renewals (SYNC-401).
 * - A write in the cloud reaches a listening connection as a notice of four
 *   fields (ACCESS-418), and reaches the computer within about ten seconds
 *   (SYNC-403). The step logs the seconds from the write's answer to the
 *   notice's arrival.
 *
 * - A file the computer adds reaches a listening connection as the exchange's
 *   rows notice, which names an origin, and as a bytes notice once the file
 *   lands (SYNC-402, SYNC-404). The step logs the seconds to each.
 * - A signed-in browser tab of the app asks the ticket route through the
 *   browser branch with an offline-copy key, as the copy's worker does. The
 *   ticket names Drive's channel and the app's, and a file added on the
 *   computer reaches the tab's own WebSocket connection to IoT Core as a
 *   notice (SYNC-409). The step logs the seconds from the write.
 *   The copy's rounds on a notice run in the browser tier against a fake
 *   broker (`notices.browser.test.ts`), because Probe's pages open no copy.
 * - The cloud data server logged no `push-publish-failed` line during the
 *   notice steps; the step logs the count.
 * - After the extended run's teardown, no `<prefix>-push` authorizer is left
 *   (CLOUD-SETUP-422, `expectNoNoticeAuthorizer`).
 * - A handful of cloud writes upload their files; once their invocations
 *   show in the cloud data server's log group, the step reads the group from
 *   the journey's start and writes the warm and cold durations of the S3 path
 *   and of the computer's sync exchanges to the run's output, as one
 *   `[tier3] lambda-durations` JSON line, for a model of the Lambda
 *   concurrency that the S3 path takes. Reading from the journey's start brings in the cold starts
 *   that follow the install. It measures; it holds no threshold. The line
 *   also counts the S3 invocations by the alias S3 invoked, and the step
 *   fails when none of the uploads came through the alias `notices`.
 *
 * The install sets `STARKEEP_PUSH_TICKET_SECONDS=360` (`installers.ts`), so
 * the computer renews every three to five minutes, and a two-minute window
 * holds at most one renewal.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { expect, it } from "vitest";
import {
  DRIVE_CHANNEL_ID,
  NoticeSubscriber,
  encodeConnect,
  encodeRemainingLength,
  encodeSubscribe,
  noticeConnectUsername,
  noticeTopic,
  parseChangeNotice,
  readNoticeTicketPayload,
  utf8Decode,
  utf8Encode,
  type NoticeCloseReason,
  type PushSettings,
  type PushTicketResponse,
} from "@starkeep/protocol-primitives";
import type { LdsApp } from "@starkeep/e2e";
import type { AppClientAdoption } from "./app-client-adoption.js";
import { chromium, signInWithBrowser, watchPageProblems } from "./browser.js";
import { REGION } from "./env.js";
import {
  durationLine,
  readInvocationMessages,
  readLogMessages,
  uploadsReachedBroker,
} from "./lambda-durations.js";
import { passwordSignIn } from "./password-sign-in.js";
import type { TestStackConfig } from "./run-state.js";

export interface NoticeStepsContext {
  readonly config: () => TestStackConfig;
  readonly admin: () => { email: string; password: string };
  /** The app installed in the cloud, whose channel the ticket names. */
  readonly appId: string;
  /** The journey's local data server, as Drive reaches it. */
  readonly local: () => LdsApp;
  /** Writes one common record in the cloud through the app's server, and answers its id. */
  readonly cloudWrite: () => Promise<string>;
  /** Adds one file with its record on the journey's computer, and answers the record's id. */
  readonly localWrite: () => Promise<string>;
  /** How a browser signs in to the app; absent, the browser step skips. */
  readonly browser?: {
    readonly appUrl: () => string;
    readonly signedInControl: string;
    /** Whether the app's server registers an offline-copy key; the step skips when it does not. */
    readonly keyAdoption: () => AppClientAdoption;
  };
}

interface SyncStatus {
  perApp: Array<{ appId: string; lastExchangeAt: string | null }>;
  noticeChannels?: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * After the extended run's teardown: IoT Core holds no notice authorizer for
 * the prefix (CLOUD-SETUP-422). The teardown scripts already need the AWS
 * CLI, so the check uses it too.
 */
export async function expectNoNoticeAuthorizer(stackPrefix: string, region: string): Promise<void> {
  const name = `${stackPrefix}-push`;
  const answer = await promisify(execFile)("aws", [
    "iot",
    "describe-authorizer",
    "--authorizer-name",
    name,
    "--region",
    region,
  ]).then(
    () => "found",
    (err: { stderr?: string }) => err.stderr ?? String(err),
  );
  expect(answer, `the notice authorizer ${name} outlived the teardown`).toMatch(
    /ResourceNotFoundException/,
  );
}

/** A notice connection opened by the test itself, with its close reason. */
export async function connectNotices(
  ticket: PushTicketResponse,
  options: { password?: string; onNotice?: (topic: string, body: Uint8Array) => void } = {},
): Promise<{ subscriber: NoticeSubscriber; closed: Promise<NoticeCloseReason> }> {
  let closedWith: (reason: NoticeCloseReason) => void = () => {};
  const closed = new Promise<NoticeCloseReason>((resolve) => (closedWith = resolve));
  const subscriber = new NoticeSubscriber({
    url: `wss://${ticket.endpoint}/mqtt`,
    clientId: `${ticket.clientIdPrefix}${randomBytes(8).toString("hex")}`,
    username: noticeConnectUsername(ticket.authorizer),
    password: options.password ?? ticket.ticket,
    onNotice: options.onNotice ?? (() => {}),
    onClose: closedWith,
  });
  await subscriber.connect();
  return { subscriber, closed };
}

/** Resolves with the reason once `closed` settles, or with "open" after `ms`. */
export function within(closed: Promise<NoticeCloseReason>, ms: number): Promise<string> {
  return Promise.race([closed, sleep(ms).then(() => "open")]);
}

export function defineNoticeSteps(n: NoticeStepsContext): void {
  const gateway = () => n.config().apiGatewayUrl!.replace(/\/+$/, "");
  const brokerLogGroup = () => `/aws/lambda/${n.config().stackPrefix}-app-cloud-data-server-api`;
  // Vitest calls this while it collects the journey, before any step runs, so
  // the time precedes the install and its first cold starts.
  const journeyStartedAt = Date.now();
  let deviceToken = "";
  let ticket: PushTicketResponse;
  let settings: PushSettings;

  async function requestTicket(channels: string[]): Promise<Response> {
    return fetch(`${gateway()}/apps/${DRIVE_CHANNEL_ID}/push/ticket`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Starkeep-User-Token": deviceToken },
      body: JSON.stringify({ channels }),
    });
  }

  async function localStatus(): Promise<SyncStatus> {
    const res = await n.local().fetch("/sync/status");
    expect(res.status).toBe(200);
    return (await res.json()) as SyncStatus;
  }

  it("offers change notices, and a ticket for the member's own channels only (ACCESS-411)", async () => {
    const { idToken } = await passwordSignIn(
      n.config(),
      n.config().deviceUserPoolClientId,
      n.admin(),
    );
    deviceToken = idToken;
    const res = await fetch(`${gateway()}/apps/${DRIVE_CHANNEL_ID}/deployment/settings`, {
      headers: { "X-Starkeep-User-Token": deviceToken },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { push?: PushSettings };
    expect(body.push, "the cloud offers no notices; was the bootstrap updated?").toBeDefined();
    settings = body.push!;
    expect(settings.topicPrefix).toBe(`starkeep/${n.config().stackPrefix}`);

    const answer = await requestTicket([DRIVE_CHANNEL_ID, n.appId, "tier3-not-installed"]);
    expect(answer.status, await answer.clone().text()).toBe(200);
    ticket = (await answer.json()) as PushTicketResponse;
    expect(ticket.channels).toEqual([DRIVE_CHANNEL_ID, n.appId]);
    const payload = readNoticeTicketPayload(ticket.ticket)!;
    // A device times its renewal from these two, and takes a ticket without an
    // issue time as a full-length one.
    expect(ticket.exp).toBe(payload.exp);
    expect(ticket.exp - ticket.iat, "the ticket's life by its answer").toBe(360);
    const sub = JSON.parse(utf8Decode(Buffer.from(idToken.split(".")[1]!, "base64url"))) as {
      sub: string;
      exp: number;
    };
    expect(payload.lib).toBe(sub.sub);
    expect(payload.p).toBe(n.config().stackPrefix);
    expect(payload.exp).toBeLessThanOrEqual(sub.exp);
  });

  it("refuses a CONNECT with an altered ticket (ACCESS-416)", async () => {
    const payload = readNoticeTicketPayload(ticket.ticket)!;
    const altered = Buffer.from(JSON.stringify({ ...payload, lib: "someone-else" })).toString(
      "base64url",
    );
    const forged = `${altered}.${ticket.ticket.split(".")[1]}`;
    await expect(connectNotices(ticket, { password: forged })).rejects.toThrow();
  });

  it("closes a connection that subscribes to another library's or another prefix's channel (ACCESS-415)", async () => {
    const payload = readNoticeTicketPayload(ticket.ticket)!;
    for (const topic of [
      noticeTopic(payload.p, "00000000-0000-0000-0000-000000000000", DRIVE_CHANNEL_ID),
      noticeTopic(`${payload.p}x`, payload.lib, DRIVE_CHANNEL_ID),
    ]) {
      const { subscriber, closed } = await connectNotices(ticket);
      void subscriber.subscribe([topic]).catch(() => undefined);
      expect(await within(closed, 10_000), topic).not.toBe("open");
    }
  });

  it("closes a device's publish and delivers nothing to the library's other connections (ACCESS-417)", async () => {
    const payload = readNoticeTicketPayload(ticket.ticket)!;
    const topic = noticeTopic(payload.p, payload.lib, DRIVE_CHANNEL_ID);
    const received: string[] = [];
    const listener = await connectNotices(ticket, { onNotice: (t) => received.push(t) });
    await listener.subscriber.subscribe([topic]);

    // The shared subscriber has no publish, so the step speaks MQTT itself.
    const socket = new WebSocket(`wss://${ticket.endpoint}/mqtt`, ["mqtt"]);
    socket.binaryType = "arraybuffer";
    const closed = new Promise<void>((resolve) =>
      socket.addEventListener("close", () => resolve()),
    );
    let connacked = false;
    socket.addEventListener("open", () =>
      socket.send(
        encodeConnect({
          clientId: `${ticket.clientIdPrefix}${randomBytes(8).toString("hex")}`,
          username: noticeConnectUsername(ticket.authorizer),
          password: ticket.ticket,
          keepaliveSeconds: 60,
        }),
      ),
    );
    socket.addEventListener("message", (ev) => {
      const bytes = new Uint8Array(ev.data as ArrayBuffer);
      if (bytes[0] !== 0x20 || connacked) return;
      connacked = true;
      const t = utf8Encode(topic);
      const body = [t.length >> 8, t.length & 255, ...t, ...utf8Encode('{"v":1}')];
      socket.send(Uint8Array.from([0x30, ...encodeRemainingLength(body.length), ...body]));
    });
    await Promise.race([closed, sleep(10_000)]);
    expect(connacked, "the device's CONNECT was not accepted").toBe(true);
    expect(socket.readyState, "the publish did not close the connection").toBe(WebSocket.CLOSED);
    await sleep(3_000);
    expect(received).toEqual([]);
    listener.subscriber.close();
  });

  it("holds the computer's notice connection, with no timed exchange between renewals (SYNC-401)", async () => {
    const deadline = Date.now() + 60_000;
    let status = await localStatus();
    while (!(status.noticeChannels ?? []).includes(DRIVE_CHANNEL_ID) && Date.now() < deadline) {
      await sleep(2_000);
      status = await localStatus();
    }
    expect(status.noticeChannels, "the computer opened no notice connection").toContain(
      DRIVE_CHANNEL_ID,
    );
    // Past the connection's catch-up, then two minutes idle: a 30-second
    // timer would move each channel's last exchange about four times, and a
    // renewal, at most one in the window, moves it once.
    await sleep(5_000);
    const seen = new Map<string, Set<string | null>>();
    for (let t = 0; t < 120_000; t += 5_000) {
      for (const entry of (await localStatus()).perApp) {
        if (!(status.noticeChannels ?? []).includes(entry.appId)) continue;
        const values = seen.get(entry.appId) ?? new Set();
        values.add(entry.lastExchangeAt);
        seen.set(entry.appId, values);
      }
      await sleep(5_000);
    }
    for (const [appId, values] of seen) {
      expect(
        values.size,
        `${appId} exchanged ${values.size - 1} times while idle`,
      ).toBeLessThanOrEqual(2);
    }
  }, 240_000);

  it("brings a cloud write to a listener as a four-field notice, and to the computer within ten seconds (ACCESS-418, SYNC-403)", async () => {
    const payload = readNoticeTicketPayload(ticket.ticket)!;
    const fresh = await requestTicket([DRIVE_CHANNEL_ID]);
    expect(fresh.status).toBe(200);
    const listenTicket = (await fresh.json()) as PushTicketResponse;
    const notices: Array<{ at: number; body: Record<string, unknown> }> = [];
    const listener = await connectNotices(listenTicket, {
      onNotice: (_t, body) =>
        notices.push({
          at: Date.now(),
          body: JSON.parse(utf8Decode(body)) as Record<string, unknown>,
        }),
    });
    await listener.subscriber.subscribe([noticeTopic(payload.p, payload.lib, DRIVE_CHANNEL_ID)]);
    await sleep(3_000);

    const id = await n.cloudWrite();
    const answeredAt = Date.now();
    const deadline = answeredAt + 10_000;
    while (notices.length === 0 && Date.now() < deadline) await sleep(100);
    expect(notices.length, "no notice arrived within ten seconds").toBeGreaterThan(0);
    const first = notices[0]!;
    console.log(
      `[tier3] notice arrived ${((first.at - answeredAt) / 1000).toFixed(2)} s after the write's answer`,
    );
    expect(Object.keys(first.body).sort()).toEqual(["hlc", "kind", "origin", "v"]);
    expect(parseChangeNotice(JSON.stringify(first.body))).toMatchObject({ v: 1, kind: "rows" });
    listener.subscriber.close();

    // The computer, idle on its notice connection, lists the record soon after.
    const localDeadline = answeredAt + 10_000;
    let listed = false;
    while (!listed && Date.now() < localDeadline) {
      const res = await n.local().fetch("/data/records?limit=1000");
      const body = (await res.json()) as { records: Array<{ id: string }> };
      listed = body.records.some((r) => r.id === id);
      if (!listed) await sleep(500);
    }
    expect(listed, "the computer did not list the cloud's record within ten seconds").toBe(true);
  }, 60_000);

  it("logs the warm and cold durations of the S3 path and of a sync exchange (A171)", async () => {
    // Five uploads a few seconds apart: each upload's notices make the
    // computer exchange, so the window holds both kinds.
    const uploadsStartMs = Date.now() - 1_000;
    for (let i = 0; i < 5; i += 1) {
      await n.cloudWrite();
      await sleep(3_000);
    }
    const logGroup = brokerLogGroup();
    const logs = new CloudWatchLogsClient({ region: REGION });
    // CloudWatch takes a while to ingest, so read the uploads' window until
    // both kinds and an S3 invocation through `notices` appear.
    const deadline = Date.now() + 120_000;
    let uploads: string[] = [];
    while (Date.now() < deadline) {
      await sleep(10_000);
      uploads = await readInvocationMessages(logs, logGroup, uploadsStartMs, Date.now());
      if (uploadsReachedBroker(uploads)) break;
    }
    // The summary covers the journey from its start, so it holds the cold
    // starts after the install, not only those the five uploads happen to cause.
    const toMs = Date.now();
    const journey = await readInvocationMessages(logs, logGroup, journeyStartedAt, toMs);
    console.log(
      `[tier3] lambda-durations ${JSON.stringify(durationLine(journey, journeyStartedAt, toMs))}`,
    );
    const seen = durationLine(uploads, uploadsStartMs, toMs);
    for (const kind of ["s3-availability", "sync-exchange"] as const) {
      const k = seen[kind];
      expect(
        k.warm ?? k.cold,
        `no ${kind} invocation of the uploads in ${logGroup}`,
      ).not.toBeNull();
    }
    // The uploads' S3 events reach the broker through its alias `notices`,
    // whose invoke config drops a throttled event (A171).
    expect(
      seen.s3Via.notices ?? 0,
      "no upload's S3 invocation through the alias notices",
    ).toBeGreaterThan(0);
  }, 300_000);

  it("brings a file added on the computer to a listener as a rows notice and a bytes notice (SYNC-402, SYNC-404)", async () => {
    const payload = readNoticeTicketPayload(ticket.ticket)!;
    const fresh = await requestTicket([DRIVE_CHANNEL_ID]);
    expect(fresh.status).toBe(200);
    const notices: Array<{ at: number; kind: string; origin: unknown }> = [];
    const listener = await connectNotices((await fresh.json()) as PushTicketResponse, {
      onNotice: (_t, body) => {
        const parsed = JSON.parse(utf8Decode(body)) as { kind: string; origin: unknown };
        notices.push({ at: Date.now(), kind: parsed.kind, origin: parsed.origin });
      },
    });
    await listener.subscriber.subscribe([noticeTopic(payload.p, payload.lib, DRIVE_CHANNEL_ID)]);
    await sleep(3_000);

    const addedAt = Date.now();
    await n.localWrite();
    const deadline = addedAt + 30_000;
    const rows = () =>
      notices.find((x) => x.at >= addedAt && x.kind === "rows" && typeof x.origin === "string");
    const bytes = () => notices.find((x) => x.at >= addedAt && x.kind === "bytes");
    while ((!rows() || !bytes()) && Date.now() < deadline) await sleep(250);
    listener.subscriber.close();
    const seconds = (x: { at: number } | undefined) =>
      x ? ((x.at - addedAt) / 1000).toFixed(2) : "none";
    console.log(
      `[tier3] after a file added on the computer: rows notice ${seconds(rows())} s, bytes notice ${seconds(bytes())} s`,
    );
    expect(rows(), "no rows notice that names the computer's exchange").toBeDefined();
    expect(bytes(), "no bytes notice for the file").toBeDefined();
  }, 60_000);

  it("brings a change from the computer to a browser tab's notice connection (SYNC-409)", async (ctx) => {
    if (!n.browser) {
      ctx.skip("the app has no browser surface");
      return;
    }
    const adoption = n.browser.keyAdoption();
    if (!adoption.serves) {
      console.warn(`Skipping the browser notice step for ${n.appId}: ${adoption.reason}`);
      ctx.skip(adoption.reason);
      return;
    }
    const browser = await chromium.launch();
    let problemReport: () => string = () => "";
    try {
      const page = await browser.newPage();
      problemReport = watchPageProblems(page);
      await signInWithBrowser({
        page,
        appUrl: n.browser.appUrl(),
        email: n.admin().email,
        password: n.admin().password,
        signedInControl: n.browser.signedInControl,
        problemReport,
      });
      // The copy's worker registers its key, then signs the ticket request as
      // it signs an exchange, over the path `/push/ticket`.
      const answer = await page.evaluate(
        async ({ appId }) => {
          const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
          const pair = await crypto.subtle.generateKey(
            { name: "ECDSA", namedCurve: "P-256" },
            false,
            ["sign", "verify"],
          );
          const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
          const reg = await fetch(`/apps/${appId}/api/session/browser-key`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ publicKey: b64(spki) }),
          });
          if (!reg.ok) return { status: reg.status, text: `key: ${await reg.text()}` };
          const { keyId } = (await reg.json()) as { keyId: string };
          const body = JSON.stringify({ channels: ["starkeep-drive", appId] });
          const ts = Date.now();
          const message = new TextEncoder().encode(`${appId}:POST:/push/ticket:${ts}:${body}`);
          const sig = new Uint8Array(
            await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, message),
          );
          const res = await fetch(`/apps/${appId}/push/ticket`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Starkeep-Browser-Key-Id": keyId,
              "X-Starkeep-Key-Sig": b64(sig),
              "X-Starkeep-App-Ts": String(ts),
            },
            body,
          });
          return { status: res.status, text: await res.text() };
        },
        { appId: n.appId },
      );
      const report = `${JSON.stringify(answer)}${problemReport()}`;
      expect(answer.status, report).toBe(200);
      const browserTicket = JSON.parse(answer.text) as PushTicketResponse;
      expect(browserTicket.channels, report).toEqual([DRIVE_CHANNEL_ID, n.appId]);
      const payload = readNoticeTicketPayload(browserTicket.ticket)!;

      // The tab's own WebSocket to IoT Core, with the packets the shared
      // subscriber sends: CONNECT with the ticket, then SUBSCRIBE at QoS 1.
      const connectPacket = encodeConnect({
        clientId: `${browserTicket.clientIdPrefix}${randomBytes(8).toString("hex")}`,
        username: noticeConnectUsername(browserTicket.authorizer),
        password: browserTicket.ticket,
        keepaliveSeconds: 60,
      });
      const subscribePacket = encodeSubscribe(
        1,
        browserTicket.channels.map((c) => noticeTopic(payload.p, payload.lib, c)),
      );
      const subscribed = await page.evaluate(
        async ({ url, connect, subscribe }) => {
          const w = window as unknown as {
            __notices: Array<{ at: number; topic: string }>;
            __noticeSocket: WebSocket;
          };
          w.__notices = [];
          const socket = new WebSocket(url, ["mqtt"]);
          socket.binaryType = "arraybuffer";
          w.__noticeSocket = socket;
          return await new Promise<string>((resolve) => {
            const timer = setTimeout(() => resolve("no SUBACK within 15 s"), 15_000);
            socket.onclose = () => resolve("closed before SUBACK");
            socket.onopen = () => socket.send(new Uint8Array(connect));
            socket.onmessage = (ev) => {
              // The step reads each frame as one whole packet.
              const bytes = new Uint8Array(ev.data as ArrayBuffer);
              const type = bytes[0]! >> 4;
              if (type === 2) {
                if (bytes[3] !== 0) resolve(`CONNACK refused: ${bytes[3]}`);
                else socket.send(new Uint8Array(subscribe));
              } else if (type === 9) {
                clearTimeout(timer);
                resolve("subscribed");
              } else if (type === 3) {
                // The remaining length, then the topic, then the packet id at QoS 1.
                let i = 1;
                while (bytes[i]! & 0x80) i++;
                i++;
                const topicLength = (bytes[i]! << 8) | bytes[i + 1]!;
                const topic = new TextDecoder().decode(bytes.slice(i + 2, i + 2 + topicLength));
                w.__notices.push({ at: Date.now(), topic });
                if ((bytes[0]! & 0x06) === 0x02) {
                  const id = bytes.slice(i + 2 + topicLength, i + 4 + topicLength);
                  socket.send(new Uint8Array([0x40, 2, id[0]!, id[1]!]));
                }
              }
            };
          });
        },
        {
          url: `wss://${browserTicket.endpoint}/mqtt`,
          connect: [...connectPacket],
          subscribe: [...subscribePacket],
        },
      );
      expect(subscribed, problemReport()).toBe("subscribed");
      await sleep(3_000);

      const addedAt = Date.now();
      await n.localWrite();
      const driveTopic = noticeTopic(payload.p, payload.lib, DRIVE_CHANNEL_ID);
      let arrivedAt: number | null = null;
      const deadline = addedAt + 30_000;
      while (arrivedAt === null && Date.now() < deadline) {
        const notices = await page.evaluate(
          () =>
            (window as unknown as { __notices: Array<{ at: number; topic: string }> }).__notices,
        );
        arrivedAt = notices.find((x) => x.at >= addedAt && x.topic === driveTopic)?.at ?? null;
        if (arrivedAt === null) await sleep(250);
      }
      await page.evaluate(() =>
        (window as unknown as { __noticeSocket: WebSocket }).__noticeSocket.close(),
      );
      // The write answers before the computer's sync sends it, so the time
      // includes that sync's wait, as in the SYNC-402 step.
      console.log(
        `[tier3] browser tab's notice ${arrivedAt === null ? "none" : ((arrivedAt - addedAt) / 1000).toFixed(2)} s after the computer's write`,
      );
      expect(arrivedAt, `no notice reached the browser tab${problemReport()}`).not.toBeNull();
    } finally {
      await browser.close();
    }
  }, 240_000);

  it("counts the publishes the cloud data server could not send during the notice steps (R10)", async () => {
    const logs = new CloudWatchLogsClient({ region: REGION });
    // A failed publish leaves its answer alone (R10), so the step reports the
    // count rather than failing on it.
    await sleep(10_000);
    const failed = await readLogMessages(
      logs,
      brokerLogGroup(),
      journeyStartedAt,
      Date.now(),
      '"push-publish-failed"',
    );
    console.log(`[tier3] push-publish-failed lines since the journey's start: ${failed.length}`);
  }, 60_000);
}
