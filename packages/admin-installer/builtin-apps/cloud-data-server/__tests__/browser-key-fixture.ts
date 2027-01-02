/** A browser with a registered key, which signs the requests of a copy's sync. */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mobileSignedMessage } from "@starkeep/protocol-primitives";

export const ORIGIN_SECRET = "o".repeat(40);

interface Database {
  query(text: string, values: unknown[]): Promise<unknown>;
}

/** A new browser of a person, with its key for an app and the cookie of the session. */
export async function registerBrowser(
  database: Database,
  { personId, appId, token }: { personId: string; appId: string; token: string },
) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const keyId = createHash("sha256").update(spki).digest("hex");
  await database.query(
    `INSERT INTO platform.browser_keys (key_id, user_id, app_id, public_key, created_at_ms, last_used_at_ms)
     VALUES ($1, $2, $3, $4, $5, $5)`,
    [keyId, personId, appId, spki.toString("base64"), Date.now()],
  );
  return {
    async headers(
      body: string,
      channelApp: string,
      channel = channelApp,
    ): Promise<Record<string, string>> {
      const ts = Date.now();
      const message = mobileSignedMessage(channel, "POST", "/sync/exchange", ts, Buffer.from(body));
      return {
        "x-starkeep-browser-key-id": keyId,
        "x-starkeep-key-sig": sign("sha256", message, {
          key: privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64"),
        "x-starkeep-app-ts": String(ts),
        "x-starkeep-host-mode": "shared",
        "x-starkeep-origin": ORIGIN_SECRET,
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "cors",
        cookie: `sk_token=${token}`,
        ...(channel === channelApp ? {} : { "x-starkeep-sync-channel": channel }),
      };
    },
  };
}
