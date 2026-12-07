import { COST_REQUEST_TIMEOUT_MS, costReportRefusal } from "@starkeep/admin-installer/cost-report";
import { readConfig } from "@starkeep/operator/config";
import { readCostReportSwitch } from "@starkeep/operator/costs";
import { updateChangesCloudCode } from "@starkeep/operator/deployment-state";
import { withAdmin, type AdminCredentials } from "../lib/admin-auth";

/**
 * The deployment's cost report switch, as the signed-in admin: whether the
 * report is on, and the sentence a change to each value would meet, or null
 * where the change may run. The Costs section's "Cost report" switch asks
 * this before it offers a change, so a refusal starts no update
 * (CLOUD-SETUP-203). The check costs nothing. `codeDiffers` says whether the
 * update would also change the code the cloud runs, as the CLI's note before
 * the update does (F34, CLOUD-SETUP-210); a failed read of the cloud's code
 * counts as a difference, because the update deploys this checkout either way.
 * So does a comparison that does not answer within the cost reads' 20-second
 * bound: the Manager hop and the SSM read have no request timeout of their
 * own. The comparison runs beside the report check, so it adds no wait.
 *
 * A POST, although it changes nothing: admin-web's server lets a GET from
 * another site's page through, and this route mints the admin's AWS
 * credentials and calls AWS. Every route that acts as the admin in AWS is a
 * POST, so the server's `Origin` check refuses such a page first.
 */
/** Whether the update would change the cloud's code; true when that cannot be learned in time. */
async function codeDiffers(admin: AdminCredentials): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(
      () => fail(new Error("The cloud's code did not answer in time.")),
      COST_REQUEST_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([updateChangesCloudCode(readConfig() ?? {}, admin), late]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn("[api/costs/report] could not compare the cloud's code", { message });
    return true;
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(_req: Request) {
  return withAdmin(async (admin) => {
    if (!admin.stackPrefix) {
      return Response.json({ error: "~/.starkeep/config.json names no stack" }, { status: 409 });
    }
    try {
      const comparing = codeDiffers(admin);
      const check = await readCostReportSwitch({
        creds: admin.stsCredentials,
        stackPrefix: admin.stackPrefix,
        region: admin.region,
      });
      return Response.json({
        on: check.on,
        refusals: {
          on: costReportRefusal(check, "on")?.message ?? null,
          off: costReportRefusal(check, "off")?.message ?? null,
        },
        codeDiffers: await comparing,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[api/costs/report] error", { message });
      return Response.json({ error: message }, { status: 500 });
    }
  });
}
