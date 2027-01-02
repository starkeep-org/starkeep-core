import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ConsentDialog } from "@/components/ConsentDialog";
import { useAppUpdate, type CloudInstallRequest } from "@/components/AppUpdate";
import { readCloudConfig } from "@/lib/cloud-config";
import { AppCard, AppCardGrid, type AppCardAction } from "@/components/AppCard";
import { ACTION_OCCASIONAL, ACTION_OPEN } from "@/lib/action-colors";
import {
  cloudOnlyPermissions,
  cloudWebLinks,
  consentDiffers,
  type DeployedApp,
  hasPages,
  sharedAddressMoveConsent,
  surfacesOf,
  type AppSurface,
  type LocalAppEntry,
} from "@/lib/app-types";

/** Why a tile from the registry alone cannot redeploy or re-register. */
function noFolder(surface: AppSurface): string {
  return `Add the app's folder in Discover apps to ${surface === "web" ? "redeploy" : "re-register"}`;
}

function InstalledBadge({ verb }: { verb: string }) {
  return (
    <Badge
      variant="secondary"
      className="text-xs bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200"
    >
      {verb}
    </Badge>
  );
}

export function CloudAppsSection({
  apps,
  leading,
}: {
  apps: LocalAppEntry[] | null;
  /** Cards rendered ahead of the discovered apps — the built-in Data Server. */
  leading?: ReactNode;
}) {
  const [browserBaseUrl, setBrowserBaseUrl] = useState<string | null>(null);
  // The domain whose `<appId>.<domain>` names are apps' own addresses, or null
  // while the cloud can serve none (STA-95). Own cloudfront.net names on a
  // deployment without a domain come with PR 6.
  const [ownDomain, setOwnDomain] = useState<string | null>(null);
  // null = config not yet read; false = no usable cloud setup (missing config
  // or region), which gates installs. The cloud Data Server card above surfaces
  // the "Set up cloud" CTA, so this section only disables installs.
  const [cloudReady, setCloudReady] = useState<boolean | null>(null);
  const [credError, setCredError] = useState<string | null>(null);
  // The cloud registry, the install panel and its one run slot live in the
  // update flow, which the local cards share. See AppUpdate.tsx.
  const {
    registry,
    cloudRunning: running,
    installCloud,
    requestUpdate,
    updatingAppId,
  } = useAppUpdate();
  const registryRows = registry.kind === "ready" ? registry.rows : null;
  const webIds = registryRows && new Set(registryRows.filter((a) => a.webApp).map((a) => a.appId));
  const mobileIds =
    registryRows && new Set(registryRows.filter((a) => a.mobileApp).map((a) => a.appId));
  // The install waiting on the consent dialog, or null when none is open.
  const [pendingConsent, setPendingConsent] = useState<{
    entry: LocalAppEntry;
    surface: AppSurface;
    title: string;
    run: (address?: "own" | "shared") => void;
    /** Whether the app is in the cloud already, so its card holds the address. */
    installed: boolean;
    /** The address an installed web app answers on now. */
    installedAddress: "own" | "shared";
    /** Whether a local install approved the file access (APP-LIFE-311). */
    approvedLocally: boolean;
    /** What the cloud runs now, for the words about existing viewers. */
    deployed: DeployedApp;
  } | null>(null);
  // A move to the shared address waiting on the operator's answer: the
  // shared address exposes an offline-ready app's browser copies to other
  // apps (APP-LIFE-312).
  const [pendingMove, setPendingMove] = useState<{
    name: string;
    words: string;
    run: () => void;
  } | null>(null);
  // The consent dialog's "Own address" setting on a first install, on by
  // default (APP-LIFE-288).
  const [ownAddressOn, setOwnAddressOn] = useState(true);

  // Resolve the browser-facing base URL from the persisted cloud config so each
  // app's Open ↗ link (`${browserBaseUrl}/apps/${appId}/`) survives a reload.
  // Prefer the CloudFront distribution (publicBaseUrl) so the app loads
  // same-origin with the common-data image bytes it fetches; fall back to the raw
  // gateway for pre-CloudFront configs. Once cloud is set up, showing the link
  // is harmless even before install.
  useEffect(() => {
    (async () => {
      const cfg = await readCloudConfig();
      setBrowserBaseUrl(cfg?.publicBaseUrl ?? cfg?.apiGatewayUrl ?? null);
      const domain = cfg?.customDomainStatus;
      setOwnDomain(domain?.status === "active" && domain.wildcard ? domain.name : null);
      // A usable cloud setup needs config present with a derivable region
      // (region comes from the userPoolId). Without it, installs can't run.
      setCloudReady(!!cfg?.region);
    })();
  }, []);

  const handleInstall = async (request: CloudInstallRequest) => {
    setCredError(null);
    const result = await installCloud(request);
    if (!result.ok && result.error) setCredError(result.error);
  };

  const listedIds = new Set((apps ?? []).map((a) => a.appId));
  const unlisted = apps === null ? [] : (registryRows ?? []).filter((r) => !listedIds.has(r.appId));
  // The consent dialog offers the address only on a web app's first install,
  // and never for a site-only app, whose site answers on the main address
  // (SITES-039).
  const addressSetting =
    pendingConsent?.surface === "web" &&
    !pendingConsent.installed &&
    ownDomain !== null &&
    hasPages(pendingConsent.entry.manifest);
  // The address the dialog's offline lines name: the setting while it shows,
  // an installed app's current address, else the shared address, which is
  // where an app lands while the cloud offers no own address (APP-LIFE-297).
  const consentAddress: "own" | "shared" = addressSetting
    ? ownAddressOn
      ? "own"
      : "shared"
    : pendingConsent?.installed
      ? pendingConsent.installedAddress
      : "shared";

  return (
    <div className="flex flex-col gap-3">
      {credError && (
        <Alert variant="destructive">
          <AlertTitle>Error</AlertTitle>
          <AlertDescription>{credError}</AlertDescription>
        </Alert>
      )}

      {registry.kind === "database" && (
        <Alert>
          <AlertDescription>{registry.message}</AlertDescription>
        </Alert>
      )}

      {apps === null && <p className="text-sm text-muted-foreground">Loading…</p>}
      {apps !== null && apps.length === 0 && unlisted.length === 0 && (
        <p className="text-sm text-muted-foreground">No cloud apps found.</p>
      )}

      <AppCardGrid>
        {leading}
        {apps?.flatMap((entry) => {
          const name = entry.manifest.name ?? entry.appId;
          const row = registryRows?.find((r) => r.appId === entry.appId);
          // One run at a time across every tile, and none before cloud is set up.
          // A locally installed app deploys only the manifest the user
          // approved, so a first cloud install waits until the local install
          // takes the folder's changed manifest. An installed tile's update
          // goes through the update dialog, which approves it.
          const changed =
            entry.sourceState === "changed"
              ? "Its folder holds a changed manifest. Choose Start or Redeploy to update it."
              : undefined;
          const blocked = !cloudReady
            ? "Set up cloud before installing apps"
            : running
              ? "Another cloud install is running"
              : updatingAppId === entry.appId
                ? `${name} is updating`
                : entry.sourceState === "invalid"
                  ? "Its folder holds an invalid manifest. Fix the manifest first"
                  : entry.sourceState === "missing"
                    ? "Its source folder is not found"
                    : undefined;

          // One tile per surface the manifest offers. Each tile reads only its
          // own registry column and installs only its own surface.
          return surfacesOf(entry).map((surface) => {
            const tileName = surface === "web" ? name : `${name} Mobile`;
            // A null set means the registry hasn't been read yet (user not
            // signed in, cloud not set up, or the read errored). The tile
            // then reads as not installed rather than guessing.
            const installed = (surface === "web" ? webIds : mobileIds)?.has(entry.appId) ?? false;
            // Two records carry a past approval. A local install pins the
            // manifest the person approved, and the cloud deploys that pinned
            // manifest. A cloud install records the manifest it deployed in the
            // registry. Either one covers this install unless the folder's
            // manifest now asks for something the dialog would show that the
            // approved one did not. A first cloud install of an app never
            // installed locally has neither record, and asks. The local
            // approval never showed what only a cloud install creates, so it
            // covers only a manifest that asks for none of it (APP-LIFE-097,
            // APP-LIFE-311).
            const deployed = row?.manifest ?? null;
            const approvedLocally = entry.status === "active";
            const approved =
              (approvedLocally && cloudOnlyPermissions(entry.manifest).length === 0) ||
              (deployed !== null && !consentDiffers(deployed, entry.manifest));
            const run = (address?: "own" | "shared") =>
              void handleInstall({
                appId: entry.appId,
                appName: name,
                surfaces: [surface],
                title: surface === "mobile" ? `Register ${tileName}` : `Install ${name} in cloud`,
                // The manifest the consent showed, or the one the tile's
                // earlier approval covers.
                approvedManifest: entry.manifest,
                ...(address ? { address } : {}),
              });
            // An app on its own address can move back to the shared one, and
            // one on the shared address can move once the cloud serves own
            // addresses (APP-LIFE-292).
            const move =
              surface !== "web" || !installed || !hasPages(entry.manifest)
                ? null
                : row?.ownAddress
                  ? ("shared" as const)
                  : ownDomain
                    ? ("own" as const)
                    : null;
            const moveAction: AppCardAction[] = move
              ? [
                  {
                    label: move === "own" ? "Use own address" : "Use shared address",
                    onSelect: () => {
                      const runMove = () =>
                        void handleInstall({
                          appId: entry.appId,
                          appName: name,
                          surfaces: ["web"],
                          title:
                            move === "own"
                              ? `Move ${name} to ${entry.appId}.${ownDomain}`
                              : `Move ${name} to the shared address`,
                          approvedManifest: entry.manifest,
                          move,
                        });
                      // The deployed manifest decides what members' browsers hold.
                      const held = deployed ?? entry.manifest;
                      if (move === "shared" && held.infraRequirements?.offline?.replica === true) {
                        setPendingMove({
                          name,
                          words: sharedAddressMoveConsent(held),
                          run: runMove,
                        });
                      } else {
                        runMove();
                      }
                    },
                    disabled: blocked !== undefined,
                    title: blocked,
                  },
                ]
              : [];
            const install = approved
              ? () => run()
              : () => {
                  setOwnAddressOn(true);
                  setPendingConsent({
                    entry,
                    surface,
                    title:
                      surface === "web" ? `Install ${name} in the cloud?` : `Register ${tileName}?`,
                    run,
                    installed,
                    installedAddress: row?.ownAddress ? "own" : "shared",
                    approvedLocally,
                    deployed: registryRows === null ? "unknown" : (row ?? null),
                  });
                };

            const actions: AppCardAction[] = installed
              ? [
                  {
                    label: surface === "web" ? `Redeploy ${name}` : `Re-register ${tileName}`,
                    // An install behind the folder updates through the
                    // update dialog, which offers every behind surface and
                    // always the one clicked.
                    onSelect: () => {
                      if (!requestUpdate(entry, { redeploy: surface })) install();
                    },
                    disabled: blocked !== undefined,
                    title: blocked,
                  },
                  ...moveAction,
                ]
              : [];

            const verb = surface === "web" ? "Installed" : "Registered";

            let primary: ReactNode = null;
            if (!installed) {
              primary = (
                // The title sits on the wrapper because a disabled button
                // swallows the hover that would raise the tooltip.
                <span className="block" title={blocked ?? changed}>
                  <Button
                    size="sm"
                    className={ACTION_OCCASIONAL}
                    onClick={install}
                    disabled={blocked !== undefined || changed !== undefined}
                  >
                    {surface === "web" ? `Install ${name} in cloud` : `Register ${tileName}`}
                  </Button>
                </span>
              );
            } else if (surface === "web") {
              // What the cloud runs decides the links, not the folder.
              primary = (
                <WebLinks
                  name={name}
                  links={cloudWebLinks(
                    entry.appId,
                    deployed ?? entry.manifest,
                    browserBaseUrl,
                    row?.ownAddress,
                  )}
                />
              );
            }

            return (
              <AppCard
                key={`${entry.appId}:${surface}`}
                name={tileName}
                version={entry.manifest.version ?? "?"}
                description={
                  surface === "web"
                    ? entry.manifest.description
                    : `The ${name} mobile app can sign in and sync with this cloud.`
                }
                actions={actions}
                badges={
                  installed ? (
                    <InstalledBadge verb={verb} />
                  ) : (
                    <Badge variant="outline" className="text-xs">
                      Not {verb.toLowerCase()}
                    </Badge>
                  )
                }
                primary={primary}
              />
            );
          });
        })}
        {unlisted.flatMap((row) => {
          const name = row.name ?? row.appId;
          const surfaces: AppSurface[] = [
            ...(row.webApp ? (["web"] as const) : []),
            ...(row.mobileApp ? (["mobile"] as const) : []),
          ];
          // Redeploy and Re-register build from the app's folder, which no
          // scanned folder holds.
          return surfaces.map((surface) => {
            const tileName = surface === "web" ? name : `${name} Mobile`;
            return (
              <AppCard
                key={`${row.appId}:${surface}`}
                name={tileName}
                version={row.version}
                description="Installed in the cloud. Its folder is not in Discover apps."
                actions={[
                  {
                    label: surface === "web" ? `Redeploy ${name}` : `Re-register ${tileName}`,
                    disabled: true,
                    title: noFolder(surface),
                  },
                ]}
                badges={<InstalledBadge verb={surface === "web" ? "Installed" : "Registered"} />}
                primary={
                  surface === "web" ? (
                    <WebLinks
                      name={name}
                      links={cloudWebLinks(row.appId, row.manifest, browserBaseUrl, row.ownAddress)}
                    />
                  ) : null
                }
              />
            );
          });
        })}
      </AppCardGrid>

      <Dialog open={pendingMove !== null} onOpenChange={(open) => !open && setPendingMove(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Move {pendingMove?.name}?</DialogTitle>
          </DialogHeader>
          <p className="text-sm">{pendingMove?.words}</p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setPendingMove(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                const move = pendingMove;
                setPendingMove(null);
                move?.run();
              }}
            >
              Move
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {pendingConsent && (
        <ConsentDialog
          entry={pendingConsent.entry}
          surface={pendingConsent.surface}
          title={pendingConsent.title}
          address={consentAddress}
          approvedLocally={pendingConsent.approvedLocally}
          deployed={pendingConsent.deployed}
          onApprove={() => {
            const { run } = pendingConsent;
            setPendingConsent(null);
            // Left on, the app follows the deployment's default, which is its
            // own address here; a later domain change then moves it too. A
            // redeploy keeps the recorded choice, which the card's action moves.
            run(addressSetting && !ownAddressOn ? "shared" : undefined);
          }}
          onCancel={() => setPendingConsent(null)}
        >
          {addressSetting && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={ownAddressOn}
                onChange={(e) => setOwnAddressOn(e.target.checked)}
              />
              <span className="font-medium">
                Own address: {pendingConsent.entry.appId}.{ownDomain}
              </span>
            </label>
          )}
        </ConsentDialog>
      )}
    </div>
  );
}

/**
 * An installed cloud web app's links: the app itself, and its public site
 * when the deployed manifest declares one.
 */
function WebLinks({
  name,
  links,
}: {
  name: string;
  links: { app: string | null; site: string | null };
}): ReactNode {
  if (!links.app && !links.site) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {links.app && (
        <Button asChild size="sm" className={ACTION_OPEN}>
          <a href={links.app} target="_blank" rel="noopener noreferrer" title={links.app}>
            Open {name} ↗
          </a>
        </Button>
      )}
      {links.site && (
        <Button asChild size="sm" variant="outline">
          <a href={links.site} target="_blank" rel="noopener noreferrer" title={links.site}>
            Public site ↗
          </a>
        </Button>
      )}
    </div>
  );
}
