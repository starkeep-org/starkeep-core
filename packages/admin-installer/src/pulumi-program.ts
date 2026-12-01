/**
 * Generates the inline Pulumi program for a per-app compute stack.
 *
 * The manifest is the spec — apps don't ship Pulumi code. This caps what
 * third-party apps can request to what the manifest schema permits.
 */

import { ownAddressKey } from "./builtin-programs/edge-functions";
import { createHash } from "node:crypto";
import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import type { AppManifest } from "@starkeep/admin-manifest";
import { prefixAppRouteKey, resolveHandlerRoutes } from "@starkeep/admin-manifest";
import type { ComputeContext } from "./compute-stack";

/**
 * Sub-paths under /apps/{appId}/ claimed by the cloud-data-server's
 * explicit APIGW routes (see cloud-data-server-program.ts). Per-app
 * handlers may not register literal routes whose first sub-segment matches
 * one of these — those paths are routed to the shared data broker by
 * APIGW v2 specificity regardless of any app's {proxy+} claim, so a
 * literal collision in a manifest is always a mistake.
 */
const RESERVED_SUBPATHS = new Set([
  "data",
  "files",
  "sync",
  "health",
  "app-data",
  // The platform's own path, where the dispatcher runs an app's jobs.
  "_starkeep",
  // An app's job list and "run now", and its users' credential vault.
  "jobs",
  "vault",
  // Where an app's server registers a browser's offline-copy key.
  "browser",
]);

/**
 * Pulumi resource name for one route of one handler.
 *
 * The name derives from the route key rather than the route's position in the
 * manifest. Position-based names break on an ordinary manifest edit: inserting
 * or reordering a `publicPaths` entry shifts every later key onto a different
 * Pulumi resource, so Pulumi asks API Gateway to rewrite those routes in
 * place, and API Gateway refuses with `ConflictException: Route with key ANY
 * /apps/<app>/<path> already exists` because the neighbouring route Pulumi has
 * not updated yet still holds the key. A key-derived name turns the same edit
 * into a create and a delete, which never collide, and leaves every unchanged
 * route untouched.
 *
 * The readable slug is lossy — `GET /a-b` and `GET /a/b` both slugify to
 * `get-a-b` — so a short digest of the exact key follows it and keeps distinct
 * keys on distinct resources.
 *
 * Changing this function renames every route resource, which the installer's
 * pre-`up` reconciliation in compute-stack.ts handles by deleting the routes
 * whose names no longer match before Pulumi creates the new ones.
 */
export function routeResourceName(handlerName: string, routeKey: string): string {
  const slug =
    routeKey
      .toLowerCase()
      .replace(/\{proxy\+\}/g, "proxy")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "root";
  const digest = createHash("sha256").update(routeKey).digest("hex").slice(0, 8);
  return `route-${handlerName}-${slug}-${digest}`;
}

/**
 * Every route resource name the program will register for this manifest.
 * The installer compares this against the names already in Pulumi state to
 * find routes left behind by an earlier naming scheme or an earlier manifest.
 */
export function plannedRouteResourceNames(manifest: AppManifest): Set<string> {
  const names = new Set<string>();
  for (const handler of manifest.infraRequirements.compute.handlers) {
    for (const route of resolveHandlerRoutes(handler)) {
      names.add(routeResourceName(handler.name, route.routeKey));
    }
  }
  return names;
}

/**
 * The session authorizer's id, or a refusal.
 *
 * Falling back to no authorizer here would silently deploy the app wide open —
 * exactly the failure this whole mechanism exists to prevent, and one that
 * would look like a successful install. A missing id means the CDS stack
 * predates the authorizer, and the fix is to reinstall it, not to ship an
 * ungated app.
 */
/**
 * The origin authorizer's id, or a refusal. Every anonymous route carries it,
 * so no app page loads on the gateway's execute-api hostname, where the
 * consent pages live. Installing without it would leave the app's pages on
 * that origin; the fix is to reinstall the cloud-data-server.
 */
function requireOriginAuthorizer(ctx: ComputeContext): string {
  if (!ctx.originAuthorizerId) {
    throw new Error(
      `App "${ctx.appId}" has routes that answer before sign-in, but the cloud-data-server ` +
        `stack exposes no originAuthorizerId. Reinstall the cloud-data-server so the origin ` +
        `authorizer exists, then install this app again.`,
    );
  }
  return ctx.originAuthorizerId;
}

/** The delegated authorizer's id, or a refusal: a delegated route must never deploy ungated. */
function requireDelegatedAuthorizer(ctx: ComputeContext): string {
  if (!ctx.delegatedAuthorizerId) {
    throw new Error(
      `App "${ctx.appId}" declares auth "delegated" but the cloud-data-server stack exposes no ` +
        `delegatedAuthorizerId. Reinstall the cloud-data-server so the delegated authorizer ` +
        `exists; installing this app without it would publish the route to the internet.`,
    );
  }
  return ctx.delegatedAuthorizerId;
}

function requireSessionAuthorizer(ctx: ComputeContext): string {
  if (!ctx.sessionAuthorizerId) {
    throw new Error(
      `App "${ctx.appId}" declares auth "session" but the cloud-data-server stack exposes no ` +
        `sessionAuthorizerId. Reinstall the cloud-data-server so the session authorizer exists; ` +
        `installing this app without it would publish every route to the internet.`,
    );
  }
  return ctx.sessionAuthorizerId;
}

export function buildPulumiProgram(
  manifest: AppManifest,
  ctx: ComputeContext,
): () => Promise<Record<string, unknown>> {
  return async () => {
    const handlers = manifest.infraRequirements.compute.handlers;
    const outputs: Record<string, unknown> = {};

    for (const handler of handlers) {
      const fnName = `${ctx.stackPrefix}-app-${ctx.appId}-${handler.name}`;

      const logGroup = new aws.cloudwatch.LogGroup(`logGroup-${handler.name}`, {
        name: `/aws/lambda/${fnName}`,
        retentionInDays: 14,
        tags: { "starkeep:appId": ctx.appId, "starkeep:managed": "true" },
      });

      const fn = new aws.lambda.Function(
        `fn-${handler.name}`,
        {
          name: fnName,
          // The exec role, not the data role. Running an app's own code as the
          // role that holds its S3 and DSQL grants let that code read every
          // record row of every type and fetch any blob in a granted category
          // directly — bypassing the broker, the HMAC scheme and every grant
          // check the broker performs. No control in @starkeep/app-client or at
          // the broker could reach that; only this line could.
          role: ctx.appExecRoleArn,
          runtime: aws.lambda.Runtime.NodeJS24dX,
          handler: handler.handler,
          s3Bucket: ctx.artifactsBucket,
          s3Key: `apps/${ctx.appId}/latest/dist.zip`,
          ...(ctx.bundleHash ? { sourceCodeHash: ctx.bundleHash } : {}),
          memorySize: handler.memoryMb,
          timeout: handler.timeoutSeconds,
          // Reserved rather than shared when the manifest says so. This both
          // caps the handler — a client fanning out cannot take the whole
          // account pool — and guarantees it that many slots, so a burst
          // elsewhere cannot starve it either.
          ...(handler.reservedConcurrency === undefined
            ? {}
            : { reservedConcurrentExecutions: handler.reservedConcurrency }),
          environment: {
            variables: {
              STARKEEP_APP_ID: ctx.appId,
              STARKEEP_STACK_PREFIX: ctx.stackPrefix,
              STARKEEP_DSQL_HOSTNAME: ctx.dsqlHostname,
              STARKEEP_FILES_BUCKET: ctx.filesBucket,
              // Activate @starkeep/app-client cloud mode: the client will fetch
              // its HMAC secret from SSM via the Lambda's exec role and route
              // signed calls through the shared API Gateway. See
              // packages/app-client/src/credentials.ts.
              STARKEEP_APP_CLIENT_MODE: "cloud",
              // The mount prefix, as a runtime fact rather than a build-time one.
              // The installer already passes this name into `pnpm bundle`; the
              // app's server half needs the same answer when it emits a URL a
              // browser will resolve, and deriving it from the app id in app code
              // would be a second copy of the platform's own routing choice.
              STARKEEP_APP_BASE_PATH: `/apps/${ctx.appId}`,
              STARKEEP_CLOUD_DATA_BASE: ctx.apiGatewayUrl,
              STARKEEP_APP_CREDS_PARAMETER_NAME: `/${ctx.stackPrefix}/app-creds/${ctx.appId}`,
              ...handler.env,
            },
          },
          tags: { "starkeep:appId": ctx.appId, "starkeep:managed": "true" },
        },
        { dependsOn: [logGroup] },
      );

      // Allow the shared API Gateway to invoke this Lambda. AWS_PROXY
      // integrations require a Lambda resource-based policy entry — without
      // it, every request through the gateway returns 403 from API Gateway.
      // The sourceArn is the gateway execution ARN with /*/* wildcards
      // (stage/method).
      new aws.lambda.Permission(`invoke-${handler.name}`, {
        action: "lambda:InvokeFunction",
        function: fn.name,
        principal: "apigateway.amazonaws.com",
        sourceArn: `${ctx.apiGatewayExecutionArn}/*/*`,
      });

      const integration = new aws.apigatewayv2.Integration(`integration-${handler.name}`, {
        apiId: ctx.apiGatewayId,
        integrationType: "AWS_PROXY",
        integrationUri: fn.arn,
        payloadFormatVersion: "2.0",
      });

      // Each route carries its own resolved auth: the route-level override if
      // the manifest gave one, else the handler's `auth`. A handler is
      // therefore no longer all-or-nothing — a public shell can sit beside a
      // JWT-gated data subtree on the same Lambda.
      for (const route of resolveHandlerRoutes(handler)) {
        // Prefix every app route under /apps/<appId>. A route key like
        // "GET /foo" becomes "GET /apps/photos/foo". The root "GET /" must
        // collapse to "GET /apps/photos" (no trailing slash) — API Gateway v2
        // rejects keys with empty path segments ("BadRequestException: Part of
        // the given route key path is empty").
        //
        // The first sub-segment after /apps/<appId>/ is a reserved namespace
        // for the cloud-data-server (data, files, sync, health). A literal
        // segment matching any of those is rejected below; {proxy+} is fine
        // and is shadowed by the more-specific reserved routes at runtime.
        // `routeKey`, not `declared`: a route derived from a publicPaths entry
        // carries the bare path in `declared` and its real key here.
        const prefixedRouteKey = prefixAppRouteKey(ctx.appId, route.routeKey);

        if (prefixedRouteKey !== "$default") {
          const match = prefixedRouteKey.match(/^[A-Z]+ (\/.*)$/);
          const path = match?.[1] ?? "";
          const prefix = `/apps/${ctx.appId}/`;
          if (path.startsWith(prefix)) {
            const firstSeg = path.slice(prefix.length).split("/")[0] ?? "";
            if (RESERVED_SUBPATHS.has(firstSeg)) {
              throw new Error(
                `App "${ctx.appId}" handler "${handler.name}" declares route "${route.declared}" ` +
                  `which after prefixing becomes "${prefixedRouteKey}". The sub-paths ` +
                  `/apps/${ctx.appId}/{${[...RESERVED_SUBPATHS].join(",")}}/... are reserved for the ` +
                  `cloud-data-server and cannot be claimed by an app handler. ` +
                  `Note: these paths are also unreachable via a wildcard like "GET /{proxy+}" — ` +
                  `API Gateway v2 routes the broker's more-specific reserved routes first, ` +
                  `so a wildcard handler will silently never see them.`,
              );
            }
          }
        }

        // Four gates. The manifest chooses among the last three; `public`
        // comes only from the resolver:
        //
        //   public  — the routes a `session` handler's publicPaths derive,
        //             each more specific than the gated catch-all, so the
        //             declaration is the reach. No user check, but the origin
        //             authorizer admits only requests that came through
        //             CloudFront, so the app's pages never load on the
        //             execute-api hostname beside the consent pages.
        //   jwt     — the Cognito JWT authorizer, reading a bearer token from
        //             `Authorization`. Right for a route the app's own code
        //             calls; a browser navigation cannot send that header.
        //   session — the platform's REQUEST authorizer, reading the session
        //             cookie. The answer for anything a browser navigates to,
        //             and the reason enforcement can live here rather than in
        //             an app's own middleware gating itself.
        //   delegated — the platform's REQUEST authorizer for an outside
        //             client's delegation token, on one named route.
        const authorization =
          route.auth === "public"
            ? { authorizerId: requireOriginAuthorizer(ctx), authorizationType: "CUSTOM" }
            : route.auth === "session"
              ? {
                  authorizerId: requireSessionAuthorizer(ctx),
                  authorizationType: "CUSTOM",
                }
              : route.auth === "delegated"
                ? { authorizerId: requireDelegatedAuthorizer(ctx), authorizationType: "CUSTOM" }
                : { authorizerId: ctx.authorizerId, authorizationType: "JWT" };

        const resourceName = routeResourceName(handler.name, route.routeKey);
        const created = new aws.apigatewayv2.Route(resourceName, {
          apiId: ctx.apiGatewayId,
          routeKey: prefixedRouteKey,
          target: pulumi.interpolate`integrations/${integration.id}`,
          ...authorization,
        });

        outputs[`routeId:${resourceName}`] = created.id;
      }

      outputs[`functionArn:${handler.name}`] = fn.arn;
    }

    // The edge's map entry for the app's own address (STA-95). The edge
    // serves the app on the host, and forwards the main address's
    // navigations there, only while the entry names exactly that host.
    if (ctx.ownAddress) {
      new aws.cloudfront.KeyvaluestoreKey("own-address", {
        keyValueStoreArn: ctx.ownAddress.storeArn,
        key: ownAddressKey(ctx.appId),
        value: ctx.ownAddress.host,
      });
      outputs.ownAddress = ctx.ownAddress.host;
    }

    return outputs;
  };
}
