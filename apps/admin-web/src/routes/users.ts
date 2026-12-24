/**
 * Managing the deployment's accounts from admin-web's Users section. The
 * logic, the two groups and the refusals live in `@starkeep/operator/users`,
 * which `starkeep user` calls too. Each route here reads its body, acts as
 * the signed-in admin, and answers the account list with the cloud apps that
 * an operator can choose for an account.
 *
 * A refusal (the last enabled admin, the signed-in admin) answers 409, and
 * bad input answers 400.
 */
import { readStarkeepConfig } from "@starkeep/operator/config";
import {
  ADMINS_GROUP,
  AppsStepFailed,
  choosableApps,
  createUser,
  GROUPS,
  listUsers,
  resetPassword,
  setEnabled,
  setGroup,
  setUserApps,
  setUserName,
  signOutEverywhere,
  userPool,
  UserInputError,
  UserRefusal,
  type AppChoice,
  type CloudDatabase,
  type Group,
  type UserPool,
} from "@starkeep/operator/users";
import { requireAdmin } from "../lib/admin-auth";

export {
  ADMINS_GROUP,
  DATA_GROUP,
  temporaryPassword,
  type UserView,
} from "@starkeep/operator/users";

function cloudConfig(): { poolId: string; database?: CloudDatabase } {
  const config = readStarkeepConfig() as {
    userPoolId?: string;
    auroraEndpoint?: string;
    stackPrefix?: string;
  };
  if (!config.userPoolId)
    throw new Error("~/.starkeep/config.json has no userPoolId — complete the cloud setup first");
  return {
    poolId: config.userPoolId,
    ...(config.auroraEndpoint && config.stackPrefix
      ? { database: { hostname: config.auroraEndpoint, stackPrefix: config.stackPrefix } }
      : {}),
  };
}

/**
 * Run `act` as the signed-in admin, then answer the account list. A refusal
 * answers 409, bad input 400, and any other failure 500. `cloudApps` is null,
 * as an account's `apps` is, when the cloud's database did not answer.
 */
async function acting(
  label: string,
  act: (pool: UserPool) => Promise<Record<string, unknown> | void>,
): Promise<Response> {
  const admin = await requireAdmin();
  if (admin instanceof Response) return admin;
  try {
    const { poolId, database } = cloudConfig();
    const pool = userPool(admin, poolId, database);
    const extra = (await act(pool)) ?? {};
    const [users, cloudApps] = await Promise.all([listUsers(pool), choosableApps(pool)]);
    return Response.json({ users, cloudApps, ...extra });
  } catch (err) {
    if (err instanceof UserRefusal) return Response.json({ error: err.message }, { status: 409 });
    if (err instanceof UserInputError)
      return Response.json({ error: err.message }, { status: 400 });
    const message =
      err instanceof AppsStepFailed
        ? `${err.message} ${finishByHand(err.groups)}`
        : err instanceof Error
          ? err.message
          : String(err);
    console.error(`[api/users] ${label} failed`, message);
    return Response.json({ error: message }, { status: 500 });
  }
}

/** What finishes an account whose apps were not saved, in the section's own words. */
function finishByHand(groups: readonly Group[]): string {
  const boxes = groups.map((group) => (group === ADMINS_GROUP ? "Admin" : "Common data"));
  return `Choose its apps${boxes.length > 0 ? `, then tick ${boxes.join(" and ")}` : ""}.`;
}

function isAppChoice(value: unknown): value is AppChoice {
  return (
    value === "all" ||
    (Array.isArray(value) && value.every((id) => typeof id === "string" && id !== ""))
  );
}

/** Every account, with its two group memberships, its apps and its name. */
export async function LIST(_req: Request): Promise<Response> {
  return acting("list", async () => {});
}

/**
 * Create an account. Body: `{ email, name?, admin?, data?, apps? }`, where `apps`
 * is "all", the default, or a list of app IDs. Cognito emails the invitation.
 */
export async function CREATE(req: Request): Promise<Response> {
  const body = (await req.json()) as {
    email?: string;
    name?: unknown;
    admin?: boolean;
    data?: boolean;
    apps?: unknown;
  };
  const apps = body.apps === undefined ? "all" : body.apps;
  if (!isAppChoice(apps)) {
    return Response.json({ error: 'apps must be "all" or a list of app IDs' }, { status: 400 });
  }
  const { name = "" } = body;
  if (typeof name !== "string") {
    return Response.json({ error: "name must be text" }, { status: 400 });
  }
  return acting("create", (pool) =>
    createUser(pool, {
      email: typeof body.email === "string" ? body.email : "",
      name,
      admin: body.admin === true,
      data: body.data === true,
      apps,
    }),
  );
}

/** Choose the cloud apps an account may use. Body: `{ username, apps }`, `apps` as in `CREATE`. */
export async function SET_APPS(req: Request): Promise<Response> {
  const { username, apps } = (await req.json()) as { username?: string; apps?: unknown };
  if (!username || !isAppChoice(apps)) {
    return Response.json({ error: "username and apps are required" }, { status: 400 });
  }
  return acting("set apps", (pool) => setUserApps(pool, username, apps));
}

/** Save the name of an account's person. Body: `{ username, name }`, "" to clear it. */
export async function SET_NAME(req: Request): Promise<Response> {
  const { username, name } = (await req.json()) as { username?: string; name?: unknown };
  if (!username || typeof name !== "string") {
    return Response.json({ error: "username and name are required" }, { status: 400 });
  }
  return acting("set name", async (pool) => {
    await setUserName(pool, username, name);
  });
}

/** Add an account to a group or take it out. Body: `{ username, group, member }`. */
export async function SET_GROUP(req: Request): Promise<Response> {
  const { username, group, member } = (await req.json()) as {
    username?: string;
    group?: string;
    member?: boolean;
  };
  if (!username || !GROUPS.includes(group as Group) || typeof member !== "boolean") {
    return Response.json({ error: "username, group and member are required" }, { status: 400 });
  }
  return acting("set group", (pool) => setGroup(pool, username, group as Group, member));
}

/** Sign an account out of every device, without disabling it. Body: `{ username }`. */
export async function SIGN_OUT_EVERYWHERE(req: Request): Promise<Response> {
  const { username } = (await req.json()) as { username?: string };
  if (!username) return Response.json({ error: "username is required" }, { status: 400 });
  return acting("sign out everywhere", (pool) => signOutEverywhere(pool, username));
}

/** Disable an account, or enable it again. Body: `{ username, enabled }`. */
export async function SET_ENABLED(req: Request): Promise<Response> {
  const { username, enabled } = (await req.json()) as { username?: string; enabled?: boolean };
  if (!username || typeof enabled !== "boolean") {
    return Response.json({ error: "username and enabled are required" }, { status: 400 });
  }
  return acting("set enabled", (pool) => setEnabled(pool, username, enabled));
}

/**
 * Give an account a new temporary password. Body: `{ username }`. Answers the
 * password once, for the admin to send; it is stored nowhere.
 */
export async function RESET_PASSWORD(req: Request): Promise<Response> {
  const { username } = (await req.json()) as { username?: string };
  if (!username) return Response.json({ error: "username is required" }, { status: 400 });
  return acting("reset password", async (pool) => ({
    temporaryPassword: await resetPassword(pool, username),
  }));
}
