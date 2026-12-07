/**
 * @vitest-environment jsdom
 *
 * The dashboard's Costs section, against a stubbed `/api/costs`: the report's
 * table, Cost Explorer's table with "As of", the "Show costs" button and the
 * "AWS console" link while the report is off, and each message. Opening the
 * section never asks Cost Explorer; only "Show costs" sends `ask: true`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { CostsSection } = await import("../src/components/CostsSection");

type Answer = Record<string, unknown>;

/** What `/api/costs` answers without `ask`, and with it. */
let onOpen: Answer | Response;
let onAsk: Answer | Response;
let asks: number;

const asOf = new Date(2026, 10, 10, 14, 5);

beforeEach(() => {
  asks = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 10, 16, 0));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== "/api/costs") return Response.json({}, { status: 404 });
      const body = JSON.parse(String(init?.body ?? "{}")) as { ask?: boolean };
      if (body.ask) asks++;
      const answer = body.ask ? onAsk : onOpen;
      return answer instanceof Response ? answer : Response.json(answer);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const lambdaAndS3 = {
  costs: [
    { service: "Lambda", amount: 1.2 },
    { service: "S3", amount: 0.3 },
    { service: "Aurora DSQL", amount: 0 },
  ],
  projection: [
    { service: "Lambda", amount: 3.6 },
    { service: "S3", amount: 0.9 },
    { service: "Aurora DSQL", amount: 0 },
  ],
};

function rowTexts(): string[][] {
  return screen
    .getAllByRole("row")
    .map((row) =>
      within(row)
        .queryAllByRole("cell")
        .map((c) => c.textContent ?? ""),
    )
    .filter((cells) => cells.length > 0);
}

describe("with the cost report on", () => {
  it("shows each service from the largest cost down, with the projection and the totals", async () => {
    onOpen = { kind: "rows", source: "report", ...lambdaAndS3 };
    render(<CostsSection refreshKey={0} />);
    expect(
      await screen.findByText("Includes both Starkeep and non-Starkeep service costs."),
    ).toBeTruthy();
    await screen.findByText("Lambda");
    expect(rowTexts()).toEqual([
      ["Lambda", "$1.20", "$3.60"],
      ["S3", "$0.30", "$0.90"],
      ["Aurora DSQL", "$0.00", "$0.00"],
      ["Total", "$1.50", "$4.50"],
    ]);
    expect(screen.queryByText(/^As of/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Show costs" })).toBeNull();
  });

  it("says the report has not arrived yet", async () => {
    onOpen = { kind: "not-arrived", source: "report" };
    render(<CostsSection refreshKey={0} />);
    expect(
      await screen.findByText("Cost report configured — data arrives within 24 hours."),
    ).toBeTruthy();
  });

  it("shows another service under its product code", async () => {
    onOpen = {
      kind: "rows",
      source: "report",
      costs: [{ service: "AmazonDynamoDB", amount: 0.4 }],
      projection: null,
    };
    render(<CostsSection refreshKey={0} />);
    expect(await screen.findByText("AmazonDynamoDB")).toBeTruthy();
  });
});

describe("with the cost report off", () => {
  beforeEach(() => {
    onOpen = { kind: "needs-ask", source: "cost-explorer" };
  });

  it("shows Show costs and the AWS console link, no table, and asks nothing on open", async () => {
    render(<CostsSection refreshKey={0} />);
    expect(await screen.findByRole("button", { name: "Show costs" })).toBeTruthy();
    const link = screen.getByRole("link", { name: "AWS console" });
    expect(link.getAttribute("href")).toBe(
      "https://console.aws.amazon.com/cost-management/home#/cost-explorer",
    );
    expect(screen.queryByRole("table")).toBeNull();
    expect(asks).toBe(0);
  });

  it("asks on Show costs, and shows the table with As of and the time of the request", async () => {
    onAsk = { kind: "rows", source: "cost-explorer", ...lambdaAndS3, asOf: asOf.toISOString() };
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await screen.findByRole("button", { name: "Show costs" }));
    await screen.findByText("Lambda");
    expect(asks).toBe(1);
    expect(rowTexts().at(-1)).toEqual(["Total", "$1.50", "$4.50"]);
    expect(screen.getByText("As of 14:05")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show costs" })).toBeNull();
  });

  it("shows a cached answer at once on open, with As of, without a request", async () => {
    onOpen = { kind: "rows", source: "cost-explorer", ...lambdaAndS3, asOf: asOf.toISOString() };
    render(<CostsSection refreshKey={0} />);
    expect(await screen.findByText("As of 14:05")).toBeTruthy();
    expect(asks).toBe(0);
  });

  it("shows a Cost Explorer service under the name the AWS console shows", async () => {
    onAsk = {
      kind: "rows",
      source: "cost-explorer",
      costs: [
        { service: "Amazon DynamoDB", amount: 0.4 },
        { service: "Lambda", amount: 0 },
      ],
      projection: null,
      asOf: asOf.toISOString(),
    };
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await screen.findByRole("button", { name: "Show costs" }));
    await screen.findByText("Amazon DynamoDB");
    expect(rowTexts().at(-1)?.slice(0, 2)).toEqual(["Total", "$0.40"]);
  });

  it("says No cost data yet when Cost Explorer holds nothing this month", async () => {
    onAsk = { kind: "no-data", source: "cost-explorer", asOf: asOf.toISOString() };
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await screen.findByRole("button", { name: "Show costs" }));
    expect(await screen.findByText("No cost data yet.")).toBeTruthy();
  });

  it.each([
    [
      "bootstrap",
      "This deployment's bootstrap predates the Cost Explorer read. Run `starkeep update --platform --bootstrap` with the AWS account owner's credentials.",
      "This deployment's bootstrap predates the Cost Explorer read. Run `starkeep update --platform --bootstrap` with the AWS account owner's credentials.",
    ],
    [
      "not-enabled",
      "Open Cost Explorer once in the AWS console.",
      "Open Cost Explorer once in the AWS console.",
    ],
    ["other", "Rate exceeded", "Could not load cost data."],
  ])("tells the %s error in place of a table", async (error, message, shown) => {
    onAsk = { kind: "error", source: "cost-explorer", error, message };
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await screen.findByRole("button", { name: "Show costs" }));
    expect(await screen.findByText(shown)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("failures", () => {
  it("asks to sign in on a 401", async () => {
    onOpen = Response.json({ code: "NOT_SIGNED_IN" }, { status: 401 });
    render(<CostsSection refreshKey={0} />);
    expect(await screen.findByText("Sign in to view cost data.")).toBeTruthy();
  });

  it("says Could not load cost data. on a failed read, and shows no table", async () => {
    onOpen = Response.json({ error: "AccessDenied: no" }, { status: 500 });
    render(<CostsSection refreshKey={0} />);
    expect(await screen.findByText("Could not load cost data.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
