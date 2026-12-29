import type { CognitoConfig } from "./cognito-auth";
import type {
  ConnectAddressState,
  CustomDomainStatus,
} from "@starkeep/admin-installer/custom-domain";
import { throwIfNotSignedIn } from "./admin-session-client";

/**
 * starkeep-config.json — the single source of truth for cloud setup.
 *
 * Region is NOT stored. It is derived from `userPoolId` (which AWS encodes the
 * region into, e.g. `us-east-2_Xxxxx`). Any code that needs a region must call
 * `getRegion(config)` so we never drift between a stored region and the actual
 * resource home.
 *
 * The admin session lives in its own file, which admin-web's server and the
 * CLI share (`lib/admin-session-client.ts`); this file holds only
 * configuration.
 */
export interface StarkeepConfig {
  stackPrefix: string;
  /**
   * The operator's name for the deployment, from step 1. The bootstrap
   * template writes it into the invitation email, and the cloud data server
   * install draws it under the sign-in page's star.
   */
  deploymentName?: string;
  stage: string;
  userPoolId: string;
  userPoolClientId: string;
  /**
   * The bootstrap's device client, which desktops sign in with to sync. The
   * wizard looks it up after the admin signs in (`routes/cognito-outputs.ts`).
   */
  deviceUserPoolClientId?: string;
  /**
   * The bootstrap's CognitoDomain output: the managed login page's host name.
   * The Stack outputs step asks for it, because the admin signs in there.
   */
  cognitoDomain?: string;
  /** Written by the cloud data server install: the client cloud apps sign in with. */
  cloudAppsUserPoolClientId?: string;
  /** Written by the cloud data server install: the client mobile apps sign in with. */
  mobileAppsUserPoolClientId?: string;
  identityPoolId: string;
  accountId?: string;
  permissionsBoundaryArn?: string;
  foundationalPermissionsBoundaryArn?: string;
  userDataOwnerPermissionsBoundaryArn?: string;
  managerRoleArn?: string;
  installDdlRoleArn?: string;
  installInfraRoleArn?: string;
  pulumiStateBucket?: string;
  /** The bootstrap stack's version, once an update from this computer recorded it. */
  bootstrapVersion?: string;
  // Populated by the cloud-data-server install:
  apiGatewayUrl?: string;
  /**
   * Browser-facing base URL — the custom domain once attached, the CloudFront
   * distribution domain otherwise. Browser calls to the cloud data server
   * prefer this; falls back to apiGatewayUrl for pre-CloudFront configs.
   */
  publicBaseUrl?: string;
  /** The distribution's own cloudfront.net name, which keeps answering. */
  cloudfrontDomain?: string;
  /**
   * The operator's custom domain for the cloud, such as photos.example.com. The
   * next cloud data server install acts on it.
   */
  customDomain?: string;
  /** Written by the cloud data server install: where the custom domain stands. */
  customDomainStatus?: CustomDomainStatus;
  /** Written by the same install: where the consent and sign-in pages' own addresses stand. */
  connectAddress?: ConnectAddressState;
  apiGatewayId?: string;
  apiGatewayExecutionArn?: string;
  authorizerId?: string;
  sessionAuthorizerId?: string;
  originAuthorizerId?: string;
  delegatedAuthorizerId?: string;
  s3Bucket?: string;
  auroraEndpoint?: string;
}

/**
 * Single source of region derivation. AWS Cognito user-pool IDs encode the
 * region as their prefix (`us-east-2_Xxxxx`), so the userPoolId is the
 * authoritative region marker — no separately-stored region field is needed.
 */
export function getRegion(config: Pick<StarkeepConfig, "userPoolId">): string {
  return regionFromUserPoolId(config.userPoolId);
}

export function regionFromUserPoolId(userPoolId: string): string {
  if (!userPoolId) return "";
  const parts = userPoolId.split("_");
  return parts.length > 1 ? parts[0] : "";
}

/**
 * Hydrated config returned to the UI — adds the derived region and a
 * cognitoConfig view assembled from the file's fields.
 */
export interface CloudConfig extends StarkeepConfig {
  region: string;
  cognitoConfig: CognitoConfig;
}

function hydrate(config: Partial<StarkeepConfig>): CloudConfig {
  const region = config.userPoolId ? regionFromUserPoolId(config.userPoolId) : "";
  return {
    stackPrefix: "",
    stage: "",
    userPoolId: "",
    userPoolClientId: "",
    identityPoolId: "",
    ...config,
    region,
    cognitoConfig: {
      userPoolId: config.userPoolId ?? "",
      userPoolClientId: config.userPoolClientId ?? "",
      identityPoolId: config.identityPoolId ?? "",
      region,
    },
  };
}

export async function readCloudConfig(): Promise<CloudConfig | null> {
  if (typeof window === "undefined") return null;
  try {
    const res = await fetch("/api/config", { cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json()) as { config: Partial<StarkeepConfig> | null };
    return body.config ? hydrate(body.config) : null;
  } catch {
    return null;
  }
}

export async function patchCloudConfig(patch: {
  [K in keyof StarkeepConfig]?: string | null;
}): Promise<CloudConfig | null> {
  const res = await fetch("/api/config", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { config: Partial<StarkeepConfig> | null };
  return body.config ? hydrate(body.config) : null;
}

/**
 * Ask the server to read the device client and the managed login domain from
 * the pool, as the signed-in admin. Throws the route's message when the pool
 * lacks either, and `NotSignedInError` without a session.
 */
export async function lookupCognitoOutputs(): Promise<{
  deviceUserPoolClientId: string;
  cognitoDomain: string;
}> {
  const res = await fetch("/api/cognito-outputs", { method: "POST" });
  await throwIfNotSignedIn(res);
  const body = (await res.json().catch(() => ({}))) as {
    deviceUserPoolClientId?: string;
    cognitoDomain?: string;
    error?: string;
  };
  if (!res.ok || !body.deviceUserPoolClientId || !body.cognitoDomain) {
    throw new Error(body.error ?? `Looking up the stack outputs failed (${res.status})`);
  }
  return { deviceUserPoolClientId: body.deviceUserPoolClientId, cognitoDomain: body.cognitoDomain };
}
