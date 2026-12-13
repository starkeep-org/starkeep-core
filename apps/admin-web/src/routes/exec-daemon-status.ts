import { starkeepDir } from "@starkeep/app-client";
import { readDataServerState } from "@starkeep/operator/data-server-state";
import { repoRoot } from "@starkeep/operator/repo-root";
import { serviceStatus } from "@starkeep/operator/service-control";
import { staleInCheckout } from "@starkeep/operator/service-freshness";

/**
 * A service's status. The local data server's also carries the state its
 * start left: an upgrade of its data in progress, or the upgrade's failure
 * (STA-295, MIGRATE-011, MIGRATE-014). The data server's and Drive's carry
 * `stale` when they run older code than this checkout (STA-392, LDS-172).
 */
export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) {
    return Response.json({ error: "id is required" }, { status: 400 });
  }
  const status = await serviceStatus(id);
  if (id !== "local-data-server" && id !== "drive") return Response.json(status);
  const stale = status.running && staleInCheckout(id, repoRoot());
  if (id === "drive") return Response.json({ ...status, stale });
  return Response.json({ ...status, stale, dataServer: readDataServerState(starkeepDir()) });
}
