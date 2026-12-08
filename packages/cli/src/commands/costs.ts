/**
 * `starkeep cloud cost`: the month's cost by service, as admin-web's Costs
 * section shows it. With the deployment's cost report on, the command reads
 * the report, which AWS delivers about once a day. With the report off, it
 * asks Cost Explorer through the six-hour cache it shares with admin-web.
 * Both sources bill the whole AWS account, not only the deployment.
 */
import {
  BOOTSTRAP_PREDATES_COST_READ,
  COST_REPORT_DENIED_MESSAGE,
  type CostReportCheck,
} from "@starkeep/admin-installer/cost-report";
import { readCostReportSwitch, readCosts, type ServiceCost } from "@starkeep/operator/costs";
import { readConfig } from "@starkeep/operator/config";
import { busySlotRefusal, RUN_SLOTS } from "@starkeep/operator/operation-runs";
import { adminCredentialsOrSignIn } from "../cloud";
import { stringFlag, type Command } from "../command";
import { CliError, usageError } from "../errors";
import type { Io } from "../io";
import { cloudUpdateNote, runCloudUpdate } from "./cloud-update";

/** The first day of the month `YYYY-MM` names, in local time. */
export function monthOf(text: string): Date {
  const match = /^(\d{4})-(\d{2})$/.exec(text);
  const month = match ? Number(match[2]) : 0;
  if (!match || month < 1 || month > 12) {
    throw usageError("--month takes a month as YYYY-MM, such as 2026-11.");
  }
  return new Date(Number(match[1]), month - 1, 1);
}

const dollars = (n: number) => `$${n.toFixed(2)}`;
const pad = (n: number) => String(n).padStart(2, "0");

/** A Cost Explorer answer's time: "14:05", with the date when it is from another day. */
export function asOfLabel(asOf: string, now: Date = new Date()): string {
  const at = new Date(asOf);
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay = at.toDateString() === now.toDateString();
  return sameDay
    ? time
    : `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`;
}

/** The table's lines: each service from the largest cost down, then the total. */
export function costLines(costs: ServiceCost[], projection: ServiceCost[] | null): string[] {
  const sorted = [...costs].sort((a, b) => b.amount - a.amount);
  const width = Math.max(7, ...sorted.map((c) => c.service.length)) + 2;
  const line = (label: string, amount: string, projected: string) =>
    `${label.padEnd(width)}${amount.padStart(13)}${projection ? projected.padStart(12) : ""}`;
  const projectedOf = (service: string) =>
    projection?.find((p) => p.service === service)?.amount ?? 0;
  const total = sorted.reduce((sum, c) => sum + c.amount, 0);
  const projectedTotal = (projection ?? []).reduce((sum, c) => sum + c.amount, 0);
  return [
    line("SERVICE", "MONTH-TO-DATE", "PROJECTED"),
    ...sorted.map((c) => line(c.service, dollars(c.amount), dollars(projectedOf(c.service)))),
    line("Total", dollars(total), dollars(projectedTotal)),
  ];
}

function cloudStackPrefix(): string {
  const stackPrefix = readConfig()?.stackPrefix;
  if (typeof stackPrefix !== "string") {
    throw new CliError("This computer has no cloud. Run `starkeep setup --cloud` first.");
  }
  return stackPrefix;
}

export const cloudCostCommand: Command = {
  name: "cloud cost",
  summary: "Show the month's cost by service",
  usage: "[--month YYYY-MM]",
  lane: "admin",
  flags: {
    month: {
      type: "string",
      description: "A past month, such as 2026-10 (default: this month).",
    },
  },
  details:
    "Reads the cost report while the deployment's report is on, and Cost Explorer while it\n" +
    "is off. Each Cost Explorer request costs $0.01, so this computer shares each answer with\n" +
    "Admin for six hours. Both sources bill the whole AWS account, so the table includes\n" +
    "services outside Starkeep. This month's costs come with a month-end projection.",
  async run(io, args) {
    const monthFlag = stringFlag(args, "month");
    const now = new Date();
    const month = monthFlag ? monthOf(monthFlag) : now;
    const current =
      month.getFullYear() === now.getFullYear() && month.getMonth() === now.getMonth();
    const stackPrefix = cloudStackPrefix();
    const admin = await adminCredentialsOrSignIn(io);
    const answer = await readCosts({
      creds: admin.stsCredentials,
      stackPrefix,
      region: admin.region,
      month,
      ask: true,
    });
    if (answer.kind === "error") throw new CliError(answer.message);
    const rows = answer.kind === "rows" ? answer : null;
    const asOf = "asOf" in answer ? answer.asOf : undefined;
    if (io.json) {
      io.event({
        type: "result",
        ok: true,
        data: {
          source: answer.source,
          ...(asOf ? { asOf } : {}),
          costs: rows?.costs ?? null,
          projection: rows?.projection ?? null,
        },
      });
      return;
    }
    io.print("Includes both Starkeep and non-Starkeep service costs.");
    io.print();
    const monthName = monthFlag ?? `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
    if (answer.kind === "not-arrived") {
      // Only this month's report is still on its way; a past month's never comes.
      io.print(
        current
          ? "Cost report configured — data arrives within 24 hours."
          : `No cost report covers ${monthName}.`,
      );
      return;
    }
    if (answer.kind !== "rows") {
      io.print(current ? "No cost data yet." : `No cost data for ${monthName}.`);
      return;
    }
    for (const text of costLines(answer.costs, answer.projection)) io.print(text);
    if (answer.asOf) {
      io.print();
      io.print(`As of ${asOfLabel(answer.asOf, now)}`);
    }
  },
};

/** The switch's state in a sentence, or the result a script reads. */
function finishReport(io: Io, costReport: "on" | "off", changed: boolean, text: string): void {
  if (io.json) {
    io.event({ type: "result", ok: true, data: { costReport, changed } });
    return;
  }
  io.print(text);
}

export const cloudCostReportCommand: Command = {
  name: "cloud cost report",
  summary: "Show the cost report's state, or turn it on or off",
  usage: "[on|off]",
  lane: "admin",
  flags: {},
  details:
    "With no argument, says whether the deployment's cost report is on and changes nothing.\n" +
    "With on or off, updates the cloud, which takes 10 to 20 minutes. The report is free,\n" +
    "and only some AWS accounts allow it. Turning it off keeps the billing bucket and the\n" +
    "report files already written. The update deploys this checkout's cloud data server.",
  async run(io, args) {
    const [value, ...extra] = args.positionals;
    if (extra.length > 0 || (value !== undefined && value !== "on" && value !== "off")) {
      throw usageError("cost report takes on, off, or nothing.");
    }
    const stackPrefix = cloudStackPrefix();
    const admin = await adminCredentialsOrSignIn(io);
    let check: CostReportCheck;
    try {
      check = await readCostReportSwitch({
        creds: admin.stsCredentials,
        stackPrefix,
        region: admin.region,
      });
    } catch (err) {
      if (value === undefined) throw err;
      // A change starts nothing on a failed check, in the dashboard's words
      // plus AWS's reason or the timeout sentence (CLOUD-SETUP-208).
      const reason = err instanceof Error ? err.message : String(err);
      throw new CliError(`Could not check the cost report: ${reason}`);
    }
    const current = check.on ? "on" : "off";
    if (value === undefined) {
      finishReport(io, current, false, `The cost report is ${current}.`);
      return;
    }
    if (check.bootstrapPredates) {
      throw new CliError(BOOTSTRAP_PREDATES_COST_READ, 1, "REFUSED");
    }
    if (value === current) {
      finishReport(io, current, false, `The cost report is already ${current}.`);
      return;
    }
    if (value === "on" && check.allowed === false) {
      throw new CliError(COST_REPORT_DENIED_MESSAGE, 1, "COST_REPORT_DENIED");
    }
    // A change never follows another caller's update, which carries no
    // costReport and would end in a false success (CLOUD-SETUP-209). This
    // early check skips the note; runCloud checks again where the run starts.
    const busy = busySlotRefusal(RUN_SLOTS["install-cloud-data-server"]);
    if (busy) throw new CliError(busy);
    const note = await cloudUpdateNote(io);
    if (note) {
      io.print(note);
      io.print();
    }
    await runCloudUpdate(
      io,
      `starkeep cloud cost report ${value}`,
      { costReport: value },
      { refuseRunning: true },
    );
    finishReport(io, value, true, `The cost report is ${value}.`);
  },
};
