import { starkeepDir } from "@starkeep/app-client";
import { readDataServerState } from "@starkeep/operator/data-server-state";
import { serviceStatus } from "@starkeep/operator/service-control";

/**
 * A service's status. The local data server's also carries the state its
 * start left: an upgrade of its data in progress, or the upgrade's failure
 * (STA-295, MIGRATE-011, MIGRATE-014).
 */
export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) {
    return Response.json({ error: "id is required" }, { status: 400 });
  }
  const status = await serviceStatus(id);
  if (id !== "local-data-server") return Response.json(status);
  return Response.json({ ...status, dataServer: readDataServerState(starkeepDir()) });
}
