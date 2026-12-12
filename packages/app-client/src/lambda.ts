/**
 * The platform's Lambda entry shape: `@starkeep/app-client/lambda`.
 *
 * One invariant, stated as an API rather than as a comment. **A Node handler
 * must load its module graph during Lambda's INIT phase.** INIT runs at
 * elevated CPU, is not billed, and has its own budget, so the graph belongs at
 * module scope. A handler that defers the load into the first invocation pays
 * for it inside the billed, timeout-bounded request instead, and the telemetry
 * hides the trade: `Init Duration` still reads healthy because the entry module
 * itself loaded quickly.
 *
 * Memo is the worked example. Its wrapper deferred an `import()` into the
 * handler and reported `Init Duration: 120-171 ms` with 7766-8015 ms inside the
 * request, against a ten-second timeout it had already touched once. Photos
 * ships the same wrapper with the import at module scope and reports
 * `Init Duration: 981-1066 ms` with 570-609 ms in the handler, on a larger
 * bundle.
 *
 * `upstream` therefore takes a **promise, not a thunk**, and that is the whole
 * design. A thunk can be called at any time, so a thunk-shaped API permits
 * exactly the defect this fixes. A promise handed to a top-level `await` has
 * already started and must settle before the entry module finishes evaluating,
 * which is to say during INIT. The correct thing is the only thing that
 * type-checks.
 *
 * The entry has one job per invocation (STA-351): it answers a page load of an
 * app that the member's account may not use with the platform's sentence, and
 * runs no app code. The gateway decides that and cannot render a page; see
 * `accountRefusal` below.
 */
import { signOutAddress } from "./auth/cookies.js";

/** Any function a Lambda entry module may export as `handler`. */
// The generic ranges over the whole function type rather than over an
// `(event, context)` pair because the same guarantee is worth having for a
// handler with a different calling convention — the web adapter's upstream
// takes a `Request` and an app-relative path, and it composes with this rather
// than reimplementing it.
export type UpstreamHandler = (...args: never[]) => unknown;

export interface LambdaEntryOptions<H extends UpstreamHandler> {
  /**
   * The already-started import of the module that exports `handler`.
   *
   * Write it as `import("./app/index.mjs")`, never as
   * `() => import("./app/index.mjs")`.
   *
   * A module that names its entry something else maps with `.then` on the same
   * already-started import — `import("./app.js").then((m) => ({ handler:
   * m.handleRequest }))` — which keeps the guarantee and stays type-checked.
   */
  upstream: Promise<{ handler: H }>;
  /**
   * How to name the upstream when it exports no handler. The failure happens
   * during INIT, where the only thing Lambda reports is that the module threw,
   * so the message has to carry the identification itself.
   */
  label?: string;
}

/** The parts of an API Gateway v2 event that the refusal reads. */
interface GatewayEvent {
  rawPath?: string;
  requestContext?: { authorizer?: { lambda?: Record<string, unknown> | null } };
}

const escapeText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/**
 * The platform's answer for a page load of an app that the member's account
 * may not use, or null for every other event.
 *
 * The cloud data server's session authorizer sets `appRefusal` to the sentence
 * for the member; MUST match session-authorizer.ts there. Only the gateway
 * writes `requestContext`, so no caller can forge or strip it. The link signs
 * the member out, so another account can sign in.
 */
export function accountRefusal(
  event: unknown,
): { statusCode: number; headers: Record<string, string>; body: string } | null {
  const { rawPath, requestContext } = (event ?? {}) as GatewayEvent;
  const sentence = requestContext?.authorizer?.lambda?.["appRefusal"];
  if (typeof sentence !== "string") return null;
  const appId = /^\/apps\/([a-z0-9-]+)(?:\/|$)/.exec(rawPath ?? "")?.[1];
  const signOut = appId ? `<p><a href="${signOutAddress(appId)}">Sign out</a></p>` : "";
  return {
    statusCode: 403,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    body:
      `<!doctype html><html><head><meta charset="utf-8"><title>Starkeep</title>` +
      `<meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
      `<body><p>${escapeText(sentence)}</p>${signOut}</body></html>`,
  };
}

/**
 * Resolve an upstream module to its `handler` export, behind the platform's
 * answer for an account that may not use the app.
 *
 * Await this at module scope:
 *
 * ```js
 * export const handler = await createLambdaEntry({
 *   upstream: import("./app/index.mjs"),
 * });
 * ```
 */
export async function createLambdaEntry<H extends UpstreamHandler>(
  opts: LambdaEntryOptions<H>,
): Promise<H> {
  const label = opts.label ?? "the upstream module";
  const mod = await opts.upstream;
  const handler = (mod as { handler?: unknown } | undefined)?.handler;
  if (typeof handler !== "function") {
    throw new Error(
      `Starkeep Lambda entry: ${label} does not export a \`handler\` function ` +
        `(got ${handler === undefined ? "undefined" : typeof handler}). The entry resolves ` +
        `this during INIT, so the deployment fails at startup rather than on the first request.`,
    );
  }
  const upstream = handler as (...args: unknown[]) => unknown;
  return ((...args: unknown[]) => accountRefusal(args[0]) ?? upstream(...args)) as unknown as H;
}
