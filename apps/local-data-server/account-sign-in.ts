/**
 * Whether an account without common data may sign this computer in (STA-634).
 *
 * The account needs at least one chosen app that the cloud holds, and the token
 * names no apps, so the computer asks the cloud before it stores anything. An
 * account with common data never comes here: its sign-in sends no such request.
 * The answer guides the computer and grants nothing, because the cloud decides
 * again about each request.
 */
import {
  ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
  DEVICE_ACCOUNT_ROUTE,
  DRIVE_CHANNEL_ID,
  USER_TOKEN_HEADER,
} from "@starkeep/protocol-primitives";

/** Why the computer refuses the sign-in: the status and the text for the person. */
export interface SignInRefusal {
  readonly status: number;
  readonly error: string;
}

const NOTHING_TO_SYNC: SignInRefusal = {
  status: 403,
  error:
    "This account has no apps and no library to sync. An admin can add them in admin-web's Users section.",
};
/** A cloud from before the route has none, and answers 403 in the middle of its update. */
const OLDER_CLOUD: SignInRefusal = {
  status: 502,
  error: "The cloud needs an update before this account can use a computer.",
};
/** The cloud refused the token, which says nothing about the account. */
const TOKEN_REFUSED: SignInRefusal = {
  status: 401,
  error: "The cloud did not accept this sign-in. Sign in again.",
};
const TRY_AGAIN: SignInRefusal = { status: 503, error: ACCOUNT_APPS_UNAVAILABLE_MESSAGE };

const TIMEOUT_MS = 10_000;

/** Why an account without common data cannot sign this computer in, or null when it can. */
export async function signInRefusalWithoutCommonData(
  cloudUrl: string,
  idToken: string,
  timeoutMs = TIMEOUT_MS,
): Promise<SignInRefusal | null> {
  let apps: unknown;
  try {
    const res = await fetch(
      `${cloudUrl.replace(/\/+$/, "")}/apps/${DRIVE_CHANNEL_ID}${DEVICE_ACCOUNT_ROUTE}`,
      { headers: { [USER_TOKEN_HEADER]: idToken }, signal: AbortSignal.timeout(timeoutMs) },
    );
    if (res.status === 401) return TOKEN_REFUSED;
    if (res.status === 403 || res.status === 404) return OLDER_CLOUD;
    if (!res.ok) return TRY_AGAIN;
    ({ apps } = (await res.json()) as { apps?: unknown });
  } catch {
    return TRY_AGAIN;
  }
  // The stored choice "all" counts for no app without common data.
  if (apps === "all") return NOTHING_TO_SYNC;
  if (!Array.isArray(apps)) return TRY_AGAIN;
  return apps.length > 0 ? null : NOTHING_TO_SYNC;
}
