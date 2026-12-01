/**
 * How a browser's offline copy of an app signs its exchanges (STA-95).
 *
 * An offline-ready app's browser copy syncs on the app's behalf. The browser
 * makes a non-extractable WebCrypto ECDSA P-256 key, and the app's server
 * registers the public key for the signed-in member at
 * `POST /apps/<appId>/browser/keys`, under the app's signature and the
 * member's token. The data server binds the key to that member and that app.
 *
 * Every exchange then goes to `POST /apps/<appId>/sync/exchange`, under the
 * app's own mount, so the browser sends the app's session cookie with it:
 * on the shared address the cookie lives at `/apps/<appId>`, and on an own
 * address at `/`. The request carries:
 *
 * - {@link BROWSER_KEY_ID_HEADER}: the key's id, SHA-256 of its
 *   SubjectPublicKeyInfo in hex, as for a mobile key;
 * - {@link SYNC_CHANNEL_HEADER}: `starkeep-drive` for Drive's channel, or
 *   absent for the app's own channel;
 * - `X-Starkeep-App-Ts` and `X-Starkeep-Key-Sig`: a signature by the key over
 *   `mobileSignedMessage(channel, method, path, ts, body)`, where `channel` is
 *   the channel's app id. The signature therefore binds the channel too. It
 *   is ECDSA P-256 over SHA-256, IEEE P1363 (`r || s`, 64 bytes), base64:
 *   what WebCrypto's `sign` produces. A mobile key's signature is DER.
 *
 * The member comes from the session cookie, never from a header: the browser
 * cannot read its `HttpOnly` cookie, and a key alone names no live session.
 */

/** Where an app's server registers a browser's key: below `/apps/<appId>`. */
export const BROWSER_KEYS_ROUTE = "/browser/keys";

/** The registered browser key's id: SHA-256 of its SubjectPublicKeyInfo, hex. */
export const BROWSER_KEY_ID_HEADER = "X-Starkeep-Browser-Key-Id";

/**
 * The channel a browser exchange syncs on. `starkeep-drive` names Drive's
 * channel; an absent header names the app's own.
 */
export const SYNC_CHANNEL_HEADER = "X-Starkeep-Sync-Channel";

/** A browser key that no exchange used for this long stops working. */
export const BROWSER_KEY_IDLE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
