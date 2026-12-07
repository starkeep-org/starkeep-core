/**
 * The Costs section's data, as `/api/costs` answers it. `@starkeep/operator/costs`
 * picks the source, labels the rows and computes the month-end projection on
 * the server; these types mirror its `ServiceCost` and `CostsAnswer`, because
 * the browser bundle may import no server module.
 */
export interface ServiceCost {
  service: string;
  amount: number;
}

export type CostsAnswer =
  | {
      kind: "rows";
      source: "report" | "cost-explorer";
      costs: ServiceCost[];
      projection: ServiceCost[] | null;
      asOf?: string;
    }
  | { kind: "not-arrived"; source: "report" }
  | { kind: "needs-ask"; source: "cost-explorer" }
  | { kind: "no-data"; source: "cost-explorer"; asOf?: string }
  | {
      kind: "error";
      source: "cost-explorer";
      error: "bootstrap" | "not-enabled" | "other";
      message: string;
    };

/**
 * `/api/costs/report`'s answer: whether the deployment's cost report is on,
 * and the sentence a change to each value would meet, or null where the
 * change may run.
 */
export interface CostReportSwitchAnswer {
  on: boolean;
  refusals: { on: string | null; off: string | null };
  /** Whether the update would also change the code the cloud runs. */
  codeDiffers: boolean;
}

/** The AWS console's Cost Explorer page, which the section links to. */
export const COST_EXPLORER_CONSOLE_URL =
  "https://console.aws.amazon.com/cost-management/home#/cost-explorer";

const pad = (n: number) => String(n).padStart(2, "0");

/** A Cost Explorer answer's time: "14:05", with the date when it is from another day. */
export function asOfLabel(asOf: string, now: Date = new Date()): string {
  const at = new Date(asOf);
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return at.toDateString() === now.toDateString()
    ? time
    : `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`;
}
