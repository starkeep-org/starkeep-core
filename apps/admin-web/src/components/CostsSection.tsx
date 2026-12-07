/**
 * The dashboard's Costs section: this month's cost by service and its
 * month-end projection.
 *
 * With the deployment's cost report on, the section reads the report, which
 * costs nothing to read. With the report off, it reads Cost Explorer, and AWS
 * charges $0.01 for each request: opening the section shows an answer from the
 * last six hours, shared with `starkeep cloud cost`, or else "Show costs",
 * and only that button asks. Both sources bill the whole AWS account.
 *
 * The "Cost report" switch turns the report on or off with an update of the
 * cloud data server, as `starkeep cloud cost report on|off` does. It asks
 * `POST /api/costs/report` first, so an account that refuses the report, or a
 * bootstrap that predates the read, starts no update (CLOUD-SETUP-203). The
 * install route refuses a change while another cloud update runs, and the
 * section repeats that refusal beside the switch (CLOUD-SETUP-209).
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ACTION_OCCASIONAL } from "@/lib/action-colors";
import {
  asOfLabel,
  COST_EXPLORER_CONSOLE_URL,
  type CostReportSwitchAnswer,
  type CostsAnswer,
  type ServiceCost,
} from "@/lib/cost-projection";
import { runInstallStream } from "@/lib/install-stream-client";
import { operatorSession } from "@/lib/operator-session";
import { CommandOutput } from "./CommandOutput";

type View =
  | { state: "loading" }
  | { state: "not-signed-in" }
  | { state: "failed" }
  | { state: "answer"; answer: CostsAnswer };

const AUTH_CODES = new Set(["InvalidClientTokenId", "ExpiredTokenException"]);

async function fetchCosts(ask: boolean): Promise<View> {
  try {
    // The server acts as the signed-in admin; it answers 401 without one.
    const resp = await fetch("/api/costs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(ask ? { ask: true } : {}),
    });
    if (!resp.ok) {
      const body = (await resp.json().catch(() => ({}))) as { code?: string };
      const signIn = resp.status === 401 || AUTH_CODES.has(body.code ?? "");
      return { state: signIn ? "not-signed-in" : "failed" };
    }
    return { state: "answer", answer: (await resp.json()) as CostsAnswer };
  } catch {
    return { state: "failed" };
  }
}

type SwitchValue = "on" | "off";

/** The install's codes whose sentence the section repeats beside the switch. */
const REFUSAL_CODES = new Set(["COST_REPORT_DENIED", "REFUSED"]);

async function fetchReportSwitch(): Promise<CostReportSwitchAnswer | null> {
  try {
    const resp = await fetch("/api/costs/report", { method: "POST" });
    return resp.ok ? ((await resp.json()) as CostReportSwitchAnswer) : null;
  } catch {
    return null;
  }
}

function Message({ children }: { children: string }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

function CostTable({
  costs,
  projection,
}: {
  costs: ServiceCost[];
  projection: ServiceCost[] | null;
}) {
  const sorted = [...costs].sort((a, b) => b.amount - a.amount);
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Service</TableHead>
          <TableHead className="text-right">Month-to-date</TableHead>
          <TableHead className="text-right">Projected</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {sorted.map((row) => {
          const proj = projection?.find((p) => p.service === row.service);
          return (
            <TableRow key={row.service}>
              <TableCell>{row.service}</TableCell>
              <TableCell className="text-right">${row.amount.toFixed(2)}</TableCell>
              <TableCell className="text-right text-muted-foreground">
                ${(proj?.amount ?? 0).toFixed(2)}
              </TableCell>
            </TableRow>
          );
        })}
        <TableRow className="font-medium">
          <TableCell>Total</TableCell>
          <TableCell className="text-right">
            ${sorted.reduce((s, r) => s + r.amount, 0).toFixed(2)}
          </TableCell>
          <TableCell className="text-right text-muted-foreground">
            ${(projection ?? []).reduce((s, r) => s + r.amount, 0).toFixed(2)}
          </TableCell>
        </TableRow>
      </TableBody>
    </Table>
  );
}

export function CostsSection({ refreshKey }: { refreshKey: number }) {
  const [view, setView] = useState<View>({ state: "loading" });
  /** Whether the report is on, from the last answer; null hides the switch. */
  const [reportOn, setReportOn] = useState<boolean | null>(null);
  /** The value the switch shows while a change is checked or confirmed. */
  const [pending, setPending] = useState<SwitchValue | null>(null);
  const [confirm, setConfirm] = useState<SwitchValue | null>(null);
  /** Whether the confirmed update would also change the code the cloud runs. */
  const [codeDiffers, setCodeDiffers] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [run, setRun] = useState<{
    lines: string[];
    status: "running" | "success" | "failure";
  } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const show = useCallback((v: View) => {
    setView(v);
    setReportOn(v.state === "answer" ? v.answer.source === "report" : null);
  }, []);

  useEffect(() => {
    let live = true;
    setView({ state: "loading" });
    fetchCosts(false).then((v) => live && show(v));
    return () => {
      live = false;
    };
  }, [refreshKey, reloadKey, show]);

  const showCosts = useCallback(async () => {
    setView({ state: "loading" });
    show(await fetchCosts(true));
  }, [show]);

  /** Check the asked change; offer it in a dialog only when it may run. */
  async function flip(wanted: SwitchValue) {
    setNotice(null);
    setPending(wanted);
    const check = await fetchReportSwitch();
    if (!check) {
      setNotice("Could not check the cost report.");
      setPending(null);
      return;
    }
    const refusal = check.refusals[wanted];
    if (refusal) {
      setNotice(refusal);
      setPending(null);
      return;
    }
    if (check.on === (wanted === "on")) {
      // The section was out of date; the report already has the asked state.
      setPending(null);
      setReloadKey((k) => k + 1);
      return;
    }
    setCodeDiffers(check.codeDiffers === true);
    setConfirm(wanted);
  }

  function cancel() {
    setConfirm(null);
    setPending(null);
  }

  async function change(value: SwitchValue) {
    setConfirm(null);
    setRun({ lines: [], status: "running" });
    const fail = (message: string) =>
      setRun((r) => (r ? { lines: [...r.lines, `Error: ${message}`], status: "failure" } : r));
    try {
      await operatorSession();
      const outcome = await runInstallStream(
        "/api/cloud-data-server/install",
        { costReport: value },
        { onLine: (line) => setRun((r) => (r ? { ...r, lines: [...r.lines, line] } : r)) },
      );
      if (outcome.kind === "done") {
        setRun((r) => (r ? { ...r, status: "success" } : r));
      } else {
        fail(outcome.message);
        // A 409 is the route's refusal while another cloud update runs (CLOUD-SETUP-209).
        if (REFUSAL_CODES.has(outcome.code ?? "") || outcome.status === 409) {
          setNotice(outcome.message);
        }
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    setPending(null);
    setReloadKey((k) => k + 1);
  }

  const switchOn = pending ? pending === "on" : reportOn === true;

  let body;
  if (view.state === "loading") {
    body = (
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-3/4" />
      </div>
    );
  } else if (view.state === "not-signed-in") {
    body = <Message>Sign in to view cost data.</Message>;
  } else if (view.state === "failed") {
    body = <Message>Could not load cost data.</Message>;
  } else {
    const { answer } = view;
    switch (answer.kind) {
      case "rows":
        body = (
          <div className="flex flex-col gap-2">
            <CostTable costs={answer.costs} projection={answer.projection} />
            {answer.asOf && (
              <p className="text-xs text-muted-foreground">As of {asOfLabel(answer.asOf)}</p>
            )}
          </div>
        );
        break;
      case "not-arrived":
        body = <Message>Cost report configured — data arrives within 24 hours.</Message>;
        break;
      case "no-data":
        body = <Message>No cost data yet.</Message>;
        break;
      case "needs-ask":
        body = (
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={showCosts}>
              Show costs
            </Button>
            <a
              href={COST_EXPLORER_CONSOLE_URL}
              target="_blank"
              rel="noreferrer"
              className="text-sm underline underline-offset-4"
            >
              AWS console
            </a>
          </div>
        );
        break;
      case "error":
        body = (
          <Message>
            {answer.error === "other" ? "Could not load cost data." : answer.message}
          </Message>
        );
        break;
    }
  }

  return (
    <div id="costs" className="flex flex-col gap-2 scroll-mt-4">
      <div className="flex items-center justify-between gap-4">
        <h2 className="text-lg font-medium">Costs</h2>
        {reportOn !== null && (
          <label className="flex items-center gap-2 text-sm">
            Cost report
            <Switch
              checked={switchOn}
              disabled={pending !== null || run?.status === "running"}
              onCheckedChange={(checked) => void flip(checked ? "on" : "off")}
            />
          </label>
        )}
      </div>
      {/* Both sources bill the whole AWS account, not the stack, so a number
          here can come from something Starkeep never created. */}
      <p className="text-xs text-muted-foreground">
        Includes both Starkeep and non-Starkeep service costs.
      </p>
      {notice && <Message>{notice}</Message>}
      <div className="rounded-lg border bg-card p-4">{body}</div>

      {/* The change runs a 10 to 20 minute update that also deploys this
          checkout's cloud data server, so it asks first, and says so when that
          code differs from the cloud's (F34). */}
      <Dialog open={confirm !== null} onOpenChange={(open) => !open && cancel()}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Turn the cost report {confirm}</DialogTitle>
          </DialogHeader>
          <p className="text-sm">The cloud update takes 10 to 20 minutes.</p>
          {codeDiffers && (
            <p className="text-sm">The update also deploys this computer&apos;s code.</p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={cancel}>
              Cancel
            </Button>
            <Button className={ACTION_OCCASIONAL} onClick={() => confirm && void change(confirm)}>
              Turn {confirm}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={run !== null}
        onOpenChange={(open) => !open && run?.status !== "running" && setRun(null)}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Updating the cloud</DialogTitle>
          </DialogHeader>
          {run && <CommandOutput lines={run.lines} status={run.status} className="h-96" />}
          <div className="flex justify-end">
            <Button disabled={run?.status === "running"} onClick={() => setRun(null)}>
              Close
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
