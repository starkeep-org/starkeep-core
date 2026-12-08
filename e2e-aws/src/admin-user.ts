/**
 * Ensure the test admin user exists in the bootstrap user pool.
 *
 * Production setup has the bootstrap stack create this account from its
 * AdminEmail parameter. The runner leaves that parameter blank and does the
 * API equivalent: AdminCreateUser with the invite email suppressed, then
 * AdminSetUserPassword(Permanent) so sign-in never hits the
 * NEW_PASSWORD_REQUIRED challenge. The password is generated per stack and
 * kept in the run-state dir.
 *
 * The account joins both groups, as the operator's own does: `starkeep-admins`
 * so the identity pool hands it credentials, and `starkeep-users` so the cloud
 * data server lets it reach data.
 */

import {
  CognitoIdentityProviderClient,
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminSetUserPasswordCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { regionFromUserPoolId } from "@starkeep/admin-installer";
import { saveAdminSignIn } from "@starkeep/admin-installer/admin-session";
import { signInAdmin, type AdminSession } from "./installers.js";
import {
  generatePassword,
  readAdminCredentials,
  writeAdminCredentials,
  type AdminCredentials,
  type RunPaths,
  type TestStackConfig,
} from "./run-state.js";

const TEST_ADMIN_EMAIL = "tier3-admin@starkeep.test";

export async function ensureAdminUser(
  paths: RunPaths,
  userPoolId: string,
  options: { readonly resetPassword?: boolean } = {},
): Promise<AdminCredentials> {
  const region = regionFromUserPoolId(userPoolId);
  const client = new CognitoIdentityProviderClient({ region });

  const saved = readAdminCredentials(paths);
  const exists = await userExists(client, userPoolId, TEST_ADMIN_EMAIL);
  if (exists) await joinBothGroups(client, userPoolId);

  // Reusable only when the saved password was minted against *this* pool. The
  // email matching is not enough: a teardown destroys the pool and the next
  // bootstrap makes a new one, under the same name, holding an account with the
  // same email and a different password. A run-state dir that outlived a pool
  // then hands its stale password to a live account and the sign-in fails with
  // "Incorrect username or password" — which is what two checkouts sharing one
  // warm stack produce, the second one carrying an `admin.json` from before the
  // first one rebuilt the stack.
  //
  // `resetPassword` covers the drift the pool id cannot see: two checkouts
  // sharing one warm stack, each with its own run-state dir. When one resets
  // the shared account's password, the other's saved password stops working
  // against the same pool, and only a failed sign-in shows it.
  if (
    !options.resetPassword &&
    exists &&
    saved?.email === TEST_ADMIN_EMAIL &&
    saved.userPoolId === userPoolId
  ) {
    return saved;
  }

  if (!exists) {
    await client.send(
      new AdminCreateUserCommand({
        UserPoolId: userPoolId,
        Username: TEST_ADMIN_EMAIL,
        UserAttributes: [
          { Name: "email", Value: TEST_ADMIN_EMAIL },
          { Name: "email_verified", Value: "true" },
        ],
        MessageAction: "SUPPRESS",
      }),
    );
    await joinBothGroups(client, userPoolId);
  }

  // The saved password is missing, or belongs to a pool that is gone. Both
  // directions of drift land here — the run-state dir deleted while the stack stayed
  // up, and the stack rebuilt while the run-state dir stayed put — and setting a
  // fresh permanent password re-syncs either without recreating the user.
  const creds: AdminCredentials = {
    email: TEST_ADMIN_EMAIL,
    password: generatePassword(),
    userPoolId,
  };
  await client.send(
    new AdminSetUserPasswordCommand({
      UserPoolId: userPoolId,
      Username: TEST_ADMIN_EMAIL,
      Password: creds.password,
      Permanent: true,
    }),
  );
  writeAdminCredentials(paths, creds);
  return creds;
}

/**
 * Ensure the test admin exists and sign it in through Cognito and the
 * identity pool. Another checkout's run against the same stack may have set a
 * new password since this run's was saved; the account is then taken back with
 * a fresh one, once.
 *
 * The sign-in is also kept as the run's admin session
 * (`$STARKEEP_DIR/admin-session.json`), as a managed-login sign-in in admin-web
 * or `starkeep login --admin` keeps it. admin-web's routes, which the member
 * steps call in this process, and the CLI read their credentials from it.
 */
export async function signInTestAdmin(
  paths: RunPaths,
  config: TestStackConfig,
): Promise<{ admin: AdminCredentials; session: AdminSession }> {
  let admin = await ensureAdminUser(paths, config.userPoolId);
  let session: AdminSession;
  try {
    session = await signInAdmin(config, admin);
  } catch (err) {
    if ((err as { name?: string }).name !== "NotAuthorizedException") throw err;
    admin = await ensureAdminUser(paths, config.userPoolId, { resetPassword: true });
    session = await signInAdmin(config, admin);
  }
  await keepAdminSession(paths, session);
  return { admin, session };
}

/** Write the run's admin session file, with this run's state dir as STARKEEP_DIR. */
async function keepAdminSession(paths: RunPaths, session: AdminSession): Promise<void> {
  const saved = process.env.STARKEEP_DIR;
  process.env.STARKEEP_DIR = paths.dataDir;
  try {
    await saveAdminSignIn({
      accessToken: session.accessToken,
      idToken: session.idToken,
      refreshToken: session.refreshToken,
      expiresIn: 3600,
    });
  } finally {
    if (saved === undefined) delete process.env.STARKEEP_DIR;
    else process.env.STARKEEP_DIR = saved;
  }
}

async function userExists(
  client: CognitoIdentityProviderClient,
  userPoolId: string,
  username: string,
): Promise<boolean> {
  try {
    await client.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: username }));
    return true;
  } catch (err) {
    if ((err as { name?: string }).name === "UserNotFoundException") return false;
    throw err;
  }
}

/** Add the test admin to both groups. Adding a member again is a no-op. */
async function joinBothGroups(
  client: CognitoIdentityProviderClient,
  userPoolId: string,
): Promise<void> {
  for (const group of ["starkeep-admins", "starkeep-users"]) {
    await client.send(
      new AdminAddUserToGroupCommand({
        UserPoolId: userPoolId,
        Username: TEST_ADMIN_EMAIL,
        GroupName: group,
      }),
    );
  }
}
