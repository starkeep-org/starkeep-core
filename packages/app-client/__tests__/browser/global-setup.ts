/**
 * The cloud the browser tests' pages talk to: the testkit's fake cloud for
 * the exchanges, behind a small server that stands in for the app's session
 * routes (STA-95). The browser dev server proxies `/apps` here.
 */
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  createDataRecord,
  createHLCClock,
  serializeHLC,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { appSyncableTableName } from "@starkeep/storage-sqlite";
import { startFakeCloud, type FakeCloud } from "../../../testkit/src/index.js";
import {
  startFakeNoticeBroker,
  type FakeNoticeBroker,
} from "../../../testkit/src/fake-notice-broker.js";
import {
  createFakeSharedEntries,
  type FakeGroup,
  type FakeSharedEntries,
} from "../../../testkit/src/fake-shared-entries.js";
import {
  DICE_INSTALLED_ACCESS,
  DICE_MANIFEST,
  LEAGUE_MANIFEST,
  TODO_WITH_DUE_DATES,
} from "./fixture.js";

let cloud: FakeCloud;
/** The entries that the users of an app keep together (STA-675). */
let entries: FakeSharedEntries;
let broker: FakeNoticeBroker;
/** The fake cloud's ticket key and stack prefix, which the broker checks (STA-353). */
const NOTICE_KEY = "browser-test-ticket-key";
const NOTICE_PREFIX = "sktest";
const seedClock = createHLCClock({ nodeId: "stand-in-cloud-seed" });
let server: Server;
/** Where the data proxy of the league's server takes a new group. */
const GROUPS_OF_LEAGUE = `/apps/${LEAGUE_MANIFEST.id}/api/local-data/app-data/sets/groups`;

export default async function setup() {
  /** The member the session probe names, who also signs the browser's exchanges. */
  let member = "user-1";
  entries = await createFakeSharedEntries();
  entries.names.people = [
    { id: "user-1", name: "Sam", mayUseApp: true },
    { id: "user-2", name: "Kim", mayUseApp: true },
  ];
  await entries.install(LEAGUE_MANIFEST.id, LEAGUE_MANIFEST.infraRequirements.appSharedData.tables);
  cloud = await startFakeCloud({
    sharedEntries: {
      ...entries,
      // One fake cloud serves every member here, so the session names the writer.
      exchange: (appId, writer, request, roomBytes) =>
        entries.exchange(appId, { ...writer, personId: member }, request, roomBytes),
    },
  });
  cloud.installApp(DICE_MANIFEST);
  cloud.installApp({
    ...LEAGUE_MANIFEST,
    infraRequirements: { appSpecificSyncable: { tables: [] }, fileAccess: [] },
  });
  cloud.installApp(TODO_WITH_DUE_DATES);
  broker = await startFakeNoticeBroker({ key: NOTICE_KEY, prefix: NOTICE_PREFIX });
  /**
   * What the ticket route answers in place of the fake cloud, as a cloud from
   * before change notices answers 403 on the browser branch; null forwards.
   */
  let ticketStatus: number | null = null;
  const target = new URL(cloud.url);
  let keys = 0;
  let signedIn = true;
  let offline = false;
  /** The app's installed access, as the probe answers it; null for none. */
  let access: unknown = DICE_INSTALLED_ACCESS;
  let proxied = 0;
  /** How long the app's server holds its answer for the session, as a slow network does. */
  let holdSessionMs = 0;
  /** Whether Drive's channel refuses a push that carries a label, as the cloud refuses a forbidden one. */
  let refuseLabels = false;
  /** Whether the cloud refuses every exchange with a 403, as it refuses a forbidden push. */
  let refuseExchanges = false;
  /** Whether the session's token ran out while the sign-in service gives no answer. */
  let signInSilent = false;
  let loseSignOut = false;
  let loseSignOutAnswer = false;
  let holdSignOut = 0;
  /** How many of the next exchanges fail with a 503, as a cloud that fails for a moment does. */
  let failExchanges = 0;
  /** Keys numbered up to this one are unknown to the cloud, as after 30 idle days. */
  let forgottenKeys = 0;
  /** The member who holds each public key, and the member of each key id. */
  const holders = new Map<string, string>();
  const keyMembers = new Map<string, string>();
  /** Whether the app's server is from before registrations named the copy's person. */
  let olderAppServer = false;
  /** How long the cloud holds each exchange before it answers, as a slow network does. */
  let holdMs = 0;
  /** How long the cloud holds each key registration before it answers. */
  let holdKeysMs = 0;
  // Chosen by vitest.browser.config.ts, whose dev server proxies to it.
  const port = Number(process.env.STARKEEP_BROWSER_CLOUD_PORT);
  /**
   * Every exchange, key registration and ticket request the stand-in saw,
   * with its answer, so a failed test can print what the cloud did. The fake
   * cloud's own log holds only the exchanges it served.
   */
  const seen: Array<{
    at: number;
    path: string;
    channel: string | null;
    keyId: string | null;
    /** Whether the network was on when the request arrived. */
    online: boolean;
    answer: number | "dropped" | "open";
  }> = [];
  function record(req: IncomingMessage, res: ServerResponse): void {
    const path = (req.url ?? "").split("?")[0]!;
    if (
      !path.endsWith("/sync/exchange") &&
      !path.endsWith("/browser-key") &&
      !path.endsWith("/push/ticket")
    ) {
      return;
    }
    const header = (name: string) => {
      const value = req.headers[name];
      return typeof value === "string" ? value : null;
    };
    const entry: (typeof seen)[number] = {
      at: Date.now(),
      path,
      channel: header("x-starkeep-sync-channel"),
      keyId: header("x-starkeep-browser-key-id"),
      online: !offline,
      answer: "open",
    };
    seen.push(entry);
    if (seen.length > 1_000) seen.splice(0, seen.length - 1_000);
    res.on("finish", () => (entry.answer = res.statusCode));
    res.on("close", () => {
      if (!res.writableFinished) entry.answer = "dropped";
    });
  }
  server = createServer((req, res) => {
    record(req, res);
    const path = (req.url ?? "").split("?")[0]!;
    const hold = path.endsWith("/sync/exchange")
      ? holdMs
      : path.endsWith("/browser-key")
        ? holdKeysMs
        : path.endsWith("/api/session")
          ? holdSessionMs
          : 0;
    if (hold > 0) {
      // A page that gave up on the exchange closed the connection. Forwarding
      // its unread body would leave the fake cloud waiting for the body's end
      // forever, and the fake cloud would then never close.
      setTimeout(() => {
        if (!req.socket.destroyed) answer(req, res);
      }, hold);
      return;
    }
    answer(req, res);
  });
  function answer(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/__stand-in-cloud/signed-in" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        signedIn = (JSON.parse(body) as { signedIn: boolean }).signedIn;
        json(200, { signedIn });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/sign-in-silent" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        signInSilent = (JSON.parse(body) as { silent: boolean }).silent;
        json(200, { signInSilent });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/member" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        member = (JSON.parse(body) as { userId: string }).userId;
        json(200, { userId: member });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/offline" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        offline = (JSON.parse(body) as { offline: boolean }).offline;
        json(200, { offline });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/sign-outs" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const {
          lose = false,
          loseAnswer = false,
          holdMs = 0,
        } = JSON.parse(body) as {
          lose?: boolean;
          loseAnswer?: boolean;
          holdMs?: number;
        };
        loseSignOut = lose;
        loseSignOutAnswer = loseAnswer;
        holdSignOut = holdMs;
        json(200, { lose, holdMs });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/access" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        access = (JSON.parse(body) as { access: unknown }).access;
        json(200, { access });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/fail-exchanges" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        failExchanges = (JSON.parse(body) as { count: number }).count;
        json(200, { failExchanges });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/sync-version" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        // The cloud's sync version: another than the copy's answers 426 (STA-295).
        cloud.platform.syncProtocolVersion = (JSON.parse(body) as { version: number }).version;
        json(200, { syncProtocolVersion: cloud.platform.syncProtocolVersion });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/refuse-exchanges" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        refuseExchanges = (JSON.parse(body) as { refuse: boolean }).refuse;
        json(200, { refuseExchanges });
      });
      return;
    }
    // The apps the member's account may use, as a cloud operator limits them (STA-351).
    if (url.pathname === "/__stand-in-cloud/account-apps" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { apps } = JSON.parse(body) as { apps: "all" | string[] };
        cloud.setAccountApps(apps);
        json(200, { apps });
      });
      return;
    }
    // Whether the member has common data, as a cloud operator's box says.
    if (url.pathname === "/__stand-in-cloud/common-data" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { has } = JSON.parse(body) as { has: boolean };
        cloud.setCommonData(has);
        json(200, { has });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/refuse-labels" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        refuseLabels = (JSON.parse(body) as { refuse: boolean }).refuse;
        json(200, { refuseLabels });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/older-app-server" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        olderAppServer = (JSON.parse(body) as { older: boolean }).older;
        json(200, { older: olderAppServer });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/forget-keys" && req.method === "POST") {
      forgottenKeys = keys;
      holders.clear();
      return json(200, { forgottenKeys });
    }
    if (url.pathname === "/__stand-in-cloud/hold-exchanges" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        holdMs = (JSON.parse(body) as { ms: number }).ms;
        json(200, { holdMs });
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/hold-session" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        holdSessionMs = (JSON.parse(body) as { ms: number }).ms;
        json(200, { holdSessionMs });
      });
      return;
    }
    // The league's entries in the cloud: a POST adds, changes or removes one as a member online does.
    if (url.pathname === "/__stand-in-cloud/entries" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { person, op, table, key, values, group } = JSON.parse(body) as {
          person: string;
          group?: string;
          op: "add" | "change" | "remove";
          table: string;
          key: Record<string, unknown>;
          values?: Record<string, unknown>;
        };
        const writer = { personId: person, mayDeleteAny: false };
        const as = entries.as(LEAGUE_MANIFEST.id, writer, group);
        const done =
          op === "add"
            ? as.add(table, { ...key, ...values })
            : op === "change"
              ? as.change(table, key, values ?? {})
              : as.remove(table, key);
        void done.then(
          () => json(200, {}),
          (error: Error) => json(500, { error: error.message }),
        );
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/entries") {
      const as = entries.as(
        LEAGUE_MANIFEST.id,
        { personId: member, mayDeleteAny: false },
        url.searchParams.get("group") ?? undefined,
      );
      void as
        .list(url.searchParams.get("table") ?? "games")
        .then((found) => json(200, { entries: found }));
      return;
    }
    // The league's groups with their people, as their owners set them in another browser.
    if (url.pathname === "/__stand-in-cloud/groups" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { groups } = JSON.parse(body) as { groups: FakeGroup[] };
        entries.groups.set(LEAGUE_MANIFEST.id, groups);
        json(200, {});
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/hold-keys" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        holdKeysMs = (JSON.parse(body) as { ms: number }).ms;
        json(200, { holdKeysMs });
      });
      return;
    }
    // Change notices (STA-353): `on` offers them through the fake broker, with
    // tickets of `ticketSeconds`; `ticketStatus` answers the ticket route in
    // the fake cloud's place.
    if (url.pathname === "/__stand-in-cloud/push" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const asked = JSON.parse(body) as {
          on: boolean;
          ticketSeconds?: number;
          ticketStatus?: number | null;
        };
        cloud.setPush(
          asked.on
            ? {
                broker,
                key: NOTICE_KEY,
                prefix: NOTICE_PREFIX,
                ...(asked.ticketSeconds ? { ticketSeconds: asked.ticketSeconds } : {}),
              }
            : null,
        );
        ticketStatus = asked.ticketStatus ?? null;
        if (!asked.on) broker.dropAll();
        json(200, asked);
      });
      return;
    }
    // A notice on one of the member's channels, as another device's change sends.
    if (url.pathname === "/__stand-in-cloud/notice" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const asked = JSON.parse(body) as {
          channel: string;
          kind: "rows" | "bytes";
          origin?: string | null;
        };
        void cloud
          .publishNotice(asked.channel, asked.kind, asked.origin ?? null)
          .then(() => json(200, asked));
      });
      return;
    }
    // The broker's open connections and every connect attempt so far.
    if (url.pathname === "/__stand-in-cloud/notices") {
      return json(200, {
        connected: broker.connectedCount(),
        connects: broker.connectAttempts(),
      });
    }
    if (url.pathname.endsWith("/push/ticket") && ticketStatus !== null) {
      return json(ticketStatus, { error: "Forbidden" });
    }
    if (url.pathname === "/__stand-in-cloud/proxied") return json(200, { proxied });
    // The ids of the app's rows that reached the cloud.
    if (url.pathname === "/__stand-in-cloud/rows") {
      return json(200, {
        ids: cloud.appRows("dice", url.searchParams.get("table") ?? "scores").map((r) => r["id"]),
      });
    }
    // The todo app's tasks: a POST leaves one there, as another device's sync does.
    if (url.pathname === "/__stand-in-cloud/tasks" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const task = JSON.parse(body) as { id: string; title: string; due: string };
        const at = seedClock.now();
        cloud.db
          .prepare(
            `INSERT INTO "${appSyncableTableName("todo", "tasks")}"
               (id, title, due, updated_at, node_id) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(task.id, task.title, task.due, serializeHLC(at), at.nodeId);
        json(200, task);
      });
      return;
    }
    if (url.pathname === "/__stand-in-cloud/tasks") {
      return json(200, { tasks: cloud.appRows("todo", "tasks") });
    }
    // The page of a second browser tab, at the address where an app's page is.
    if (url.pathname === "/apps/todo/tab") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<!doctype html><script type="module" src="/__tests__/browser/tab.ts"></script>');
      return;
    }
    // The app's data proxy, which these tests reach only for a route the copy
    // leaves online.
    if (url.pathname === GROUPS_OF_LEAGUE && req.method === "POST" && !offline) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const group = { id: (JSON.parse(body) as { id: string }).id, owner: member, people: [] };
        const others = entries.groups.get(LEAGUE_MANIFEST.id) ?? [];
        entries.groups.set(LEAGUE_MANIFEST.id, [...others, group]);
        json(200, { group: { ...group, can: "owner" } });
      });
      return;
    }
    if (/^\/apps\/(dice|todo|league)\/api\/local-data\//.test(url.pathname)) {
      proxied++;
      return json(503, { error: "the data proxy" });
    }
    // No network: the connection drops, as a browser sees it offline.
    if (loseSignOut && url.pathname.endsWith("/sign-out")) return void req.socket.destroy();
    if (
      offline &&
      (url.pathname.endsWith("/sync/exchange") ||
        url.pathname.endsWith("/browser-key") ||
        url.pathname.endsWith("/sign-out") ||
        url.pathname.endsWith("/push/ticket"))
    ) {
      req.socket.destroy();
      return;
    }
    // A photo in the cloud's common data, as another device's upload leaves it.
    if (url.pathname === "/__stand-in-cloud/record" && req.method === "POST") {
      const hash = `h-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const record = createDataRecord(
        {
          type: "image/jpeg",
          originAppId: "photos",
          contentHash: hash,
          objectStorageKey: `common-data/image/aa/${hash}`,
          sizeBytes: 10,
          originalFilename: `${hash}.jpg`,
        },
        seedClock,
      );
      void cloud.adapter.put(record).then(() => json(200, { id: record.id }));
      return;
    }
    if (url.pathname === "/__stand-in-cloud/record" && req.method === "GET") {
      const id = url.searchParams.get("id") as StarkeepId;
      void (async () => {
        const record = await cloud.adapter.get(id);
        const labels = (await cloud.adapter.getLabelsByRecordIds([id])).get(id) ?? [];
        json(200, {
          deleted: !!record?.deletedAt,
          labels: labels.filter((l) => !l.deletedAt).map((l) => `${l.key}=${l.value}`),
        });
      })();
      return;
    }
    if (url.pathname === "/__stand-in-cloud/exchanges") {
      return json(200, { exchanges: cloud.exchangeLog, seen });
    }
    if (signInSilent && /\/api\/session(\/browser-key)?$/.test(url.pathname)) {
      const error = "The sign-in service did not answer. Try again.";
      return json(503, { error, code: "SESSION_UNKNOWN" });
    }
    if (signInSilent && /\/(sync\/exchange|push\/ticket)$/.test(url.pathname)) {
      return json(401, { error: "Not signed in" });
    }
    if (/^\/apps\/(dice|todo|league)\/api\/session$/.test(url.pathname)) {
      if (!signedIn) return json(200, { signedIn: false });
      const asked = url.searchParams.get("include") === "access" && access;
      // The league uses no common data.
      const granted = url.pathname.startsWith("/apps/league/")
        ? { grants: [], labelKeys: [] }
        : access;
      return json(200, { signedIn: true, userId: member, ...(asked ? granted : {}) });
    }
    if (
      /^\/apps\/(dice|todo|league)\/api\/session\/browser-key$/.test(url.pathname) &&
      req.method === "POST"
    ) {
      let sent = "";
      req.on("data", (c) => (sent += c));
      req.on("end", () => {
        if (!signedIn) return json(401, { error: "Not authenticated" });
        const { publicKey, userId } = JSON.parse(sent) as { publicKey: string; userId?: string };
        // The app's server refuses a key of another person than the session's,
        // and the cloud refuses a key that another member holds.
        if (
          (!olderAppServer && userId !== undefined && userId !== member) ||
          (holders.get(publicKey) ?? member) !== member
        ) {
          return json(409, { error: "The key belongs to another member" });
        }
        holders.set(publicKey, member);
        const keyId = `key-${++keys}`;
        keyMembers.set(keyId, member);
        json(200, { keyId });
      });
      return;
    }
    if (url.pathname.endsWith("/api/session/sign-out") && req.method === "POST") {
      let sent = "";
      req.on("data", (c) => (sent += c));
      req.on("end", () => {
        const { userId } = JSON.parse(sent) as { userId?: string };
        if (signedIn && userId !== undefined && userId !== member) {
          return json(409, { error: "Another account is signed in" });
        }
        signedIn = false;
        if (loseSignOutAnswer) return void req.socket.destroy();
        const answer = { signedIn: false, signOutUrl: "/auth/sign-out?app=dice" };
        setTimeout(() => json(200, answer), holdSignOut);
      });
      return;
    }
    if (url.pathname.endsWith("/sync/exchange") && failExchanges > 0) {
      failExchanges--;
      return json(503, { error: "Service Unavailable" });
    }
    if (url.pathname.endsWith("/sync/exchange") && refuseExchanges) {
      return json(403, { error: "The cloud refused the push" });
    }
    if (
      (url.pathname.endsWith("/sync/exchange") || url.pathname.endsWith("/push/ticket")) &&
      !signedIn
    ) {
      return json(401, { error: "Not authenticated" });
    }
    const keyId = /^key-(\d+)$/.exec(String(req.headers["x-starkeep-browser-key-id"] ?? ""));
    if (
      url.pathname.endsWith("/sync/exchange") &&
      keyId &&
      (Number(keyId[1]) <= forgottenKeys || keyMembers.get(keyId[0]) !== member)
    ) {
      return json(401, { error: "Unknown key for this session" });
    }
    const forward = (body: Buffer | null) => {
      const upstream = httpRequest(
        {
          host: target.hostname,
          port: target.port,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        },
      );
      if (body) upstream.end(body);
      else req.pipe(upstream);
    };
    // The cloud refuses a browser key's whole push on Drive's channel when one
    // row breaks the app's grants, with a 403 (`mobilePushRefusal`).
    if (
      refuseLabels &&
      url.pathname.endsWith("/sync/exchange") &&
      req.headers["x-starkeep-sync-channel"] === "starkeep-drive"
    ) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const pushed = JSON.parse(body.toString("utf8")) as { labels?: unknown[] };
        if ((pushed.labels ?? []).length > 0) {
          return json(403, { error: "A pushed label is on a key the app did not declare" });
        }
        forward(body);
      });
      return;
    }
    forward(null);
  }
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await broker.close();
    await cloud.close();
    await entries.close();
  };
}
