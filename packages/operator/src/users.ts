/**
 * Managing the deployment's accounts: listing them, creating one, moving one
 * in and out of the two groups, choosing its apps, naming its person, resetting
 * a password, signing one out of every device, and disabling one. admin-web's Users routes
 * and `starkeep user` both call these functions.
 *
 * ## The two groups
 *
 * - `starkeep-admins` administers the deployment. Only its members get AWS
 *   credentials from the identity pool.
 * - `starkeep-users` has common data: a library that syncs through the cloud.
 *
 * An account may be in either, both or none. Outside `starkeep-users` it uses
 * the apps on its list alone, with the apps' own data. The cloud data server
 * checks the group and the list on every call. Creating an account sends Cognito's
 * invitation email with a temporary password; there is no self-service sign-up.
 *
 * ## Whose credentials
 *
 * Cognito user management is the admin-app role's own grant (see
 * `admin-app-policy.ts`), so these calls run as the signed-in admin. A
 * device's only credential is its owner's sign-in, so every act on devices is
 * an act on the account in the pool, and nothing here reaches SSM.
 *
 * ## What it refuses
 *
 * Removing the last enabled admin from the admins group, disabling it, and
 * disabling the signed-in admin. Each would leave nobody able to administer
 * the deployment. A disabled admin cannot sign in, so the count leaves
 * disabled admins out. A refusal throws {@link UserRefusal}.
 */
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDisableUserCommand,
  AdminEnableUserCommand,
  AdminRemoveUserFromGroupCommand,
  AdminSetUserPasswordCommand,
  AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
  ListUsersInGroupCommand,
  type UserType,
} from "@aws-sdk/client-cognito-identity-provider";
import { randomBytes } from "node:crypto";
import type { AdminCredentials } from "./admin-session";
import {
  effectiveApps,
  installedCloudApps,
  readAccountApps,
  requireInstalled,
  saveAccountApps,
  type AppChoice,
  type CloudAppName,
} from "./account-apps";
import { checkedName, readAccountNames, saveAccountName } from "./account-names";
import { forgetBrowserKeys } from "./browser-keys";
import type { InstallerPoolOptions } from "./installer-db";
import { UserInputError, UserNotFound, UserRefusal } from "./user-errors";

export type { AppChoice, CloudAppName } from "./account-apps";
export { UserInputError, UserNotFound, UserRefusal } from "./user-errors";

export const ADMINS_GROUP = "starkeep-admins";
export const DATA_GROUP = "starkeep-users";
export const GROUPS = [ADMINS_GROUP, DATA_GROUP] as const;
export type Group = (typeof GROUPS)[number];

/** An account as Cognito holds it. */
export interface Account {
  /** The Cognito username, which is the user's `sub` in a pool keyed by email. */
  readonly username: string;
  readonly email: string | null;
  readonly enabled: boolean;
  /** Cognito's account status, e.g. FORCE_CHANGE_PASSWORD until first sign-in. */
  readonly status: string | null;
  readonly admin: boolean;
  readonly data: boolean;
}

export interface UserView extends Account {
  /**
   * The apps the account may use by {@link effectiveApps}, uninstalled ones
   * included, or null when the cloud's database did not say.
   */
  readonly apps: AppChoice | null;
  /** The person's name, "" without one, or null when the cloud's database did not say. */
  readonly name: string | null;
}

/**
 * The account exists, but a group step after its creation failed, so it
 * lacks this group and each group after it.
 */
export class GroupStepFailed extends Error {
  constructor(
    readonly email: string,
    /** The groups that the account still lacks, the one that failed first. */
    readonly missing: readonly Group[],
    cause: unknown,
  ) {
    super(
      `Created ${email}, but could not add it to the ${missing[0]} group: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "GroupStepFailed";
  }
}

/**
 * The account exists, but its chosen apps were not saved. It joined none of
 * the groups asked for, so the person never holds more than the operator chose.
 */
export class AppsStepFailed extends Error {
  constructor(
    readonly email: string,
    readonly apps: readonly string[],
    readonly groups: readonly Group[],
    cause: unknown,
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `Created ${email}, but could not save its apps: ${reason.replace(/\.$/, "")}. ` +
        "The account has no data access yet.",
    );
    this.name = "AppsStepFailed";
  }
}

/** The account exists with its apps and its groups, but its name was not saved. */
export class NameStepFailed extends Error {
  constructor(
    readonly email: string,
    cause: unknown,
  ) {
    super(
      `Created ${email}, but could not save the name: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "NameStepFailed";
  }
}

export const LAST_ADMIN_ERROR = "This is the last admin. Make someone else an admin first.";
export const DISABLE_SELF_ERROR = "You cannot disable your own account.";

/** The pool and the admin acting on it. */
export interface UserPool {
  client: Pick<CognitoIdentityProviderClient, "send">;
  poolId: string;
  /** The signed-in admin's username (`sub`), which may not disable itself. */
  actingAs: string;
  /**
   * Delete every browser key of the user whose `sub` is given (STA-95). Absent
   * when this computer does not know the cloud's database, which then has no
   * browser key to delete.
   */
  forgetBrowserKeys?: (userId: string) => Promise<void>;
  /** The apps of each account (STA-351). Absent as `forgetBrowserKeys` is. */
  apps?: AccountApps;
  /** The name of each account's person (STA-463). Absent as `forgetBrowserKeys` is. */
  names?: AccountNames;
}

/** `account-apps.ts` on one cloud. `timeoutMs` shortens the wait for a read. */
export interface AccountApps {
  read(timeoutMs?: number): Promise<Map<string, AppChoice>>;
  installed(timeoutMs?: number): Promise<CloudAppName[]>;
  save(userId: string, choice: AppChoice, installedAppIds: readonly string[]): Promise<void>;
}

/** `account-names.ts` on one cloud. `timeoutMs` shortens the wait for a read. */
export interface AccountNames {
  read(timeoutMs?: number): Promise<Map<string, string>>;
  save(userId: string, name: string): Promise<void>;
}

/** Where the cloud's database is, for the deletes that run beside Cognito's calls. */
export interface CloudDatabase {
  hostname: string;
  stackPrefix: string;
}

export function userPool(
  admin: AdminCredentials,
  poolId: string,
  database?: CloudDatabase,
): UserPool {
  const cluster: InstallerPoolOptions | undefined = database && {
    hostname: database.hostname,
    stackPrefix: database.stackPrefix,
    region: admin.region,
    credentials: admin.stsCredentials,
  };
  return {
    ...(cluster
      ? {
          forgetBrowserKeys: (userId: string) => forgetBrowserKeys(cluster, userId),
          apps: {
            read: (timeoutMs) => readAccountApps({ ...cluster, timeoutMs }),
            installed: (timeoutMs) => installedCloudApps({ ...cluster, timeoutMs }),
            save: (userId, choice, installed) =>
              saveAccountApps(cluster, userId, choice, installed),
          } satisfies AccountApps,
          names: {
            read: (timeoutMs) => readAccountNames({ ...cluster, timeoutMs }),
            save: (userId, name) => saveAccountName(cluster, userId, name),
          } satisfies AccountNames,
        }
      : {}),
    client: new CognitoIdentityProviderClient({
      region: admin.region,
      credentials: {
        accessKeyId: admin.stsCredentials.accessKeyId,
        secretAccessKey: admin.stsCredentials.secretAccessKey,
        sessionToken: admin.stsCredentials.sessionToken,
      },
    }),
    poolId,
    actingAs: admin.sub,
  };
}

async function allUsers(pool: UserPool): Promise<UserType[]> {
  const users: UserType[] = [];
  let token: string | undefined;
  do {
    const page = await pool.client.send(
      new ListUsersCommand({ UserPoolId: pool.poolId, PaginationToken: token }),
    );
    users.push(...(page.Users ?? []));
    token = page.PaginationToken;
  } while (token);
  return users;
}

async function membersOf(
  pool: UserPool,
  group: Group,
  { enabledOnly = false } = {},
): Promise<Set<string>> {
  const members = new Set<string>();
  let token: string | undefined;
  do {
    const page = await pool.client.send(
      new ListUsersInGroupCommand({ UserPoolId: pool.poolId, GroupName: group, NextToken: token }),
    );
    for (const user of page.Users ?? [])
      if (user.Username && !(enabledOnly && user.Enabled === false)) members.add(user.Username);
    token = page.NextToken;
  } while (token);
  return members;
}

/** Whether taking `username` out of the enabled admins would leave none. */
async function isLastEnabledAdmin(pool: UserPool, username: string): Promise<boolean> {
  // A disabled admin cannot sign in, so only enabled admins count.
  const admins = await membersOf(pool, ADMINS_GROUP, { enabledOnly: true });
  if (!admins.has(username)) return false;
  admins.delete(username);
  return admins.size === 0;
}

/**
 * How long the account list waits for the cloud's database. The list and every
 * action on it need Cognito alone, and admin-web answers a password reset with
 * the list, so a database that does not answer must hold neither back.
 */
export const APPS_WAIT_MS = 5_000;

/** What `read` answers within {@link APPS_WAIT_MS}, or null. Never throws. */
async function orNull<T>(what: string, read: Promise<T> | undefined): Promise<T | null> {
  if (!read) return null;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer within ${APPS_WAIT_MS / 1000} seconds`)),
      APPS_WAIT_MS,
    );
  });
  try {
    return await Promise.race([read, late]);
  } catch (err) {
    console.warn(
      `[diag] could not read the accounts' ${what}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The apps an operator can choose for an account, or null when the read failed. */
export function choosableApps(pool: UserPool): Promise<CloudAppName[] | null> {
  return orNull("apps", pool.apps?.installed(APPS_WAIT_MS));
}

const NO_DATABASE =
  "This computer does not know the cloud's database. Finish the cloud setup first.";

function appsOf(pool: UserPool): AccountApps {
  if (!pool.apps) throw new UserRefusal(NO_DATABASE);
  return pool.apps;
}

function namesOf(pool: UserPool): AccountNames {
  if (!pool.names) throw new UserRefusal(NO_DATABASE);
  return pool.names;
}

/** What one account may use, among the installed apps. Throws when the read fails. */
export async function getUserApps(
  pool: UserPool,
  account: Pick<Account, "username" | "data">,
): Promise<AppChoice> {
  const apps = appsOf(pool);
  const [choices, installed] = await Promise.all([apps.read(), apps.installed()]);
  return installedChoice(effectiveApps(choices.get(account.username), account.data), installed);
}

/** `choice` without the apps that are no longer installed. */
export function installedChoice(choice: AppChoice, installed: readonly CloudAppName[]): AppChoice {
  return choice === "all" ? choice : choice.filter((id) => installed.some((app) => app.id === id));
}

/** Save which apps an account may use. */
export async function setUserApps(
  pool: UserPool,
  username: string,
  choice: AppChoice,
): Promise<void> {
  const apps = appsOf(pool);
  const installed = choice === "all" ? [] : await apps.installed();
  await apps.save(
    username,
    choice,
    installed.map((app) => app.id),
  );
}

/** The name of an account's person, or "" without one. Throws when the read fails. */
export async function getUserName(pool: UserPool, username: string): Promise<string> {
  return (await namesOf(pool).read()).get(username) ?? "";
}

/** Save the name of an account's person, or clear it with "". Answers the stored name. */
export async function setUserName(
  pool: UserPool,
  username: string,
  typed: string,
): Promise<string> {
  const name = checkedName(typed);
  await namesOf(pool).save(username, name);
  return name;
}

/** Every account, with its two group memberships, its apps and its name, by email. */
export async function listUsers(pool: UserPool): Promise<UserView[]> {
  const [accounts, choices, names] = await Promise.all([
    listAccounts(pool),
    orNull("apps", pool.apps?.read(APPS_WAIT_MS)),
    orNull("names", pool.names?.read(APPS_WAIT_MS)),
  ]);
  return accounts.map((account) => ({
    ...account,
    apps: choices && effectiveApps(choices.get(account.username), account.data),
    name: names && (names.get(account.username) ?? ""),
  }));
}

async function listAccounts(pool: UserPool): Promise<Account[]> {
  const [users, admins, data] = await Promise.all([
    allUsers(pool),
    membersOf(pool, ADMINS_GROUP),
    membersOf(pool, DATA_GROUP),
  ]);
  return users
    .filter((u): u is UserType & { Username: string } => typeof u.Username === "string")
    .map((u) => ({
      username: u.Username,
      email: u.Attributes?.find((a) => a.Name === "email")?.Value ?? null,
      enabled: u.Enabled !== false,
      status: u.UserStatus ?? null,
      admin: admins.has(u.Username),
      data: data.has(u.Username),
    }))
    .sort((a, b) => (a.email ?? a.username).localeCompare(b.email ?? b.username));
}

/**
 * Create an account in the chosen groups. Cognito emails the invitation.
 *
 * An account limited to a list of apps gets the list before any group, and its
 * name last. The default, every app and no name, touches the cloud's database
 * not at all.
 */
export async function createUser(
  pool: UserPool,
  input: { email: string; admin?: boolean; data?: boolean; apps?: AppChoice; name?: string },
): Promise<void> {
  const email = input.email.trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new UserInputError("Enter the person's email address.");
  }
  const name = checkedName(input.name ?? "");
  const groups: Group[] = [
    ...(input.admin ? [ADMINS_GROUP as Group] : []),
    ...(input.data ? [DATA_GROUP as Group] : []),
  ];
  const choice = input.apps ?? "all";
  let installed: string[] = [];
  if (choice !== "all") {
    // Both reads come before the account exists: an app that is not installed
    // or a database without the tables refuses here and leaves nothing behind.
    const apps = appsOf(pool);
    const [found] = await Promise.all([apps.installed(), apps.read()]);
    installed = found.map((app) => app.id);
    requireInstalled(choice, installed);
  }
  // A database without the column refuses here as well.
  if (name) await namesOf(pool).read();
  let created;
  try {
    created = await pool.client.send(
      new AdminCreateUserCommand({
        UserPoolId: pool.poolId,
        Username: email,
        UserAttributes: [
          { Name: "email", Value: email },
          { Name: "email_verified", Value: "true" },
        ],
        DesiredDeliveryMediums: ["EMAIL"],
      }),
    );
  } catch (err) {
    if ((err as { name?: string }).name === "UsernameExistsException") {
      throw new UserRefusal(`An account with the email ${email} already exists.`);
    }
    throw err;
  }
  if (choice !== "all") {
    try {
      // The choice is stored by the account's `sub`, never by its email.
      const sub = created.User?.Username;
      if (!sub) throw new Error("Cognito did not name the new account");
      await appsOf(pool).save(sub, choice, installed);
    } catch (err) {
      throw new AppsStepFailed(email, choice, groups, err);
    }
  }
  const username = created.User?.Username ?? email;
  for (const [done, group] of groups.entries()) {
    try {
      await pool.client.send(
        new AdminAddUserToGroupCommand({
          UserPoolId: pool.poolId,
          Username: username,
          GroupName: group,
        }),
      );
    } catch (err) {
      throw new GroupStepFailed(email, groups.slice(done), err);
    }
  }
  if (name) {
    try {
      const sub = created.User?.Username;
      if (!sub) throw new Error("Cognito did not name the new account");
      await namesOf(pool).save(sub, name);
    } catch (err) {
      throw new NameStepFailed(email, err);
    }
  }
}

/**
 * Add an account to a group or take it out.
 *
 * Removal from `starkeep-users` keeps the account's browser keys. The offline
 * copy of an app on the account's list goes on with its key, and the cloud
 * refuses every other exchange once the session's ID token names no group.
 */
export async function setGroup(
  pool: UserPool,
  username: string,
  group: Group,
  member: boolean,
): Promise<void> {
  if (member) {
    await pool.client.send(
      new AdminAddUserToGroupCommand({
        UserPoolId: pool.poolId,
        Username: username,
        GroupName: group,
      }),
    );
    return;
  }
  if (group === ADMINS_GROUP && (await isLastEnabledAdmin(pool, username))) {
    throw new UserRefusal(LAST_ADMIN_ERROR);
  }
  await pool.client.send(
    new AdminRemoveUserFromGroupCommand({
      UserPoolId: pool.poolId,
      Username: username,
      GroupName: group,
    }),
  );
}

/**
 * Sign an account out of every device, without disabling it.
 *
 * Revokes every refresh token the account holds, so each of its devices stops
 * syncing once its ID token expires and asks for a new sign-in. The ID token
 * lasts 15 minutes on a computer or a phone, and an hour in a browser. A lost
 * phone is cut off this way: per-user, because the pool tracks no single
 * device's session. The account's browser keys are deleted too.
 */
export async function signOutEverywhere(pool: UserPool, username: string): Promise<void> {
  await pool.client.send(
    new AdminUserGlobalSignOutCommand({ UserPoolId: pool.poolId, Username: username }),
  );
  // An open offline copy registers its key again until its ID token expires.
  await pool.forgetBrowserKeys?.(username);
}

/**
 * Disable an account, or enable it again.
 *
 * Disabling also signs the user out everywhere, which revokes their refresh
 * tokens, so their devices stop syncing once their ID tokens expire.
 * Enabling restores sign-in only; each device asks for a new sign-in.
 */
export async function setEnabled(
  pool: UserPool,
  username: string,
  enabled: boolean,
): Promise<void> {
  if (enabled) {
    await pool.client.send(
      new AdminEnableUserCommand({ UserPoolId: pool.poolId, Username: username }),
    );
    return;
  }
  if (username === pool.actingAs) throw new UserRefusal(DISABLE_SELF_ERROR);
  if (await isLastEnabledAdmin(pool, username)) throw new UserRefusal(LAST_ADMIN_ERROR);
  await pool.client.send(
    new AdminDisableUserCommand({ UserPoolId: pool.poolId, Username: username }),
  );
  await signOutEverywhere(pool, username);
}

/**
 * The letters a temporary password is drawn from: no 0/O or 1/l/I, because an
 * admin reads it to the person or types it into a message.
 */
const TEMPORARY_PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** Sixteen letters from {@link TEMPORARY_PASSWORD_ALPHABET}: about 93 bits. */
export function temporaryPassword(): string {
  const bytes = randomBytes(16);
  let out = "";
  // 256 is not a multiple of the alphabet's size, so the bias toward early
  // letters is a fraction of a bit over the whole password. Not worth a
  // rejection loop for a password the person replaces at once.
  for (const byte of bytes)
    out += TEMPORARY_PASSWORD_ALPHABET[byte % TEMPORARY_PASSWORD_ALPHABET.length];
  return out;
}

/**
 * Give an account a new temporary password, for a person who forgot theirs.
 * Returns the password once, for the admin to send; it is stored nowhere.
 *
 * The account returns to `FORCE_CHANGE_PASSWORD`, so the person chooses a new
 * password at their next sign-in, on any device. Existing sessions are left
 * alone: a person who only forgot a password keeps syncing on the devices
 * still signed in.
 */
export async function resetPassword(pool: UserPool, username: string): Promise<string> {
  const password = temporaryPassword();
  await pool.client.send(
    new AdminSetUserPasswordCommand({
      UserPoolId: pool.poolId,
      Username: username,
      Password: password,
      Permanent: false,
    }),
  );
  return password;
}

/**
 * The account an email or a username names. Throws {@link UserInputError}
 * when none does.
 */
export async function findUser(pool: UserPool, ref: string): Promise<Account> {
  const users = await listAccounts(pool);
  const wanted = ref.trim().toLowerCase();
  const user =
    users.find((u) => u.username === ref) ?? users.find((u) => u.email?.toLowerCase() === wanted);
  if (!user) throw new UserNotFound(ref);
  return user;
}
