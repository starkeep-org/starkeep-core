/**
 * The cloud the browser tests' pages talk to: the testkit's fake cloud for
 * the exchanges, behind a small server that stands in for the app's session
 * routes (STA-95). The browser dev server proxies `/apps` here.
 */
import { createServer, request as httpRequest, type Server } from "node:http";
import { createDataRecord, createHLCClock, type StarkeepId } from "@starkeep/protocol-primitives";
import { startFakeCloud, type FakeCloud } from "../../../testkit/src/index.js";
import { DICE_INSTALLED_ACCESS, DICE_MANIFEST } from "./fixture.js";

let cloud: FakeCloud;
const seedClock = createHLCClock({ nodeId: "stand-in-cloud-seed" });
let server: Server;

export default async function setup() {
  cloud = await startFakeCloud();
  cloud.installApp(DICE_MANIFEST);
  const target = new URL(cloud.url);
  let keys = 0;
  let signedIn = true;
  let offline = false;
  /** The app's installed access, as the probe answers it; null for none. */
  let access: unknown = DICE_INSTALLED_ACCESS;
  let proxied = 0;
  // Chosen by vitest.browser.config.ts, whose dev server proxies to it.
  const port = Number(process.env.STARKEEP_BROWSER_CLOUD_PORT);
  server = createServer((req, res) => {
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
    if (url.pathname === "/__stand-in-cloud/offline" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        offline = (JSON.parse(body) as { offline: boolean }).offline;
        json(200, { offline });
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
    if (url.pathname === "/__stand-in-cloud/proxied") return json(200, { proxied });
    // The app's data proxy, which these tests reach only for a route the copy
    // leaves online.
    if (url.pathname.startsWith("/apps/dice/api/local-data/")) {
      proxied++;
      return json(503, { error: "the data proxy" });
    }
    // No network: the connection drops, as a browser sees it offline.
    if (offline && url.pathname.endsWith("/sync/exchange")) {
      req.socket.destroy();
      return;
    }
    // A shared photo in the cloud, as another device's upload leaves it.
    if (url.pathname === "/__stand-in-cloud/record" && req.method === "POST") {
      const hash = `h-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const record = createDataRecord(
        {
          type: "image/jpeg",
          originAppId: "photos",
          contentHash: hash,
          objectStorageKey: `shared/image/aa/${hash}`,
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
      return json(200, { exchanges: cloud.exchangeLog });
    }
    if (url.pathname === "/apps/dice/api/session") {
      if (!signedIn) return json(200, { signedIn: false });
      const asked = url.searchParams.get("include") === "access" && access;
      return json(200, { signedIn: true, userId: "user-1", ...(asked ? access : {}) });
    }
    if (url.pathname === "/apps/dice/api/session/browser-key" && req.method === "POST") {
      return signedIn
        ? json(200, { keyId: `key-${++keys}` })
        : json(401, { error: "Not authenticated" });
    }
    if (url.pathname.endsWith("/sync/exchange") && !signedIn) {
      return json(401, { error: "Not authenticated" });
    }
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
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cloud.close();
  };
}
