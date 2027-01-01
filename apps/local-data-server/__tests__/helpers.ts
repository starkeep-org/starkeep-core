/**
 * Shared helpers for the Tier-1 local-data-server suite. Each test file boots
 * its own real server process (via @starkeep/testkit) and talks to it over
 * HTTP exactly like an installed app: HMAC-signed requests through
 * @starkeep/app-client, with /admin/* used loopback-style like admin-web.
 */
import { createHash } from "node:crypto";
import { signedFetch, type AppCredentials } from "@starkeep/app-client";
import type { LocalDataServer } from "@starkeep/testkit";

/** Manifest for a full-featured test app: readwrite images + app-data. */
export function testAppManifest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "testapp",
    name: "Test App",
    version: "1.0.0",
    tier: "community",
    infraRequirements: {
      fileAccess: [
        {
          types: ["image/jpeg", "image/png"],
          access: "readwrite",
          metadataWrite: true,
          rationale: "test",
        },
      ],
      appSpecificSyncable: {
        files: true,
        tables: [
          {
            name: "notes",
            columns: [
              { name: "note_id", type: "text", primaryKey: true, notNull: true },
              { name: "body", type: "text" },
            ],
          },
        ],
      },
    },
    ...over,
  };
}

/** Manifest for a read-only app (pdf only, no app data). */
export function readOnlyAppManifest(): Record<string, unknown> {
  return {
    id: "readonly-app",
    name: "Read Only",
    version: "1.0.0",
    tier: "community",
    infraRequirements: {
      fileAccess: [
        { types: ["document/pdf"], access: "read", metadataWrite: false, rationale: "test" },
      ],
    },
  };
}

export interface InstalledApp extends AppCredentials {
  /** signedFetch bound to these creds. */
  fetch(path: string, init?: Parameters<typeof signedFetch>[2]): Promise<Response>;
}

export async function installApp(
  server: LocalDataServer,
  manifest: Record<string, unknown>,
  sourceDir?: string,
): Promise<InstalledApp> {
  const res = await fetch(`${server.url}/admin/apps/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ manifest, ...(sourceDir !== undefined ? { sourceDir } : {}) }),
  });
  if (!res.ok) {
    throw new Error(`install failed: ${res.status} ${await res.text()}`);
  }
  const { appId, hmacSecret } = (await res.json()) as { appId: string; hmacSecret: string };
  const creds: AppCredentials = { appId, hmacSecret, dataServerUrl: server.url };
  return {
    ...creds,
    fetch: (path, init) => signedFetch(creds, path, init),
  };
}

/**
 * Recover a built-in app's credentials. installLocal returns the existing
 * secret for an active app, so re-posting a minimal manifest with the
 * built-in's id is the supported way to obtain its identity.
 */
export async function builtinAppCreds(
  server: LocalDataServer,
  appId: "starkeep-drive" | "local-watcher",
): Promise<InstalledApp> {
  const manifest =
    appId === "starkeep-drive"
      ? {
          id: appId,
          name: "Drive",
          version: "1.0.0",
          tier: "official",
          infraRequirements: { fileAccessAll: true },
        }
      : { id: appId, name: "Watcher", version: "1.0.0", tier: "official" };
  return installApp(server, manifest);
}

/**
 * Upload bytes via POST /data/files and register a key-ref record. Returns
 * the parsed record response.
 */
export async function createRecordWithBytes(
  app: InstalledApp,
  options: {
    type?: string;
    bytes?: Buffer | string;
    fileName?: string;
    contentType?: string;
    parentId?: string;
    labels?: Array<{ key: string; value?: string }>;
    metadata?: Record<string, unknown>;
  } = {},
): Promise<{ record: { id: string; [k: string]: unknown }; deduped?: boolean }> {
  const type = options.type ?? "image/jpeg";
  const contentType = options.contentType ?? "image/jpeg";
  const bytes = Buffer.isBuffer(options.bytes)
    ? options.bytes
    : Buffer.from(options.bytes ?? `bytes-${Math.random()}`);

  const upload = await app.fetch(`/data/files?type=${type}`, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: bytes,
  });
  if (!upload.ok) throw new Error(`upload failed: ${upload.status} ${await upload.text()}`);
  const { contentHash, sizeBytes } = (await upload.json()) as {
    contentHash: string;
    sizeBytes: number;
  };

  const register = await app.fetch("/data/records", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type,
      contentType,
      contentHash,
      sizeBytes,
      fileName: options.fileName,
      parentId: options.parentId,
      labels: options.labels,
      metadata: options.metadata,
    }),
  });
  if (!register.ok) throw new Error(`register failed: ${register.status} ${await register.text()}`);
  return (await register.json()) as { record: { id: string }; deduped?: boolean };
}

/**
 * Write an app-private file through the only supported path: presign → direct
 * upload to the returned URL → register the index row. Returns the stored key.
 */
export async function putAppFile(
  app: InstalledApp,
  subKey: string,
  bytes: Buffer | string,
  mimeType = "application/octet-stream",
): Promise<{ key: string }> {
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);

  const presign = await app.fetch("/app-data/files/presign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subKey, contentType: mimeType }),
  });
  if (!presign.ok) throw new Error(`presign failed: ${presign.status} ${await presign.text()}`);
  const { url } = (await presign.json()) as { url: string; key: string };

  const uploaded = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": mimeType },
    body: body as unknown as BodyInit,
  });
  if (!uploaded.ok) throw new Error(`upload failed: ${uploaded.status}`);

  const register = await app.fetch(`/app-data/files/${subKey}/record`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contentHash: createHash("sha256")
        .update(body as unknown as Uint8Array)
        .digest("hex"),
      mimeType,
      sizeBytes: body.length,
    }),
  });
  if (!register.ok) throw new Error(`register failed: ${register.status} ${await register.text()}`);
  return (await register.json()) as { key: string };
}

export async function listRecords(
  app: InstalledApp,
  query = "",
): Promise<Array<{ id: string; type: string; [k: string]: unknown }>> {
  const res = await app.fetch(`/data/records${query}`);
  if (!res.ok) throw new Error(`list failed: ${res.status}`);
  const body = (await res.json()) as { records: Array<{ id: string; type: string }> };
  return body.records;
}

/**
 * Minimal SSE client over fetch: collects `data:` payloads; comment lines
 * (": connected", ": ping") are tracked separately so the payload contract
 * can be asserted exactly.
 */
export function openSse(url: string): {
  dataEvents: string[];
  comments: string[];
  close: () => Promise<void>;
} {
  const dataEvents: string[] = [];
  const comments: string[] = [];
  const controller = new AbortController();
  let buffer = "";

  const done = fetch(url, {
    headers: { Accept: "text/event-stream" },
    signal: controller.signal,
  }).then(async (res) => {
    if (res.status !== 200 || !res.body) throw new Error(`SSE connect failed: ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) return;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of frame.split("\n")) {
          if (line.startsWith(":")) comments.push(line.slice(1).trim());
          else if (line.startsWith("data:")) dataEvents.push(line.slice(5).trim());
        }
      }
    }
  });

  return {
    dataEvents,
    comments,
    close: () => {
      controller.abort();
      return done.catch(() => {});
    },
  };
}

/** Poll until `fn` stops throwing, or fail after `timeoutMs`. */
export async function eventually<T>(
  fn: () => Promise<T> | T,
  { timeoutMs = 15_000, intervalMs = 150 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (Date.now() > deadline) throw lastError;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
}

/** Manifest for an app that produces stand-ins for images and video. */
export function standInAppManifest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "standins",
    name: "Stand-in Producer",
    version: "1.0.0",
    tier: "community",
    infraRequirements: {
      fileAccess: [
        {
          types: [
            "image/jpeg",
            "image/png",
            "image/avif",
            "video/mp4",
            "video/webm",
            "audio/flac",
            "audio/opus",
          ],
          access: "readwrite",
          metadataWrite: true,
          rationale: "test",
        },
      ],
    },
    ...over,
  };
}

/**
 * Upload bytes and register a record with an arbitrary body, returning the
 * raw status and body so a test can assert a refusal.
 */
export async function registerWithBytes(
  app: InstalledApp,
  options: {
    type: string;
    bytes?: Buffer | string;
    contentType?: string;
    /** Pad the upload to this many bytes, for size-floor cases. */
    sizeBytes?: number;
  } & Record<string, unknown>,
): Promise<{
  status: number;
  body: Record<string, unknown> & { record?: { id: string; [k: string]: unknown } };
}> {
  const { type, bytes, contentType, sizeBytes: padTo, ...rest } = options;
  let payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? `bytes-${Math.random()}`);
  if (padTo !== undefined && payload.length < padTo) {
    payload = Buffer.concat([payload, Buffer.alloc(padTo - payload.length)]);
  }
  const mime = contentType ?? "application/octet-stream";
  const upload = await app.fetch(`/data/files?type=${type}`, {
    method: "POST",
    headers: { "Content-Type": mime },
    body: payload,
  });
  if (!upload.ok) throw new Error(`upload failed: ${upload.status} ${await upload.text()}`);
  const { contentHash, sizeBytes } = (await upload.json()) as {
    contentHash: string;
    sizeBytes: number;
  };
  const res = await app.fetch("/data/records", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type, contentType: mime, contentHash, sizeBytes, ...rest }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The errors that no promise and no `try` caught while `work` ran. Each would end the server. */
export async function uncaughtDuring(work: () => Promise<void>): Promise<unknown[]> {
  const uncaught: unknown[] = [];
  const record = (error: unknown) => void uncaught.push(error);
  // Vitest's own listeners would fail the run and not the test.
  const others = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", record);
  try {
    await work();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("uncaughtException", record);
    for (const listener of others) process.on("uncaughtException", listener);
  }
  return uncaught;
}
