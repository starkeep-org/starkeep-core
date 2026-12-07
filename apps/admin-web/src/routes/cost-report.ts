import { costReportRefusal } from "@starkeep/admin-installer/cost-report";
import { readConfig } from "@starkeep/operator/config";
import { readCostReportSwitch } from "@starkeep/operator/costs";
import { updateChangesCloudCode } from "@starkeep/operator/deployment-state";
import { withAdmin } from "../lib/admin-auth";

/**
 * The deployment's cost report switch, as the signed-in admin: whether the
 * report is on, and the sentence a change to each value would meet, or null
 * where the change may run. The Costs section's "Cost report" switch asks
 * this before it offers a change, so a refusal starts no update
 * (CLOUD-SETUP-203). The check costs nothing. `codeDiffers` says whether the
 * update would also change the code the cloud runs, as the CLI's note before
 * the update does (F34, CLOUD-SETUP-210); a failed read of the cloud's code
 * counts as a difference, because the update deploys this checkout either way.
 *
 * A POST, although it changes nothing: admin-web's server lets a GET from
 * another site's page through, and this route mints the admin's AWS
 * credentials and calls AWS. Every route that acts as the admin in AWS is a
 * POST, so the server's `Origin` check refuses such a page first.
 */
export async function POST(_req: Request) {
  return withAdmin(async (admin) => {
    if (!admin.stackPrefix) {
      return Response.json({ error: "~/.starkeep/config.json names no stack" }, { status: 409 });
    }
    try {
      const check = await readCostReportSwitch({
        creds: admin.stsCredentials,
        stackPrefix: admin.stackPrefix,
        region: admin.region,
      });
      const codeDiffers = await updateChangesCloudCode(readConfig() ?? {}, admin).catch(
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.warn("[api/costs/report] could not compare the cloud's code", { message });
          return true;
        },
      );
      return Response.json({
        on: check.on,
        refusals: {
          on: costReportRefusal(check, "on")?.message ?? null,
          off: costReportRefusal(check, "off")?.message ?? null,
        },
        codeDiffers,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[api/costs/report] error", { message });
      return Response.json({ error: message }, { status: 500 });
    }
  });
}
