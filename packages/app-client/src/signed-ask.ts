import { loadAppCredentials } from "./credentials";
import { signedFetch, USER_TOKEN_HEADER } from "./sign";
import type { SharedDataCaller } from "./shared-data";

/** A request of the app's server, signed with the app's key. */
export async function signedAsk(
  appId: string,
  path: string,
  caller: SharedDataCaller,
  init: { method: string; headers: Record<string, string>; body?: string },
  appServer: boolean,
): Promise<Response> {
  const creds = caller.creds ?? (await loadAppCredentials(appId));
  if (!creds) throw new Error(`${appId} is not installed on this surface`);
  const token: Record<string, string> = caller.userToken
    ? { [USER_TOKEN_HEADER]: caller.userToken }
    : {};
  return signedFetch(creds, path, { ...init, appServer, headers: { ...token, ...init.headers } });
}
