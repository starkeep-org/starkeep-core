/**
 * The cloud's custom domain, such as photos.example.com, beside its
 * cloudfront.net name.
 *
 * Every change runs the cloud data server install, which acts on the domain in
 * `~/.starkeep/config.json` and reports back in `customDomainStatus`. A domain
 * whose zone sits in Route53 in the deployment's AWS account goes live in that
 * one run. A domain hosted anywhere else takes two runs: the first requests a
 * certificate and shows two records, the one that proves ownership and the
 * CNAME that points the domain at the distribution. "Finish" attaches the
 * domain once the certificate is issued and the CNAME resolves, so the domain
 * becomes the canonical host only when it works. "Check now" reads the
 * certificate and the domain's DNS, as the signed-in operator.
 *
 * "Set up" first asks which case applies, then confirms before it saves. For a
 * domain in an account zone, the dialog names the records the install adds
 * there. For any other domain, it lists the steps at the operator's provider.
 *
 * The cloudfront.net name keeps working throughout, so nothing sent before the
 * domain breaks. Removing the domain breaks every link sent with it.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { CheckIcon, ChevronDownIcon, CopyIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CommandOutput } from "./CommandOutput";
import { operatorSession } from "@/lib/operator-session";
import { readCloudConfig, type CloudConfig } from "@/lib/cloud-config";
import { runInstallStream } from "@/lib/install-stream-client";
import { ACTION_OCCASIONAL } from "@/lib/action-colors";
import {
  certificateSentence,
  consentPagesSentence,
  customDomainNext,
  pointsSentence,
  recordsToAdd,
  removeWords,
  setUpWords,
  signInPageSentence,
  wildcardCertificateSentence,
  wildcardPointsSentence,
  wildcardRecordSentence,
  type DomainTextBlock,
} from "@starkeep/admin-installer/custom-domain-text";

/** What "Check now" found; see the route's `checkCustomDomain`. */
interface Check {
  certificateStatus?: string;
  pointsAtDistribution: boolean;
  /** Whether `*.<domain>` points at the cloud; absent from an older server. */
  wildcardPointsAtDistribution?: boolean;
  /** The certificate that adds `*.<domain>` to a domain from before own addresses. */
  wildcardCertificateStatus?: string;
  /** Someone else's record at `*.<domain>` now, null once it is gone. */
  wildcardRecordNow?: string | null;
  /** Whether the consent pages' own address leads to the gateway. */
  connectAnswers?: boolean;
  /** Whether `auth.<domain>` shows this cloud's sign-in page. */
  signInAnswers?: boolean;
}

/** Text with names in backticks, the names shown in a fixed-width font. */
function Marked({ text }: { text: string }) {
  return (
    <>
      {text.split("`").map((part, i) =>
        i % 2 === 1 ? (
          <span key={i} className="font-mono break-all text-foreground">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

/**
 * The shared words of a dialog (`custom-domain-text.ts`), which the terminal
 * prints too.
 */
function DomainText({ blocks }: { blocks: DomainTextBlock[] }) {
  return (
    <div className="flex flex-col gap-2 text-sm text-muted-foreground">
      {blocks.map((block, i) => {
        if (block.kind === "paragraph") {
          return (
            <p key={i}>
              <Marked text={block.text} />
            </p>
          );
        }
        const items = block.items.map((item, j) => (
          <li key={j}>{block.records ? item : <Marked text={item} />}</li>
        ));
        if (block.ordered) {
          return (
            <ol key={i} className="flex list-decimal flex-col gap-1 pl-5">
              {items}
            </ol>
          );
        }
        return (
          <ul
            key={i}
            className={
              block.records
                ? "flex flex-col gap-1 font-mono break-all text-foreground"
                : "flex flex-col gap-1"
            }
          >
            {items}
          </ul>
        );
      })}
    </div>
  );
}

/**
 * Marks an update this tab started, kept across a page reload. In development
 * the install restarts admin-web, and the page reloads with it. The marker
 * lets the section follow the run again, or report how it ended.
 */
const RUN_MARKER = "starkeep.custom-domain-run";

/** A marker older than this belongs to a run long over. */
const RUN_MARKER_MAX_AGE_MS = 60 * 60_000;

function readRunMarker(): boolean {
  try {
    const at = Number(sessionStorage.getItem(RUN_MARKER));
    return at > 0 && Date.now() - at <= RUN_MARKER_MAX_AGE_MS;
  } catch {
    return false;
  }
}

function writeRunMarker(running: boolean): void {
  try {
    if (running) sessionStorage.setItem(RUN_MARKER, String(Date.now()));
    else sessionStorage.removeItem(RUN_MARKER);
  } catch {
    // Without storage, a reload mid-update loses the output, not the run.
  }
}

/** A DNS record to copy into the domain's provider. */
function RecordLine({ name, type, value }: { name: string; type: string; value: string }) {
  const [copied, setCopied] = useState<"name" | "value" | null>(null);
  const copy = (which: "name" | "value", text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(which);
      setTimeout(() => setCopied(null), 2_000);
    });
  };
  return (
    <dl className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-1 rounded-md border bg-muted/40 p-2 text-sm">
      <dt className="text-muted-foreground">Type</dt>
      <dd className="font-mono">{type}</dd>
      <span />
      <dt className="text-muted-foreground">Name</dt>
      <dd className="font-mono break-all">{name}</dd>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={copied === "name" ? "Copied" : "Copy name"}
        onClick={() => copy("name", name)}
      >
        {copied === "name" ? <CheckIcon /> : <CopyIcon />}
      </Button>
      <dt className="text-muted-foreground">Value</dt>
      <dd className="font-mono break-all">{value}</dd>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={copied === "value" ? "Copied" : "Copy value"}
        onClick={() => copy("value", value)}
      >
        {copied === "value" ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </dl>
  );
}

export function CustomDomainSection({ onChanged }: { onChanged: () => void }) {
  const [config, setConfig] = useState<CloudConfig | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  /** The domain "Set up" waits to save until the operator approves, and its account zone. */
  const [confirmSetUp, setConfirmSetUp] = useState<{
    domain: string;
    zone: string | null;
  } | null>(null);
  const [run, setRun] = useState<{
    lines: string[];
    status: "running" | "success" | "failure";
  } | null>(null);

  const load = useCallback(async () => {
    const cfg = await readCloudConfig();
    setConfig(cfg);
    setInput(cfg?.customDomain ?? "");
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** Save the domain, or clear it with null. */
  async function saveDomain(domain: string | null): Promise<boolean> {
    const res = await fetch("/api/custom-domain", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ domain }),
    });
    if (res.ok) return true;
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    setError(body.error ?? `Saving the domain failed (${res.status}).`);
    return false;
  }

  /**
   * Run the cloud data server install, which acts on the saved domain.
   * `reattach` follows a run this tab started before a reload.
   */
  async function update(reattach = false) {
    setRun({ lines: [], status: "running" });
    setCheck(null);
    writeRunMarker(true);
    try {
      if (!reattach) await operatorSession();
      const outcome = await runInstallStream(
        "/api/cloud-data-server/install",
        reattach ? { reattach: true } : {},
        {
          onLine: (line) => setRun((r) => (r ? { ...r, lines: [...r.lines, line] } : r)),
        },
      );
      if (outcome.kind === "done") {
        setRun((r) => (r ? { ...r, status: "success" } : r));
      } else {
        setRun((r) =>
          r ? { lines: [...r.lines, `Error: ${outcome.message}`], status: "failure" } : r,
        );
      }
    } catch (err) {
      setRun((r) =>
        r
          ? {
              lines: [...r.lines, `Error: ${err instanceof Error ? err.message : String(err)}`],
              status: "failure",
            }
          : r,
      );
    }
    writeRunMarker(false);
    await load();
    onChanged();
  }

  // An update under way when the page reloaded shows its progress again.
  const resumeChecked = useRef(false);
  useEffect(() => {
    if (resumeChecked.current) return;
    resumeChecked.current = true;
    if (!readRunMarker()) return;
    setBusy(true);
    void update(true).finally(() => setBusy(false));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function act(step: () => Promise<boolean | void>) {
    setBusy(true);
    setError(null);
    try {
      if ((await step()) !== false) await update();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Clear a saved domain no install has applied. The cloud never answered on
   * it, so the change needs no update; the section offers one only if an
   * earlier domain is still attached.
   */
  async function removeUnapplied() {
    setBusy(true);
    setError(null);
    try {
      if (await saveDomain(null)) {
        setInput("");
        await load();
      }
    } finally {
      setBusy(false);
    }
  }

  /**
   * Find whether the domain's zone lives in this account, so the confirmation
   * describes the case that applies.
   */
  async function setUp(raw: string) {
    setBusy(true);
    setError(null);
    let found: { domain: string; zone: string | null };
    try {
      await operatorSession();
      const res = await fetch("/api/custom-domain/zone", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ domain: raw }),
      });
      const body = (await res.json()) as {
        domain: string;
        zone: string | null;
        error?: string;
      };
      if (!res.ok)
        throw new Error(body.error ?? `Finding the domain's zone failed (${res.status}).`);
      found = body;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
      return;
    }
    setBusy(false);
    setConfirmSetUp(found);
  }

  async function checkNow() {
    setBusy(true);
    setError(null);
    try {
      await operatorSession();
      const res = await fetch("/api/custom-domain/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      const body = (await res.json()) as Check & { error?: string };
      if (!res.ok) throw new Error(body.error ?? `The check failed (${res.status}).`);
      setCheck(body);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (!config) return null;
  const domain = config.customDomain;
  const status = config.customDomainStatus;
  const applied = !!domain && status?.name === domain;
  const issued = check?.certificateStatus === "ISSUED";
  const pointed = check?.pointsAtDistribution === true;
  const cnameReport = check && domain && pointsSentence(domain, pointed);
  // Apps' own addresses resolve through the wildcard name (STA-95). Finish
  // does not wait for it: every app answers on the shared address meanwhile.
  const wildcardReport =
    check && domain && ` ${wildcardPointsSentence(domain, !!check.wildcardPointsAtDistribution)}`;
  const records = recordsToAdd(applied ? status : undefined, config.connectAddress).map((r) => (
    <RecordLine key={r.name} name={r.name} type={r.type} value={r.value} />
  ));
  // An active domain whose apps, sign-in page or consent pages wait only on an
  // update for their own addresses (CLOUD-SETUP-178): the section offers the update.
  const next = customDomainNext({
    domain,
    status,
    check: check ?? undefined,
    connect: config.connectAddress,
  });
  const pages = [
    signInPageSentence(status, config.connectAddress, check?.signInAnswers),
    consentPagesSentence(config.connectAddress, check?.connectAnswers),
  ].filter((sentence) => sentence !== null);
  const updateForAddresses = status?.status === "active" && next.kind === "apply" && (
    <Button className={ACTION_OCCASIONAL} disabled={busy} onClick={() => void act(async () => {})}>
      Update cloud
    </Button>
  );

  let body: React.ReactNode;
  if (!domain && status) {
    // Cleared, but the install that drops the domain has not finished.
    body = (
      <>
        <p className="text-sm">
          {status.status === "pending-validation" ? (
            <>
              The cloud never served <span className="font-mono">{status.name}</span>. Update the
              cloud to delete the certificate requested for it.
            </>
          ) : status.status === "awaiting-dns" ? (
            <>
              The cloud still accepts <span className="font-mono">{status.name}</span>, but no link
              uses it. Update the cloud to finish removing the domain.
            </>
          ) : (
            <>
              The cloud still answers on <span className="font-mono">{status.name}</span>. Update
              the cloud to finish removing the domain.
            </>
          )}
        </p>
        <div>
          <Button
            className={ACTION_OCCASIONAL}
            disabled={busy}
            onClick={() => void act(async () => {})}
          >
            Update cloud
          </Button>
        </div>
      </>
    );
  } else if (!domain || !applied) {
    body = (
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void setUp(input);
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="min-w-56 max-w-sm flex-1"
            placeholder="www.example.com"
            aria-label="Custom domain"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={busy}
          />
          <Button
            type="submit"
            className={ACTION_OCCASIONAL}
            disabled={busy || input.trim() === ""}
          >
            Set up
          </Button>
        </div>
        {
          // What a removal left for the next update.
          !domain &&
            pages.map((sentence) => (
              <p key={sentence} className="text-xs text-muted-foreground">
                <Marked text={sentence} />
              </p>
            ))
        }
        {domain && !applied && (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs text-muted-foreground">
              The cloud has not set up {domain} yet. Press "Set up" to run the update.
            </p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void removeUnapplied()}
            >
              Remove
            </Button>
          </div>
        )}
      </form>
    );
  } else if (status?.status === "pending-validation") {
    body = (
      <>
        <p className="text-sm">
          Add these records at your DNS provider for <span className="font-mono">{domain}</span>,
          then press "Check now". The first proves you own the domain, and the certificate usually
          issues within minutes of it appearing. The second points the domain at the cloud. The
          third points every name under the domain at the cloud, which gives each app its own
          address.
        </p>
        {records}
        {check && (
          <div className="text-sm" role="status">
            <p>{certificateSentence(check.certificateStatus)}</p>
            <p>
              {cnameReport}
              {wildcardReport}
            </p>
            {issued && pointed && <p>Press "Finish" to attach the domain.</p>}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy} onClick={() => void checkNow()}>
            Check now
          </Button>
          <Button
            className={ACTION_OCCASIONAL}
            disabled={busy || !issued || !pointed}
            onClick={() => void act(async () => {})}
          >
            Finish
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => setConfirmRemove(true)}>
            Cancel
          </Button>
        </div>
      </>
    );
  } else if (status?.status === "awaiting-dns") {
    body = (
      <>
        <p className="text-sm">
          The cloud is ready to answer on <span className="font-mono">{domain}</span>, but the
          domain does not point at the cloud yet, so links keep the cloud's cloudfront.net address.
          Add these records at your DNS provider, then press "Check now".
        </p>
        {records}
        {check && (
          <p className="text-sm" role="status">
            {cnameReport}
            {wildcardReport}
            {pointed && ' Press "Finish" to make it the cloud\'s address.'}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy} onClick={() => void checkNow()}>
            Check now
          </Button>
          <Button
            className={ACTION_OCCASIONAL}
            disabled={busy || !pointed}
            onClick={() => void act(async () => {})}
          >
            Finish
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => setConfirmRemove(true)}>
            Remove
          </Button>
        </div>
      </>
    );
  } else {
    body = (
      <>
        <p className="text-sm">
          The cloud answers on <span className="font-mono">{domain}</span>.
        </p>
        {pages.map((sentence) => (
          <p key={sentence} className="text-sm">
            <Marked text={sentence} />
          </p>
        ))}
        {status?.mode === "route53" && status.wildcardRecord && (
          // CLOUD-SETUP-177: a record someone else made keeps the wildcard
          // name, and with it every app's own address, out.
          <p className="text-sm text-muted-foreground" role="status">
            <Marked text={wildcardRecordSentence(status.wildcardRecord)} />
          </p>
        )}
        {status?.mode === "external" && (
          <>
            <p className="text-sm text-muted-foreground">
              Point the domain and every name under it at the cloud with these records at your DNS
              provider. A reinstall of the cloud changes the value.
            </p>
            {records}
            {check && (
              <div className="text-sm" role="status">
                <p>
                  {cnameReport}
                  {wildcardReport}
                </p>
                {check.wildcardCertificateStatus && (
                  // A domain from before own addresses (CLOUD-SETUP-178).
                  <p>{wildcardCertificateSentence(domain, check.wildcardCertificateStatus)}</p>
                )}
              </div>
            )}
          </>
        )}
        <div className="flex flex-wrap gap-2">
          {status?.mode === "external" && (
            <Button variant="outline" disabled={busy} onClick={() => void checkNow()}>
              Check now
            </Button>
          )}
          {updateForAddresses}
          <Button variant="outline" disabled={busy} onClick={() => setConfirmRemove(true)}>
            Remove
          </Button>
        </div>
      </>
    );
  }

  return (
    <Collapsible className="flex flex-col gap-4">
      <CollapsibleTrigger className="group flex items-center gap-2 self-start text-left">
        <h2 className="text-lg font-medium">Custom Domain</h2>
        <ChevronDownIcon className="size-4 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>

      <CollapsibleContent className="flex flex-col gap-3 rounded-lg border bg-card p-4">
        {body}
        {error && (
          <Alert variant="destructive">
            <AlertTitle>Custom domain</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </CollapsibleContent>

      <Dialog open={confirmSetUp !== null} onOpenChange={(open) => !open && setConfirmSetUp(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Set up {confirmSetUp?.domain}</DialogTitle>
          </DialogHeader>
          {confirmSetUp && (
            <DomainText blocks={setUpWords(confirmSetUp.domain, confirmSetUp.zone, "admin")} />
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirmSetUp(null)}>
              Cancel
            </Button>
            <Button
              className={ACTION_OCCASIONAL}
              onClick={() => {
                const domain = confirmSetUp?.domain;
                setConfirmSetUp(null);
                if (domain) void act(() => saveDomain(domain));
              }}
            >
              Set up
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* The last install recorded the domain's mode, so the dialog names the
          exact changes. */}
      <Dialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Remove {domain}</DialogTitle>
          </DialogHeader>
          {domain && <DomainText blocks={removeWords(domain, status, config.connectAddress)} />}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirmRemove(false)}>
              Keep it
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirmRemove(false);
                setInput("");
                void act(() => saveDomain(null));
              }}
            >
              Remove
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={run !== null}
        onOpenChange={(open) => !open && run?.status !== "running" && setRun(null)}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Updating the cloud</DialogTitle>
          </DialogHeader>
          {run && <CommandOutput lines={run.lines} status={run.status} className="h-96" />}
          <div className="flex justify-end">
            <Button disabled={run?.status === "running"} onClick={() => setRun(null)}>
              Close
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </Collapsible>
  );
}
