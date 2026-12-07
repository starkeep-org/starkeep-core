/**
 * POST /api/costs/report — the deployment's cost report switch, which the
 * Costs section's "Cost report" switch asks before it offers a change: whether
 * the report is on, and the sentence a change to each value would meet. The
 * account check is stubbed at `checkCostReport`; the STS account lookup is
 * mocked, and so is the comparison of this checkout with the cloud's code. The route is a POST so that admin-web's server refuses another
 * site's page before the route mints the admin's credentials.
 */
import { mockClient } from "aws-sdk-client-mock";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRequest, makeDataDir } from "./helpers";
import { signInFake, signOutFake } from "./fake-admin-session";

vi.mock("@starkeep/operator/admin-session", async (original) =>
  (await import("./fake-admin-session")).fakeAdminSessionModule(await original()),
);

const report = vi.hoisted(() => ({
  check: { on: false, allowed: true as boolean | null, bootstrapPredates: false },
  targets: [] as unknown[],
}));
vi.mock("@starkeep/admin-installer/cost-report", async (original) => ({
  ...(await original<typeof import("@starkeep/admin-installer/cost-report")>()),
  checkCostReport: async (_creds: unknown, target: unknown) => {
    report.targets.push(target);
    return report.check;
  },
}));

const code = vi.hoisted(() => ({
  differs: false as boolean | Error | "hangs",
}));
vi.mock("@starkeep/operator/deployment-state", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/deployment-state")>()),
  updateChangesCloudCode: async () => {
    if (code.differs === "hangs") return new Promise<boolean>(() => {});
    if (code.differs instanceof Error) throw code.differs;
    return code.differs;
  },
}));

const sts = mockClient(STSClient);

let POST: (req: Request) => Promise<Response>;

beforeAll(async () => {
  process.env.STARKEEP_DIR = makeDataDir("adminweb-cost-report-");
  POST = (await import("../src/routes/cost-report")).POST;
});

beforeEach(() => {
  sts.on(GetCallerIdentityCommand).resolves({ Account: "000000000000" });
});

afterEach(() => {
  sts.reset();
  signInFake();
  report.check = { on: false, allowed: true, bootstrapPredates: false };
  report.targets = [];
  code.differs = false;
});

const call = () => POST(jsonRequest("/api/costs/report", {}));

const DENIED = "This AWS account does not allow cost reports.";
const BOOTSTRAP =
  "This deployment's bootstrap predates cost reads; run starkeep update --platform --bootstrap as the AWS account owner.";

describe("POST /api/costs/report", () => {
  it("says the report is off and that either change may run, in an account that allows the report", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      on: false,
      refusals: { on: null, off: null },
      codeDiffers: false,
    });
    expect(report.targets).toEqual([
      { stackPrefix: "sktest", region: "us-east-2", accountId: "000000000000" },
    ]);
  });

  it("says the report is on", async () => {
    report.check = { on: true, allowed: true, bootstrapPredates: false };
    expect(await (await call()).json()).toEqual({
      on: true,
      refusals: { on: null, off: null },
      codeDiffers: false,
    });
  });

  it("refuses turning the report on in an account that does not allow it, and allows off (CLOUD-SETUP-203)", async () => {
    report.check = { on: false, allowed: false, bootstrapPredates: false };
    expect(await (await call()).json()).toEqual({
      on: false,
      refusals: { on: DENIED, off: null },
      codeDiffers: false,
    });
  });

  it("refuses either change on a bootstrap that predates the read, with the bootstrap hint", async () => {
    report.check = { on: true, allowed: null, bootstrapPredates: true };
    expect(await (await call()).json()).toEqual({
      on: true,
      refusals: { on: BOOTSTRAP, off: BOOTSTRAP },
      codeDiffers: false,
    });
  });

  it("says whether the update also changes the code the cloud runs (F34, CLOUD-SETUP-210)", async () => {
    code.differs = true;
    expect(await (await call()).json()).toMatchObject({ codeDiffers: true });
  });

  it("says the code may differ when the cloud's code cannot be read, and still answers the check", async () => {
    code.differs = new Error("AccessDenied");
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ on: false, codeDiffers: true });
  });

  // The comparison assumes Manager and reads SSM, whose clients have no
  // request timeout, so the route bounds it as the cost reads are bounded.
  it("says the code may differ when the comparison does not answer within 20 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      code.differs = "hangs";
      const pending = call();
      await vi.advanceTimersByTimeAsync(20_000);
      const res = await pending;
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ on: false, codeDiffers: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers 401 without an admin sign-in, and checks nothing", async () => {
    signOutFake();
    const res = await call();
    expect(res.status).toBe(401);
    expect(report.targets).toEqual([]);
  });

  it("answers 500 with the error when the check fails", async () => {
    sts.on(GetCallerIdentityCommand).rejects(new Error("AWS did not answer in time."));
    const res = await call();
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain(
      "AWS did not answer in time.",
    );
  });
});
