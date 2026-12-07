/**
 * The month's cost by service from Cost Explorer, which the Costs section and
 * `starkeep cloud cost` read while the deployment's cost report is off.
 *
 * AWS charges $0.01 for each request, so callers go through the cache in
 * `cost-cache.ts`, and this module asks only for months Cost Explorer holds:
 * the current month and the 13 before it.
 */
import { CostExplorerClient, GetCostAndUsageCommand } from "@aws-sdk/client-cost-explorer";
import {
  BOOTSTRAP_PREDATES_COST_READ,
  COST_REQUEST_TIMEOUT_MESSAGE,
  costRequestConfig,
  isCostRequestTimeout,
  type CostClientOptions,
} from "@starkeep/admin-installer/cost-report";
import type { STSCredentials } from "./credentials";

/** What a surface tells the operator about a failed request. */
export type CostExplorerErrorKind = "bootstrap" | "not-enabled" | "other";

export class CostExplorerError extends Error {
  constructor(
    readonly kind: CostExplorerErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "CostExplorerError";
  }
}

export { BOOTSTRAP_PREDATES_COST_READ };
export const OPEN_COST_EXPLORER = "Open Cost Explorer once in the AWS console.";

/** Record types that are not what a service costs to run. */
const LEFT_OUT_RECORD_TYPES = ["Tax", "Credit", "Refund", "RIFee", "SavingsPlanRecurringFee"];

/** Each page is a paid request; no answer so far has needed a second one. */
const MAX_PAGES = 3;
const THROTTLE_RETRIES = 2;
const THROTTLE_BACKOFF_MS = 1000;

const monthIndex = (d: Date) => d.getFullYear() * 12 + d.getMonth();

/** Whether Cost Explorer holds `month`: this month or one of the 13 before it. */
export function inCostExplorerRange(month: Date, now: Date = new Date()): boolean {
  const back = monthIndex(now) - monthIndex(month);
  return back >= 0 && back <= 13;
}

function isoDay(y: number, m: number): string {
  const d = new Date(y, m, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
}

function classify(err: unknown): CostExplorerError {
  const name = (err as { name?: string }).name ?? "";
  const message = err instanceof Error ? err.message : String(err);
  if (/no identity-based policy allows/i.test(message)) {
    return new CostExplorerError("bootstrap", BOOTSTRAP_PREDATES_COST_READ);
  }
  if (isCostRequestTimeout(err)) {
    return new CostExplorerError("other", COST_REQUEST_TIMEOUT_MESSAGE);
  }
  if (/not enabled for cost explorer/i.test(message)) {
    return new CostExplorerError("not-enabled", OPEN_COST_EXPLORER);
  }
  return new CostExplorerError("other", message || name || "Cost Explorer failed.");
}

export interface CostExplorerOptions extends CostClientOptions {
  now?: Date;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The month's unblended cost by Cost Explorer's service name, without tax,
 * credits, refunds and recurring fees. Null when Cost Explorer names no
 * service for the month, and for a month it does not hold, which costs no
 * request.
 */
export async function fetchCostExplorerCosts(
  creds: STSCredentials,
  month: Date,
  options: CostExplorerOptions = {},
): Promise<Record<string, number> | null> {
  const now = options.now ?? new Date();
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  if (!inCostExplorerRange(month, now)) return null;

  // Cost Explorer answers in us-east-1 only. The SDK's own retries stay off,
  // so every paid request is one this module chose to make. Each request
  // gives up after 20 seconds, which frees the `cost-explorer` lock.
  const client = new CostExplorerClient({
    region: "us-east-1",
    maxAttempts: 1,
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    },
    ...costRequestConfig(options),
  });
  const input = {
    TimePeriod: {
      Start: isoDay(month.getFullYear(), month.getMonth()),
      End: isoDay(month.getFullYear(), month.getMonth() + 1),
    },
    Granularity: "MONTHLY" as const,
    Metrics: ["UnblendedCost"],
    GroupBy: [{ Type: "DIMENSION" as const, Key: "SERVICE" }],
    Filter: {
      Not: { Dimensions: { Key: "RECORD_TYPE" as const, Values: LEFT_OUT_RECORD_TYPES } },
    },
  };

  const send = async (NextPageToken: string | undefined) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await client.send(
          new GetCostAndUsageCommand(NextPageToken ? { ...input, NextPageToken } : input),
        );
      } catch (err) {
        const throttled = (err as { name?: string }).name === "LimitExceededException";
        if (!throttled || attempt >= THROTTLE_RETRIES) throw classify(err);
        await sleep(THROTTLE_BACKOFF_MS * 2 ** attempt);
      }
    }
  };

  const raw: Record<string, number> = {};
  let token: string | undefined;
  for (let pages = 0; ; ) {
    const answer = await send(token);
    pages++;
    for (const period of answer.ResultsByTime ?? []) {
      for (const group of period.Groups ?? []) {
        const name = group.Keys?.[0];
        const amount = parseFloat(group.Metrics?.UnblendedCost?.Amount ?? "");
        if (name && !isNaN(amount)) raw[name] = (raw[name] ?? 0) + amount;
      }
    }
    token = answer.NextPageToken;
    if (!token) break;
    if (pages >= MAX_PAGES) {
      throw new CostExplorerError(
        "other",
        `Cost Explorer answered more than ${MAX_PAGES} pages for one month.`,
      );
    }
  }
  return Object.keys(raw).length > 0 ? raw : null;
}
