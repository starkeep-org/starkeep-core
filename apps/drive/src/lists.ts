/**
 * Drive's two paged lists as the page reads them: the library and the Trash.
 */

import type { ShareableRecord } from "@/PublicLinks";
import type { PagedSource } from "@/usePagedList";

export interface DriveRecord extends ShareableRecord {
  type?: string;
  origin_app_id?: string;
  version?: number;
  updated_at?: string;
  mime_type?: string | null;
  object_storage_key?: string | null;
  known_here: boolean;
}

export interface CloudInfo {
  configured: boolean;
  available: boolean;
  filesStayHere?: boolean;
  error?: string | null;
}

export interface LibraryMore {
  /** Where the list continues, handed back to the server unread. Null at the end. */
  next: unknown;
  /** Every file changed at this time or later is in the list. Null for all files. */
  through: string | null;
  /** Where the list continues once the cloud answers again, after an end without it. */
  resume: unknown;
  cloud: CloudInfo | null;
}

interface LibraryPage {
  records?: DriveRecord[];
  next?: unknown;
  through?: string | null;
  resume?: unknown;
  cloud?: CloudInfo;
}

async function read<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(
    path,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const d = (await r.json()) as T & { error?: string };
  if (!r.ok) throw new Error(d.error ?? `${r.status}`);
  return d;
}

/** The files whose rows are on screen now. */
export function idsOnScreen(): string[] {
  return [...document.querySelectorAll<HTMLElement>("tr[data-record-id]")]
    .filter((tr) => {
      const { top, bottom } = tr.getBoundingClientRect();
      return bottom >= 0 && top <= window.innerHeight;
    })
    .map((tr) => tr.dataset["recordId"]!);
}

/** Most recently changed first. Rows of one moment keep their order. */
function newestFirst(rows: DriveRecord[]): DriveRecord[] {
  return rows.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
}

/** The list reaches as far back as the page that went furthest. Null is the whole library. */
function furthest(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return null;
  return a < b ? a : b;
}

export function librarySource(type: string | null): PagedSource<DriveRecord, LibraryMore> {
  const filter = type === null ? {} : { type };
  const more = (d: LibraryPage): LibraryMore => ({
    next: d.next ?? null,
    through: d.through ?? null,
    resume: d.resume ?? null,
    cloud: d.cloud ?? null,
  });
  return {
    async first() {
      const qs = type === null ? "" : `?type=${encodeURIComponent(type)}`;
      const d = await read<LibraryPage>(`/api/records${qs}`);
      return { rows: d.records ?? [], more: more(d) };
    },
    async next(list) {
      if (list.more.next === null) return list;
      const d = await read<LibraryPage>("/api/records/more", { ...filter, next: list.more.next });
      const loaded = new Set(list.rows.map((r) => r.id));
      return {
        rows: newestFirst([...list.rows, ...(d.records ?? []).filter((r) => !loaded.has(r.id))]),
        more: { ...more(d), through: furthest(list.more.through, d.through ?? null) },
      };
    },
    async refresh({ rows, more }) {
      const d = await read<{
        records: DriveRecord[];
        gone: string[];
        next: unknown;
        cloud: CloudInfo;
      }>("/api/records/refresh", {
        ...filter,
        next: more.next,
        through: more.through,
        shown: rows.map((r) => ({
          id: r.id,
          version: r.version,
          updated_at: r.updated_at,
          known_here: r.known_here,
        })),
        onScreen: idsOnScreen(),
      });
      const replaced = new Set([...d.gone, ...d.records.map((r) => r.id)]);
      const resumes = d.next === null && d.cloud.available;
      return {
        rows: newestFirst([...rows.filter((r) => !replaced.has(r.id)), ...d.records]),
        more: {
          ...more,
          next: resumes ? more.resume : d.next,
          resume: resumes ? null : more.resume,
          cloud: d.cloud,
        },
      };
    },
  };
}

/** The rows of the given files as they are now, in a list that otherwise stays. */
export async function withStatesOf(
  ids: string[],
  { rows, more }: { rows: DriveRecord[]; more: LibraryMore },
): Promise<{ rows: DriveRecord[]; more: LibraryMore }> {
  const d = await read<{ records: DriveRecord[]; cloud: CloudInfo }>("/api/records/states", {
    ids,
  });
  const fresh = new Map(d.records.map((r) => [r.id, r]));
  return { rows: rows.map((r) => fresh.get(r.id) ?? r), more: { ...more, cloud: d.cloud } };
}

export interface TrashedRecord {
  id: string;
  type?: string;
  category?: string;
  size_bytes?: number | null;
  original_filename?: string | null;
  deleted_at?: string | null;
  /** When the reaper becomes free to reclaim the bytes; null when unknown. */
  deletes_at: string | null;
}

export interface TrashPolicy {
  retention_days: number | null;
  default_retention_days: number;
  knows_library_value: boolean;
}

export interface TrashMore {
  next: string | null;
  through: string | null;
  policy: TrashPolicy | null;
}

export const trashSource: PagedSource<TrashedRecord, TrashMore> = {
  first: () => trashPage(""),
  async next(list) {
    if (list.more.next === null) return list;
    const page = await trashPage(`?${new URLSearchParams({ page_token: list.more.next })}`);
    const loaded = new Set(list.rows.map((r) => r.id));
    return { ...page, rows: [...list.rows, ...page.rows.filter((r) => !loaded.has(r.id))] };
  },
  async refresh(list) {
    const { through } = list.more;
    const page = await trashPage(`?${new URLSearchParams({ through: through ?? "" })}`);
    return { rows: page.rows, more: { ...list.more, policy: page.more.policy } };
  },
};

async function trashPage(query: string): Promise<{ rows: TrashedRecord[]; more: TrashMore }> {
  const d = await read<{
    records?: TrashedRecord[];
    policy?: TrashPolicy;
    next?: string | null;
    through?: string | null;
  }>(`/api/trash${query}`);
  return {
    rows: d.records ?? [],
    more: { next: d.next ?? null, through: d.through ?? null, policy: d.policy ?? null },
  };
}
