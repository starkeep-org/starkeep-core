/**
 * The `user` commands: the deployment's accounts, as admin-web's Users
 * section manages them, through `@starkeep/operator/users`. Every command
 * runs as the signed-in admin and names an account by its email or its
 * username. The messages are admin-web's.
 */
import { readConfig } from "@starkeep/operator/config";
import {
  ADMINS_GROUP,
  AppsStepFailed,
  choosableApps,
  createUser,
  DATA_GROUP,
  findUser,
  getUserApps,
  getUserName,
  GroupStepFailed,
  installedChoice,
  listUsers,
  resetPassword,
  setEnabled,
  setGroup,
  setUserApps,
  setUserName,
  signOutEverywhere,
  userPool,
  UserInputError,
  UserNotFound,
  UserRefusal,
  type Account,
  type AppChoice,
  type CloudAppName,
  type Group,
  type UserPool,
  type UserView,
} from "@starkeep/operator/users";
import { adminCredentialsOrSignIn } from "../cloud";
import { flag, stringFlag, type Command, type ParsedArgs } from "../command";
import { CliError, EXIT_USAGE, usageError } from "../errors";
import type { Io } from "../io";

async function pool(io: Io): Promise<UserPool> {
  const config = readConfig();
  const poolId = config?.userPoolId;
  if (typeof poolId !== "string") {
    throw new CliError("This computer has no cloud. Run `starkeep setup --cloud` first.");
  }
  const hostname = config?.auroraEndpoint;
  const stackPrefix = config?.stackPrefix;
  return userPool(
    await adminCredentialsOrSignIn(io),
    poolId,
    typeof hostname === "string" && typeof stackPrefix === "string"
      ? { hostname, stackPrefix }
      : undefined,
  );
}

/** The flags that name the groups, each after a space. */
const groupFlags = (groups: readonly Group[]) =>
  groups.map((g) => (g === ADMINS_GROUP ? " --admin" : " --data")).join("");

/**
 * Run `act`, turning a refusal or an unknown account into exit 1 and bad
 * input into exit 2.
 */
async function acting<T>(act: () => Promise<T>): Promise<T> {
  try {
    return await act();
  } catch (err) {
    if (err instanceof UserRefusal) throw new CliError(err.message, 1, "REFUSED");
    if (err instanceof UserNotFound) throw new CliError(err.message, 1, "NOT_FOUND");
    if (err instanceof GroupStepFailed) {
      throw new CliError(
        `${err.message}\nThe account exists. Add the group with \`starkeep user grant ${err.email}${groupFlags(err.missing)}\`.`,
        1,
        "PARTIAL",
      );
    }
    if (err instanceof AppsStepFailed) {
      const flags = groupFlags(err.groups);
      throw new CliError(
        `${err.message}\nFinish the account with these commands:\n` +
          `  starkeep user apps ${err.email} --only ${err.apps.join(",")}` +
          // An account in no group is whole once it has its apps.
          (flags && `\n  starkeep user grant ${err.email}${flags}`),
        1,
        "PARTIAL",
      );
    }
    if (err instanceof UserInputError) throw new CliError(err.message, EXIT_USAGE, "INVALID_INPUT");
    throw err;
  }
}

const name = (u: Account) => u.email ?? u.username;

function oneAccount(args: ParsedArgs, verb: string): string {
  if (args.positionals.length !== 1) {
    throw usageError(`Name one account by its email: starkeep user ${verb} <email>`);
  }
  return args.positionals[0]!;
}

/** The groups `--admin` and `--data` name, at least one. */
function groupsOf(args: ParsedArgs, verb: string): Group[] {
  const groups: Group[] = [
    ...(flag(args, "admin") ? [ADMINS_GROUP as Group] : []),
    ...(flag(args, "data") ? [DATA_GROUP as Group] : []),
  ];
  if (groups.length === 0) {
    throw usageError(
      `Name the group: starkeep user ${verb} <email> --admin (cloud operator rights) or --data (a synced library).`,
    );
  }
  return groups;
}

/** The app IDs that `--only` or `--apps` lists. */
function appIds(value: string, flagName: string): string[] {
  const ids = value.split(",").map((id) => id.trim());
  if (ids.includes("")) throw usageError(`List the apps by ID: --${flagName} photos,notes`);
  return [...new Set(ids)];
}

/** What `user apps` saves, or null when no flag asks for a change. */
function wantedApps(args: ParsedArgs): AppChoice | null {
  const only = stringFlag(args, "only");
  if ([flag(args, "all"), flag(args, "none"), only !== undefined].filter(Boolean).length > 1)
    throw usageError("Use only one of --all, --only and --none.");
  if (flag(args, "all")) return "all";
  if (flag(args, "none")) return [];
  return only === undefined ? null : appIds(only, "only");
}

/** The APPS column: "all", how many installed apps, or "?" when the cloud did not say. */
function appsColumn(u: UserView, installed: readonly CloudAppName[] | null): string {
  if (u.apps === "all") return "all";
  if (!u.apps || !installed) return "?";
  return String(installedChoice(u.apps, installed).length);
}

/** The NAME column: "—" without a name, or "?" when the cloud did not say. */
const nameColumn = (u: UserView) => (u.name === null ? "?" : u.name || "—");

function state(u: UserView): string {
  if (!u.enabled) return "disabled";
  if (u.status === "FORCE_CHANGE_PASSWORD") return "invited";
  return "active";
}

const GROUP_FLAGS = {
  admin: {
    type: "boolean" as const,
    description: "The admins group: cloud operator rights in admin-web and the CLI.",
  },
  data: { type: "boolean" as const, description: "The data group: a library that syncs." },
};

export const userListCommand: Command = {
  name: "user list",
  summary: "List the deployment's accounts, their groups, their apps and their names",
  usage: "",
  lane: "admin",
  flags: {},
  async run(io) {
    const { users, installed } = await acting(async () => {
      const p = await pool(io);
      const [users, installed] = await Promise.all([
        listUsers(p),
        io.json ? null : choosableApps(p),
      ]);
      return { users, installed };
    });
    if (io.json) {
      io.event({ type: "result", ok: true, data: { users } });
      return;
    }
    if (users.length === 0) {
      io.print("No accounts.");
      return;
    }
    const width = Math.max(5, ...users.map((u) => name(u).length)) + 2;
    io.print(
      `${"EMAIL".padEnd(width)}${"ADMIN".padEnd(7)}${"DATA".padEnd(6)}${"APPS".padEnd(6)}${"STATE".padEnd(10)}NAME`,
    );
    for (const u of users) {
      io.print(
        `${name(u).padEnd(width)}${(u.admin ? "yes" : "—").padEnd(7)}${(u.data ? "yes" : "—").padEnd(6)}${appsColumn(u, installed).padEnd(6)}${state(u).padEnd(10)}${nameColumn(u)}`,
      );
    }
  },
};

export const userAddCommand: Command = {
  name: "user add",
  summary: "Invite a person, with the groups and the apps you name",
  usage: "<email> (--admin | --data | --apps <id>,...)...",
  lane: "admin",
  flags: {
    ...GROUP_FLAGS,
    apps: {
      type: "string",
      description:
        "The cloud apps the account may use, by ID. Left out, --data gives every app, and an account without --data gets none.",
    },
  },
  details:
    "Cognito emails the person a temporary password, which they replace at their first\n" +
    "sign-in. --data gives the account a library that syncs; --admin gives it cloud\n" +
    "operator rights. An account with --apps alone uses these apps and has no common data.",
  async run(io, args) {
    const email = oneAccount(args, "add").trim();
    const only = stringFlag(args, "apps");
    if (!flag(args, "admin") && !flag(args, "data") && only === undefined) {
      throw usageError("Name what the account may use: --admin, --data or --apps <id>,...");
    }
    const apps = only === undefined ? "all" : appIds(only, "apps");
    await acting(async () =>
      createUser(await pool(io), {
        email,
        admin: flag(args, "admin"),
        data: flag(args, "data"),
        apps,
      }),
    );
    io.event({
      type: "progress",
      message: `Created ${email}. Cognito has emailed a temporary password.`,
    });
    io.event({ type: "result", ok: true, data: { email } });
  },
};

function membershipCommand(verb: "grant" | "revoke"): Command {
  return {
    name: `user ${verb}`,
    summary:
      verb === "grant"
        ? "Add an account to the admins or the data group"
        : "Take an account out of the admins or the data group",
    usage: "<email> (--admin | --data)",
    lane: "admin",
    flags: GROUP_FLAGS,
    details:
      verb === "revoke"
        ? "Taking the last enabled admin out of the admins group is refused.\n" +
          "--data: The account stops syncing within fifteen minutes, and an app in a browser loses\n" +
          "common data within an hour. The account keeps the apps chosen for it."
        : undefined,
    async run(io, args) {
      const ref = oneAccount(args, verb);
      const groups = groupsOf(args, verb);
      const user = await acting(async () => {
        const p = await pool(io);
        const found = await findUser(p, ref);
        for (const group of groups) await setGroup(p, found.username, group, verb === "grant");
        return found;
      });
      io.event({ type: "progress", message: `Updated ${name(user)}.` });
      io.event({ type: "result", ok: true, data: { username: user.username, groups } });
    },
  };
}

export const userGrantCommand = membershipCommand("grant");
export const userRevokeCommand = membershipCommand("revoke");

export const userAppsCommand: Command = {
  name: "user apps",
  summary: "Show or choose the cloud apps an account may use",
  usage: "<email> [--all | --only <id>,... | --none]",
  lane: "admin",
  flags: {
    all: {
      type: "boolean",
      description: "Every app, those installed later included. Needs common data.",
    },
    only: { type: "string", description: "These apps alone, by ID, such as photos,notes." },
    none: { type: "boolean", description: "No app." },
  },
  details:
    "Without a flag, the command prints what the account may use and changes nothing. A\n" +
    "change takes effect everywhere within fifteen minutes.",
  async run(io, args) {
    const ref = oneAccount(args, "apps");
    const wanted = wantedApps(args);
    const { user, apps } = await acting(async () => {
      const p = await pool(io);
      const user = await findUser(p, ref);
      if (wanted === "all" && !user.data) {
        throw new UserRefusal("This account has no common data. Name its apps with --only.");
      }
      if (wanted) await setUserApps(p, user.username, wanted);
      return { user, apps: wanted ?? (await getUserApps(p, user)) };
    });
    if (wanted) io.event({ type: "progress", message: `Updated ${name(user)}.` });
    else if (!io.json) {
      if (apps === "all") io.print("all");
      else for (const line of apps.length > 0 ? apps : ["none"]) io.print(line);
    }
    io.event({ type: "result", ok: true, data: { username: user.username, apps } });
  },
};

/** What `user name` saves, "" to clear the name, or null when nothing asks for a change. */
function wantedName(args: ParsedArgs): string | null {
  const [, typed, ...rest] = args.positionals;
  if (rest.length > 0)
    throw usageError('Put the name in quotes: starkeep user name <email> "<name>"');
  if (flag(args, "clear")) {
    if (typed !== undefined) throw usageError("Use either a name or --clear.");
    return "";
  }
  if (typed?.trim() === "") throw usageError("The name is empty. Use --clear to remove a name.");
  return typed ?? null;
}

export const userNameCommand: Command = {
  name: "user name",
  summary: "Show, set or clear the name of an account's person",
  usage: '<email> ["<name>" | --clear]',
  lane: "admin",
  flags: { clear: { type: "boolean", description: "Remove the name." } },
  details:
    "Without a name, the command prints the stored name and changes nothing. Other\n" +
    "members will see the name in apps.",
  async run(io, args) {
    const ref = args.positionals[0];
    if (ref === undefined)
      throw usageError('Name one account by its email: starkeep user name <email> ["<name>"]');
    const wanted = wantedName(args);
    const { user, stored } = await acting(async () => {
      const p = await pool(io);
      const user = await findUser(p, ref);
      const stored =
        wanted === null
          ? await getUserName(p, user.username)
          : await setUserName(p, user.username, wanted);
      return { user, stored };
    });
    if (wanted !== null) io.event({ type: "progress", message: `Updated ${name(user)}.` });
    else if (!io.json) io.print(stored || "No name.");
    io.event({ type: "result", ok: true, data: { username: user.username, name: stored } });
  },
};

export const userResetPasswordCommand: Command = {
  name: "user reset-password",
  summary: "Give an account a new temporary password, shown once",
  usage: "<email>",
  lane: "admin",
  flags: {},
  details:
    "The person chooses their own password at their next sign-in, on any device. Their\n" +
    "devices that are signed in stay signed in. Nothing stores the temporary password.",
  async run(io, args) {
    const ref = oneAccount(args, "reset-password");
    const { user, password } = await acting(async () => {
      const p = await pool(io);
      const found = await findUser(p, ref);
      return { user: found, password: await resetPassword(p, found.username) };
    });
    io.event({
      type: "progress",
      message:
        `New temporary password for ${name(user)}: ${password}. ` +
        "Send it to them; they choose their own at their next sign-in. It is not shown again.",
    });
    io.event({
      type: "result",
      ok: true,
      data: { username: user.username, temporaryPassword: password },
    });
  },
};

export const userSignOutCommand: Command = {
  name: "user sign-out",
  summary: "Sign an account out of every device, keeping the account",
  usage: "<email>",
  lane: "admin",
  flags: {},
  async run(io, args) {
    const ref = oneAccount(args, "sign-out");
    const user = await acting(async () => {
      const p = await pool(io);
      const found = await findUser(p, ref);
      await signOutEverywhere(p, found.username);
      return found;
    });
    io.event({
      type: "progress",
      message:
        `Signed ${name(user)} out of every device. Each one stops syncing within ` +
        "15 minutes, or within an hour in a browser, and asks them to sign in again.",
    });
    io.event({ type: "result", ok: true, data: { username: user.username } });
  },
};

function enabledCommand(enabled: boolean): Command {
  const verb = enabled ? "enable" : "disable";
  return {
    name: `user ${verb}`,
    summary: enabled
      ? "Let a disabled account sign in again"
      : "Stop an account signing in, and sign it out of every device",
    usage: "<email>",
    lane: "admin",
    flags: {},
    details: enabled
      ? undefined
      : "Disabling your own account, or the last enabled admin, is refused.",
    async run(io, args) {
      const ref = oneAccount(args, verb);
      const user = await acting(async () => {
        const p = await pool(io);
        const found = await findUser(p, ref);
        await setEnabled(p, found.username, enabled);
        return found;
      });
      io.event({
        type: "progress",
        message: enabled
          ? `Enabled ${name(user)}. They sign in again on each device.`
          : `Disabled ${name(user)} and signed them out of every device.`,
      });
      io.event({ type: "result", ok: true, data: { username: user.username, enabled } });
    },
  };
}

export const userEnableCommand = enabledCommand(true);
export const userDisableCommand = enabledCommand(false);

export const USER_COMMANDS: Command[] = [
  userListCommand,
  userAddCommand,
  userGrantCommand,
  userRevokeCommand,
  userAppsCommand,
  userNameCommand,
  userResetPasswordCommand,
  userSignOutCommand,
  userDisableCommand,
  userEnableCommand,
];
