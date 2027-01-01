import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fileLinkHref, type SyncStatus } from "@/lib/file-link";
import {
  idsOnScreen,
  librarySource,
  trashSource,
  withStatesOf,
  type DriveRecord,
  type TrashedRecord,
  type TrashPolicy,
} from "@/lists";
import {
  LinksView,
  ShareLinkDialog,
  shareBlockedReason,
  type CloudAvailability,
  type PublicLinksState,
} from "@/PublicLinks";
import { usePagedList } from "@/usePagedList";

interface DriveTypeSummary {
  record_type: string;
  count: number;
}

/** Which part of the library is on screen: what is here, what has gone, or what is shared. */
type View = "library" | "trash" | "links";

const SYNC_LABEL: Record<SyncStatus, string> = {
  "local-only": "Local only",
  "not-in-cloud-yet": "Not in the cloud yet",
  synced: "Synced",
  "modified-locally": "Modified locally",
  "cloud-only": "Cloud only",
  unknown: "Unknown",
};

/** The states that a finished upload, or a cloud that answers again, changes. */
const WAITING: ReadonlySet<SyncStatus> = new Set([
  "local-only",
  "not-in-cloud-yet",
  "modified-locally",
  "unknown",
]);

/** How often an open page asks the cloud again about waiting files on screen. */
const RECHECK_MS = 30_000;

/** The server's limit of files per question about their states. */
const STATES_LIMIT = 100;

/** The cloud's archive state, beside the sync status, when the original is not readable now. */
const ARCHIVE_LABEL: Partial<Record<CloudAvailability, string>> = {
  archived: "Archived",
  restoring: "Restoring",
};

function formatBytes(n: number | null): string {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** "in 12 days", or "any time now" once the window has passed. */
function untilDeletion(iso: string): string {
  const days = Math.ceil((Date.parse(iso) - Date.now()) / (24 * 60 * 60 * 1000));
  if (Number.isNaN(days)) return "—";
  if (days <= 0) return "any time now";
  if (days === 1) return "tomorrow";
  return `in ${days} days`;
}

export function App() {
  const [types, setTypes] = useState<DriveTypeSummary[]>([]);
  const [activeType, setActiveType] = useState<string | null>(null);
  const [view, setView] = useState<View>("library");
  const library = usePagedList(useMemo(() => librarySource(activeType), [activeType]));
  const trash = usePagedList(trashSource);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [links, setLinks] = useState<PublicLinksState | null>(null);
  const [sharing, setSharing] = useState<DriveRecord | null>(null);

  const records = library.list?.rows ?? [];
  const cloud = library.list?.more.cloud ?? null;
  // The Links view shows no list of its own that could load or fail here.
  const { loading, error } =
    view === "links" ? { loading: false, error: null } : view === "trash" ? trash : library;

  const loadLinks = useCallback(() => {
    fetch("/api/public-links")
      .then((r) => r.json())
      .then((d: PublicLinksState) => setLinks(d))
      .catch((e: unknown) =>
        setLinks({ available: false, reason: e instanceof Error ? e.message : String(e) }),
      );
  }, []);

  /** Count the types. Calls that arrive during a count share one more count after it. */
  const typesCount = useRef<"idle" | "running" | "again">("idle");
  const loadTypes = useCallback(() => {
    if (typesCount.current !== "idle") {
      typesCount.current = "again";
      return;
    }
    typesCount.current = "running";
    fetch("/api/types")
      .then((r) => r.json())
      .then((d: { types?: DriveTypeSummary[]; error?: string }) => {
        if (d.types) setTypes(d.types);
      })
      .catch(() => {})
      .finally(() => {
        const again = typesCount.current === "again";
        typesCount.current = "idle";
        if (again) loadTypes();
      });
  }, []);

  /**
   * Ask the cloud again about the files on screen that wait for their upload. A
   * cloud that did not answer last time can change more than those.
   */
  const { update: updateLibrary, refresh: refreshLibrary } = library;
  const recheck = useCallback(() => {
    if (view !== "library" || !cloud?.configured || document.visibilityState === "hidden") return;
    if (!cloud.available) {
      refreshLibrary();
      return;
    }
    const waiting = new Set(records.filter((r) => WAITING.has(r.sync_status)).map((r) => r.id));
    const ids = idsOnScreen()
      .filter((id) => waiting.has(id))
      .slice(0, STATES_LIMIT);
    if (ids.length > 0) updateLibrary((list) => withStatesOf(ids, list));
  }, [view, cloud, records, refreshLibrary, updateLibrary]);

  const { load: loadLibrary } = library;
  const { load: loadTrash, refresh: refreshTrash, setError: setTrashError } = trash;

  const restore = useCallback(
    (id: string) => {
      setRestoring(id);
      setTrashError(null);
      fetch(`/api/trash/${encodeURIComponent(id)}/restore`, { method: "POST" })
        .then(async (r) => {
          const d = (await r.json()) as { error?: string };
          if (!r.ok) throw new Error(d.error ?? `${r.status}`);
          // Both halves move: the item leaves the Trash and rejoins the library.
          refreshTrash();
          loadTypes();
        })
        .catch((e: unknown) => setTrashError(e instanceof Error ? e.message : String(e)))
        .finally(() => setRestoring(null));
    },
    [refreshTrash, setTrashError, loadTypes],
  );

  useEffect(() => {
    loadTypes();
  }, [loadTypes]);

  useEffect(() => {
    if (view === "trash") loadTrash();
    if (view === "library") loadLibrary();
  }, [view, loadLibrary, loadTrash]);

  // Whether Drive may make links decides the row buttons, so the list loads
  // with the page rather than with the Links view.
  useEffect(() => {
    loadLinks();
  }, [loadLinks]);

  // Live updates: subscribe to the LDS /events stream (proxied same-origin at
  // /api/events) and refresh on each kick, so a record added underneath the
  // page — by another app or the watcher — appears without a manual reload.
  // A ref keeps one EventSource for the page's lifetime instead of reconnecting
  // every time the type filter changes the loaders' identity.
  const onKick = () => {
    loadTypes();
    // Only the half on screen: a kick is payload-less, so the page re-reads
    // whichever list the person is looking at rather than both.
    if (view === "trash") trash.refresh();
    if (view === "library") library.refresh();
  };
  const onKickRef = useRef(onKick);
  onKickRef.current = onKick;
  const recheckRef = useRef(recheck);
  recheckRef.current = recheck;

  useEffect(() => {
    const timer = setInterval(() => recheckRef.current(), RECHECK_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const es = new EventSource("/api/events");
    es.onmessage = () => onKickRef.current();
    // The browser auto-reconnects an SSE source on transient errors; nothing to
    // do here beyond letting it.
    return () => es.close();
  }, []);

  return (
    <main>
      <h1>Starkeep Drive</h1>
      <p className="subtitle">
        Everything you own across all your apps — including data from apps that aren&apos;t
        cloud-installed. Each row shows whether it lives only on this device, only in the cloud, or
        is synced to both. The Trash lists what you have deleted, when each item goes for good, and
        lets you put one back. Links lists the files you have shared with a public link.
      </p>

      {cloud?.filesStayHere ? (
        <div className="notice" style={{ marginBottom: 16 }}>
          {cloud.error}
        </div>
      ) : (
        cloud &&
        !cloud.available && (
          <div className="notice warn">
            Showing local data only — cloud view unavailable
            {cloud.error ? `: ${cloud.error}` : "."}
          </div>
        )
      )}

      <div className="toolbar">
        <button
          className={`chip${view === "library" ? " active" : ""}`}
          onClick={() => setView("library")}
        >
          Library
        </button>
        <button
          className={`chip${view === "trash" ? " active" : ""}`}
          onClick={() => setView("trash")}
        >
          Trash
        </button>
        <button
          className={`chip${view === "links" ? " active" : ""}`}
          onClick={() => {
            setView("links");
            loadLinks();
          }}
        >
          Links
        </button>
      </div>

      {view === "library" && (
        <div className="toolbar">
          <button
            className={`chip${activeType === null ? " active" : ""}`}
            onClick={() => setActiveType(null)}
          >
            All
          </button>
          {types.map((t) => (
            <button
              key={t.record_type}
              className={`chip${activeType === t.record_type ? " active" : ""}`}
              onClick={() => setActiveType(t.record_type)}
            >
              {t.record_type} ({t.count})
            </button>
          ))}
        </div>
      )}

      {error && <div className="notice error">Couldn&apos;t load records: {error}</div>}

      {!error && loading && <div className="notice">Loading…</div>}

      {view === "trash" && !error && !loading && (
        <>
          <TrashView
            records={trash.list?.rows ?? []}
            policy={trash.list?.more.policy ?? null}
            restoring={restoring}
            onRestore={restore}
          />
          {trash.list?.more.next && (
            <MoreRows list={trash.list} error={trash.moreError} onReach={trash.loadMore} />
          )}
        </>
      )}

      {view === "links" && !error && !loading && (
        <LinksView state={links} records={records} onChanged={loadLinks} />
      )}

      {sharing && (
        <ShareLinkDialog
          record={sharing}
          mayPublish={links?.available === true && links.mayPublish}
          onClose={() => setSharing(null)}
          onCreated={loadLinks}
        />
      )}

      {view === "library" && !error && !loading && records.length === 0 && (
        <div className="notice">No files yet.</div>
      )}

      {view === "library" && !error && !loading && records.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Sync</th>
              <th>Category</th>
              <th>Type</th>
              <th>Name</th>
              <th>From (origin app)</th>
              <th>Size</th>
              <th>Updated</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {records.map((r) => {
              // The Name links through to the bytes only when the file is on
              // this device; fileLinkHref returns null for cloud-only rows and
              // records with no attached object. (See @/lib/file-link.)
              const name = r.original_filename ?? r.id;
              const href = fileLinkHref(r);
              const archive = r.cloud_availability
                ? ARCHIVE_LABEL[r.cloud_availability]
                : undefined;
              const blocked = links && !links.available ? links.reason : shareBlockedReason(r);
              return (
                <tr key={r.id} data-record-id={r.id}>
                  <td>
                    <span className={`badge ${r.sync_status}`}>{SYNC_LABEL[r.sync_status]}</span>
                    {archive && <span className="badge archived">{archive}</span>}
                  </td>
                  <td>{r.category ?? "—"}</td>
                  <td>{r.type || "—"}</td>
                  <td title={name}>
                    {href ? (
                      <a href={href} target="_blank" rel="noopener noreferrer">
                        {name}
                      </a>
                    ) : (
                      name
                    )}
                  </td>
                  <td>
                    <span className="origin">{r.origin_app_id ?? "—"}</span>
                  </td>
                  <td>{formatBytes(r.size_bytes ?? null)}</td>
                  <td>{r.updated_at ? new Date(r.updated_at).toLocaleString() : "—"}</td>
                  <td>
                    <button
                      className="row-action"
                      disabled={blocked !== null}
                      title={blocked ?? undefined}
                      onClick={() => setSharing(r)}
                    >
                      Share link…
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {view === "library" && !error && !loading && library.list?.more.next != null && (
        <MoreRows list={library.list} error={library.moreError} onReach={library.loadMore} />
      )}
    </main>
  );
}

/** How far below the screen the next page starts to load, so that scrolling rarely waits. */
const MORE_MARGIN = "800px";

/**
 * The end of a list that has more rows. It asks for the next page once it comes
 * near the screen, and again for each list that still leaves it there.
 */
function MoreRows({
  list,
  error,
  onReach,
}: {
  list: unknown;
  error: string | null;
  onReach: () => void;
}) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error !== null || !end.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onReach();
      },
      { rootMargin: MORE_MARGIN },
    );
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [list, error, onReach]);

  return (
    <div ref={end} className={`more-rows${error === null ? "" : " error"}`}>
      {error === null ? (
        "Loading more…"
      ) : (
        <>
          <span title={error}>Couldn&apos;t load more.</span>{" "}
          <button className="row-action" onClick={onReach}>
            Try again
          </button>
        </>
      )}
    </div>
  );
}

/**
 * The Trash: what has been deleted, when each item goes for good, and the way back.
 *
 * The date is the point. A Trash without one promises nothing — an item that might
 * be reclaimed tomorrow and one that will still be there next year look identical —
 * so every row states it, and the window itself is stated once at the top because
 * it is a library-wide setting rather than a property of any item.
 *
 * No path column, deliberately. Where a file sat is a per-node fact held in the
 * watcher's private tracking table, which never syncs, and the record carries no
 * path at all. A Trash cannot promise one.
 */
function TrashView({
  records,
  policy,
  restoring,
  onRestore,
}: {
  records: TrashedRecord[];
  policy: TrashPolicy | null;
  restoring: string | null;
  onRestore: (id: string) => void;
}) {
  return (
    <>
      {policy && policy.retention_days === null && (
        <div className="notice warn">
          This machine cannot read the deployment&apos;s settings, so it does not know how long a
          deleted item is kept. Nothing will be reclaimed until it can.
        </div>
      )}
      {policy && policy.retention_days !== null && (
        <div className="notice" style={{ marginBottom: 16 }}>
          A deleted item is kept for {policy.retention_days} days, then its files are reclaimed.
          Restoring it before then brings it back whole.
        </div>
      )}

      {records.length === 0 && <div className="notice">Nothing deleted.</div>}

      {records.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Category</th>
              <th>Type</th>
              <th>Name</th>
              <th>Size</th>
              <th>Deleted</th>
              <th>Goes for good</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {records.map((r) => (
              <tr key={r.id}>
                <td>{r.category ?? "—"}</td>
                <td>{r.type || "—"}</td>
                <td title={r.original_filename ?? r.id}>{r.original_filename ?? r.id}</td>
                <td>{formatBytes(r.size_bytes ?? null)}</td>
                <td>{r.deleted_at ? new Date(r.deleted_at).toLocaleString() : "—"}</td>
                <td>
                  {r.deletes_at ? (
                    <span className="deletes-at" title={new Date(r.deletes_at).toLocaleString()}>
                      {untilDeletion(r.deletes_at)}
                    </span>
                  ) : (
                    <span className="deletes-at unknown">unknown</span>
                  )}
                </td>
                <td>
                  <button
                    className="row-action"
                    disabled={restoring !== null}
                    onClick={() => onRestore(r.id)}
                  >
                    {restoring === r.id ? "Restoring…" : "Restore"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
