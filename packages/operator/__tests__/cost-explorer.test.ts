/**
 * The Cost Explorer reader: the exact request, the months it answers without
 * a request, its page cap, and the error kinds the surfaces turn into
 * messages. Each request costs $0.01, so every path that needs none is
 * checked for none.
 */
import {
  CostExplorerClient,
  GetCostAndUsageCommand,
  LimitExceededException,
} from "@aws-sdk/client-cost-explorer";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CostExplorerError,
  fetchCostExplorerCosts,
  inCostExplorerRange,
} from "../src/cost-explorer";

const creds = { accessKeyId: "A", secretAccessKey: "s", sessionToken: "t", expiration: "" };
const ce = mockClient(CostExplorerClient);
const now = new Date(2026, 11, 7, 14, 0);
const noSleep = async () => {};

function page(groups: Array<[string, string]>, NextPageToken?: string) {
  return {
    ResultsByTime: [
      {
        Groups: groups.map(([name, amount]) => ({
          Keys: [name],
          Metrics: { UnblendedCost: { Amount: amount, Unit: "USD" } },
        })),
      },
    ],
    NextPageToken,
  };
}

beforeEach(() => ce.reset());

describe("fetchCostExplorerCosts", () => {
  it("asks for the month's unblended cost by service, without tax, credits, refunds and fees", async () => {
    ce.on(GetCostAndUsageCommand).resolves(page([["AWS Lambda", "1.2"]]));
    const raw = await fetchCostExplorerCosts(creds, new Date(2026, 11, 1), { now });
    expect(raw).toEqual({ "AWS Lambda": 1.2 });
    const calls = ce.commandCalls(GetCostAndUsageCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0].input).toEqual({
      TimePeriod: { Start: "2026-12-01", End: "2027-01-01" },
      Granularity: "MONTHLY",
      Metrics: ["UnblendedCost"],
      GroupBy: [{ Type: "DIMENSION", Key: "SERVICE" }],
      Filter: {
        Not: {
          Dimensions: {
            Key: "RECORD_TYPE",
            Values: ["Tax", "Credit", "Refund", "RIFee", "SavingsPlanRecurringFee"],
          },
        },
      },
    });
    expect(await ce.call(0).thisValue.config.region()).toBe("us-east-1");
  });

  it("answers null for a month with no service at all", async () => {
    ce.on(GetCostAndUsageCommand).resolves(page([]));
    expect(await fetchCostExplorerCosts(creds, now, { now })).toBeNull();
  });

  it.each([
    ["a future month", new Date(2027, 0, 1)],
    ["a month 14 months back", new Date(2025, 9, 1)],
  ])("answers null for %s without a request", async (_label, month) => {
    expect(await fetchCostExplorerCosts(creds, month, { now })).toBeNull();
    expect(ce.commandCalls(GetCostAndUsageCommand)).toHaveLength(0);
  });

  it("answers the month 13 months back", () => {
    expect(inCostExplorerRange(new Date(2025, 10, 1), now)).toBe(true);
    expect(inCostExplorerRange(new Date(2025, 9, 1), now)).toBe(false);
    expect(inCostExplorerRange(new Date(2026, 11, 31), now)).toBe(true);
    expect(inCostExplorerRange(new Date(2027, 0, 1), now)).toBe(false);
  });

  it("sums a service over up to three pages", async () => {
    ce.on(GetCostAndUsageCommand)
      .resolvesOnce(page([["AWS Lambda", "1"]], "p2"))
      .resolvesOnce(page([["AWS Lambda", "0.5"]], "p3"))
      .resolvesOnce(page([["Amazon DynamoDB", "0.4"]]));
    expect(await fetchCostExplorerCosts(creds, now, { now })).toEqual({
      "AWS Lambda": 1.5,
      "Amazon DynamoDB": 0.4,
    });
    const tokens = ce
      .commandCalls(GetCostAndUsageCommand)
      .map((c) => c.args[0].input.NextPageToken);
    expect(tokens).toEqual([undefined, "p2", "p3"]);
  });

  it("fails rather than ask for a fourth page", async () => {
    ce.on(GetCostAndUsageCommand).resolves(page([["AWS Lambda", "1"]], "more"));
    await expect(fetchCostExplorerCosts(creds, now, { now })).rejects.toMatchObject({
      kind: "other",
    });
    expect(ce.commandCalls(GetCostAndUsageCommand)).toHaveLength(3);
  });

  it("counts a page with zero groups as no service", async () => {
    ce.on(GetCostAndUsageCommand).resolves({ ResultsByTime: [{ Groups: [] }] });
    expect(await fetchCostExplorerCosts(creds, now, { now })).toBeNull();
  });
});

describe("Cost Explorer's errors", () => {
  function deny(message: string) {
    return Object.assign(new Error(message), { name: "AccessDeniedException" });
  }

  it("names the bootstrap update when no identity-based policy allows the read", async () => {
    ce.on(GetCostAndUsageCommand).rejects(
      deny(
        "User: arn:aws:sts::000000000000:assumed-role/sk-app-admin-role/x is not authorized to perform: ce:GetCostAndUsage on resource: arn:aws:ce:us-east-1:000000000000:/GetCostAndUsage because no identity-based policy allows the ce:GetCostAndUsage action",
      ),
    );
    const err = await fetchCostExplorerCosts(creds, now, { now }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CostExplorerError);
    expect(err).toMatchObject({ kind: "bootstrap" });
    // One sentence for the CLI and admin-web, which shows backticks as typed.
    expect((err as Error).message).toBe(
      "This deployment's bootstrap predates cost reads; run starkeep update --platform --bootstrap as the AWS account owner.",
    );
  });

  it("asks to open Cost Explorer once when the account has not enabled it", async () => {
    ce.on(GetCostAndUsageCommand).rejects(deny("User not enabled for cost explorer access"));
    await expect(fetchCostExplorerCosts(creds, now, { now })).rejects.toMatchObject({
      kind: "not-enabled",
      message: "Open Cost Explorer once in the AWS console.",
    });
  });

  it("keeps AWS's message for any other error", async () => {
    ce.on(GetCostAndUsageCommand).rejects(
      Object.assign(new Error("Something broke"), { name: "InternalFailure" }),
    );
    await expect(fetchCostExplorerCosts(creds, now, { now })).rejects.toMatchObject({
      kind: "other",
      message: "Something broke",
    });
  });

  it("retries a throttled request twice with backoff, then fails", async () => {
    const throttled = new LimitExceededException({ message: "Rate exceeded", $metadata: {} });
    const waits: number[] = [];
    ce.on(GetCostAndUsageCommand).rejects(throttled);
    await expect(
      fetchCostExplorerCosts(creds, now, { now, sleep: async (ms) => void waits.push(ms) }),
    ).rejects.toMatchObject({ kind: "other" });
    expect(ce.commandCalls(GetCostAndUsageCommand)).toHaveLength(3);
    expect(waits).toHaveLength(2);
    expect(waits[1]!).toBeGreaterThan(waits[0]!);
  });

  it("answers after a throttled request that succeeds on retry", async () => {
    ce.on(GetCostAndUsageCommand)
      .rejectsOnce(new LimitExceededException({ message: "Rate exceeded", $metadata: {} }))
      .resolves(page([["AWS Lambda", "1"]]));
    expect(await fetchCostExplorerCosts(creds, now, { now, sleep: noSleep })).toEqual({
      "AWS Lambda": 1,
    });
  });
});
