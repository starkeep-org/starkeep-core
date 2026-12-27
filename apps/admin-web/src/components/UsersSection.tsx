/**
 * The deployment's accounts: who administers it, whose data syncs, and who
 * may sign in at all.
 *
 * - **Admin** (`starkeep-admins`): manages users, cloud apps, settings and the
 *   deployment. Only admins can sign in to admin-web's cloud sections.
 * - **Common data** (`starkeep-users`): has a library that syncs through the
 *   cloud.
 *
 * An account may hold either, both or none.
 *
 * "Name" holds the person's name, which other members will see in apps.
 *
 * "Edit apps" limits an account to chosen cloud apps, or gives it every app
 * again. An account without common data uses exactly the ticked apps, with the
 * apps' own data, so "All apps" is not offered to it. The apps and the names come
 * from the cloud's database and everything else from Cognito, so a database that
 * does not answer hides these two alone.
 *
 * Creating an account sends Cognito's invitation email with a temporary
 * password. "Reset password" gives an account a new temporary password, shown
 * once for the admin to send. "Sign out all devices" ends every sign-in the
 * account holds, which is how a lost phone is cut off. Disabling an account
 * signs it out everywhere too.
 */

import { useCallback, useEffect, useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { operatorSession } from "@/lib/operator-session";
import { NotSignedInError, throwIfNotSignedIn } from "@/lib/admin-session-client";
import {
  AppChecklist,
  appsLabel,
  EditAppsDialog,
  installedChoice,
  type AppChoice,
  type CloudAppName,
} from "./AccountApps";
import { AdminSignInButton } from "./AdminSignInButton";
import { LibraryViews } from "./LibraryViews";

interface UserView {
  readonly username: string;
  readonly email: string | null;
  readonly enabled: boolean;
  readonly status: string | null;
  readonly admin: boolean;
  readonly data: boolean;
  /** The apps the account may use, or null when the cloud's database did not say. */
  readonly apps: AppChoice | null;
  /** The person's name, "" without one, or null when the cloud's database did not say. */
  readonly name: string | null;
}

/** What every users route answers. */
interface UsersAnswer {
  users: UserView[];
  /** The apps an operator can choose, or null when the read failed. */
  cloudApps: CloudAppName[] | null;
  temporaryPassword?: string;
}

type ListState =
  | { kind: "loading" }
  | { kind: "ready"; users: readonly UserView[]; unread: string }
  | { kind: "error"; message: string; signIn?: boolean };

class RequestFailed extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** POST one users route, which acts as the signed-in admin. Returns the refreshed list. */
async function call(path: string, extra: Record<string, unknown> = {}): Promise<UsersAnswer> {
  await operatorSession();
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(extra),
  });
  await throwIfNotSignedIn(res);
  const body = (await res.json()) as Partial<UsersAnswer> & { error?: string };
  if (!res.ok || !body.users)
    throw new RequestFailed(body.error ?? `Request failed (${res.status})`, res.status);
  return { ...body, users: body.users, cloudApps: body.cloudApps ?? null };
}

const nameOf = (user: UserView) => user.email ?? user.username;

/** The name of an account's person. "Save" shows while the field holds a change. */
function NameField({
  user,
  stored,
  busy,
  onSave,
}: {
  user: UserView;
  stored: string;
  busy: boolean;
  onSave: (name: string, saved: () => void) => void;
}) {
  /** What the admin typed instead of the stored name, or null. */
  const [draft, setDraft] = useState<string | null>(null);
  const changed = draft !== null && draft.trim() !== stored;
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed) onSave(draft, () => setDraft(null));
      }}
    >
      <Input
        className="w-44"
        dir="auto"
        placeholder="Name"
        value={draft ?? stored}
        aria-label={`Name of ${nameOf(user)}`}
        onChange={(e) => setDraft(e.target.value === stored ? null : e.target.value)}
        disabled={busy}
      />
      {changed && (
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={busy}
          aria-label={`Save name of ${nameOf(user)}`}
        >
          Save
        </Button>
      )}
    </form>
  );
}

export function UsersSection() {
  const [list, setList] = useState<ListState>({ kind: "loading" });
  const [email, setEmail] = useState("");
  const [newName, setNewName] = useState("");
  const [newAdmin, setNewAdmin] = useState(false);
  const [newData, setNewData] = useState(true);
  const [newApps, setNewApps] = useState<AppChoice>("all");
  const [choosingNewApps, setChoosingNewApps] = useState(false);
  // The last list that arrived. A later failed read keeps it, so the form never
  // hides a choice that the operator made for the new account.
  const [cloudApps, setCloudApps] = useState<readonly CloudAppName[] | null>(null);
  const [editing, setEditing] = useState<UserView | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const show = useCallback((answer: UsersAnswer) => {
    if (answer.cloudApps) setCloudApps(answer.cloudApps);
    setList({
      kind: "ready",
      users: answer.users,
      unread: [
        ...(!answer.cloudApps || answer.users.some((user) => user.apps === null) ? ["apps"] : []),
        ...(answer.users.some((user) => user.name === null) ? ["names"] : []),
      ].join(" and "),
    });
  }, []);

  const load = useCallback(async () => {
    try {
      show(await call("/api/users/list"));
    } catch (err) {
      setList({
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
        signIn: err instanceof NotSignedInError,
      });
    }
  }, [show]);

  /** Load the list again after a failed action, whose own message stays. */
  const reload = () => call("/api/users/list").then(show, () => {});

  useEffect(() => {
    void load();
  }, [load]);

  async function act(
    path: string,
    extra: Record<string, unknown>,
    done: (result: { temporaryPassword?: string }) => string,
    failed?: () => Promise<void>,
  ) {
    setBusy(true);
    setMessage(null);
    try {
      const result = await call(path, extra);
      show(result);
      setMessage({ kind: "ok", text: done(result) });
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof Error ? err.message : String(err) });
      await failed?.();
    } finally {
      setBusy(false);
    }
  }

  const create = () =>
    act(
      "/api/users",
      {
        email: email.trim(),
        name: newName,
        admin: newAdmin,
        data: newData,
        apps: installedChoice(newApps, cloudApps ?? []),
      },
      () => {
        setEmail("");
        setNewName("");
        setNewApps("all");
        setChoosingNewApps(false);
        return `Created ${email.trim()}. Cognito has emailed a temporary password.`;
      },
      // A creation that failed halfway leaves an account to show.
      reload,
    );

  /** Save the edited account's apps. Answers what went wrong, for the dialog to show. */
  async function saveApps(user: UserView, apps: AppChoice): Promise<string | null> {
    setBusy(true);
    setMessage(null);
    try {
      show(await call("/api/users/apps", { username: user.username, apps }));
      setEditing(null);
      setMessage({ kind: "ok", text: `Updated ${nameOf(user)}.` });
      return null;
    } catch (err) {
      if (err instanceof NotSignedInError) return err.message;
      // An app that was uninstalled meanwhile leaves the dialog. After a lost
      // answer the save may stand, so the row must show what the cloud holds.
      // The next save waits for this list, which would else replace its result.
      await reload();
      return err instanceof RequestFailed && [400, 409].includes(err.status)
        ? err.message
        : "Could not save apps.";
    } finally {
      setBusy(false);
    }
  }

  const saveName = (user: UserView, name: string, saved: () => void) =>
    act("/api/users/name", { username: user.username, name }, () => {
      saved();
      return `Updated ${nameOf(user)}.`;
    });

  const setGroup = (user: UserView, group: "starkeep-admins" | "starkeep-users", member: boolean) =>
    act(
      "/api/users/group",
      { username: user.username, group, member },
      () => `Updated ${user.email ?? user.username}.`,
    );

  const setEnabled = (user: UserView, enabled: boolean) =>
    act("/api/users/enabled", { username: user.username, enabled }, () =>
      enabled
        ? `Enabled ${user.email ?? user.username}. They sign in again on each device.`
        : `Disabled ${user.email ?? user.username} and signed them out of every device.`,
    );

  const signOutEverywhere = (user: UserView) =>
    act(
      "/api/users/sign-out",
      { username: user.username },
      () =>
        `Signed ${user.email ?? user.username} out of every device. Each one stops syncing within ` +
        "15 minutes, or within an hour in a browser, and asks them to sign in again.",
    );

  const resetPassword = (user: UserView) =>
    act(
      "/api/users/password",
      { username: user.username },
      ({ temporaryPassword }) =>
        `New temporary password for ${user.email ?? user.username}: ${temporaryPassword ?? "(none)"}. ` +
        "Send it to them; they choose their own at their next sign-in. It is not shown again.",
    );

  return (
    <Collapsible defaultOpen className="flex flex-col gap-4">
      <CollapsibleTrigger className="group flex items-center gap-2 self-start text-left">
        <h2 className="text-lg font-medium">Cloud Users</h2>
        <ChevronDownIcon className="size-4 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>

      <CollapsibleContent className="space-y-4">
        <form
          className="space-y-3 rounded-lg border bg-card p-4"
          aria-label="Add a user"
          onSubmit={(e) => {
            e.preventDefault();
            if (email.trim() !== "") void create();
          }}
        >
          <h3 className="text-sm font-medium">Add a user</h3>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Input
              className="min-w-56 flex-1"
              placeholder="Email address"
              value={email}
              aria-label="New user's email"
              onChange={(e) => setEmail(e.target.value)}
              disabled={busy}
            />
            <Input
              className="w-44"
              dir="auto"
              placeholder="Name"
              value={newName}
              aria-label="New user's name"
              onChange={(e) => setNewName(e.target.value)}
              disabled={busy}
            />
            <div
              className="flex items-center gap-3 text-sm"
              role="group"
              aria-label="New user's roles"
            >
              <span className="text-muted-foreground">Roles:</span>
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={newAdmin}
                  onChange={(e) => setNewAdmin(e.target.checked)}
                  disabled={busy}
                />
                Admin
              </label>
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={newData}
                  onChange={(e) => setNewData(e.target.checked)}
                  disabled={busy}
                />
                Common data
              </label>
            </div>
            {cloudApps && (
              <Button
                type="button"
                variant="outline"
                aria-expanded={choosingNewApps}
                disabled={busy}
                onClick={() => setChoosingNewApps((open) => !open)}
              >
                Apps: {appsLabel(newApps, cloudApps, newData, "none")}
                <ChevronDownIcon
                  className={`transition-transform ${choosingNewApps ? "rotate-180" : ""}`}
                />
              </Button>
            )}
            <Button type="submit" disabled={busy || email.trim() === ""}>
              Add user
            </Button>
          </div>
          {cloudApps && choosingNewApps && (
            <div role="group" aria-label="New user's apps">
              <AppChecklist
                apps={cloudApps}
                choice={newApps}
                commonData={newData}
                onChange={setNewApps}
                disabled={busy}
              />
            </div>
          )}
        </form>

        {message && (
          <p
            className={message.kind === "error" ? "text-sm text-destructive" : "text-sm"}
            role="status"
          >
            {message.text}
          </p>
        )}

        {list.kind === "ready" && list.unread && (
          <p className="text-sm text-destructive">Could not load {list.unread}.</p>
        )}

        {list.kind === "loading" ? (
          <p className="text-muted-foreground text-sm">Loading users…</p>
        ) : list.kind === "error" ? (
          <Alert variant="destructive">
            <AlertTitle>Could not load users</AlertTitle>
            <AlertDescription className="flex flex-col items-start gap-3">
              {list.message}
              {list.signIn && <AdminSignInButton variant="outline" />}
            </AlertDescription>
          </Alert>
        ) : (
          <ul className="divide-y rounded-lg border bg-card" aria-label="Users">
            {list.users.map((user) => (
              <li key={user.username} className="flex flex-wrap items-center gap-3 p-3">
                <div className="min-w-56 flex-1">
                  <p className="text-sm font-medium break-words">
                    {user.email ?? user.username}
                    {!user.enabled && (
                      <span className="ml-2 text-xs text-muted-foreground">Disabled</span>
                    )}
                    {user.status === "FORCE_CHANGE_PASSWORD" && (
                      <span className="ml-2 text-xs text-muted-foreground">Invited</span>
                    )}
                  </p>
                </div>
                {user.name !== null && (
                  <NameField
                    user={user}
                    stored={user.name}
                    busy={busy}
                    onSave={(name, saved) => void saveName(user, name, saved)}
                  />
                )}
                <label className="flex items-center gap-1 text-sm">
                  <input
                    type="checkbox"
                    checked={user.admin}
                    disabled={busy}
                    aria-label={`${user.email ?? user.username} is an admin`}
                    onChange={(e) => void setGroup(user, "starkeep-admins", e.target.checked)}
                  />
                  Admin
                </label>
                <label className="flex items-center gap-1 text-sm">
                  <input
                    type="checkbox"
                    checked={user.data}
                    disabled={busy}
                    aria-label={`${user.email ?? user.username} has common data`}
                    onChange={(e) => void setGroup(user, "starkeep-users", e.target.checked)}
                  />
                  Common data
                </label>
                {cloudApps && user.apps && (
                  <>
                    <span className="min-w-14 text-right text-sm text-muted-foreground">
                      {appsLabel(user.apps, cloudApps, user.data)}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setEditing(user)}
                    >
                      Edit apps
                    </Button>
                  </>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void resetPassword(user)}
                >
                  Reset password
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void signOutEverywhere(user)}
                >
                  Sign out all devices
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void setEnabled(user, !user.enabled)}
                >
                  {user.enabled ? "Disable" : "Enable"}
                </Button>
              </li>
            ))}
          </ul>
        )}

        {list.kind === "ready" && <LibraryViews />}

        {editing?.apps && cloudApps && (
          <EditAppsDialog
            account={nameOf(editing)}
            apps={cloudApps}
            initial={editing.apps}
            commonData={editing.data}
            onSave={(choice) => saveApps(editing, choice)}
            onClose={() => setEditing(null)}
          />
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
