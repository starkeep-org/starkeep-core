/**
 * The install consent dialog: what an app asks for, shown before any install
 * acts on it.
 *
 * Both install paths open it. A local install always does. A cloud install
 * does unless the person already approved the same manifest locally and the
 * manifest asks for nothing only a cloud install creates (APP-LIFE-097,
 * APP-LIFE-311). The local dialog leaves out the public website, the
 * background jobs and the offline copy, which only a cloud install creates
 * (F13a). The update dialog
 * (`AppUpdate.tsx`) builds on it too: it adds its choices as children, and
 * shows the file access only when the update changes it.
 *
 * The quality step belongs to the local install only: it sets the local
 * library's stand-in standards, which a cloud action has no business setting.
 * The dependency line shows for a local install and a cloud web install, both
 * of which run the app's install command in its folder. A mobile registration
 * runs no command, so its dialog names none.
 */
import { useEffect, useState, type ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  accessLead,
  categoriesOf,
  grantPermissions,
  jobsConsent,
  libraryViewsConsent,
  offlineConsent,
  publicSharingConsent,
  publicSiteConsent,
  groupsConsent,
  sharedDataConsent,
  type AppSurface,
  type ConsentAddress,
  type DeployedApp,
  type DependencyPlan,
  type LocalAppEntry,
  type ManifestSummary,
} from "@/lib/app-types";
import {
  draftOf,
  draftProblems,
  draftsEqual,
  LibraryStandardsFields,
  saveLibraryStandards,
  type Category,
  type LibraryStandardsDraft,
  type LibraryStandardsResponse,
} from "@/components/LibraryStandardsSection";

export function ConsentDialog({
  entry,
  surface = "local",
  title,
  showAccess = true,
  approveLabel,
  approveDisabled = false,
  cloudLines = surface !== "local",
  address,
  approvedLocally = false,
  deployed = null,
  refusal = [],
  children,
  onApprove,
  onCancel,
}: {
  entry: LocalAppEntry;
  /** Where the approved install acts. Defaults to the local install. */
  surface?: "local" | AppSurface;
  /** The question the dialog asks. Defaults to "Install <name>?". */
  title?: string;
  /** False hides the file access and public links. Defaults to true. */
  showAccess?: boolean;
  /** The approve button's label. Defaults to "Approve & Install" or "Approve & Register". */
  approveLabel?: string;
  approveDisabled?: boolean;
  /**
   * Whether the approved install acts in the cloud, so the dialog shows the
   * cloud-only permissions. Defaults to any surface but the local one; the
   * update dialog sets it when its choice includes the cloud.
   */
  cloudLines?: boolean;
  /**
   * The address the cloud web app answers on. `shared` adds the shared
   * address's exposure to the offline copy's lines (APP-LIFE-297).
   */
  address?: ConsentAddress;
  /** Marks the file access as approved on this computer (APP-LIFE-311). */
  approvedLocally?: boolean;
  /** The app that a cloud install replaces, or null for a first install. */
  deployed?: DeployedApp;
  /** Why no install can follow. Shown in place of the approve button. */
  refusal?: readonly string[];
  /** Shown below the title, ahead of the file access. */
  children?: ReactNode;
  onApprove: () => void;
  onCancel: () => void;
}) {
  const grants = entry.manifest.infraRequirements?.fileAccess ?? [];
  const allAccess = entry.manifest.infraRequirements?.fileAccessAll ?? false;
  const quality = useQualityStep(entry.manifest, surface === "local");
  const [saving, setSaving] = useState(false);
  const dependencies = useDependencyPlan(entry.appId, surface !== "mobile");
  // The offline copy lives in a browser, so a mobile registration shows none.
  const offline = cloudLines && surface !== "mobile" ? offlineConsent(entry.manifest, address) : [];

  const views = cloudLines ? libraryViewsConsent(entry.manifest, deployed) : [];
  const together = cloudLines ? sharedDataConsent(entry.manifest) : [];
  const groups = cloudLines ? groupsConsent(entry.manifest) : [];

  const approve = async () => {
    if (quality && !draftsEqual(quality.draft, draftOf(quality.state.current))) {
      setSaving(true);
      const refused = await saveLibraryStandards(quality.draft);
      setSaving(false);
      if (refused.length > 0) {
        quality.setProblems(refused);
        return;
      }
    }
    onApprove();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-background rounded-lg border shadow-lg max-w-lg w-full max-h-full overflow-y-auto flex flex-col gap-4 p-5">
        <h3 className="text-lg font-semibold">
          {title ?? `Install ${entry.manifest.name ?? entry.appId}?`}
        </h3>
        {children}
        {/* The terminal install prints the same words from consent-text.ts;
            consent-cli-parity.test.tsx holds the markup to them. */}
        {!showAccess ? null : allAccess ? (
          <div className="text-sm">
            This app is the <span className="font-medium">User-Data-Owner</span>: read + write
            access to
            <span className="font-mono"> all files</span>, including unclassified ones.
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {accessLead({ ...entry.manifest, id: entry.appId })}
          </p>
        )}
        {showAccess && approvedLocally && (
          <Badge variant="secondary" className="text-xs self-start">
            Approved locally
          </Badge>
        )}

        {showAccess && grants.length > 0 && (
          <ul className="flex flex-col gap-2">
            {grants.map((g, i) => {
              const { files: dataPermissions, metadata: metadataPermissions } = grantPermissions(g);
              return (
                <Collapsible key={i} asChild>
                  <li className="border rounded-md p-3 flex flex-col gap-2">
                    <div className="flex items-center gap-2 text-sm flex-wrap">
                      <span className="font-medium">{categoriesOf(g.types)}</span>
                      <Badge variant="secondary" className="text-xs">
                        files: {dataPermissions}
                      </Badge>
                      <Badge variant="secondary" className="text-xs">
                        metadata: {metadataPermissions}
                      </Badge>
                      <CollapsibleTrigger className="group ml-auto flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                        {g.types.length} {g.types.length === 1 ? "type" : "types"}
                        <ChevronDownIcon className="size-3.5 transition-transform group-data-[state=open]:rotate-180" />
                      </CollapsibleTrigger>
                    </div>
                    <CollapsibleContent>
                      <p className="font-mono text-xs text-muted-foreground">
                        {g.types.map((t) => t.split("/")[1] ?? t).join(", ")}
                      </p>
                    </CollapsibleContent>
                  </li>
                </Collapsible>
              );
            })}
          </ul>
        )}

        {showAccess && publicSharingConsent(entry.manifest) && (
          <div className="border rounded-md p-3 text-sm flex flex-col gap-1">
            <span className="font-medium">Public links</span>
            <span className="text-muted-foreground">{publicSharingConsent(entry.manifest)}</span>
          </div>
        )}

        {showAccess && cloudLines && publicSiteConsent({ ...entry.manifest, id: entry.appId }) && (
          <div className="border rounded-md p-3 text-sm flex flex-col gap-1">
            <span className="font-medium">Public website</span>
            <span className="text-muted-foreground">
              {publicSiteConsent({ ...entry.manifest, id: entry.appId })}
            </span>
          </div>
        )}

        {showAccess && cloudLines && jobsConsent(entry.manifest).length > 0 && (
          <div className="border rounded-md p-3 text-sm flex flex-col gap-1">
            <span className="font-medium">Background jobs</span>
            {jobsConsent(entry.manifest).map((line) => (
              <span key={line} className="text-muted-foreground">
                {line}
              </span>
            ))}
          </div>
        )}

        {showAccess && offline.length > 0 && (
          <div className="border rounded-md p-3 text-sm flex flex-col gap-1">
            <span className="font-medium">Offline copy</span>
            {offline.map((line) => (
              <span key={line} className="text-muted-foreground">
                {line}
              </span>
            ))}
          </div>
        )}

        {showAccess && views.length > 0 && (
          <div className="border rounded-md p-3 text-sm flex flex-col gap-1">
            <span className="font-medium">Library views</span>
            {views.map((line) => (
              <span key={line} className="text-muted-foreground">
                {line}
              </span>
            ))}
          </div>
        )}

        {showAccess && together.length > 0 && (
          <div className="border rounded-md p-3 text-sm flex flex-col gap-1">
            <span className="font-medium">Shared by all users</span>
            {together.map((line) => (
              <span key={line} className="text-muted-foreground">
                {line}
              </span>
            ))}
          </div>
        )}

        {showAccess && groups.length > 0 && (
          <div className="border rounded-md p-3 text-sm flex flex-col gap-1">
            <span className="font-medium">Shared in groups</span>
            {groups.map((line) => (
              <span key={line} className="text-muted-foreground">
                {line}
              </span>
            ))}
          </div>
        )}

        {dependencies?.kind === "run" && (
          <p className="text-sm text-muted-foreground">
            Install runs <code className="text-xs">{dependencies.display}</code> in{" "}
            <code className="text-xs break-all">{dependencies.cwd}</code>, which runs the
            app&rsquo;s own install scripts.
          </p>
        )}
        {dependencies?.kind === "refused" && (
          <p className="text-sm text-muted-foreground">
            Install will not run <code className="text-xs">{dependencies.display}</code>:{" "}
            {dependencies.reason} Run it yourself in{" "}
            <code className="text-xs break-all">{dependencies.cwd}</code>.
          </p>
        )}

        {quality && (
          <div className="border-t pt-4 flex flex-col gap-3">
            <h4 className="text-sm font-medium">Quality kept when originals archive</h4>
            <p className="text-xs text-muted-foreground">
              Larger originals archive to deep storage, and a copy at this size stays available. The
              setting covers your whole Starkeep library for every app, because deep archiving is a
              core data concern that no single app owns. You can change the setting later in Admin →
              Data Server card menu → Storage.
            </p>
            <LibraryStandardsFields
              state={quality.state}
              draft={quality.draft}
              onChange={quality.setDraft}
              categories={quality.categories}
            />
            {quality.problems.length > 0 && (
              <ul className="text-sm text-destructive">
                {quality.problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {refusal.map((problem) => (
          <p key={problem} className="text-sm text-destructive">
            {problem}
          </p>
        ))}

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          {refusal.length === 0 && (
            <Button
              onClick={() => void approve()}
              disabled={
                saving ||
                approveDisabled ||
                (quality !== null && draftProblems(quality.draft, quality.state.ranges).length > 0)
              }
            >
              {saving
                ? "Saving…"
                : (approveLabel ??
                  (surface === "mobile" ? "Approve & Register" : "Approve & Install"))}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The dependency command Install would run for `appId`, or null before the
 * answer. `enabled` is false for a mobile registration, which runs no command,
 * and the hook then never asks.
 */
function useDependencyPlan(appId: string, enabled: boolean): DependencyPlan | null {
  const [plan, setPlan] = useState<DependencyPlan | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    fetch(`/api/apps/${encodeURIComponent(appId)}/dependencies`)
      .then(async (res) => (res.ok ? ((await res.json()) as DependencyPlan) : null))
      .then((p) => live && setPlan(p))
      .catch(() => {
        // The dialog shows no command line; Install reports any failure.
      });
    return () => {
      live = false;
    };
  }, [appId, enabled]);
  return enabled ? plan : null;
}

/**
 * The install flow's one-time quality step: shown for an app that reads photos
 * or videos while the person has set no value and the library holds none of
 * those originals yet. Null when the step does not apply, or while the daemon
 * has not answered — installing never waits on it. `enabled` is false outside
 * the local install, and the step then never asks the daemon.
 */
function useQualityStep(
  manifest: ManifestSummary,
  enabled: boolean,
): {
  state: LibraryStandardsResponse;
  draft: LibraryStandardsDraft;
  setDraft: (draft: LibraryStandardsDraft) => void;
  categories: Category[];
  problems: string[];
  setProblems: (problems: string[]) => void;
} | null {
  const [state, setState] = useState<LibraryStandardsResponse | null>(null);
  const [draft, setDraft] = useState<LibraryStandardsDraft | null>(null);
  const [problems, setProblems] = useState<string[]>([]);

  const read = mediaCategoriesRead(manifest);
  const wanted = enabled && read.length > 0;
  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    fetch("/api/library/stand-in-standards")
      .then((r) => r.json())
      .then((body: LibraryStandardsResponse) => {
        if (cancelled || body.offline || !body.current) return;
        setState(body);
        setDraft(draftOf(body.current));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [wanted]);

  if (!wanted || !state || !draft || state.set) return null;
  const categories = read.filter((c) => state.libraryOriginals[c].count === 0);
  if (categories.length === 0) return null;
  return { state, draft, setDraft, categories, problems, setProblems };
}

/** The stand-in categories an app's manifest reads, in display order. */
function mediaCategoriesRead(manifest: ManifestSummary): Category[] {
  const types = (manifest.infraRequirements?.fileAccess ?? []).flatMap((g) => g.types);
  return (["image", "video"] as const).filter((c) => types.some((t) => t.startsWith(`${c}/`)));
}
