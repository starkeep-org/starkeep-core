/**
 * Move an installed cloud web app to its own address or to the shared address
 * (STA-95, APP-LIFE-292). The operation, `set-cloud-app-address`, stores the
 * choice and rewrites the edge's store entry; nothing deploys. It shares the
 * cloud app run slot with installs, so a move never races a deploy of the
 * same app.
 */
import { REPO_ROOT } from "@starkeep/operator/commands";
import { operationCommand } from "@starkeep/operator/operation-runs";
import { installerEnv } from "@starkeep/admin-installer/aws-env";
import { installStream } from "../lib/install-stream";
import { requireAdmin } from "../lib/admin-auth";

export async function POST(req: Request, { params }: { params: Promise<{ appId: string }> }) {
  const { appId } = await params;
  const body = (await req.json()) as {
    reattach?: boolean;
    resumeFrom?: string;
    address?: unknown;
  };
  if (body.reattach !== true && body.address !== "own" && body.address !== "shared") {
    return Response.json({ error: "address must be own or shared" }, { status: 400 });
  }
  const admin = body.reattach === true ? null : await requireAdmin();
  if (admin instanceof Response) return admin;
  const address = body.address as "own" | "shared";
  return installStream({
    key: "app",
    owner: `${appId} (address)`,
    noun: "move",
    ...operationCommand("set-cloud-app-address", { appId, address }),
    cwd: REPO_ROOT,
    env: admin
      ? installerEnv(
          {
            accessKeyId: admin.stsCredentials.accessKeyId,
            secretAccessKey: admin.stsCredentials.secretAccessKey,
            sessionToken: admin.stsCredentials.sessionToken,
          },
          admin.region,
        )
      : {},
    reattach: body.reattach === true,
    ...(typeof body.resumeFrom === "string" ? { resumeFrom: body.resumeFrom } : {}),
    failureMessage: (code) => `The move exited with code ${code}`,
    onSuccess: () => ({ event: "done", data: { appId } }),
  });
}
