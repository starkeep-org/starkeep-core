/**
 * `starkeep login --admin` and `logout --admin` against the fake pool. The test
 * plays the browser: it reads the sign-in address the CLI prints, has the pool
 * issue a code as the managed login page would, and follows the redirect to
 * the CLI's loopback listener.
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakePool,
  FAKE_DEVICE_CLIENT_ID,
  FAKE_POOL_ID,
  getFreePort,
  type FakePool,
} from "@starkeep/testkit";

/** The addresses the CLI opened. No test opens a real browser. */
const opened = vi.hoisted((): string[] => []);
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: ((command: string, args: string[], ...rest: never[]) => {
      if (command !== "open" && command !== "xdg-open")
        return actual.spawnSync(command, args, ...rest);
      opened.push(args[0]!);
      return { status: 0 };
    }) as typeof actual.spawnSync,
  };
});

const dir = mkdtempSync(join(tmpdir(), "cli-login-"));
process.env.STARKEEP_DIR = dir;

const ADMIN = "admin@example.com";
const OTHER_ADMIN = "second@example.com";
const MEMBER = "member@example.com";
const EVE = "eve@example.com";
let pool: FakePool;
const AWS_PAGE = "fake-pool.auth.us-east-1.amazoncognito.com";
/** What the cloud names as its sign-in page, or null when the cloud does not answer. */
let namedPage: string | null = AWS_PAGE;
/** Whether `auth.<domain>` shows a page. */
let ownPageAnswers = true;
/** What the fake managed login page answers at /oauth2/authorize. */
let authorizeAnswer: "login" | "redirect_mismatch" = "login";
/** The stand-in local data server's sync state, or null when it does not answer. */
let sync: {
  state: string;
  email: string | null;
  userId?: string;
  library?: { syncs: boolean };
  message?: string;
} | null = null;
const syncCalls: string[] = [];
/** Whether the data server's library belongs to nobody, so a sign-in waits for an answer. */
let firstSignIn = false;
/** What the data server says about the library of the account that signs in. */
let library: { syncs: boolean } | undefined;
const confirmed: unknown[] = [];
let server: Server;
let cloudBase = "";
let main: typeof import("../src/main").main;
let session: typeof import("@starkeep/operator/admin-session");

beforeAll(async () => {
  pool = createFakePool();
  pool.addUser(ADMIN, "Temp-password-1", { groups: ["starkeep-admins"], temporary: true });
  pool.addUser(OTHER_ADMIN, "Temp-password-1", { groups: ["starkeep-admins"], temporary: true });
  pool.addUser(MEMBER, "Temp-password-1", { groups: ["starkeep-users"], temporary: true });
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://fake");
      if (url.pathname === "/oauth2/authorize") {
        if (req.headers["x-page"] && !ownPageAnswers) {
          res.writeHead(502).end();
          return;
        }
        const to =
          authorizeAnswer === "login" ? `/login${url.search}` : `/error?error=${authorizeAnswer}`;
        res.writeHead(302, { Location: to });
        res.end();
        return;
      }
      if (url.pathname === "/auth/config" && !namedPage) {
        res.writeHead(503).end();
        return;
      }
      if (url.pathname === "/auth/config") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            region: "us-east-1",
            userPoolId: FAKE_POOL_ID,
            deviceClientId: FAKE_DEVICE_CLIENT_ID,
            cognitoDomain: namedPage,
          }),
        );
        return;
      }
      if (url.pathname.startsWith("/data-server/")) {
        const route = url.pathname.slice("/data-server".length);
        syncCalls.push(route);
        if (!sync) {
          res.writeHead(503);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        if (sync.state === "confirm-account") {
          if (route === "/auth/confirm") sync = { ...sync, state: "signed-in" };
          if (route === "/auth/sign-out") sync = { state: "signed-out", email: null };
        }
        if (route === "/auth/confirm") confirmed.push(JSON.parse(body));
        if (route === "/auth/login") {
          if (firstSignIn)
            sync = { state: "confirm-account", email: EVE, userId: "eve-id", library };
          res.end(JSON.stringify({ email: firstSignIn ? EVE : MEMBER }));
        } else {
          res.end(JSON.stringify(route === "/auth/status" ? sync : {}));
        }
        return;
      }
      const answer =
        req.url === "/oauth2/token"
          ? pool.redeemCode(new URLSearchParams(body))
          : pool.handle(
              String(req.headers["x-amz-target"]).replace("AWSCognitoIdentityProviderService.", ""),
              JSON.parse(body) as Record<string, unknown>,
            );
      res.writeHead(answer.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.STARKEEP_COGNITO_ENDPOINT = `${base}/cognito/`;
  process.env.STARKEEP_COGNITO_TOKEN_ENDPOINT = `${base}/oauth2/token`;
  process.env.STARKEEP_COGNITO_LOGIN_BASE = base;
  process.env.STARKEEP_LOCAL_DATA_SERVER_URL = `${base}/data-server`;
  cloudBase = base;
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      userPoolId: FAKE_POOL_ID,
      userPoolClientId: FAKE_DEVICE_CLIENT_ID,
      identityPoolId: "us-east-1:pool",
      cognitoDomain: "fake-pool.auth.us-east-1.amazoncognito.com",
    }),
  );
  ({ main } = await import("../src/main"));
  session = await import("@starkeep/operator/admin-session");
});

afterAll(() => server.close());

/** Start the CLI. A sign-in listens for its callback on a port of the system's choice. */
async function start(argv: string[], answers?: string[]) {
  const port = await getFreePort();
  process.env.STARKEEP_CLI_CALLBACK_PORT = String(port);
  const io = { out: "", err: "", ended: false };
  const done = main(argv, {
    cwd: dir,
    interactive: answers !== undefined,
    ...(answers ? { answers: [...answers] } : {}),
    stdout: (t) => (io.out += t),
    stderr: (t) => (io.err += t),
  }).finally(() => (io.ended = true));
  return { port, io, done };
}

/** Whether the CLI refused to listen, because another process took the port first. */
const portTaken = (io: { err: string }) => /Port \d+ is in use/.test(io.err);

/** Run the CLI, on another port when another process takes the first one. */
async function run(argv: string[]) {
  let last = "";
  for (let attempt = 1; attempt <= 10; attempt++) {
    const { io, done } = await start(argv);
    const code = await done;
    if (!portTaken(io)) return { code, out: io.out, err: io.err };
    last = io.err.trim();
  }
  throw new Error(`The CLI could listen on none of 10 ports. The last try: ${last}`);
}

/**
 * Run the CLI, answering its sign-in page as a person in a browser would.
 * Another process can take the port on either loopback address before the CLI
 * listens. The CLI refuses to listen when 127.0.0.1 is taken, and listens
 * without ::1, so a request to `localhost` shows who answers there. Both cases
 * take a new port.
 */
async function runWithBrowser(argv: string[], email: string, answers?: string[]) {
  let last = "";
  for (let attempt = 1; attempt <= 10; attempt++) {
    const { port, io, done } = await start(argv, answers);
    // Wait for the address the CLI prints, then "sign in" there.
    let page: URL | null = null;
    for (let i = 0; i < 200 && !page && !io.ended; i++) {
      const match = /https:\/\/\S+\/oauth2\/authorize\S*/.exec(io.out + io.err);
      if (match) page = new URL(match[0].replace(/\\n.*$/, "").replace(/"$/, ""));
      else await new Promise((r) => setTimeout(r, 25));
    }
    if (portTaken(io)) {
      last = io.err.trim();
      continue;
    }
    expect(page, `the CLI printed no sign-in address: ${io.err}`).not.toBeNull();
    const answer = await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(5_000) })
      .then((res) => res.text())
      .catch((err: Error) => (err.cause as NodeJS.ErrnoException | undefined)?.code ?? String(err));
    if (answer !== "Not found") {
      last = `localhost:${port} gave "${answer}"`;
      // End this sign-in, and forget the page that it opened.
      const end = await fetch(`http://127.0.0.1:${port}/callback?error=port-taken`, {
        signal: AbortSignal.timeout(5_000),
      }).catch(() => null);
      expect(end, `the CLI does not listen: ${last}`).not.toBeNull();
      await done;
      opened.pop();
      continue;
    }
    const redirectUri = page!.searchParams.get("redirect_uri")!;
    const code = pool.issueCode(email, {
      codeChallenge: page!.searchParams.get("code_challenge")!,
      redirectUri,
    });
    const callback = `${redirectUri}?code=${code}&state=${page!.searchParams.get("state")}`;
    const back = await fetch(callback);
    expect(await back.text()).toContain("You can close this tab");
    const exit = await done;
    // A listener left open would keep the command from ending in a terminal. Only
    // this sign-in's own listener accepts its state, whoever has the port by now.
    const again = await fetch(callback, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
    expect(again?.status, "the CLI still listens after the sign-in").not.toBe(200);
    return { code: exit, out: io.out, err: io.err };
  }
  throw new Error(`The CLI answered on none of 10 ports. The last try: ${last}`);
}

function writeConfig(extra: Record<string, unknown>): void {
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      userPoolId: FAKE_POOL_ID,
      userPoolClientId: FAKE_DEVICE_CLIENT_ID,
      identityPoolId: "us-east-1:pool",
      ...extra,
    }),
  );
}

describe("starkeep login --admin", () => {
  it("signs in on the page, asking for the password, and keeps the session admin-web shares (ACCESS-195)", async () => {
    opened.length = 0;
    const run = await runWithBrowser(["login", "--admin"], ADMIN);
    expect(run.code, run.err).toBe(0);
    expect(opened).toEqual([/https:\/\/\S+\/oauth2\/authorize\S*/.exec(run.out + run.err)![0]]);
    expect(run.out).toContain(
      `Signed in as the admin (${ADMIN}). admin-web uses the same sign-in.`,
    );
    expect(session.adminSessionStatus()).toMatchObject({ signedIn: true, email: ADMIN });
    const page = new URL(/https:\/\/\S+\/oauth2\/authorize\S*/.exec(run.out + run.err)![0]);
    expect(page.searchParams.get("prompt")).toBe("login");
  });

  it.each([
    ["on auth.<domain> while the page answers there", "auth.photos.example.com", true, "own"],
    [
      "on AWS's address when auth.<domain> does not answer",
      "auth.photos.example.com",
      false,
      "aws",
    ],
    ["on AWS's address when the cloud does not answer", null, true, "aws"],
  ])("opens the page %s (ACCESS-858)", async (_where, named, answers, opens) => {
    writeConfig({
      cognitoDomain: AWS_PAGE,
      apiGatewayUrl: cloudBase,
      customDomain: "photos.example.com",
    });
    namedPage = named;
    ownPageAnswers = answers;
    try {
      const run = await runWithBrowser(["login", "--admin"], ADMIN);
      expect(run.code, run.err).toBe(0);
      const page = new URL(/https:\/\/\S+\/oauth2\/authorize\S*/.exec(run.out + run.err)![0]);
      expect(page.host).toBe(opens === "own" ? named : AWS_PAGE);
      expect(page.searchParams.get("prompt")).toBe("login");
      expect(session.adminSessionStatus()).toMatchObject({ signedIn: true, email: ADMIN });
    } finally {
      writeConfig({ cognitoDomain: AWS_PAGE });
      namedPage = AWS_PAGE;
      ownPageAnswers = true;
    }
  });

  it("says whose session a sign-in with another admin account replaces", async () => {
    const run = await runWithBrowser(["login", "--admin"], OTHER_ADMIN);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(`Signed in as the admin (${OTHER_ADMIN}).`);
    expect(run.out).toContain(`This replaces ${ADMIN}'s admin session on this computer.`);
    expect(session.adminSessionStatus()).toMatchObject({ signedIn: true, email: OTHER_ADMIN });
  });

  it("refuses an account without admin rights, and opens no session (ACCESS-200)", async () => {
    await run(["logout", "--admin"]);
    const signIn = await runWithBrowser(["login", "--admin"], MEMBER);
    expect(signIn.code).toBe(1);
    expect(signIn.err).toContain(
      "This account has no admin rights on this cloud. Ask an admin to make you one.",
    );
    expect(session.adminSessionStatus().signedIn).toBe(false);
  });

  it("says the time ran out when no sign-in arrives (ACCESS-205)", async () => {
    process.env.STARKEEP_SIGN_IN_TIMEOUT_MS = "300";
    try {
      const timedOut = await run(["login", "--admin"]);
      expect(timedOut.code).toBe(1);
      expect(timedOut.err).toContain("No sign-in arrived before the time ran out.");
      expect(session.adminSessionStatus().signedIn).toBe(false);
    } finally {
      delete process.env.STARKEEP_SIGN_IN_TIMEOUT_MS;
    }
  });

  it("names the old bootstrap stack when the page refuses the sign-in, before anyone waits", async () => {
    authorizeAnswer = "redirect_mismatch";
    try {
      const refused = await run(["login", "--admin"]);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain(
        "The managed login page refused this sign-in (redirect_mismatch).",
      );
      expect(refused.err).toContain(
        "Update the stack with `starkeep update --platform --bootstrap`, which needs the AWS account owner's credentials, then sign in again.",
      );
      expect(refused.out + refused.err).not.toContain("Sign in on this page");
    } finally {
      authorizeAnswer = "login";
    }
  });

  it("asks for the stack outputs when the configuration names no sign-in page (ACCESS-210)", async () => {
    writeConfig({});
    try {
      const missing = await run(["login", "--admin"]);
      expect(missing.code).toBe(1);
      expect(missing.err).toContain(
        "The admin sign-in needs the CognitoDomain output, which admin-web's Stack outputs step saves.",
      );
    } finally {
      writeConfig({ cognitoDomain: "fake-pool.auth.us-east-1.amazoncognito.com" });
    }
  });

  it("shows the admin session and when it ends in the status (ACCESS-197)", async () => {
    const signedIn = await runWithBrowser(["login", "--admin"], ADMIN);
    expect(signedIn.code, signedIn.err).toBe(0);
    const status = session.adminSessionStatus();
    writeConfig({
      cognitoDomain: "fake-pool.auth.us-east-1.amazoncognito.com",
      apiGatewayUrl: "https://cloud.example.com",
    });
    const shown = await run(["status"]);
    expect(shown.out).toContain(`ADMIN     signed in as ${ADMIN} until ${status.expiresAt}`);
    // The next sign-ins ask the cloud for its sign-in page, and this one does not exist.
    writeConfig({ cognitoDomain: AWS_PAGE });
  });

  it("signs out at the pool and on disk", async () => {
    let out = "";
    const revokedBefore = pool.revoked.size;
    const code = await main(["logout", "--admin"], {
      cwd: dir,
      interactive: false,
      stdout: (t) => (out += t),
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(out).toContain("Signed out as the admin.");
    expect(session.adminSessionStatus().signedIn).toBe(false);
    expect(pool.revoked.size).toBe(revokedBefore + 1);
  });

  it("says the session ended here when the pool cannot confirm the revocation", async () => {
    const signedIn = await runWithBrowser(["login", "--admin"], ADMIN);
    expect(signedIn.code, signedIn.err).toBe(0);
    const reachable = process.env.STARKEEP_COGNITO_ENDPOINT;
    // Nothing listens on port 1, so the revocation cannot reach the pool.
    process.env.STARKEEP_COGNITO_ENDPOINT = "http://127.0.0.1:1/cognito/";
    let out = "";
    try {
      const code = await main(["logout", "--admin"], {
        cwd: dir,
        interactive: false,
        stdout: (t) => (out += t),
        stderr: () => {},
      });
      expect(code).toBe(0);
    } finally {
      process.env.STARKEEP_COGNITO_ENDPOINT = reachable;
    }
    expect(out).not.toContain("No admin session was open here.");
    expect(out).toContain("Signed out as the admin on this computer.");
    expect(session.adminSessionStatus().signedIn).toBe(false);
  });

  it("needs one of --admin and --sync (ACCESS-214)", async () => {
    const code = await main(["login"], {
      cwd: dir,
      interactive: false,
      stdout: () => {},
      stderr: () => {},
    });
    expect(code).toBe(2);
  });
});

describe("starkeep login --sync", () => {
  it("says to join a cloud first, and opens no browser (ACCESS-213)", async () => {
    writeConfig({});
    opened.length = 0;
    const r = await run(["login", "--sync"]);
    expect(opened).toEqual([]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      "This computer has joined no cloud. Join one with `starkeep setup --join <address>` or in admin-web.",
    );
    expect(r.out + r.err).not.toContain("oauth2/authorize");
  });

  it("refuses before the browser opens when the data server is stopped", async () => {
    writeConfig({
      cognitoDomain: "fake-pool.auth.us-east-1.amazoncognito.com",
      apiGatewayUrl: cloudBase,
    });
    sync = null;
    opened.length = 0;
    const r = await run(["login", "--sync"]);
    expect(opened).toEqual([]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      "The local data server is not answering. Run `starkeep start data-server` first.",
    );
    expect(r.out + r.err).not.toContain("oauth2/authorize");
  });

  it("signs the computer in through the data server (ACCESS-211)", async () => {
    sync = { state: "signed-out", email: null };
    syncCalls.length = 0;
    const pending = runWithBrowser(["login", "--sync"], MEMBER);
    // The stand-in data server reports the session once the sign-in lands.
    const r = await pending.then(async (x) => x);
    expect(syncCalls).toContain("/auth/login");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`This computer syncs as ${MEMBER}.`);
  });

  describe("on a computer whose library belongs to nobody (ACCESS-884)", () => {
    beforeEach(() => {
      sync = { state: "signed-out", email: null };
      firstSignIn = true;
      confirmed.length = 0;
      syncCalls.length = 0;
    });
    afterEach(() => {
      firstSignIn = false;
    });
    const QUESTION = `Upload this computer's files to the account ${EVE}?`;

    it("names the account and syncs after a yes", async () => {
      const r = await runWithBrowser(["login", "--sync"], MEMBER, ["y"]);
      expect(r.code, r.err).toBe(0);
      expect(r.err).toContain(QUESTION);
      expect(confirmed).toEqual([{ userId: "eve-id" }]);
      expect(r.out).toContain(`This computer syncs as ${EVE}.`);
    });

    it("says that the files stay here for now, and when they upload, for an account without common data (ACCESS-1143)", async () => {
      library = { syncs: false };
      try {
        const r = await runWithBrowser(["login", "--sync"], MEMBER, ["y"]);
        expect(r.code, r.err).toBe(0);
        expect(r.err).toContain(
          `This computer will belong to ${EVE}. Its files stay here for now. If this account gets common data later, they upload to its library.`,
        );
        expect(r.err).not.toContain("Upload");
        expect(r.out).toContain(`This computer syncs as ${EVE}, without a library.`);
      } finally {
        library = undefined;
      }
    });

    it.each(["n", ""])("signs the computer out after the answer %j", async (answer) => {
      const r = await runWithBrowser(["login", "--sync"], MEMBER, [answer]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("Signed out. This computer uploaded nothing.");
      expect(confirmed).toEqual([]);
      expect(syncCalls).toContain("/auth/sign-out");
    });

    it("leaves the question open without a terminal, and asks it at the next sign-in", async () => {
      const first = await runWithBrowser(["login", "--sync"], MEMBER);
      expect(first.code).toBe(3);
      expect(first.err).toContain("Answer in admin-web, or run `starkeep login --sync`");
      expect(confirmed).toEqual([]);
      syncCalls.length = 0;
      let err = "";
      const code = await main(["login", "--sync"], {
        cwd: dir,
        interactive: true,
        answers: ["y"],
        stdout: () => {},
        stderr: (t) => (err += t),
      });
      expect(code, err).toBe(0);
      expect(err).toContain(QUESTION);
      expect(syncCalls).not.toContain("/auth/login");
    });
  });

  it("says when the library belongs to another account", async () => {
    sync = {
      state: "bound-elsewhere",
      email: MEMBER,
      message: "The library belongs to owner@example.com.",
    };
    const r = await runWithBrowser(["login", "--sync"], MEMBER);
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      `Signed in as ${MEMBER}, but this computer's library belongs to another account, so it does not sync. The library belongs to owner@example.com.`,
    );
  });
});

describe("starkeep logout --sync", () => {
  it("signs a syncing computer out (ACCESS-212)", async () => {
    sync = { state: "signed-in", email: MEMBER };
    syncCalls.length = 0;
    const r = await run(["logout", "--sync"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("This computer no longer syncs.");
    expect(syncCalls).toContain("/auth/sign-out");
  });

  it("says a computer that does not sync was not signed in", async () => {
    sync = { state: "signed-out", email: null };
    syncCalls.length = 0;
    const r = await run(["logout", "--sync"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("This computer was not signed in to sync.");
    expect(syncCalls).not.toContain("/auth/sign-out");
  });
});
