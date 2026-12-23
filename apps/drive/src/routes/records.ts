import { DriveNotInstalledError, ID_BATCH } from "../lib/drive-client";
import { readPage, refreshPages, type Position, type Refresh } from "../lib/library-pages";
import { rowsFor } from "../lib/library-rows";

/** `GET /api/records?type=`: the library's first page, each file with its sync state. */
export function GET(req: Request): Promise<Response> {
  const type = new URL(req.url).searchParams.get("type") ?? undefined;
  return answer(() => readPage(type));
}

/**
 * `POST /api/records/more { type?, next }`: the page after the one that handed
 * out `next`. A POST, because `next` can hold more than an address may.
 */
export async function MORE(req: Request): Promise<Response> {
  const body = await jsonObject<{ type?: string; next?: Position }>(req);
  if (!body?.next) return refused("next must hold the position of the page before");
  return answer(() => readPage(body.type, body.next));
}

/** `POST /api/records/refresh`: what changed on an open page, as far back as it reaches. */
export async function REFRESH(req: Request): Promise<Response> {
  const body = await jsonObject<Refresh>(req);
  if (!Array.isArray(body?.shown) || !Array.isArray(body.onScreen)) {
    return refused("shown and onScreen must list the page's files");
  }
  return answer(() => refreshPages(body));
}

/**
 * `POST /api/records/states { ids }`: the rows of these files as they are now.
 * The page asks it about files on screen that wait for their upload.
 */
export async function STATES(req: Request): Promise<Response> {
  const ids = (await jsonObject<{ ids?: unknown }>(req))?.ids;
  if (
    !Array.isArray(ids) ||
    ids.length > ID_BATCH ||
    !ids.every((id): id is string => typeof id === "string")
  ) {
    return refused(`ids must list at most ${ID_BATCH} files`);
  }
  return answer(async () => {
    const { rows, cloud } = await rowsFor(ids);
    return { records: rows, cloud };
  });
}

async function jsonObject<T>(req: Request): Promise<T | null> {
  return (await req.json().catch(() => null)) as T | null;
}

function refused(error: string): Response {
  return Response.json({ error }, { status: 400 });
}

async function answer(read: () => Promise<object>): Promise<Response> {
  try {
    return Response.json(await read());
  } catch (err) {
    const status = err instanceof DriveNotInstalledError ? 503 : 502;
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status });
  }
}
