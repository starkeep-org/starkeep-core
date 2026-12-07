/**
 * The dashboard's Costs section: this month's cost by service and its
 * month-end projection.
 *
 * With the deployment's cost report on, the section reads the report, which
 * costs nothing to read. With the report off, it reads Cost Explorer, and AWS
 * charges $0.01 for each request: opening the section shows an answer from the
 * last six hours, shared with `starkeep cloud cost`, or else "Show costs",
 * and only that button asks. Both sources bill the whole AWS account.
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  asOfLabel,
  COST_EXPLORER_CONSOLE_URL,
  type CostsAnswer,
  type ServiceCost,
} from "@/lib/cost-projection";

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

  useEffect(() => {
    let live = true;
    setView({ state: "loading" });
    fetchCosts(false).then((v) => live && setView(v));
    return () => {
      live = false;
    };
  }, [refreshKey]);

  const showCosts = useCallback(async () => {
    setView({ state: "loading" });
    setView(await fetchCosts(true));
  }, []);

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
      <h2 className="text-lg font-medium">Costs</h2>
      {/* Both sources bill the whole AWS account, not the stack, so a number
          here can come from something Starkeep never created. */}
      <p className="text-xs text-muted-foreground">
        Includes both Starkeep and non-Starkeep service costs.
      </p>
      <div className="rounded-lg border bg-card p-4">{body}</div>
    </div>
  );
}
