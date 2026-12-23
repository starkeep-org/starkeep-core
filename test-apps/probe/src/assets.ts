/**
 * Probe's one static asset: the shell's script, and the name it is served under.
 *
 * Lives in its own module because it is needed in three places — the local
 * server answers it from `handleRequest`, the cloud bundle stages it to disk
 * for the platform's web adapter to serve, and both must be byte-identical.
 * A fixture whose two surfaces disagree is testing itself rather than the
 * platform.
 */

import { createHash } from "node:crypto";

/**
 * A content-hashed asset path, so the platform's `/apps/*\/_immutable/*`
 * CloudFront behavior has something immutable to cache. `_immutable` is the
 * platform's reserved prefix for content-addressed output: everything under it
 * is cacheable forever, which is what earns it CloudFront's `CachingOptimized`
 * behavior while the rest of an app gets `must-revalidate`.
 */
export const ASSET_NAME = `probe.${createHash("sha256").update(assetScript()).digest("hex").slice(0, 8)}.js`;

/**
 * A stable-named asset, so the platform's `/apps/*\/_static/*` CloudFront
 * behavior has something to revalidate. `_static` is the reserved prefix for
 * build output a tool cannot hash, such as Flutter's `main.dart.js`: the name
 * stays put across builds, so every request revalidates it by `ETag` instead
 * of caching it forever.
 */
export const STATIC_NAME = "probe.css";

/** The shell's stylesheet, served as the stable-named asset. */
export function staticStylesheet(): string {
  return `body { font-family: system-ui, sans-serif; margin: 1rem; }
#grid img { margin: 2px; }
`;
}

/**
 * The shell's script, served as the immutable asset.
 *
 * Uploading is the one flow that differs by surface, and the difference is not
 * cosmetic. In the cloud the presigned URL points at S3 and the browser PUTs to
 * it directly — which is the only place anything exercises S3's CORS
 * configuration on a real presigned PUT. Locally the upload goes through the
 * app's own server instead, which keeps a caller on the server-side signed
 * write path (`POST /data/files` with the app's credentials). A page *can* PUT
 * to the local presigned URL: local-data-server answers CORS for it, and the
 * example app (`example-app`) uploads that way on both surfaces. Both
 * of Probe's paths end in the same `POST /data/records`.
 */
export function assetScript(): string {
  return `(() => {
const { base, cloud } = window.__PROBE__;
const api = base + "/api/local-data";
const statusEl = document.getElementById("status");
const grid = document.getElementById("grid");

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Builds every tile before touching the grid, then swaps them in at once. The
// grid used to be emptied first and refilled one awaited file-url at a time, so
// a reader that counted tiles mid-render saw none.
async function render() {
  const res = await fetch(api + "/data/records?limit=200&include=metadata");
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    // The cloud operator took Probe or common data away from the member's
    // account. The page stays open, so it says why and shows none of the
    // member's photos.
    if (body.code === "APP_NOT_ALLOWED" || body.code === "NO_COMMON_DATA") {
      grid.replaceChildren();
      statusEl.textContent = body.error;
      return false;
    }
    statusEl.textContent = "Data server GET /data/records → " + res.status;
    return false;
  }
  const { records } = await res.json();
  const imgs = [];
  for (const r of records) {
    if (!r.original_filename) continue;
    const img = document.createElement("img");
    img.alt = r.original_filename;
    img.width = 64;
    const u = await fetch(api + "/data/records/" + r.id + "/file-url");
    if (u.ok) img.src = (await u.json()).url;
    imgs.push(img);
  }
  grid.replaceChildren(...imgs);
  return true;
}

async function upload(file) {
  const buf = await file.arrayBuffer();
  const contentHash = await sha256Hex(buf);
  const type = file.type === "image/jpeg" ? "image/jpeg" : "image/png";

  if (cloud) {
    const p = await fetch(api + "/files/presign", {
      method: "POST", headers: { "Content-Type": "application/json" },
      // The broker builds the key: it carries the signed-in user's segment,
      // which this page does not know.
      body: JSON.stringify({ type, contentHash, contentType: type, intent: "instant" }),
    });
    if (!p.ok) { statusEl.textContent = "presign → " + p.status; return; }
    const presign = await p.json();
    const headers = { "Content-Type": type };
    // Mandatory when present: they are inside the signature, so dropping one
    // fails the PUT rather than storing something unverified.
    if (presign.checksumSha256) headers["x-amz-checksum-sha256"] = presign.checksumSha256;
    if (presign.storageClass) headers["x-amz-storage-class"] = presign.storageClass;
    if (presign.tagging && Object.keys(presign.tagging).length) {
      headers["x-amz-tagging"] = Object.entries(presign.tagging)
        .map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&");
    }
    const put = await fetch(presign.url, { method: "PUT", headers, body: buf });
    if (!put.ok) { statusEl.textContent = "S3 PUT → " + put.status; return; }
  } else {
    const up = await fetch(base + "/api/upload?type=" + encodeURIComponent(type), {
      method: "PUT", headers: { "Content-Type": type }, body: buf,
    });
    if (!up.ok) { statusEl.textContent = "upload → " + up.status; return; }
  }

  const reg = await fetch(api + "/data/records", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type, contentType: type, contentHash, sizeBytes: buf.byteLength, fileName: file.name,
    }),
  });
  if (!reg.ok) { statusEl.textContent = "register → " + reg.status; return; }
  const body = await reg.json();
  // The outcome is reported only once the grid shows it, so the status line
  // doubles as the signal that the list has settled.
  if (!(await render())) return;
  statusEl.textContent = body.deduped
    ? file.name + " is already in your library"
    : "Uploaded " + file.name;
}

// Background jobs: the platform's job list, its consent page, and "run now".
// On the local surface the platform answers cloudRequired, and the page says so.
const jobsEl = document.getElementById("jobs");
const consentEl = document.getElementById("job-consent");
const runEl = document.getElementById("job-run");
async function renderJobs() {
  const res = await fetch(base + "/api/jobs");
  if (!res.ok) { jobsEl.textContent = "jobs → " + res.status; return; }
  const list = await res.json();
  if (list.cloudRequired) { jobsEl.textContent = "Background jobs need a cloud."; return; }
  const tick = list.jobs.find((j) => j.name === "probe-tick");
  if (!tick) { jobsEl.textContent = "probe-tick is not offered."; return; }
  const consent = new URL(tick.consentUrl);
  consent.searchParams.set("tz", Intl.DateTimeFormat().resolvedOptions().timeZone);
  consent.searchParams.set("return", base + "/");
  consentEl.href = consent.toString();
  consentEl.hidden = false;
  runEl.hidden = !tick.enabled;
  const last = tick.lastRun ? tick.lastRun.status + (tick.lastRun.message ? ": " + tick.lastRun.message : "") : "never run";
  jobsEl.textContent = "probe-tick: " + (tick.enabled ? "on" : "off") + ", " + last +
    (tick.attention ? " (" + tick.attention + ")" : "");
}
runEl.addEventListener("click", async () => {
  const res = await fetch(base + "/api/jobs/probe-tick/run", { method: "POST" });
  const body = await res.json();
  jobsEl.textContent = body.ok ? "probe-tick run " + body.runId + " started" : "run now → " + (body.code || res.status);
});
renderJobs();

// The vault: the page lists names and stores a secret, and never reads one back.
const vaultEl = document.getElementById("vault");
async function renderVault() {
  const res = await fetch(base + "/api/vault");
  const body = await res.json();
  if (body.cloudRequired) { vaultEl.textContent = "The vault needs a cloud."; return; }
  if (!body.ok) { vaultEl.textContent = "vault → " + res.status; return; }
  vaultEl.textContent = body.value.length ? "Stored: " + body.value.map((s) => s.name).join(", ") : "No secrets stored.";
}
document.getElementById("secret-save").addEventListener("click", async () => {
  const input = document.getElementById("secret");
  const res = await fetch(base + "/api/vault/probe-secret", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value: input.value }),
  });
  input.value = "";
  if (!res.ok) { vaultEl.textContent = "save → " + res.status; return; }
  renderVault();
});
renderVault();

document.getElementById("file").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (file) upload(file);
});
render();
})();`;
}

/** Where Probe's OAuth client metadata document is served, relative to the app. */
export const OAUTH_CLIENT_PATH = "/_static/oauth-client.json";

/**
 * Probe's OAuth client metadata document: test scaffolding that lets a suite
 * run the OAuth flow with a loopback redirect, as Claude Code does. It grants
 * nothing by itself: the user still signs in and approves on the consent
 * page. A document names its own URL, so the build writes it only when the
 * installer passes the deployment's public base URL, and it names that host.
 */
export function oauthClientDocument(publicBaseUrl: string, appBasePath: string): string {
  const base = publicBaseUrl.replace(/\/+$/, "");
  return JSON.stringify({
    client_id: `${base}${appBasePath.replace(/\/+$/, "")}${OAUTH_CLIENT_PATH}`,
    client_name: "Probe test client",
    redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
}
