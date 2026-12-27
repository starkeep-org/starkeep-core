import { useState } from "react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import type { LocalAppEntry } from "@/lib/app-types";

/** One change of the cloud that this computer could not store, from the data server. */
export interface NotStoredChange {
  at: { wallTime: number; counter: number; nodeId: string };
  change:
    | { kind: "record"; recordId: string; fileName: string | null; type: string }
    | { kind: "label"; recordId: string; key: string }
    | { kind: "appRow"; appId: string; table: string; rowId: string; fileName: string | null };
  /** For a label: the name of its file, or null when the file is not here. */
  labelledFile?: string | null;
  cause: "app-too-old" | "disk-full" | "other";
  error: string;
  /** Whether newer changes of the same device wait behind this one. */
  holdsBack: boolean;
}

export interface NotStoredChannel {
  appId: string;
  app: { name: string; version: string } | null;
  changes: NotStoredChange[];
}

export interface NotStoredAnswer {
  protocolVersion: string;
  channels: NotStoredChannel[];
}

/** The section "Free up space" of the same page. */
export const FREE_UP_SPACE_ID = "free-up-space";

function nameOf({ change, labelledFile }: NotStoredChange): string {
  switch (change.kind) {
    case "record":
      return change.fileName ?? change.type;
    case "label":
      return labelledFile ? `${change.key} · ${labelledFile}` : change.key;
    case "appRow":
      return change.fileName ?? change.table;
  }
}

function formatTime(wallTime: number): string {
  const at = new Date(wallTime);
  const thisYear = at.getFullYear() === new Date().getFullYear();
  return at.toLocaleString(undefined, {
    ...(thisYear ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** The IDs, times, versions and the error, for a report. Names of files stay out. */
export function detailsOf(
  entry: NotStoredChange,
  { appId, app }: Pick<NotStoredChannel, "appId" | "app">,
  protocolVersion: string,
): string {
  const { at, change, cause, error } = entry;
  const what =
    change.kind === "record"
      ? `record ${change.recordId} (${change.type})`
      : change.kind === "label"
        ? `label ${change.key} of record ${change.recordId}`
        : `row ${change.rowId} of table ${change.table}`;
  return [
    `Change: ${what}`,
    `Changed: ${new Date(at.wallTime).toISOString()}, counter ${at.counter}, by device ${at.nodeId}`,
    `Copied: ${new Date().toISOString()}`,
    `App: ${appId}${app ? ` ${app.version}` : ""}`,
    `Starkeep protocol: ${protocolVersion}`,
    `Cause: ${cause}`,
    `Error: ${error}`,
  ].join("\n");
}

/** What is missing, why, and what the person can do about it. */
export function NotStoredEntry({
  entry,
  channel,
  protocolVersion,
  installed,
  busy,
  onTryAgain,
}: {
  entry: NotStoredChange;
  channel: NotStoredChannel;
  protocolVersion: string;
  /** The app as Admin's list holds it, or null when the page did not find it there. */
  installed: LocalAppEntry | null;
  /** A check runs. */
  busy: boolean;
  onTryAgain: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const name = nameOf(entry);
  const appName = channel.app?.name ?? channel.appId;
  const cause = {
    "app-too-old": `${appName} on this computer is too old for this change.`,
    "disk-full": "This computer's disk is full.",
    other: entry.error,
  }[entry.cause];

  // "Update" installs what the app's folder holds, so it helps only when the
  // folder holds another version.
  const updatable = installed?.status === "active" && installed.sourceState === "changed";

  const copy = () => {
    void navigator.clipboard.writeText(detailsOf(entry, channel, protocolVersion)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2_000);
    });
  };

  // The list around the entry is a status, which a screen reader reads whole at
  // each change. `aria-atomic` keeps "Copied" to the button alone.
  return (
    <div role="group" aria-label={name} aria-atomic={false} className="my-2 ml-4 space-y-1">
      <p className="break-words">
        <span className="font-medium">{name}</span> · changed {formatTime(entry.at.wallTime)}
      </p>
      <p className="break-words">{cause}</p>
      {entry.cause === "app-too-old" && installed && !updatable && (
        <p className="break-words">
          Get the newer version into <code>{installed.sourceDir}</code> first.
        </p>
      )}
      {entry.holdsBack && <p>Newer changes from the same device wait too.</p>}
      <div className="flex flex-wrap gap-2 pt-1">
        {entry.cause === "app-too-old" && updatable && (
          <Button size="sm" variant="outline" asChild>
            <Link to={`/?update=${encodeURIComponent(channel.appId)}`}>Update {appName}</Link>
          </Button>
        )}
        {entry.cause === "disk-full" && (
          <Button size="sm" variant="outline" asChild>
            <a href={`#${FREE_UP_SPACE_ID}`}>Free up space</a>
          </Button>
        )}
        {entry.cause === "other" && (
          // Not `disabled`, which would take the keyboard focus away at each check.
          <Button
            size="sm"
            variant="outline"
            aria-disabled={busy}
            className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
            onClick={busy ? undefined : onTryAgain}
          >
            Try again
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={copy}>
          {copied ? "Copied" : "Copy details"}
        </Button>
      </div>
    </div>
  );
}
