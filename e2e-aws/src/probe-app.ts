/**
 * Core's own app profile: the Probe fixture in `test-apps/probe`.
 *
 * This is what the tier-3 journey runs against when no app is configured, and
 * it is what makes the suite runnable on a machine holding nothing but this
 * checkout. Probe declares every surface the journey needs — a label vocabulary,
 * an app-private table, a JWT-gated route, a browser UI — so core's default run
 * is a full journey rather than a subset of one.
 */

import { randomBytes } from "node:crypto";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { JourneyApp, JourneyContext } from "./journey-app.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const probeApp: JourneyApp = {
  appId: "probe",
  appDir: resolve(REPO_ROOT, "test-apps", "probe"),
  // Neither key may be Probe's size-class key (`variant`): a size-class label
  // claims the record is a derived rung of some original, which would make the
  // later variant-resolution reads treat this record as its own variant.
  labelKeys: { flag: "flag", valued: "tag" },
  publicSharing: true,
  publicSite: true,
  job: "probe-tick",
  vault: true,
  appTable: {
    name: "probe_notes",
    row: (recordId) => ({ record_id: recordId, note: "tier-3 note" }),
    expectInBody: "tier-3 note",
  },
  appChildTable: {
    name: "probe_note_tags",
    keyColumn: "id",
    parentColumn: "note_id",
    valueColumn: "tag",
  },
  jwtRoute: {
    path: "/api/echo",
    method: "POST",
    // Echoed straight back. The assertion is about who was let through the
    // authorizer and whether the Bearer header survived CloudFront, so the
    // handler must add nothing that could fail for its own reasons.
    body: (recordId) => ({ targetId: recordId }),
  },
  browser: { signedInControl: "Upload" },
  outsideClient: { mcpPath: "/mcp" },
  accountApps: true,
  extraSteps: probeSteps,
};

/**
 * Probe's own steps, for platform limits that only the real cloud shows.
 *
 * The hosting platform caps one request's body below the cloud upload route's
 * own 20 MB check, and no fake reproduces that cap, so the one-request upload
 * limit is tested here rather than at a lower tier.
 */
function probeSteps(ctx: JourneyContext): void {
  // Fails as expected: STA-193. A body above the hosting platform's request
  // limit fails with the platform's own error before the route's 20 MB check.
  // The cloud's gateway is an HTTP API, which cannot reword its own refusals, so
  // no change to the route alone turns this test green. A fix has to answer
  // before the bytes leave, such as in app-client's `signedFetch`, which this
  // test sends through.
  it.fails(
    "refuses a 10 MB one-request upload as too large, with an error that names the cloud's limit (BYTES-038)",
    async () => {
      const res = await ctx
        .cloudApp()
        .fetch(`/data/files?type=${encodeURIComponent("image/jpeg")}`, {
          method: "POST",
          headers: { "Content-Type": "image/jpeg" },
          body: randomBytes(10 * 1024 * 1024),
        });
      const text = await res.text();
      const answer = `the cloud answered ${res.status}: ${text.slice(0, 300)}`;
      expect(res.status, answer).toBe(413);
      let error = "";
      try {
        error = String((JSON.parse(text) as { error?: unknown }).error ?? "");
      } catch {
        // Not JSON, such as a gateway's own error page; the check below names it.
      }
      // The limit the message names must be the one that refused this request,
      // so it sits below the 10 MB the app sent.
      const named = /(\d+(?:\.\d+)?)\s*MB\b/i.exec(error);
      expect(named, `the error names no limit in MB; ${answer}`).not.toBeNull();
      expect(
        Number(named![1]),
        `the error names a limit the request was under; ${answer}`,
      ).toBeLessThanOrEqual(10);
    },
  );
}
