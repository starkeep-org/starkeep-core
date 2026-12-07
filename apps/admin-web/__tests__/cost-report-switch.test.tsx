/**
 * @vitest-environment jsdom
 *
 * The Costs section's "Cost report" switch, against stubbed `/api/costs` and
 * `/api/costs/report` and a stubbed install stream. The switch reads its state
 * from the costs answer's source. Flipping it asks `/api/costs/report` first:
 * a refusal shows its sentence and the switch returns, with no dialog;
 * otherwise a dialog offers the change, and "Turn on" or "Turn off" runs the
 * cloud data server install with `{ costReport }`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/lib/operator-session", () => ({
  operatorSession: async () => ({ stackPrefix: "sk", region: "us-east-2", userSub: "sub-admin" }),
}));
type Outcome =
  | { kind: "done"; data: string }
  | { kind: "error"; message: string; tokenExpired: boolean; code?: string; status?: number };
const install = vi.hoisted(() => ({
  outcome: { kind: "done", data: "{}" } as Outcome,
  /** What `/api/costs` answers once the install has run. */
  after: null as Record<string, unknown> | null,
}));
const runInstallStream = vi.fn(
  async (_url: string, _body: Record<string, unknown>, opts: { onLine: (l: string) => void }) => {
    opts.onLine("Deploying…");
    if (install.after) answers.costs = install.after;
    return install.outcome;
  },
);
vi.mock("@/lib/install-stream-client", () => ({ runInstallStream }));

const answers = vi.hoisted(() => ({
  costs: {} as Record<string, unknown>,
  report: {} as Record<string, unknown> | Response,
  reportCalls: 0,
}));

const { CostsSection } = await import("../src/components/CostsSection");

const DENIED = "This AWS account does not allow cost reports.";
const BOOTSTRAP =
  "This deployment's bootstrap predates cost reads; run starkeep update --platform --bootstrap as the AWS account owner.";

const BUSY =
  "Another cloud install is running (cloud data server install). Try again once it ends.";

const CODE_DIFFERS = "The update also deploys this computer's code.";

const OFF = { kind: "needs-ask", source: "cost-explorer" };
const ON = {
  kind: "rows",
  source: "report",
  costs: [{ service: "Lambda", amount: 1 }],
  projection: null,
};
const NOT_ARRIVED = { kind: "not-arrived", source: "report" };

beforeEach(() => {
  runInstallStream.mockClear();
  install.outcome = { kind: "done", data: "{}" };
  install.after = null;
  answers.reportCalls = 0;
  answers.report = { on: false, refusals: { on: null, off: null } };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/costs") return Response.json(answers.costs);
      if (url === "/api/costs/report") {
        // A POST, so admin-web's server refuses another site's page.
        if (init?.method !== "POST") return Response.json({}, { status: 404 });
        answers.reportCalls++;
        return answers.report instanceof Response ? answers.report : Response.json(answers.report);
      }
      return Response.json({}, { status: 404 });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const theSwitch = () => screen.findByRole("switch", { name: "Cost report" });

async function isChecked(want: boolean) {
  await waitFor(async () =>
    expect((await theSwitch()).getAttribute("aria-checked")).toBe(String(want)),
  );
}

/** Close the update's output with its own button, not the dialog's corner X. */
async function closeRun() {
  const buttons = await screen.findAllByRole("button", { name: "Close" });
  const close = buttons.find((b) => b.getAttribute("data-slot") === "button")!;
  await waitFor(() => expect(close.hasAttribute("disabled")).toBe(false));
  await userEvent.click(close);
}

describe("the Cost report switch", () => {
  it("is on while the section reads the report, and off while it reads Cost Explorer", async () => {
    answers.costs = ON;
    render(<CostsSection refreshKey={0} />);
    await isChecked(true);
    cleanup();
    answers.costs = OFF;
    render(<CostsSection refreshKey={0} />);
    await isChecked(false);
    expect(answers.reportCalls).toBe(0);
  });

  it("asks before turning the report on, and Turn on runs the install with on (CLOUD-SETUP-202)", async () => {
    answers.costs = OFF;
    install.after = NOT_ARRIVED;
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await theSwitch());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Turn the cost report on");
    expect(dialog.textContent).toContain("The cloud update takes 10 to 20 minutes.");
    expect(answers.reportCalls).toBe(1);
    expect(runInstallStream).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(runInstallStream).toHaveBeenCalledOnce());
    expect(runInstallStream.mock.calls[0]![0]).toBe("/api/cloud-data-server/install");
    expect(runInstallStream.mock.calls[0]![1]).toEqual({ costReport: "on" });
    expect(await screen.findByText("Updating the cloud")).toBeTruthy();
    await screen.findByText("Deploying…");

    await closeRun();
    // The section reads the report from then on; the first delivery takes up to a day.
    expect(
      await screen.findByText("Cost report configured — data arrives within 24 hours."),
    ).toBeTruthy();
    await isChecked(true);
  });

  it("says the account does not allow the report, returns to off, and opens no dialog (CLOUD-SETUP-203)", async () => {
    answers.costs = OFF;
    answers.report = { on: false, refusals: { on: DENIED, off: null } };
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await theSwitch());
    expect(await screen.findByText(DENIED)).toBeTruthy();
    await isChecked(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(runInstallStream).not.toHaveBeenCalled();
  });

  it("asks before turning the report off, and Turn off runs the install with off (CLOUD-SETUP-204)", async () => {
    answers.costs = ON;
    answers.report = { on: true, refusals: { on: null, off: null } };
    install.after = OFF;
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await theSwitch());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Turn the cost report off");
    await userEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(runInstallStream).toHaveBeenCalledOnce());
    expect(runInstallStream.mock.calls[0]![1]).toEqual({ costReport: "off" });
    await closeRun();
    expect(await screen.findByRole("button", { name: "Show costs" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "AWS console" })).toBeTruthy();
    await isChecked(false);
  });

  it("says the account does not allow the report when the update's creation is refused, and stays off (CLOUD-SETUP-205)", async () => {
    answers.costs = OFF;
    install.outcome = {
      kind: "error",
      message: DENIED,
      tokenExpired: false,
      code: "COST_REPORT_DENIED",
    };
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await theSwitch());
    await userEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(runInstallStream).toHaveBeenCalledOnce());
    await closeRun();
    expect(await screen.findByText(DENIED)).toBeTruthy();
    await isChecked(false);
  });

  it("says another cloud install is running when the install route refuses the change, and returns the switch (CLOUD-SETUP-209)", async () => {
    answers.costs = OFF;
    install.outcome = { kind: "error", message: BUSY, tokenExpired: false, status: 409 };
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await theSwitch());
    await userEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(runInstallStream).toHaveBeenCalledOnce());
    await closeRun();
    expect(await screen.findByText(BUSY)).toBeTruthy();
    await isChecked(false);
  });

  it("says the update also deploys this computer's code when that code differs from the cloud's (F34, CLOUD-SETUP-210)", async () => {
    answers.costs = OFF;
    answers.report = { on: false, refusals: { on: null, off: null }, codeDiffers: true };
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await theSwitch());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("The cloud update takes 10 to 20 minutes.");
    expect(dialog.textContent).toContain(CODE_DIFFERS);
  });

  it("leaves the code sentence out when this computer runs the cloud's code", async () => {
    answers.costs = OFF;
    answers.report = { on: false, refusals: { on: null, off: null }, codeDiffers: false };
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await theSwitch());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("The cloud update takes 10 to 20 minutes.");
    expect(dialog.textContent).not.toContain(CODE_DIFFERS);
  });

  it("Cancel runs no install and returns the switch", async () => {
    answers.costs = OFF;
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await theSwitch());
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await isChecked(false);
    expect(runInstallStream).not.toHaveBeenCalled();
  });

  it("names the bootstrap update on a bootstrap that predates the read, with no dialog", async () => {
    answers.costs = ON;
    answers.report = { on: true, refusals: { on: BOOTSTRAP, off: BOOTSTRAP } };
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await theSwitch());
    expect(await screen.findByText(BOOTSTRAP)).toBeTruthy();
    await isChecked(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(runInstallStream).not.toHaveBeenCalled();
  });

  it("reloads the section without a dialog when the report already has the asked state", async () => {
    answers.costs = OFF;
    answers.report = { on: true, refusals: { on: null, off: null } };
    render(<CostsSection refreshKey={0} />);
    answers.costs = NOT_ARRIVED;
    await userEvent.click(await theSwitch());
    await isChecked(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(runInstallStream).not.toHaveBeenCalled();
  });

  it("says it could not check the report when the check fails, and returns the switch", async () => {
    answers.costs = OFF;
    answers.report = Response.json({ error: "boom" }, { status: 500 });
    render(<CostsSection refreshKey={0} />);
    await userEvent.click(await theSwitch());
    expect(await screen.findByText("Could not check the cost report.")).toBeTruthy();
    await isChecked(false);
    expect(runInstallStream).not.toHaveBeenCalled();
  });

  it("is absent while the section cannot read costs", async () => {
    answers.costs = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "x" }, { status: 500 })),
    );
    render(<CostsSection refreshKey={0} />);
    expect(await screen.findByText("Could not load cost data.")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
  });
});
