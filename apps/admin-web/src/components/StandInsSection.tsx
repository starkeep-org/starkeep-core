import { useCallback, useEffect, useState } from "react";
import type { LibrarySync } from "@starkeep/protocol-primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  FREE_UP_SPACE_ID,
  NotStoredEntry,
  type NotStoredAnswer,
} from "@/components/NotStoredEntry";
import type { LocalAppEntry } from "@/lib/app-types";
import { saveDeploymentSettings } from "@/lib/deployment-settings-client";

/**
 * Stand-ins on this machine: the sync-down ceilings, "Keep originals here",
 * the backlog, and "Free up space".
 *
 * Photographs and videos are the platform's stand-in categories. This
 * node receives every stand-in up to its ceiling, and every self-canonical
 * original up to it, for the whole library; anything larger arrives only when
 * something asks for it. Every other file arrives on every node. Nothing
 * removes a file automatically — "Free up space" is the one path, and it
 * proves cloud copies first.
 */

type Category = "image" | "video";
type Ceilings = Record<Category, number | null>;

interface BacklogCount {
  count: number;
  complete: boolean;
}

interface StandInsResponse {
  ceilings: Ceilings;
  configured: Partial<Ceilings>;
  /** This machine's defaults: admin-web always runs on a desktop. */
  defaults: Ceilings;
  standardSizes: Record<Category, number[]>;
  canonicalThresholds: Record<Category, number>;
  heldBytes: Record<Category, { originals: number; standIns: number }>;
  keepOriginals: boolean;
  /** Every original in the library, per category, whether or not it is here. */
  libraryOriginals: Record<Category, { count: number; bytes: number }>;
  backlog: Record<"missing-canonical" | "missing-fidelity", BacklogCount>;
  offline?: boolean;
  error?: string;
}

type Scope = "originals" | "originals-and-above-ceiling";

interface FreeUpSpaceItem {
  recordId: string;
  sizeBytes: number;
  kind: "original" | "stand-in";
}

interface FreeUpSpaceReport {
  requestedBytes: number;
  freedBytes: number;
  removed: FreeUpSpaceItem[];
  refused: Array<FreeUpSpaceItem & { reason: string; detail: string }>;
  eligibleBytes: number;
  dryRun: boolean;
  cloudReachable: boolean;
  /** Present when the machine's account has no common data. */
  library?: LibrarySync;
  error?: string;
}

interface ReapReport {
  keysConsidered: number;
  reaped: Array<{ objectStorageKey: string; sizeBytes: number }>;
  reclaimedBytes: number;
  refused: Array<{ objectStorageKey: string; reason: string; detail: string }>;
  /** Null when this machine cannot read the deployment's settings. */
  retentionDays: number | null;
  /** Why the window could not be read, when it could not. */
  retentionProblems?: string[];
  archivedSkipped: number;
  dryRun: boolean;
  error?: string;
}

interface VerifyChannel {
  appId: string;
  result: {
    supported: boolean;
    /** False when a change was on its way during the check, which then judged nothing. */
    settled: boolean;
    localRows: number;
    peerRows: number;
    missingAtPeer: number;
    missingLocally: number;
    pendingUpload: number;
    pendingDownload: number;
    /** Files the cloud is still owed; rows travel ahead of them. */
    filesOwed: number;
    filesOwedCapped: boolean;
  } | null;
  error: string | null;
}

const CATEGORIES: readonly Category[] = ["image", "video"];

const CATEGORY_LABELS: Record<Category, string> = {
  image: "Photos",
  video: "Videos",
};

/** What a ceiling's number measures, per category. */
const FIDELITY_UNITS: Record<Category, string> = {
  image: "px",
  video: "kbps",
};

const GIB = 1024 ** 3;

/** Binary units, matching the operator's OS. */
function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** i;
  return `${Number.isInteger(value) || value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function formatCount(backlog: BacklogCount): string {
  return `${backlog.complete ? "" : "at least "}${backlog.count.toLocaleString()}`;
}

/**
 * The ceilings to offer: the standard sizes and the canonical threshold, plus
 * the saved value when a hand-edited config holds some other number — so the
 * select shows what is in force rather than a blank.
 */
function choicesFor(
  standard: readonly number[],
  canonical: number,
  current: number | null,
): number[] {
  const sizes = new Set([...standard, canonical]);
  if (current !== null) sizes.add(current);
  return [...sizes].sort((a, b) => a - b);
}

/** The option value a ceiling is stored under in a `<select>`. */
function ceilingValue(ceiling: number | null): string {
  return ceiling === null ? "none" : String(ceiling);
}

export function StandInsSection() {
  const [state, setState] = useState<StandInsResponse | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "offline" | "saving" | "saved">(
    "loading",
  );
  const [ceilings, setCeilings] = useState<Ceilings | null>(null);
  const [problems, setProblems] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/residency/stand-ins")
      .then((r) => r.json())
      .then((body: StandInsResponse) => {
        if (cancelled) return;
        if (body.offline || !body.ceilings) {
          setStatus("offline");
          return;
        }
        setState(body);
        setCeilings(body.ceilings);
        setStatus("ready");
      })
      .catch(() => {
        if (!cancelled) setStatus("offline");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const dirty =
    state !== null &&
    ceilings !== null &&
    CATEGORIES.some((c) => ceilings[c] !== state.ceilings[c]);

  const save = useCallback(async () => {
    if (!ceilings) return;
    setStatus("saving");
    const res = await fetch("/api/residency/stand-ins", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ceilings }),
    });
    const body = (await res.json()) as { problems?: string[]; error?: string };
    if (!res.ok) {
      setProblems(body.problems ?? [body.error ?? "Save failed"]);
      setStatus("ready");
      return;
    }
    setProblems([]);
    setState((current) => (current ? { ...current, ceilings } : current));
    setStatus("saved");
  }, [ceilings]);

  if (status === "loading") {
    return <p className="text-sm text-muted-foreground">Reading this machine&apos;s ceilings…</p>;
  }
  if (status === "offline" || !state || !ceilings) {
    return (
      <p className="text-sm text-muted-foreground">
        The local data server isn&apos;t running, so there are no ceilings to show yet.
      </p>
    );
  }

  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <h3 className="text-sm font-medium">Sync-down ceilings</h3>
        <p className="text-sm text-muted-foreground">
          This machine receives every size up to its ceiling for the whole library. Larger sizes and
          originals above the ceiling arrive only when something opens them.
        </p>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-muted-foreground">
              <th className="py-2 pr-4 font-medium">Category</th>
              <th className="py-2 pr-4 font-medium">Ceiling</th>
              <th className="py-2 pr-4 font-medium text-right">Originals here</th>
              <th className="py-2 font-medium text-right">Stand-ins here</th>
            </tr>
          </thead>
          <tbody>
            {CATEGORIES.map((category) => {
              const unit = FIDELITY_UNITS[category];
              const canonical = state.canonicalThresholds[category];
              const held = state.heldBytes[category];
              return (
                <tr key={category} className="border-b last:border-0">
                  <td className="py-2 pr-4">{CATEGORY_LABELS[category]}</td>
                  <td className="py-2 pr-4">
                    <select
                      aria-label={`Ceiling for ${CATEGORY_LABELS[category]}`}
                      className="rounded border bg-transparent px-2 py-1 text-xs"
                      value={ceilingValue(ceilings[category])}
                      onChange={(e) => {
                        const value = e.target.value === "none" ? null : Number(e.target.value);
                        setCeilings({ ...ceilings, [category]: value });
                        setStatus("ready");
                      }}
                    >
                      <option value="none">none — on demand only</option>
                      {choicesFor(state.standardSizes[category], canonical, ceilings[category]).map(
                        (size) => (
                          <option key={size} value={String(size)}>
                            {size} {unit}
                            {size === canonical ? " (canonical)" : ""}
                          </option>
                        ),
                      )}
                    </select>
                    {ceilings[category] === state.defaults[category] && (
                      <span className="ml-2 text-xs text-muted-foreground">default</span>
                    )}
                  </td>
                  <td className="py-2 pr-4 text-right tabular-nums text-muted-foreground">
                    {formatBytes(held.originals)}
                  </td>
                  <td className="py-2 text-right tabular-nums text-muted-foreground">
                    {formatBytes(held.standIns)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {problems.length > 0 && (
          <ul className="text-sm text-destructive">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
        <div className="flex items-center gap-3">
          <Button size="sm" disabled={!dirty || status === "saving"} onClick={() => void save()}>
            {status === "saving" ? "Saving…" : "Save ceilings"}
          </Button>
          {status === "saved" && (
            <span className="text-xs text-muted-foreground">
              Saved. The data server restarts to apply them.
            </span>
          )}
        </div>
      </section>

      <KeepOriginals
        initial={state.keepOriginals}
        toDownload={CATEGORIES.reduce(
          (sum, c) =>
            sum + Math.max(0, state.libraryOriginals[c].bytes - state.heldBytes[c].originals),
          0,
        )}
      />

      <section className="space-y-2">
        <h3 className="text-sm font-medium">Backlog</h3>
        <p className="text-sm text-muted-foreground">
          Originals waiting on an app. Until an app makes the canonical stand-in, an original stays
          out of deep archive, so its storage cost does not drop.
        </p>
        <ul className="text-sm">
          <li>
            <span className="tabular-nums">{formatCount(state.backlog["missing-canonical"])}</span>{" "}
            waiting for a canonical stand-in
          </li>
          <li>
            <span className="tabular-nums">{formatCount(state.backlog["missing-fidelity"])}</span>{" "}
            with no reported fidelity
          </li>
        </ul>
      </section>

      <FreeUpSpace />

      <Reaper />

      <VerifySync />
    </div>
  );
}

/**
 * "Keep originals here": this machine receives every original, as a backup
 * machine would, and "Free up space" leaves them. The estimate is the
 * library's originals less what this machine already holds, so the person sees
 * roughly what turning it on downloads before saving.
 */
function KeepOriginals({ initial, toDownload }: { initial: boolean; toDownload: number }) {
  const [saved, setSaved] = useState(initial);
  const [keep, setKeep] = useState(initial);
  const [status, setStatus] = useState<"ready" | "saving" | "saved">("ready");
  const [error, setError] = useState<string | null>(null);

  const save = useCallback(async () => {
    setStatus("saving");
    setError(null);
    try {
      const res = await fetch("/api/residency/stand-ins", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keepOriginals: keep }),
      });
      const body = (await res.json()) as { problems?: string[]; error?: string };
      if (!res.ok) {
        setError((body.problems ?? [body.error ?? "Save failed"]).join(" "));
        setStatus("ready");
        return;
      }
      setSaved(keep);
      setStatus("saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus("ready");
    }
  }, [keep]);

  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium">Keep originals here</h3>
      <p className="text-sm text-muted-foreground">
        Turn this on for a machine that should hold every original, such as a backup machine. This
        machine then receives every original, and &quot;Free up space&quot; leaves them. Larger
        stand-ins still follow the ceilings.
      </p>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={keep}
          onChange={(e) => {
            setKeep(e.target.checked);
            setStatus("ready");
          }}
        />
        <span>Keep every original on this machine</span>
      </label>
      {keep && !saved && (
        <p className="text-sm" role="status">
          About {formatBytes(toDownload)} of originals to download.
        </p>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex items-center gap-3">
        <Button
          size="sm"
          disabled={keep === saved || status === "saving"}
          onClick={() => void save()}
        >
          {status === "saving" ? "Saving…" : "Save"}
        </Button>
        {status === "saved" && (
          <span className="text-xs text-muted-foreground">
            Saved. The data server restarts to apply it.
          </span>
        )}
      </div>
    </section>
  );
}

/**
 * "Free up space": an estimate first, then the removal.
 *
 * The estimate is a dry run of the same pass, so what the person confirms is
 * what the daemon proved rather than a guess made here. The removal runs only
 * from an estimate, and a changed amount or scope asks for a fresh one.
 */
function FreeUpSpace() {
  const [gib, setGib] = useState("10");
  const [scope, setScope] = useState<Scope>("originals");
  const [estimate, setEstimate] = useState<FreeUpSpaceReport | null>(null);
  const [result, setResult] = useState<FreeUpSpaceReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const bytes = Math.round(Number(gib) * GIB);
  const valid = Number.isFinite(bytes) && bytes > 0;

  const run = useCallback(
    async (dryRun: boolean) => {
      setBusy(true);
      setError(null);
      try {
        const res = await fetch("/api/residency/free-up-space", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ bytes, scope, dryRun }),
        });
        const body = (await res.json()) as FreeUpSpaceReport;
        if (!res.ok) {
          setError(body.error ?? `The data server answered ${res.status}`);
          return;
        }
        if (dryRun) {
          setEstimate(body);
          setResult(null);
        } else {
          setResult(body);
          setEstimate(null);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [bytes, scope],
  );

  return (
    <section id={FREE_UP_SPACE_ID} className="space-y-3" aria-label="Free up space">
      <h3 className="text-sm font-medium">Free up space</h3>
      <p className="text-sm text-muted-foreground">
        Removes files from this machine, largest first, only after proving the cloud holds the file,
        its original and the original&apos;s canonical stand-in. Nothing else removes a photo or
        video.
      </p>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <label className="flex items-center gap-2">
          <span className="text-muted-foreground">Free</span>
          <input
            aria-label="GiB to free"
            type="number"
            min={0}
            step="1"
            value={gib}
            className="w-20 rounded border bg-transparent px-2 py-1 text-right text-xs"
            onChange={(e) => {
              setGib(e.target.value);
              setEstimate(null);
            }}
          />
          <span className="text-muted-foreground">GiB from</span>
        </label>
        <select
          aria-label="What to remove"
          className="rounded border bg-transparent px-2 py-1 text-xs"
          value={scope}
          onChange={(e) => {
            setScope(e.target.value as Scope);
            setEstimate(null);
          }}
        >
          <option value="originals">originals</option>
          <option value="originals-and-above-ceiling">originals and sizes above the ceiling</option>
        </select>
        <Button
          size="sm"
          variant="outline"
          disabled={!valid || busy}
          onClick={() => void run(true)}
        >
          Estimate
        </Button>
        <Button size="sm" disabled={!estimate || busy} onClick={() => void run(false)}>
          Free up space
        </Button>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {estimate && <ReportLine report={estimate} />}
      {result && <ReportLine report={result} />}
    </section>
  );
}

/**
 * The reaper: the bytes of items deleted longer ago than the library's window.
 *
 * The only pass that destroys something unrecoverable, so the estimate comes first
 * and the removal runs only from one — the same shape as "Free up space", for the
 * same reason. Manual while the reports are new; a schedule can follow once they
 * read clean.
 */
function Reaper() {
  const [estimate, setEstimate] = useState<ReapReport | null>(null);
  const [result, setResult] = useState<ReapReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async (dryRun: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/residency/reap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun }),
      });
      const body = (await res.json()) as ReapReport;
      if (!res.ok) {
        setError(body.error ?? `The data server answered ${res.status}`);
        return;
      }
      if (dryRun) {
        setEstimate(body);
        setResult(null);
      } else {
        setResult(body);
        setEstimate(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  return (
    <section className="space-y-3" aria-label="Reclaim deleted files">
      <h3 className="text-sm font-medium">Reclaim deleted files</h3>
      <p className="text-sm text-muted-foreground">
        Removes the files of items deleted longer ago than the library keeps them. Until then a
        deleted item can be restored whole from Drive&apos;s Trash. Nothing else reclaims a deleted
        file, so storage otherwise only grows.
      </p>
      <TrashWindow />
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(true)}>
          Estimate
        </Button>
        <Button size="sm" disabled={!estimate || busy} onClick={() => void run(false)}>
          Reclaim
        </Button>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {(estimate ?? result) && <ReapLine report={(estimate ?? result)!} />}
    </section>
  );
}

/**
 * How long a deleted item stays restorable, for every node and the cloud.
 *
 * A deployment setting, so saving it goes to the cloud when there is one,
 * which needs a signed-in operator, and to this machine's config otherwise.
 * Shortening it brings the reaper's cutoff closer, so the next reclaim may
 * remove files that were restorable before.
 */
function TrashWindow() {
  const [days, setDays] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState<"loading" | "ready" | "offline" | "saving" | "saved">(
    "loading",
  );
  const [problems, setProblems] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/deployment-settings")
      .then((r) => r.json())
      .then((body: { retentionDays?: number; offline?: boolean }) => {
        if (cancelled) return;
        if (body.offline || typeof body.retentionDays !== "number") {
          setStatus("offline");
          return;
        }
        setDays(body.retentionDays);
        setDraft(String(body.retentionDays));
        setStatus("ready");
      })
      .catch(() => {
        if (!cancelled) setStatus("offline");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (status === "loading" || status === "offline") return null;

  const value = Number(draft);
  const valid = Number.isInteger(value) && value > 0;

  async function save() {
    setStatus("saving");
    const refused = await saveDeploymentSettings({ trash: { retentionDays: value } });
    setProblems(refused);
    if (refused.length === 0) setDays(value);
    setStatus(refused.length === 0 ? "saved" : "ready");
  }

  return (
    <div className="space-y-2">
      <label className="flex flex-wrap items-center gap-2 text-sm">
        Keep deleted items for
        <Input
          className="w-24"
          type="number"
          min={1}
          step={1}
          value={draft}
          aria-label="Days a deleted item is kept"
          onChange={(e) => {
            setDraft(e.target.value);
            setStatus("ready");
          }}
        />
        days
        <Button
          size="sm"
          variant="outline"
          disabled={!valid || value === days || status === "saving"}
          onClick={() => void save()}
        >
          {status === "saving" ? "Saving…" : "Save"}
        </Button>
      </label>
      {status === "saved" && (
        <p className="text-sm text-muted-foreground" role="status">
          Saved. Every machine and the cloud use {days} days within a minute.
        </p>
      )}
      {problems.length > 0 && <p className="text-sm text-destructive">{problems.join(" ")}</p>}
    </div>
  );
}

function ReapLine({ report }: { report: ReapReport }) {
  if (report.retentionDays === null) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        This machine cannot read the deployment&apos;s settings, so it does not know how long a
        deleted item is kept. Nothing will be reclaimed until it can.
        {report.retentionProblems && report.retentionProblems.length > 0 && (
          <> The read reported: {report.retentionProblems.join("; ")}.</>
        )}
      </p>
    );
  }
  const verb = report.dryRun ? "Would reclaim" : "Reclaimed";
  return (
    <p className="text-sm" role="status">
      {verb} {formatBytes(report.reclaimedBytes)} from {report.reaped.length} file(s), of{" "}
      {report.keysConsidered} deleted more than {report.retentionDays} days ago.
      {report.refused.length > 0 && ` Kept ${report.refused.length}.`}
      {report.archivedSkipped > 0 &&
        ` ${report.archivedSkipped} sit in deep archive, which charges a minimum storage` +
          ` period, so removing them now would cost as much as keeping them.`}
    </p>
  );
}

/**
 * The integrity check, per sync channel.
 *
 * On request, and once more when the last entry of a channel goes. It is a
 * grouped scan over each side's whole index plus a round
 * trip, and it answers a question whose answer only changes when something has
 * already gone wrong — but it is also the only thing that can see a row lost from
 * the middle of an author's range, which the coverage watermark cannot. So a loss
 * sits undetected until somebody presses this, and that is the trade.
 */
function VerifySync() {
  const [channels, setChannels] = useState<VerifyChannel[] | null>(null);
  // Null when the data server did not say, which is not the same as none.
  const [notStored, setNotStored] = useState<ShownNotStored | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/sync/verify", { method: "POST" });
      const body = (await res.json()) as { channels?: VerifyChannel[]; error?: string };
      if (!res.ok) {
        setError(body.error ?? `The data server answered ${res.status}`);
        return;
      }
      setNotStored(await readNotStored());
      setChannels(body.channels ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  // A change that arrives takes its entry away without a click. After the last
  // one of a channel, the check runs once more, because its line still names the
  // loss.
  const waiting = busy ? 0 : (notStored?.channels.length ?? 0);
  useEffect(() => {
    if (waiting === 0) return;
    let ended = false;
    const timer = setInterval(() => {
      void readNotStored().then((now) => {
        if (ended || now === null) return;
        setNotStored(now);
        if (now.channels.length < waiting) void run();
      });
    }, NOT_STORED_INTERVAL_MS);
    return () => {
      ended = true;
      clearInterval(timer);
    };
  }, [waiting, run]);

  return (
    <section className="space-y-3" aria-label="Check sync integrity">
      <h3 className="text-sm font-medium">Check sync integrity</h3>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void run()}>
        {busy ? "Checking…" : "Check now"}
      </Button>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {channels?.length === 0 && (
        <p className="text-sm text-muted-foreground" role="status">
          No sync channels are running on this machine.
        </p>
      )}
      {channels && channels.length > 0 && (
        <ul className="space-y-1 text-sm" role="status">
          {channels.map((c) => {
            const entries = notStored?.channels.find(({ appId }) => appId === c.appId);
            return (
              <li key={c.appId}>
                <span className="font-medium">{c.appId}</span> —{" "}
                <VerifyLine channel={c} fetching={notStored !== null && !entries} />
                {notStored &&
                  entries?.changes.map((entry) => (
                    <NotStoredEntry
                      key={`${entry.at.nodeId} ${entry.at.wallTime} ${entry.at.counter}`}
                      entry={entry}
                      channel={entries}
                      protocolVersion={notStored.protocolVersion}
                      installed={notStored.apps.find(({ appId }) => appId === c.appId) ?? null}
                      busy={busy}
                      onTryAgain={() => void run()}
                    />
                  ))}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** How often the page asks whether a change that did not store has arrived. */
const NOT_STORED_INTERVAL_MS = 10_000;

/** The entries, and the installed apps when an entry asks for an update. */
type ShownNotStored = NotStoredAnswer & { apps: LocalAppEntry[] };

async function readNotStored(): Promise<ShownNotStored | null> {
  try {
    const res = await fetch("/api/sync/not-stored");
    if (!res.ok) return null;
    const answer = (await res.json()) as NotStoredAnswer;
    const tooOld = answer.channels.some(({ changes }) =>
      changes.some(({ cause }) => cause === "app-too-old"),
    );
    return { ...answer, apps: tooOld ? await readApps() : [] };
  } catch {
    return null;
  }
}

/** Admin's list of apps, which says whether an app's folder holds another version. */
async function readApps(): Promise<LocalAppEntry[]> {
  try {
    const res = await fetch("/api/apps/list");
    return res.ok ? ((await res.json()) as { apps: LocalAppEntry[] }).apps : [];
  } catch {
    return [];
  }
}

/**
 * `fetching` says that the computer fetches the changes that are missing here
 * again, because no entry names one that it failed to store.
 */
function VerifyLine({ channel, fetching }: { channel: VerifyChannel; fetching: boolean }) {
  if (channel.error) return <span className="text-destructive">{channel.error}</span>;
  const r = channel.result;
  if (!r) return <span className="text-muted-foreground">no result</span>;
  if (!r.supported) {
    // A peer that cannot answer is not a peer that agrees, which is why this is
    // said rather than reported as zero divergence.
    return <span className="text-muted-foreground">the cloud did not answer the check</span>;
  }
  const notes: string[] = [];
  if (r.missingLocally > 0) {
    notes.push(`${r.missingLocally} missing here`);
    if (fetching) notes.push(`fetching ${r.missingLocally === 1 ? "it" : "them"} again`);
  }
  if (r.missingAtPeer > 0) notes.push(`${r.missingAtPeer} missing in the cloud`);
  if (r.pendingUpload > 0) notes.push(`${r.pendingUpload} still to upload`);
  if (r.pendingDownload > 0) notes.push(`${r.pendingDownload} still to download`);
  if (!r.settled && notes.length === 0) notes.push("changes still moving");
  // Matching rows say nothing about bytes: a row reaches the cloud before its
  // file does, so the library is not backed up until this reaches zero.
  if (r.filesOwed > 0) {
    notes.push(
      `${r.filesOwed}${r.filesOwedCapped ? "+" : ""} file${r.filesOwed === 1 && !r.filesOwedCapped ? "" : "s"} still to upload`,
    );
  }
  return (
    <span
      className={
        r.missingAtPeer > 0 || (r.missingLocally > 0 && !fetching) ? "text-destructive" : ""
      }
    >
      <span className="tabular-nums">{r.localRows}</span> {r.localRows === 1 ? "row" : "rows"} here,{" "}
      <span className="tabular-nums">{r.peerRows}</span> in the cloud
      {notes.length > 0 ? ` — ${notes.join(", ")}` : " — agreed"}
    </span>
  );
}

function ReportLine({ report }: { report: FreeUpSpaceReport }) {
  if (!report.cloudReachable) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        {report.library?.syncs === false
          ? "No space freed. This account has no common data, so no cloud copy is within reach."
          : "This machine is not connected to a cloud, so nothing can be shown to be safe to remove."}
      </p>
    );
  }
  const verb = report.dryRun ? "Would free" : "Freed";
  return (
    <p className="text-sm" role="status">
      {verb} {formatBytes(report.freedBytes)} from {report.removed.length} file(s) of{" "}
      {formatBytes(report.eligibleBytes)} eligible.
      {report.refused.length > 0 &&
        ` Kept ${report.refused.length} that the cloud could not yet be shown to hold.`}
    </p>
  );
}
