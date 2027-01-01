/**
 * The end of a session in the browser (ACCESS-243). No script can touch the sign-in
 * cookie, so only the app's server ends the session, and a sign-out needs a connection.
 * The session ends before the copy goes. Without an answer, both stay.
 */

/** The server's answer. `signOutUrl`: the platform's sign-out page, which the app visits next. */
export interface SessionEnd {
  signOutUrl?: string;
}

/**
 * How long a sign-out waits for the app's server. After that, the member counts as
 * signed in, and the copy stays.
 */
const SIGN_OUT_TIMEOUT_MS = 10_000;

/**
 * End the app's session of `userId`. Null when the server did not end it, as without a
 * connection. The session of another person stays, and this person's has then ended
 * before.
 */
export async function endSession(
  sessionBase: string,
  userId: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<SessionEnd | null> {
  try {
    const res = await fetchImpl(`${sessionBase}/sign-out`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(userId === undefined ? {} : { userId }),
      signal: AbortSignal.timeout(SIGN_OUT_TIMEOUT_MS),
    });
    if (res.status === 409) return {};
    if (!res.ok) return null;
    // The cookies went with the answer's headers, whatever becomes of its body.
    const body = (await res.json().catch(() => null)) as { signOutUrl?: unknown } | null;
    return typeof body?.signOutUrl === "string" ? { signOutUrl: body.signOutUrl } : {};
  } catch {
    return null;
  }
}
