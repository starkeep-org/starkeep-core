/**
 * POST /api/costs — month-to-date spend, from the deployment's cost report
 * while the report is on, and from Cost Explorer while it is off.
 *
 * With the report on, the S3 and STS clients are mocked so the report parsing
 * runs for real — the gzip, the CSV, the line-item filter — with only the
 * network replaced. With the report off, the Cost Explorer request is stubbed
 * and the shared six-hour cache runs for real: opening the section never asks,
 * and only `ask: true` may spend a request.
 */
import { gzipSync } from "node:zlib";
import { mockClient } from "aws-sdk-client-mock";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { jsonRequest, makeDataDir } from "./helpers";
import { signInFake, signOutFake } from "./fake-admin-session";

vi.mock("@starkeep/operator/admin-session", async (original) =>
  (await import("./fake-admin-session")).fakeAdminSessionModule(await original()),
);

const report = vi.hoisted(() => ({ on: true }));
vi.mock("@starkeep/admin-installer/cost-report", async (original) => ({
  ...(await original<typeof import("@starkeep/admin-installer/cost-report")>()),
  checkCostReport: async () => ({ on: report.on, allowed: true, bootstrapPredates: false }),
}));

const explorer = vi.hoisted(() => ({
  requests: 0,
  answer: null as Record<string, number> | null | Error,
}));
vi.mock("@starkeep/operator/cost-explorer", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/cost-explorer")>()),
  fetchCostExplorerCosts: async () => {
    explorer.requests++;
    if (explorer.answer instanceof Error) throw explorer.answer;
    return explorer.answer;
  },
}));

const s3 = mockClient(S3Client);
const sts = mockClient(STSClient);

let POST: (req: Request) => Promise<Response>;

beforeAll(async () => {
  process.env.STARKEEP_DIR = makeDataDir("adminweb-costs-");
  const route = await import("../src/routes/costs");
  POST = route.POST;
});

afterEach(() => {
  s3.reset();
  sts.reset();
  signInFake();
  vi.useRealTimers();
  report.on = true;
  explorer.requests = 0;
  explorer.answer = null;
  rmSync(join(process.env.STARKEEP_DIR!, "cost-explorer-cache.json"), { force: true });
});

// The route acts as the signed-in admin, whose session names the stack and region.
const call = (body: unknown = {}) => POST(jsonRequest("/api/costs", body));

/** A CUR chunk as S3 serves it: gzipped CSV with the three columns that matter. */
function reportChunk(rows: Array<[string, string, string]>): Uint8Array {
  const header = "lineItem/ProductCode,lineItem/UnblendedCost,lineItem/LineItemType";
  const body = rows.map(([code, cost, type]) => `${code},${cost},${type}`).join("\n");
  return new Uint8Array(gzipSync(Buffer.from(`${header}\n${body}\n`, "utf-8")));
}

function bodyOf(bytes: Uint8Array) {
  return { transformToByteArray: async () => bytes, transformToString: async () => "" };
}

function textBody(text: string) {
  return {
    transformToString: async () => text,
    transformToByteArray: async () => new Uint8Array(),
  };
}

function stubReport(rows: Array<[string, string, string]>): void {
  sts.on(GetCallerIdentityCommand).resolves({ Account: "123456789012" });
  s3.on(ListObjectsV2Command).resolves({
    Contents: [{ Key: "reports/sktest-billing/20260901-20261001/sktest-billing-Manifest.json" }],
  });
  s3.on(GetObjectCommand, {
    Key: "reports/sktest-billing/20260901-20261001/sktest-billing-Manifest.json",
  }).resolves({
    Body: textBody(JSON.stringify({ reportKeys: ["reports/chunk-1.csv.gz"] })),
  } as never);
  s3.on(GetObjectCommand, { Key: "reports/chunk-1.csv.gz" }).resolves({
    Body: bodyOf(reportChunk(rows)),
  } as never);
}

describe("a stack with a delivered report", () => {
  it("totals the report by service, under the names the dashboard shows", async () => {
    stubReport([
      ["AWSLambda", "1.25", "Usage"],
      ["AWSLambda", "0.75", "Usage"],
      ["AmazonS3", "0.50", "Usage"],
    ]);
    const res = await call();
    expect(res.status).toBe(200);
    const { costs } = (await res.json()) as { costs: Array<{ service: string; amount: number }> };
    expect(costs).toEqual([
      { service: "Lambda", amount: 2 },
      { service: "S3", amount: 0.5 },
      { service: "Aurora DSQL", amount: 0 },
    ]);
  });

  it("answers each service's month-end projection beside its month-to-date cost", async () => {
    stubReport([["AWSLambda", "2.00", "Usage"]]);
    const { projection } = (await (await call()).json()) as {
      projection: Array<{ service: string; amount: number }>;
    };
    const now = new Date();
    const days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    expect(projection?.[0]).toEqual({
      service: "Lambda",
      amount: expect.closeTo((2 * days) / now.getDate(), 6),
    });
  });

  it("leaves tax and credits out, which are not what the stack costs to run", async () => {
    stubReport([
      ["AWSLambda", "1.00", "Usage"],
      ["AWSLambda", "0.10", "Tax"],
      ["AWSLambda", "-0.50", "Credit"],
    ]);
    const { costs } = (await (await call()).json()) as {
      costs: Array<{ service: string; amount: number }>;
    };
    expect(costs[0]).toEqual({ service: "Lambda", amount: 1 });
    expect(costs.reduce((sum, c) => sum + c.amount, 0)).toBe(1);
  });

  it("reports a service it has no label for rather than dropping it", async () => {
    // An unlabelled service is spend the operator is paying for. Showing it
    // under its raw code is worse copy and a correct total.
    stubReport([
      ["AWSLambda", "1.00", "Usage"],
      ["AmazonCloudWatch", "3.00", "Usage"],
    ]);
    const { costs } = (await (await call()).json()) as {
      costs: Array<{ service: string; amount: number }>;
    };
    expect(costs).toEqual([
      { service: "AmazonCloudWatch", amount: 3 },
      { service: "Lambda", amount: 1 },
      { service: "S3", amount: 0 },
      { service: "Aurora DSQL", amount: 0 },
    ]);
  });
});

describe("a stack with no report yet", () => {
  it("answers not-arrived when the billing bucket does not exist", async () => {
    // The first weeks of a new stack. Not an error, and the dashboard must not
    // render one — it says "no data yet".
    sts.on(GetCallerIdentityCommand).resolves({ Account: "123456789012" });
    const noSuchBucket = Object.assign(new Error("The specified bucket does not exist"), {
      name: "NoSuchBucket",
      Code: "NoSuchBucket",
    });
    s3.on(ListObjectsV2Command).rejects(noSuchBucket);
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: "not-arrived", source: "report" });
  });

  it("answers not-arrived when the prefix is empty", async () => {
    sts.on(GetCallerIdentityCommand).resolves({ Account: "123456789012" });
    s3.on(ListObjectsV2Command).resolves({ Contents: [] });
    expect(await (await call()).json()).toEqual({ kind: "not-arrived", source: "report" });
  });

  it("answers not-arrived when the period holds no manifest", async () => {
    sts.on(GetCallerIdentityCommand).resolves({ Account: "123456789012" });
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: "reports/whatever.csv.gz" }] });
    expect(await (await call()).json()).toEqual({ kind: "not-arrived", source: "report" });
  });

  it("never asks Cost Explorer while the report is on, even when asked", async () => {
    stubReport([["AWSLambda", "1.00", "Usage"]]);
    expect(await (await call({ ask: true })).json()).toMatchObject({ source: "report" });
    expect(explorer.requests).toBe(0);
  });
});

describe("a stack whose cost report is off", () => {
  const click = new Date(2026, 10, 10, 14, 5);

  function offAt(now: Date) {
    report.on = false;
    sts.on(GetCallerIdentityCommand).resolves({ Account: "123456789012" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  }

  it("answers needs-ask on open, without a Cost Explorer request", async () => {
    offAt(click);
    explorer.answer = { "AWS Lambda": 1.2 };
    expect(await (await call()).json()).toEqual({ kind: "needs-ask", source: "cost-explorer" });
    expect(explorer.requests).toBe(0);
  });

  it("asks on ask: true, and serves the same answer after a restart within six hours", async () => {
    offAt(click);
    explorer.answer = { "AWS Lambda": 1.2, "Amazon DynamoDB": 0.4, Tax: 0 };
    const first = await (await call({ ask: true })).json();
    expect(first).toMatchObject({
      kind: "rows",
      source: "cost-explorer",
      asOf: click.toISOString(),
      costs: expect.arrayContaining([
        { service: "Lambda", amount: 1.2 },
        { service: "Amazon DynamoDB", amount: 0.4 },
      ]),
    });
    expect(first.projection[0]).toEqual({ service: "Lambda", amount: expect.closeTo(3.6, 6) });

    // A restarted admin-web keeps nothing in memory; the cache file holds the answer.
    vi.resetModules();
    POST = (await import("../src/routes/costs")).POST;
    vi.setSystemTime(new Date(click.getTime() + 2 * 3_600_000));
    const again = await (await call()).json();
    expect(again).toEqual(first);
    expect(explorer.requests).toBe(1);

    vi.setSystemTime(new Date(click.getTime() + 6 * 3_600_000 + 1));
    expect(await (await call()).json()).toEqual({ kind: "needs-ask", source: "cost-explorer" });
  });

  it("answers no-data when Cost Explorer names no service this month", async () => {
    offAt(click);
    explorer.answer = null;
    expect(await (await call({ ask: true })).json()).toEqual({
      kind: "no-data",
      source: "cost-explorer",
      asOf: click.toISOString(),
    });
  });

  it.each(["bootstrap", "not-enabled"])(
    "answers the %s error kind with its message",
    async (kind) => {
      offAt(click);
      const { CostExplorerError, BOOTSTRAP_PREDATES_COST_READ, OPEN_COST_EXPLORER } =
        await import("@starkeep/operator/cost-explorer");
      explorer.answer = new CostExplorerError(
        kind as "bootstrap" | "not-enabled",
        kind === "bootstrap" ? BOOTSTRAP_PREDATES_COST_READ : OPEN_COST_EXPLORER,
      );
      const res = await call({ ask: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        kind: "error",
        source: "cost-explorer",
        error: kind,
        message: kind === "bootstrap" ? BOOTSTRAP_PREDATES_COST_READ : OPEN_COST_EXPLORER,
      });
      expect(explorer.requests).toBe(1);
    },
  );
});

describe("a genuine failure", () => {
  it("answers 500 naming the error, so a denied read is not read as zero spend", async () => {
    sts.on(GetCallerIdentityCommand).resolves({ Account: "123456789012" });
    const denied = Object.assign(new Error("not authorized"), {
      name: "AccessDenied",
      Code: "AccessDenied",
    });
    s3.on(ListObjectsV2Command).rejects(denied);
    const res = await call();
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.error).toContain("AccessDenied");
    expect(body.code).toBe("AccessDenied");
  });

  it("answers 500 when the account id cannot be determined", async () => {
    sts.on(GetCallerIdentityCommand).resolves({});
    expect((await call()).status).toBe(500);
  });
});

describe("without an admin session", () => {
  it("answers 401 NOT_SIGNED_IN and calls nothing", async () => {
    signOutFake();
    const res = await call();
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "NOT_SIGNED_IN" });
    expect(s3.calls()).toHaveLength(0);
  });
});
