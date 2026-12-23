import {
  DriveNotInstalledError,
  ID_BATCH,
  listCloudRecords,
  listRecords,
  type CloudRecord,
} from "../lib/drive-client";
import { cloudInfo, rowsFor } from "../lib/library-rows";

/** `GET /api/records?type=`: the library, each file with its sync state. */
export async function GET(req: Request): Promise<Response> {
  const type = new URL(req.url).searchParams.get("type") ?? undefined;
  try {
    // Local is required; cloud is best-effort so the view still renders when
    // the cloud is unconfigured or signed out.
    const [local, listed] = await Promise.all([
      listRecords(type),
      listCloudRecords(type)
        .then((records) => ({ records, error: null as string | null }))
        .catch((err: unknown) => ({
          records: [] as CloudRecord[],
          error: err instanceof Error ? err.message : String(err),
        })),
    ]);
    const cloudListed = new Map(listed.records.map((r) => [r.id, r]));
    const ids = [...new Set([...local.map((r) => r.id), ...cloudListed.keys()])];
    const { rows, cloud } = await rowsFor(ids, cloudListed);
    rows.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
    return Response.json({
      records: rows,
      cloud: listed.error === null ? cloud : cloudInfo(listed.error),
    });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * `POST /api/records/states { ids }`: the rows of these files as they are now.
 * The page asks it about files on screen that wait for their upload.
 */
export async function STATES(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as { ids?: unknown } | null;
  const ids = body?.ids;
  if (
    !Array.isArray(ids) ||
    ids.length > ID_BATCH ||
    !ids.every((id): id is string => typeof id === "string")
  ) {
    return Response.json({ error: `ids must list at most ${ID_BATCH} files` }, { status: 400 });
  }
  try {
    const { rows, cloud } = await rowsFor(ids);
    return Response.json({ records: rows, cloud });
  } catch (err) {
    return errorResponse(err);
  }
}

function errorResponse(err: unknown): Response {
  const status = err instanceof DriveNotInstalledError ? 503 : 502;
  return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status });
}
