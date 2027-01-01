/**
 * `starkeep login` and `starkeep logout`: the admin session that admin-web
 * shares, and this computer's sync sign-in.
 *
 * Both sign-ins happen on the managed login page in the browser, through the
 * authorization code flow with PKCE. The CLI listens once on its fixed
 * loopback callback (`CLI_CALLBACK_PORT`), which the bootstrap template lists.
 * The terminal never reads a password.
 */
import { spawnSync } from "node:child_process";
import { readConfig } from "@starkeep/operator/config";
import {
  adminPool,
  adminSignInDomain,
  adminSessionStatus,
  hasAdminSessionFile,
  type AdminSessionStatus,
  saveAdminSignIn,
  signOutAdmin,
} from "@starkeep/operator/admin-session";
import {
  authorizationRefusal,
  cliRedirectUri,
  refusedSignInMessage,
  startAuthorization,
  waitForCallback,
} from "@starkeep/operator/oauth";
import { localDataServerUrlFromEnv } from "@starkeep/operator/urls";
import {
  fetchDeviceAuthConfig,
  redeemAuthorizationCode,
  type LibrarySync,
} from "@starkeep/protocol-primitives";
import { flag, type Command, type ParsedArgs } from "../command";
import { CliError, EXIT_NEEDS_INPUT, usageError } from "../errors";
import type { Io } from "../io";

function which(args: ParsedArgs, verb: string): "admin" | "sync" {
  const admin = flag(args, "admin");
  const sync = flag(args, "sync");
  if (admin === sync) throw usageError(`Name what to ${verb}: --admin or --sync.`);
  return admin ? "admin" : "sync";
}

function openInBrowser(url: string): boolean {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  return spawnSync(opener, [url], { stdio: "ignore" }).status === 0;
}

/** Run the browser half of a sign-in and return the code and its verifier. */
async function browserSignIn(
  io: Io,
  target: { domain: string; clientId: string; askPassword?: boolean },
): Promise<{ code: string; codeVerifier: string; redirectUri: string }> {
  const start = startAuthorization({ ...target, redirectUri: cliRedirectUri() });
  const refusal = await authorizationRefusal(start.url);
  if (refusal) throw new CliError(refusedSignInMessage(refusal));
  // Test seam: a shorter wait than the listener's five minutes.
  const timeoutMs = Number(process.env.STARKEEP_SIGN_IN_TIMEOUT_MS) || undefined;
  const wait = waitForCallback({ state: start.state, ...(timeoutMs ? { timeoutMs } : {}) });
  try {
    await wait.ready;
  } catch (err) {
    throw new CliError((err as Error).message);
  }
  io.event({
    type: "prompt-needed",
    reason: "sign-in",
    detail: `Sign in on this page; it returns here when you finish:\n  ${start.url}`,
  });
  if (!openInBrowser(start.url)) {
    io.warn("Could not open a browser. Open the address above yourself.");
  }
  try {
    const { code } = await wait.done;
    return { code, codeVerifier: start.codeVerifier, redirectUri: start.redirectUri };
  } catch (err) {
    throw new CliError((err as Error).message);
  }
}

/** Sign in as the admin in the browser. Emits progress, not the result. */
export async function loginAdmin(io: Io): Promise<AdminSessionStatus> {
  const pool = adminPool();
  if (!pool || !pool.cognitoDomain) {
    throw new CliError(
      "The admin sign-in needs the CognitoDomain output, which admin-web's Stack outputs step saves. " +
        "A bootstrap stack from before the managed sign-in page has no such output: update it first with " +
        "`starkeep update --platform --bootstrap`.",
    );
  }
  const before = adminSessionStatus();
  const { code, codeVerifier, redirectUri } = await browserSignIn(io, {
    domain: await adminSignInDomain(pool, pool.cognitoDomain, cliRedirectUri()),
    clientId: pool.clientId,
    askPassword: true,
  });
  let status;
  try {
    const tokens = await redeemAuthorizationCode({
      domain: pool.cognitoDomain,
      clientId: pool.clientId,
      code,
      codeVerifier,
      redirectUri,
      ...(process.env.STARKEEP_COGNITO_TOKEN_ENDPOINT
        ? { tokenEndpoint: process.env.STARKEEP_COGNITO_TOKEN_ENDPOINT }
        : {}),
    });
    status = await saveAdminSignIn(tokens);
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err));
  }
  io.event({
    type: "progress",
    message: `Signed in as the admin${status.email ? ` (${status.email})` : ""}. admin-web uses the same sign-in.`,
  });
  if (before.signedIn && before.email && before.email !== status.email) {
    io.event({
      type: "progress",
      message: `This replaces ${before.email}'s admin session on this computer.`,
    });
  }
  return status;
}

/** Sign this computer in to sync. Emits progress, not the result. */
export async function loginSync(io: Io): Promise<{ email: string | null }> {
  const config = readConfig() ?? {};
  const cloudUrl = typeof config.apiGatewayUrl === "string" ? config.apiGatewayUrl : null;
  if (!cloudUrl)
    throw new CliError(
      "This computer has joined no cloud. Join one with `starkeep setup --join <address>` or in admin-web.",
    );
  // The data server keeps the sync session, so check it before the browser opens.
  const waiting = await syncState();
  if (waiting.state === "confirm-account") return confirmAccount(io, waiting);
  let auth;
  try {
    auth = await fetchDeviceAuthConfig(cloudUrl);
  } catch (err) {
    throw new CliError(`Could not ask the cloud how to sign in: ${(err as Error).message}`);
  }
  const domain =
    auth.cognitoDomain ?? (typeof config.cognitoDomain === "string" ? config.cognitoDomain : null);
  if (!domain)
    throw new CliError("This cloud names no sign-in page yet. Redeploy the cloud data server.");
  const signIn = await browserSignIn(io, { domain, clientId: auth.deviceClientId });
  // The local data server redeems the code and keeps the sync session.
  let res: Response;
  try {
    res = await fetch(`${localDataServerUrlFromEnv()}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(signIn),
    });
  } catch {
    throw new CliError(
      "The local data server is not answering. Run `starkeep start data-server` first.",
    );
  }
  const body = (await res.json().catch(() => ({}))) as { error?: string; email?: string };
  if (!res.ok) throw new CliError(`The sign-in did not finish: ${body.error ?? res.status}`);
  return syncs(io, body.email ?? null);
}

/** The outcome of a sign-in, after the question that a first one asks. */
async function syncs(io: Io, email: string | null): Promise<{ email: string | null }> {
  const after = await syncState();
  if (after.state === "bound-elsewhere") {
    throw new CliError(
      `Signed in as ${after.email ?? "this account"}, but this computer's library belongs to another account, so it does not sync.${after.message ? ` ${after.message}` : ""}`,
    );
  }
  if (after.state === "confirm-account") return confirmAccount(io, after);
  const without = after.library?.syncs === false ? ", without a library" : "";
  io.event({ type: "progress", message: `This computer syncs as ${email ?? "you"}${without}.` });
  return { email };
}

/**
 * Ask before this computer's files go to the account of its first sign-in
 * (ACCESS-884). A refusal signs the computer out, and its library stays free.
 */
async function confirmAccount(io: Io, account: SyncState): Promise<{ email: string | null }> {
  if (!io.interactive()) {
    throw new CliError(
      `This computer uploads nothing to the account ${account.email} before you agree. ` +
        "Answer in admin-web, or run `starkeep login --sync` in a terminal.",
      EXIT_NEEDS_INPUT,
      "NEEDS_INPUT",
    );
  }
  const agreed = await io.confirm(
    account.library?.syncs === false
      ? `This computer will belong to ${account.email}. Its files stay here for now. If this account gets common data later, they upload to its library. Continue?`
      : `Upload this computer's files to the account ${account.email}?`,
    { yes: false },
  );
  const res = await fetch(
    `${localDataServerUrlFromEnv()}${agreed ? "/auth/confirm" : "/auth/sign-out"}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(agreed ? { userId: account.userId } : {}),
    },
  ).catch(() => null);
  if (!res?.ok) {
    const body = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
    throw new CliError(
      `The answer did not reach the local data server: ${body?.error ?? "it does not answer"}`,
    );
  }
  if (!agreed) throw new CliError("Signed out. This computer uploaded nothing.");
  return syncs(io, account.email);
}

interface SyncState {
  state: string;
  email: string | null;
  userId?: string | null;
  message?: string;
  library?: LibrarySync;
}

/** The data server's sync state, or a refusal naming the fix when it does not answer. */
async function syncState(): Promise<SyncState> {
  try {
    const res = await fetch(`${localDataServerUrlFromEnv()}/auth/status`);
    if (res.ok) return (await res.json()) as SyncState;
  } catch {
    /* reported below */
  }
  throw new CliError(
    "The local data server is not answering. Run `starkeep start data-server` first.",
  );
}

export const loginCommand: Command = {
  name: "login",
  summary: "Sign in as the admin, or sign this computer in to sync",
  usage: "--admin | --sync",
  lane: "none",
  flags: {
    admin: {
      type: "boolean",
      description: "Sign in as the Starkeep admin, for admin-web and the CLI.",
    },
    sync: { type: "boolean", description: "Sign this computer in to sync, as a data user." },
  },
  details:
    "Opens the managed login page in the browser. The page asks for a new password at an account's\n" +
    "first sign-in. The admin session ends after 12 hours without use.",
  async run(io, args) {
    const data = which(args, "sign in to") === "admin" ? await loginAdmin(io) : await loginSync(io);
    io.event({ type: "result", ok: true, data });
  },
};

export const logoutCommand: Command = {
  name: "logout",
  summary: "End the admin session, or this computer's sync sign-in",
  usage: "--admin | --sync",
  lane: "none",
  flags: {
    admin: {
      type: "boolean",
      description: "End the admin session, for admin-web and the CLI alike.",
    },
    sync: { type: "boolean", description: "Sign this computer out of sync." },
  },
  async run(io, args) {
    if (which(args, "sign out of") === "admin") {
      // `revoked` is false both when no session existed and when the pool
      // could not be reached, so the file decides which one this is.
      const hadSession = hasAdminSessionFile();
      const { revoked } = await signOutAdmin();
      io.event({
        type: "progress",
        message: revoked
          ? "Signed out as the admin."
          : hadSession
            ? "Signed out as the admin on this computer. The pool did not confirm that it revoked the sign-in."
            : "No admin session was open here.",
      });
      io.event({ type: "result", ok: true, data: { revoked } });
      return;
    }
    const current = await syncState();
    if (current.state === "signed-out") {
      io.event({ type: "progress", message: "This computer was not signed in to sync." });
      io.event({ type: "result", ok: true });
      return;
    }
    let res: Response;
    try {
      res = await fetch(`${localDataServerUrlFromEnv()}/auth/sign-out`, { method: "POST" });
    } catch {
      throw new CliError(
        "The local data server is not answering. Run `starkeep start data-server` first.",
      );
    }
    if (!res.ok) throw new CliError(`Sign-out failed (${res.status}).`);
    io.event({ type: "progress", message: "This computer no longer syncs." });
    io.event({ type: "result", ok: true });
  },
};

/** The admin half of `status`. */
export function adminStatusLine(): string {
  const status = adminSessionStatus();
  return status.signedIn
    ? `signed in${status.email ? ` as ${status.email}` : ""} until ${status.expiresAt}`
    : "signed out";
}
