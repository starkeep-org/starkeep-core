/**
 * Which cloud apps an account may use (STA-351): the checklist that the
 * dialog "Apps for <email>" and the add form share, and the dialog itself.
 */
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/** Every app, those installed later included, or exactly the apps listed by ID. */
export type AppChoice = "all" | readonly string[];

export interface CloudAppName {
  readonly id: string;
  readonly name: string;
  /** Whether the app reads or writes files of common data. */
  readonly usesCommonData: boolean;
}

/**
 * What `choice` allows. An account without common data may use ticked apps
 * alone, so "All apps" allows it none.
 */
const effectiveApps = (choice: AppChoice, commonData: boolean): AppChoice =>
  choice === "all" && !commonData ? [] : choice;

/**
 * `choice` without the apps that are no longer installed, which the checklist
 * does not show. A save leaves their stored rows alone.
 */
export function installedChoice(choice: AppChoice, apps: readonly CloudAppName[]): AppChoice {
  return choice === "all" ? choice : choice.filter((id) => apps.some((app) => app.id === id));
}

/** "All apps", "1 app" or "3 apps", and `none` for no app. */
export function appsLabel(
  choice: AppChoice,
  apps: readonly CloudAppName[],
  commonData: boolean,
  none: string = "No apps",
): string {
  const shown = installedChoice(effectiveApps(choice, commonData), apps);
  if (shown === "all") return "All apps";
  if (shown.length === 0) return none;
  return shown.length === 1 ? "1 app" : `${shown.length} apps`;
}

/**
 * "All apps" above the apps. Without common data the apps stand alone, and a
 * note marks each one that uses common data.
 */
export function AppChecklist({
  apps,
  choice: stored,
  commonData,
  onChange,
  disabled,
}: {
  apps: readonly CloudAppName[];
  choice: AppChoice;
  /** Whether the account has common data. */
  commonData: boolean;
  onChange: (choice: AppChoice) => void;
  disabled: boolean;
}) {
  const choice = effectiveApps(stored, commonData);
  const all = choice === "all";
  return (
    <div className="flex max-h-72 flex-col gap-2 overflow-y-auto text-sm">
      {commonData && (
        <label className="flex items-center gap-2 font-medium">
          <input
            type="checkbox"
            checked={all}
            disabled={disabled}
            onChange={(e) => onChange(e.target.checked ? "all" : [])}
          />
          All apps
        </label>
      )}
      {apps.length === 0 ? (
        <p className="text-muted-foreground">No cloud apps</p>
      ) : (
        apps.map((app) => (
          <label
            key={app.id}
            className={`flex items-center gap-2 ${commonData ? "pl-5" : ""} ${all ? "text-muted-foreground" : ""}`}
          >
            <input
              type="checkbox"
              checked={!all && choice.includes(app.id)}
              disabled={disabled || all}
              onChange={(e) =>
                onChange(
                  all
                    ? choice
                    : e.target.checked
                      ? [...choice, app.id]
                      : choice.filter((id) => id !== app.id),
                )
              }
            />
            {app.name}
            {!commonData && app.usesCommonData && (
              <span className="text-xs text-muted-foreground">Uses common data</span>
            )}
          </label>
        ))
      )}
    </div>
  );
}

/** `onSave` closes the dialog on success and answers the message to show on failure. */
export function EditAppsDialog({
  account,
  apps,
  initial,
  commonData,
  onSave,
  onClose,
}: {
  account: string;
  apps: readonly CloudAppName[];
  initial: AppChoice;
  /** Whether the account has common data. */
  commonData: boolean;
  onSave: (choice: AppChoice) => Promise<string | null>;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<AppChoice>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setError(null);
    const failure = await onSave(installedChoice(choice, apps));
    setSaving(false);
    setError(failure);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle className="pr-8 break-words">Apps for {account}</DialogTitle>
        </DialogHeader>
        <AppChecklist
          apps={apps}
          choice={choice}
          commonData={commonData}
          onChange={setChoice}
          disabled={saving}
        />
        {error && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={() => void save()} disabled={saving}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
