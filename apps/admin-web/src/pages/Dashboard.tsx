import { useState, useEffect, useCallback, useRef } from "react";
import type { LibrarySync } from "@starkeep/protocol-primitives";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { Link, useSearchParams } from "react-router";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { readCloudConfig, type CloudConfig } from "../lib/cloud-config";
import {
  readAdminSession,
  signOutAdmin,
  startAdminSignIn,
  type AdminSessionView,
} from "../lib/admin-session-client";
import { AppCard } from "../components/AppCard";
import { CloudDataServerStatus } from "../components/CloudDataServerStatus";
import { StatusBadge } from "../components/StatusBadge";
import { APPS_CHANGED_EVENT } from "../components/AppDiscovery";
import { LocalDriveSection } from "../components/LocalDriveSection";
import { LocalAppsSection } from "../components/LocalAppsSection";
import { CloudAppsSection } from "../components/CloudAppsSection";
import { AppUpdateProvider } from "../components/AppUpdate";
import { ThisMachineSection } from "../components/ThisMachineSection";
import { UsersSection } from "../components/UsersSection";
import { PublicSharesSection } from "../components/PublicSharesSection";
import { CloudAddress } from "../components/CloudAddress";
import { CustomDomainSection } from "../components/CustomDomainSection";
import { CostsSection } from "../components/CostsSection";
import { LocalFoldersModal, type Watch } from "../components/LocalFoldersModal";
import { CommandOutputModal } from "../components/CommandOutputModal";
import { targetsOf, type KeptAppData, type LocalAppEntry } from "../lib/app-types";
import { localDataServerUrl } from "../lib/runtime-config";
import {
  dataServerCard,
  type DataServerReading,
  type SyncUpdateRequired,
} from "../lib/data-server-card";
import { ACTION_OCCASIONAL, ACTION_OPEN, ACTION_START } from "../lib/action-colors";

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

export function DashboardPage() {
  // "Update" on the Storage page opens `/?update=<app>`. The address loses the
  // name once the dialog opened, so a reload does not open it again.
  const [search, setSearch] = useSearchParams();
  const clearUpdate = useCallback(() => setSearch({}, { replace: true }), [setSearch]);
  const [refreshKey, setRefreshKey] = useState(0);
  const [localRefreshKey, setLocalRefreshKey] = useState(0);

  // Discovered apps (from /api/apps/list). Membership in the local vs. cloud
  // sections is derived from each manifest's `targets` (default ["local"]).
  const [apps, setApps] = useState<LocalAppEntry[] | null>(null);
  // Data that uninstalls kept on this machine.
  const [kept, setKept] = useState<KeptAppData[]>([]);
  const [appsError, setAppsError] = useState<string | null>(null);
  const refreshApps = useCallback(async () => {
    setAppsError(null);
    try {
      const res = await fetch("/api/apps/list");
      if (!res.ok) throw new Error(`list failed: ${res.status}`);
      const body = (await res.json()) as { apps: LocalAppEntry[]; kept?: KeptAppData[] };
      setApps(body.apps);
      setKept(body.kept ?? []);
    } catch (err) {
      setAppsError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const bumpAll = () => {
    setRefreshKey((k) => k + 1);
    setLocalRefreshKey((k) => k + 1);
    refreshApps();
  };

  // Local data server
  const [localOnline, setLocalOnline] = useState<boolean | null>(null);
  // What else the Data Server card reads: the state its start left while it
  // does not answer, and the side its sync waits on (STA-295).
  const [localDetail, setLocalDetail] = useState<Omit<DataServerReading, "online">>({});
  const [watches, setWatches] = useState<Watch[] | null>(null);
  const [addingBack, setAddingBack] = useState<string | null>(null);

  // Remote
  const [cloudConfig, setCloudConfig] = useState<CloudConfig | null | undefined>(undefined);
  // Whether the join form is open beneath the no-cloud section's two buttons.
  const [joining, setJoining] = useState(false);
  // The no-cloud button under the pointer or focus, whose line of text shows beneath both.
  const [cloudHint, setCloudHint] = useState<"deploy" | "join" | null>(null);
  // The admin session, which admin-web's server and the CLI share.
  const [adminSession, setAdminSession] = useState<AdminSessionView | null>(null);
  const signedInAsAdmin = adminSession?.signedIn === true;

  // Add watch form
  const [watchPath, setWatchPath] = useState("");
  const [watchSubmitting, setWatchSubmitting] = useState(false);
  const [watchError, setWatchError] = useState<string | null>(null);
  const [watchSuccess, setWatchSuccess] = useState<string | null>(null);

  // Daemon start/stop loading
  const [daemonLoading, setDaemonLoading] = useState<Record<string, boolean>>({});

  // Watch management modal
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [filesStayHere, setFilesStayHere] = useState(false);
  // Asked as the dialog opens, because an admin can change it at any time.
  useEffect(() => {
    if (!foldersOpen) return;
    fetch("/api/this-machine", { cache: "no-store" })
      .then((res) => res.json())
      .then((machine: { library?: LibrarySync }) =>
        setFilesStayHere(machine.library?.syncs === false),
      )
      .catch(() => setFilesStayHere(false));
  }, [foldersOpen]);

  // Clearing local data. Only reachable while the data server is stopped: the
  // reset script deletes the object files, the SQLite database, and the watch
  // configs out from under a running server.
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearOutputOpen, setClearOutputOpen] = useState(false);

  // Sign-in modal

  // Poll every 2s while any daemon is starting
  const anyDaemonLoading = Object.values(daemonLoading).some(Boolean);
  const localCard = dataServerCard({ online: localOnline, ...localDetail });
  useEffect(() => {
    if (!anyDaemonLoading) return;
    const timer = setInterval(() => setLocalRefreshKey((k) => k + 1), 2000);
    return () => clearInterval(timer);
  }, [anyDaemonLoading]);

  // Poll every 5s while the data server is known to be down, so a server
  // started outside this page — from a terminal, or by another tab — is
  // noticed without a reload. The daemon-start poll above already covers the
  // starting-from-here case, so don't stack a second interval on it.
  useEffect(() => {
    if (localOnline !== false || anyDaemonLoading) return;
    const timer = setInterval(() => setLocalRefreshKey((k) => k + 1), 5000);
    return () => clearInterval(timer);
  }, [localOnline, anyDaemonLoading]);

  useEffect(() => {
    if (daemonLoading["local-data-server"] && localOnline === true) {
      setDaemonLoading((l) => ({ ...l, "local-data-server": false }));
    }
  }, [localOnline]); // eslint-disable-line react-hooks/exhaustive-deps

  // The app list is joined with the data server's install registry, so its
  // statuses are only as good as the server's reachability when it was built.
  // Re-fetch on both transitions: coming up replaces unknown with real
  // statuses, going down replaces now-unverifiable statuses with unknown.
  // Without this the cards hold their stale answer until the operator reloads.
  //
  // The comparison is against the last *answered* probe, not the last render.
  // null means "not probed yet", and treating it as a reading would fire a
  // redundant fetch on mount, right behind the one below.
  const wasLocalOnline = useRef<boolean | null>(null);
  useEffect(() => {
    if (localOnline === null) return;
    if (wasLocalOnline.current !== null && wasLocalOnline.current !== localOnline) refreshApps();
    wasLocalOnline.current = localOnline;
  }, [localOnline, refreshApps]);

  async function startDaemon(id: string) {
    // Defense in depth: if the data server is already reachable, refuse to
    // re-spawn it. The current process would fail to bind port 9820 anyway,
    // and the daemon route would clobber the existing pid file in the process.
    if (id === "local-data-server") {
      try {
        const base = await localDataServerUrl();
        const probe = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) });
        if (probe.ok) {
          setLocalRefreshKey((k) => k + 1);
          return;
        }
      } catch {
        /* not reachable — proceed to start */
      }
    }
    setDaemonLoading((l) => ({ ...l, [id]: true }));
    try {
      await fetch("/api/exec/daemon", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start", id }),
      });
    } catch {
      setDaemonLoading((l) => ({ ...l, [id]: false }));
      return;
    }
    setTimeout(() => {
      setDaemonLoading((l) => ({ ...l, [id]: false }));
      setLocalRefreshKey((k) => k + 1);
    }, 90_000);
  }

  async function stopDaemon(id: string) {
    setDaemonLoading((l) => ({ ...l, [id]: true }));
    try {
      await fetch("/api/exec/daemon", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stop", id }),
      });
      setLocalRefreshKey((k) => k + 1);
    } finally {
      setDaemonLoading((l) => ({ ...l, [id]: false }));
    }
  }

  // Fetch local server data. This effect re-runs on a timer while the server is
  // down, so it must not blank the state it is about to replace: resetting to
  // null on every pass would make the status badge and the watch summary flicker
  // through their loading state every few seconds. Both states are initialized
  // to null and every path below ends by setting a real value, so a stale
  // reading is only ever shown for the length of one probe.
  useEffect(() => {
    const controller = new AbortController();

    async function fetchLocal() {
      const base = await localDataServerUrl();
      try {
        const healthResp = await fetch(`${base}/health`, { signal: controller.signal });
        if (!healthResp.ok) {
          await readStartState();
          setLocalOnline(false);
          return;
        }
        const health = (await healthResp.json().catch(() => ({}))) as {
          updateRequired?: SyncUpdateRequired;
        };
        setLocalDetail({
          updateRequired: health.updateRequired ?? null,
          stale: await readStale(),
        });
        setLocalOnline(true);
      } catch {
        if (controller.signal.aborted) return;
        await readStartState();
        setLocalOnline(false);
        return;
      }
      // Server is reachable. /watches is an admin endpoint exempt from
      // app-auth. The per-app /data/* routes require an HMAC identity
      // admin-web doesn't have, so we don't probe them from here.
      try {
        const watchesResp = await fetch(`${base}/watches`, { signal: controller.signal });
        if (watchesResp.ok) setWatches((await watchesResp.json()).watches);
      } catch {
        /* leave per-section state null */
      }
    }

    // Whether the answering server runs older code than the checkout (LDS-172).
    async function readStale(): Promise<boolean> {
      try {
        const res = await fetch("/api/exec/daemon/status?id=local-data-server", {
          signal: controller.signal,
        });
        return res.ok && ((await res.json()) as { stale?: boolean }).stale === true;
      } catch {
        return false;
      }
    }

    // A server that does not answer may be upgrading its data, or may have
    // failed to (MIGRATE-011, MIGRATE-014).
    async function readStartState() {
      try {
        const res = await fetch("/api/exec/daemon/status?id=local-data-server", {
          signal: controller.signal,
        });
        if (!res.ok) return;
        const status = (await res.json()) as {
          running?: boolean;
          dataServer?: DataServerReading["state"];
        };
        setLocalDetail({ running: status.running === true, state: status.dataServer ?? null });
      } catch {
        /* keep the last reading */
      }
    }

    fetchLocal();
    return () => controller.abort();
  }, [refreshKey, localRefreshKey]);

  // Read cloud config + the admin session
  useEffect(() => {
    readCloudConfig().then(setCloudConfig);
    readAdminSession().then(setAdminSession);
  }, [refreshKey]);

  // Initial app-list fetch (also re-run by bumpAll via refreshApps).
  useEffect(() => {
    refreshApps();
  }, [refreshApps]);

  // The Discover apps button lives in the shell header, outside this tree, so
  // it announces a changed directory list on `window` rather than calling back.
  useEffect(() => {
    const onChanged = () => {
      refreshApps();
    };
    window.addEventListener(APPS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(APPS_CHANGED_EVENT, onChanged);
  }, [refreshApps]);

  const localApps = apps === null ? null : apps.filter((a) => targetsOf(a).includes("local"));
  const cloudApps = apps === null ? null : apps.filter((a) => targetsOf(a).includes("cloud"));

  // Watch totals, summed across folders from the same per-watch counters the
  // folder list shows.
  const watchCount = watches?.length ?? 0;
  const syncedFiles = watches?.reduce((n, w) => n + w.syncedFiles, 0) ?? 0;
  const totalFiles = watches?.reduce((n, w) => n + w.totalFiles, 0) ?? 0;

  // Deployed once the cloud data server install has written its gateway URL.
  const cloudDeployed = !!cloudConfig?.apiGatewayUrl;
  // Deployed from here, rather than joined: this machine holds the identity
  // pool and Manager it administers the cloud through.
  const cloudAdministered = cloudDeployed && !!cloudConfig?.userPoolId;

  // The admin signs in on the managed login page, which returns here.
  function openSignIn() {
    startAdminSignIn();
  }

  // Watch handlers
  async function handleAddWatch() {
    const path = watchPath.trim();
    if (!path) return;
    setWatchError(null);
    setWatchSuccess(null);
    const expanded = path.startsWith("~/") ? path.replace("~", "") : path;
    const duplicate = watches?.some(
      (w) => w.directoryPath === path || w.directoryPath.endsWith(expanded),
    );
    if (duplicate) {
      setWatchError("A watch for this directory already exists.");
      return;
    }
    setWatchSubmitting(true);
    try {
      const base = await localDataServerUrl();
      const resp = await fetch(`${base}/watches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ directoryPath: path, recursive: true }),
      });
      const data = await resp.json();
      if (resp.ok) {
        setWatchPath("");
        setWatchSuccess(`Watch started: ${data.watch?.directoryPath ?? path}`);
        const wResp = await fetch(`${base}/watches`);
        if (wResp.ok) setWatches((await wResp.json()).watches);
      } else {
        setWatchError(data.error ?? "Failed to add watch.");
      }
    } catch {
      setWatchError("Could not reach the data server.");
    } finally {
      setWatchSubmitting(false);
    }
  }

  async function handleRemoveWatch(id: string) {
    try {
      await fetch(`${await localDataServerUrl()}/watches/${id}`, { method: "DELETE" });
      setWatches((ws) => ws?.filter((w) => w.id !== id) ?? null);
    } catch {
      /* server offline */
    }
  }

  /**
   * Put an excluded path back in the library.
   *
   * The daemon restores the record rather than re-ingesting the file: the id names
   * the content, so re-ingesting would land on the tombstone and revive it with its
   * labels and metadata still retracted. The item comes back as itself.
   */
  async function handleAddBackWatchedFile(path: string) {
    setWatchError(null);
    setWatchSuccess(null);
    setAddingBack(path);
    try {
      const base = await localDataServerUrl();
      const resp = await fetch(`${base}/watches/add-back`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setWatchError(data.error ?? "Could not add the file back.");
        return;
      }
      setWatchSuccess(`Back in the library: ${path}`);
      const wResp = await fetch(`${base}/watches`);
      if (wResp.ok) setWatches((await wResp.json()).watches);
    } catch {
      setWatchError("Could not reach the data server.");
    } finally {
      setAddingBack(null);
    }
  }

  async function handleSignOut() {
    await signOutAdmin();
    setAdminSession(null);
    bumpAll();
  }

  const page = (
    <div className="min-h-full bg-surface p-6">
      {appsError && (
        <Alert variant="destructive" className="mb-6 max-w-7xl">
          <AlertTitle>Error</AlertTitle>
          <AlertDescription>{appsError}</AlertDescription>
        </Alert>
      )}

      <div className="flex max-w-7xl flex-col gap-6">
        {/* ── LOCAL ── */}
        <div className="flex flex-col gap-4">
          <h2 className="text-lg font-medium">Local</h2>

          {/* On the machine that administers the cloud, signing in is how local
              apps start to sync, so the sign-in sits with them. */}
          {cloudAdministered && <ThisMachineSection administering />}

          <LocalAppsSection
            apps={localApps}
            kept={kept}
            refresh={refreshApps}
            localOnline={localOnline}
            updateAppId={cloudConfig === undefined ? null : search.get("update")}
            onUpdateOpened={clearUpdate}
            leading={
              <>
                <AppCard
                  name="Data Server"
                  badges={
                    <>
                      <Badge variant="secondary" className="text-xs">
                        Built-in
                      </Badge>
                      <StatusBadge
                        online={localOnline}
                        label={
                          localCard.badge === "Upgrading" ||
                          localCard.badge === "Update required" ||
                          localCard.badge === "Restart needed"
                            ? { text: localCard.badge, tone: "waiting" }
                            : null
                        }
                      />
                    </>
                  }
                  // While the badge says "Upgrading", the description stays empty.
                  description={
                    localCard.message ? (
                      localCard.message
                    ) : localCard.badge === "Upgrading" ? undefined : localOnline === false ? (
                      "The local data server must be running for local features to work."
                    ) : localOnline === true ? (
                      // The folder list itself lives in the modal — the card reports
                      // only how much is watched, so its height stays fixed.
                      <>
                        <span className="block">Indexes and syncs local files.</span>
                        {watches === null ? (
                          <Skeleton className="h-4 w-40" />
                        ) : watchCount === 0 ? (
                          "No folders are watched yet."
                        ) : (
                          `${watchCount} ${watchCount === 1 ? "folder" : "folders"} · ${syncedFiles}/${totalFiles} files`
                        )}
                      </>
                    ) : undefined
                  }
                  actions={
                    localOnline === true
                      ? [
                          { label: "Storage…", href: "/storage" },
                          {
                            label: "Stop",
                            onSelect: () => stopDaemon("local-data-server"),
                            disabled: !!daemonLoading["local-data-server"],
                            destructive: true,
                          },
                        ]
                      : localOnline === false
                        ? [
                            {
                              label: "Clear local data…",
                              onSelect: () => setClearConfirmOpen(true),
                              destructive: true,
                            },
                          ]
                        : []
                  }
                  primary={
                    localOnline === true ? (
                      <Button
                        size="sm"
                        className={ACTION_OCCASIONAL}
                        onClick={() => setFoldersOpen(true)}
                      >
                        {watchCount === 0 ? "Add Local Folder" : "Manage Local Folders"}
                      </Button>
                    ) : localOnline === false && localCard.badge !== "Upgrading" ? (
                      <Button
                        size="sm"
                        className={ACTION_START}
                        disabled={!!daemonLoading["local-data-server"]}
                        onClick={() => startDaemon("local-data-server")}
                      >
                        {daemonLoading["local-data-server"] && (
                          <span className="mr-1 size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
                        )}
                        Start Data Server
                      </Button>
                    ) : undefined
                  }
                />
                <LocalDriveSection cloudDeployed={cloudDeployed} signedIn={signedInAsAdmin} />
              </>
            }
          />
        </div>

        {/* ── CLOUD ──
            Until this machine deploys or joins a cloud there is nothing to
            report and two ways in: deploy a new cloud, or join one that already
            exists, as the owner's second computer does. Once the cloud is up the
            deploy button retires into the Data Server card's menu, where
            managing a deployment sits on the deployment it manages. */}
        <div className="flex flex-col gap-4">
          <h2 className="text-lg font-medium">Cloud</h2>

          {cloudConfig === undefined ? (
            <div className="w-76 max-w-full rounded-xl p-4 flex flex-col gap-2 ring-1 ring-foreground/10">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-4 w-48" />
            </div>
          ) : !cloudDeployed ? (
            <>
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap gap-2">
                  {/* With no deployment yet, deploying is what brings the cloud
                      up, so it wears the dark green of a start action. */}
                  <Button
                    asChild
                    size="sm"
                    className={ACTION_START}
                    onPointerEnter={() => setCloudHint("deploy")}
                    onPointerLeave={() => setCloudHint(null)}
                    onFocus={() => setCloudHint("deploy")}
                    onBlur={() => setCloudHint(null)}
                  >
                    <Link to="/cloud-setup">Deploy Starkeep Cloud</Link>
                  </Button>
                  {/* Joining reaches a cloud that is already running, so it
                      wears the blue of an open action. */}
                  <Button
                    size="sm"
                    className={ACTION_OPEN}
                    aria-expanded={joining}
                    onClick={() => setJoining((open) => !open)}
                    onPointerEnter={() => setCloudHint("join")}
                    onPointerLeave={() => setCloudHint(null)}
                    onFocus={() => setCloudHint("join")}
                    onBlur={() => setCloudHint(null)}
                  >
                    Join Existing Cloud
                  </Button>
                </div>
                {/* The line keeps its height while empty, so the form below
                    does not jump as the pointer crosses the buttons. */}
                <p className="min-h-4 text-xs text-muted-foreground" aria-live="polite">
                  {cloudHint === "deploy" &&
                    "Creates a new cloud in your AWS account. Deploy once, from one computer."}
                  {cloudHint === "join" && "Sync this computer with your existing cloud."}
                </p>
              </div>
              {/* The button names the form, so the form shows no heading. */}
              {joining && <ThisMachineSection untitled />}
            </>
          ) : !cloudAdministered ? (
            // A machine that joined someone else's cloud holds its address and
            // nothing to administer it with, so it shows only its own link.
            <ThisMachineSection />
          ) : (
            <>
              <CloudAddress
                address={cloudConfig?.publicBaseUrl ?? cloudConfig?.apiGatewayUrl ?? null}
              />

              <CloudAppsSection
                apps={cloudApps}
                leading={
                  <CloudDataServerStatus
                    cloudConfig={cloudConfig}
                    adminSession={adminSession}
                    refreshKey={refreshKey}
                    onSignIn={openSignIn}
                    onSignOut={handleSignOut}
                  />
                }
              />
            </>
          )}
        </div>

        {cloudAdministered && signedInAsAdmin && <CustomDomainSection onChanged={bumpAll} />}

        {cloudAdministered && signedInAsAdmin && <UsersSection />}

        {cloudAdministered && signedInAsAdmin && <PublicSharesSection />}

        {/* The cloud Data Server card's View Costs button targets this. */}
        {cloudAdministered && <CostsSection refreshKey={refreshKey} />}
      </div>

      {/* Clear local data — the one destructive action in the console, offered
          only from the stopped Data Server card's menu. */}
      <Dialog open={clearConfirmOpen} onOpenChange={setClearConfirmOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Clear local data</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            This will permanently delete all local object files, the SQLite database, and watch
            configs on this machine. Files you added through an app are deleted. Files in your
            watched folders stay where they are. Cloud data is untouched. Changes that have not
            reached the cloud are lost.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setClearConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                setClearConfirmOpen(false);
                setClearOutputOpen(true);
              }}
            >
              Confirm
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <CommandOutputModal
        opened={clearOutputOpen}
        onClose={() => {
          setClearOutputOpen(false);
          bumpAll();
        }}
        commandId={clearOutputOpen ? "reset-local-data" : null}
        title="Clear local data"
      />

      {/* Local folders */}
      <LocalFoldersModal
        open={foldersOpen}
        onOpenChange={(open) => {
          setFoldersOpen(open);
          if (!open) {
            setWatchError(null);
            setWatchSuccess(null);
          }
        }}
        watches={watches}
        filesStayHere={filesStayHere}
        path={watchPath}
        onPathChange={(v) => {
          setWatchPath(v);
          setWatchError(null);
          setWatchSuccess(null);
        }}
        onAdd={handleAddWatch}
        onRemove={handleRemoveWatch}
        onAddBack={handleAddBackWatchedFile}
        addingBack={addingBack}
        submitting={watchSubmitting}
        error={watchError}
        success={watchSuccess}
      />
    </div>
  );

  // Start on a local card and Redeploy on a cloud card share one update flow,
  // so the provider wraps both sections.
  return (
    <AppUpdateProvider
      cloudAdministered={cloudAdministered}
      signedIn={signedInAsAdmin}
      refreshApps={refreshApps}
    >
      {page}
    </AppUpdateProvider>
  );
}
