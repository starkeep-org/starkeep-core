/**
 * An install ends only when the app's role can sign in to the cloud database
 * (STA-337).
 *
 * A reinstall creates the app's role again under the name that the uninstall
 * deleted. For some seconds AWS can still answer for the deleted role, and the
 * database's mapping can then hold the deleted role for good, although its row
 * looks right. The stand-in for DSQL below keeps the role that a mapping holds
 * apart from the mapping's row, as the service does.
 *
 * Fake timers run the retry's backoff without real delay.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const APP_ROLE = "arn:aws:iam::111122223333:role/starkeep-app-dice-role";

const cloud = vi.hoisted(() => ({
  /** The role that the mapping holds. */
  mapped: "",
  /** The role that the next `AWS IAM GRANT` binds. */
  binds: "",
  /** When the last `AWS IAM GRANT` ran. For a minute, every second sign-in meets the old mapping. */
  boundAt: Number.NEGATIVE_INFINITY,
  /** Refusals of the app's sign-in that no mapping causes, one per attempt. */
  refusals: [] as Error[],
  adminStatements: [] as string[],
  signIns: [] as string[],
}));

vi.mock("@aws-sdk/dsql-signer", () => ({
  DsqlSigner: class {
    constructor(private readonly config: { credentials: { roleId?: string } }) {}
    getDbConnectAdminAuthToken = async () => "admin-token";
    getDbConnectAuthToken = async () => this.config.credentials.roleId;
  },
}));

vi.mock("pg", () => {
  const answer = (text: string) => {
    const statement = text.replace(/\s+/g, " ").trim();
    if (statement !== "SELECT 1") cloud.adminStatements.push(statement);
    if (statement.startsWith("AWS IAM GRANT")) {
      cloud.mapped = cloud.binds;
      cloud.boundAt = Date.now();
    }
    return { rows: [{ exists: true }], rowCount: 1 };
  };
  class FakePool {
    constructor(private readonly config: { user: string; password: string }) {}
    async query(query: string | { text: string }) {
      if (this.config.user === "admin")
        return answer(typeof query === "string" ? query : query.text);
      cloud.signIns.push(this.config.password);
      const refusal = cloud.refusals.shift();
      if (refusal) throw refusal;
      const old = Date.now() - cloud.boundAt < 60_000 && cloud.signIns.length % 2 === 1;
      if (old || cloud.mapped !== this.config.password) {
        throw Object.assign(new Error("unable to accept connection, access denied"), {
          code: "28000",
        });
      }
      return { rows: [], rowCount: 0 };
    }
    connect = async () => ({ query: async (text: string) => answer(text), release() {} });
    async end() {}
    on() {
      return this;
    }
  }
  return { default: { Pool: FakePool, Client: class {} } };
});

import { ensureAppSignIn } from "../src/dsql-ddl";

const session = (roleId: string) => ({
  accessKeyId: "AK",
  secretAccessKey: "SK",
  sessionToken: "ST",
  expiration: new Date(Date.now() + 3600 * 1000),
  roleId,
});

/** Run the wait for the role "new", with sessions of `roles` in order; the last one repeats. */
async function signIn(...roles: string[]): Promise<{ outcome: unknown; seconds: number }> {
  let call = 0;
  const start = Date.now();
  let seconds = 0;
  const outcome = ensureAppSignIn(
    {
      hostname: "fake.dsql",
      region: "us-east-1",
      stackPrefix: "starkeep",
      accountId: "111122223333",
      credentials: { accessKeyId: "AK", secretAccessKey: "SK" },
    },
    "dice",
    { roleId: "new", open: async () => session(roles[Math.min(call++, roles.length - 1)]!) },
  )
    .then(
      () => "signed in",
      (err: unknown) => err,
    )
    .finally(() => (seconds = (Date.now() - start) / 1000));
  await vi.runAllTimersAsync();
  return { outcome: await outcome, seconds };
}

const bindings = () => cloud.adminStatements.filter((s) => s.startsWith("AWS IAM"));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  Object.assign(cloud, {
    mapped: "new",
    binds: "new",
    boundAt: Number.NEGATIVE_INFINITY,
    refusals: [],
    adminStatements: [],
    signIns: [],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// APP-LIFE-511
describe("the wait for an app's sign-in to the cloud database (STA-337)", () => {
  it("binds the app's role again when the mapping holds the deleted role", async () => {
    cloud.mapped = "deleted";
    expect((await signIn("new")).outcome).toBe("signed in");
    expect(bindings()).toEqual([
      `AWS IAM REVOKE "starkeep_app_dice" FROM '${APP_ROLE}'`,
      `AWS IAM GRANT "starkeep_app_dice" TO '${APP_ROLE}'`,
    ]);
    expect(cloud.mapped).toBe("new");
  });

  it("ends only when no part of the database holds the old mapping any more", async () => {
    cloud.mapped = "deleted";
    expect((await signIn("new")).outcome).toBe("signed in");
    expect(Date.now() - cloud.boundAt).toBeGreaterThanOrEqual(60_000);
    expect(bindings()).toHaveLength(2);
  });

  it("does not take one sign-in for proof", async () => {
    // The install's own binding, a moment ago.
    cloud.boundAt = Date.now();
    cloud.signIns = ["an earlier sign-in"];
    expect((await signIn("new")).outcome).toBe("signed in");
    expect(Date.now() - cloud.boundAt).toBeGreaterThanOrEqual(60_000);
  });

  it("counts no session of the deleted role, although the database takes it", async () => {
    cloud.mapped = "deleted";
    expect((await signIn("deleted", "deleted", "new")).outcome).toBe("signed in");
    expect(cloud.signIns).not.toContain("deleted");
    expect(cloud.mapped).toBe("new");
  });

  it("changes nothing when the role signs in at once", async () => {
    expect(await signIn("new")).toEqual({ outcome: "signed in", seconds: 0 });
    expect(cloud.signIns).toEqual(Array(10).fill("new"));
    expect(cloud.adminStatements).toEqual([]);
  });

  it("waits, and binds nothing, while AWS does not know the role's session yet", async () => {
    cloud.refusals = Array.from({ length: 3 }, () =>
      Object.assign(new Error("unable to accept connection, access denied"), {
        code: "08006",
        hint: "The security token included in the request is invalid.",
      }),
    );
    expect((await signIn("new")).outcome).toBe("signed in");
    expect(bindings()).toEqual([]);
  });

  it("signs in again, and binds nothing, after a conflict with another schema change", async () => {
    cloud.refusals = [
      Object.assign(new Error("schema has been updated by another transaction (OC001)"), {
        code: "40001",
      }),
    ];
    expect((await signIn("new")).outcome).toBe("signed in");
    expect(bindings()).toEqual([]);
  });

  it("gives a new binding a minute before it binds once more", async () => {
    cloud.mapped = "deleted";
    cloud.binds = "deleted";
    const { outcome, seconds } = await signIn("new");
    expect(outcome).toBeInstanceOf(Error);
    const grants = bindings().filter((s) => s.startsWith("AWS IAM GRANT"));
    expect(grants.length).toBeGreaterThan(1);
    expect(grants.length).toBeLessThanOrEqual(Math.floor(seconds / 60) + 1);
  });

  it("checks a binding that it made at the end of the wait, too", async () => {
    cloud.mapped = "deleted";
    // About 230 seconds in which AWS does not know the role's session yet.
    cloud.refusals = Array.from({ length: 26 }, () =>
      Object.assign(new Error("unable to accept connection, access denied"), { code: "08006" }),
    );
    expect((await signIn("new")).outcome).toBe("signed in");
    expect(bindings()).toHaveLength(2);
  });

  it("fails with a clear sentence within five minutes when the database never takes the role", async () => {
    cloud.mapped = "deleted";
    cloud.binds = "deleted";
    const { outcome, seconds } = await signIn("new");
    expect((outcome as Error).message).toBe(
      "The cloud database still refuses the sign-in of dice, so dice cannot reach its data. " +
        "Run the install again. The database's error: unable to accept connection, access denied",
    );
    expect(seconds).toBeLessThan(300);
  });

  it("names the app and the next step when the database never answers the sign-in", async () => {
    cloud.refusals = Array.from(
      { length: 100 },
      () => new Error("timeout exceeded when trying to connect"),
    );
    const { outcome, seconds } = await signIn("new");
    expect((outcome as Error).message).toBe(
      "The cloud database did not finish the sign-in of dice, so dice cannot reach its data. " +
        "Run the install again. The error: timeout exceeded when trying to connect",
    );
    expect(seconds).toBeLessThan(300);
    expect(bindings()).toEqual([]);
  });
});
