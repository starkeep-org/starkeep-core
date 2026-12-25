/**
 * The views between members in the Cloud Users section (STA-461): who views whose
 * library in which app, each with "End". Members start views in an app, so
 * nothing here offers to. Without a view, nothing shows.
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { operatorSession } from "@/lib/operator-session";
import { throwIfNotSignedIn } from "@/lib/admin-session-client";

/** A view as the route answers it. */
interface LibraryView {
  id: string;
  ownerEmail: string;
  viewerEmail: string;
  app: { id: string; name: string };
}

async function call(path: string, body: Record<string, unknown> = {}): Promise<LibraryView[]> {
  await operatorSession();
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await throwIfNotSignedIn(res);
  const answer = (await res.json()) as { views?: LibraryView[]; error?: string };
  if (!res.ok || !answer.views) throw new Error(answer.error ?? `Request failed (${res.status})`);
  return answer.views;
}

export function LibraryViews() {
  const [views, setViews] = useState<readonly LibraryView[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (path: string, body?: Record<string, unknown>) => {
    setFailure(null);
    try {
      setViews(await call(path, body));
    } catch {
      setFailure(body ? "Could not end the view." : "Could not load views.");
    }
  }, []);

  useEffect(() => {
    void load("/api/users/views/list");
  }, [load]);

  const end = async (view: LibraryView) => {
    setBusy(true);
    await load("/api/users/views/end", { id: view.id });
    setBusy(false);
  };

  return (
    <>
      {views.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">Views between members</h3>
          <ul className="divide-y rounded-lg border bg-card" aria-label="Views between members">
            {views.map((view) => (
              <li key={view.id} className="flex flex-wrap items-center gap-3 p-3">
                <p className="min-w-56 flex-1 text-sm break-words">
                  {view.viewerEmail} views the library of {view.ownerEmail}
                </p>
                <span className="text-sm text-muted-foreground">{view.app.name}</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-label={`End: ${view.viewerEmail} views the library of ${view.ownerEmail} in ${view.app.name}`}
                  onClick={() => void end(view)}
                >
                  End
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {failure && (
        <p className="text-sm text-destructive" role="alert">
          {failure}
        </p>
      )}
    </>
  );
}
