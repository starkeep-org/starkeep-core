/**
 * What a phone app does against a cloud, without a phone: sign in on the
 * mobile apps' client, register a key with an attestation chain, and sync with
 * requests that the key signs. The tier-3 suites make the chains with the
 * cloud data server's test authorities, which build an emulator's chain as the
 * emulator's Keystore shows it.
 */

import { createHash, sign } from "node:crypto";
import {
  MOBILE_KEYS_ROUTE,
  SYNC_PROTOCOL_VERSION,
  SYNC_VERSION_HEADER,
  mobileSignedMessage,
} from "@starkeep/protocol-primitives";
import {
  emulatorAuthority,
  type KeyPair,
  type LeafClaims,
  type TestAuthority,
} from "../../../packages/admin-installer/builtin-apps/cloud-data-server/__tests__/attestation-chain.js";
import { passwordSignIn } from "../password-sign-in.js";
import type { TestStackConfig } from "../run-state.js";

export { emulatorAuthority, type TestAuthority };

/** The Android build an app declares in its manifest. */
export interface AndroidBuild {
  package: string;
  signingCertSha256: string[];
}

/** A user's ID token from the mobile apps' sign-in client. */
export async function mobileIdToken(
  config: Pick<TestStackConfig, "userPoolId" | "mobileAppsUserPoolClientId">,
  user: { email: string; password: string },
): Promise<string> {
  if (!config.mobileAppsUserPoolClientId) {
    throw new Error("The test stack's settings name no sign-in client for mobile apps.");
  }
  return (await passwordSignIn(config, config.mobileAppsUserPoolClientId, user)).idToken;
}

/** The challenge a registration must attest: SHA-256 of the ID token sent with it. */
export function challengeOf(idToken: string): Buffer {
  return createHash("sha256").update(idToken, "utf8").digest();
}

/**
 * Register a key with a chain from `from`. The chain attests the token's
 * challenge and the app's build unless `claims` says otherwise. Every phone app
 * registers on Starkeep Drive's channel, and the cloud finds the app by the
 * attested build.
 */
export async function registerKey(args: {
  base: string;
  idToken: string;
  build: AndroidBuild;
  from: TestAuthority;
  claims?: Partial<LeafClaims>;
}): Promise<{ status: number; text: string; keyId?: string; key: KeyPair }> {
  const { chain, key } = args.from.chain({
    challenge: challengeOf(args.idToken),
    packageName: args.build.package,
    certDigests: args.build.signingCertSha256,
    ...args.claims,
  });
  const res = await fetch(`${args.base}/apps/starkeep-drive${MOBILE_KEYS_ROUTE}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Starkeep-User-Token": args.idToken },
    body: JSON.stringify({ chain: chain.map((c) => c.toString("base64")) }),
  });
  const text = await res.text();
  let keyId: string | undefined;
  if (res.ok) keyId = (JSON.parse(text) as { keyId: string }).keyId;
  return { status: res.status, text, keyId, key };
}

/** A sync exchange of the app's own data that ships nothing, signed with the key. */
export async function signedExchange(args: {
  base: string;
  appId: string;
  idToken: string;
  keyId: string;
  key: KeyPair;
}): Promise<{ status: number; text: string }> {
  const body = JSON.stringify({ watermarks: {}, limit: 1 });
  const ts = Date.now();
  const message = mobileSignedMessage(
    args.appId,
    "POST",
    "/sync/exchange",
    ts,
    Buffer.from(body, "utf8"),
  );
  const res = await fetch(`${args.base}/apps/${args.appId}/sync/exchange`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      [SYNC_VERSION_HEADER]: String(SYNC_PROTOCOL_VERSION),
      "X-Starkeep-User-Token": args.idToken,
      "X-Starkeep-Key-Id": args.keyId,
      "X-Starkeep-Key-Sig": sign("sha256", message, args.key.privateKey).toString("base64"),
      "X-Starkeep-App-Ts": String(ts),
    },
    body,
  });
  return { status: res.status, text: await res.text() };
}
