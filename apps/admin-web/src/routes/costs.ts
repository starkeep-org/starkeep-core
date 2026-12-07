import { readCosts } from "@starkeep/operator/costs";
import { withAdmin } from "../lib/admin-auth";

/**
 * Month-to-date cost by service and its month-end projection, as the signed-in
 * admin. With the deployment's cost report off, only `{ ask: true }` may spend
 * a Cost Explorer request; opening and refreshing the dashboard send no `ask`,
 * and answer from the six-hour cache or with `needs-ask`.
 */
export async function POST(req: Request) {
  return withAdmin(async (admin) => {
    if (!admin.stackPrefix) {
      return Response.json({ error: "~/.starkeep/config.json names no stack" }, { status: 409 });
    }
    const body = (await req.json().catch(() => ({}))) as { ask?: unknown } | null;
    try {
      const answer = await readCosts({
        creds: admin.stsCredentials,
        stackPrefix: admin.stackPrefix,
        region: admin.region,
        ask: body?.ask === true,
      });
      if (answer.kind === "error" && answer.error === "other") {
        console.error("[api/costs] Cost Explorer error", { message: answer.message });
      }
      return Response.json(answer);
    } catch (err) {
      const name = err instanceof Error ? err.name : "unknown";
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as Record<string, unknown>)?.Code ?? (err as Record<string, unknown>)?.code;
      console.error("[api/costs] error", { name, code, message });
      return Response.json({ error: `${name}: ${message}`, code }, { status: 500 });
    }
  });
}
