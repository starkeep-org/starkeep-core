/**
 * An app's own CloudFront distribution on a deployment without a custom
 * domain (STA-95 PR 6): the Pulumi program behind the address stack
 * `<prefix>-address-<appId>`.
 *
 * The program takes only parameters. Every part it shares with the platform
 * distribution comes from the cloud data server stack's outputs, which the
 * installer keeps in the cloud config (`OwnDistributionParts`), and the
 * origin secret comes from the `_cloudfront-origin` SecureString. It reads no
 * other stack and looks up no policy by name, so install-infra needs no
 * CloudFront read beyond its own distribution.
 *
 * The distribution serves the app's pages and build files, and nothing else:
 * no `shared/*`, `/public-shares/*` or `/sites/*` behavior, so those paths
 * reach the own-address router and answer 404 (CLOUD-RUN-081). The router
 * runs on every behavior; see `ownAddressRouterFunctionCode`.
 *
 * Tags confine install-infra's power to this deployment's own distributions
 * (`ownDistributionBoundaryStatements` in aws-bootstrap, and the temp
 * policies). The platform distribution carries neither of the two tags the
 * grants test.
 */
import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import { ORIGIN_HEADER } from "@starkeep/protocol-primitives";
import type { OwnDistributionParts } from "../own-distribution";
import { appAssetsBucketName } from "../static-assets";

/**
 * AWS's managed policy ids, fixed across accounts (read with `aws cloudfront
 * list-cache-policies --type managed` and `list-origin-request-policies`).
 * The platform program looks the same three up by name.
 */
export const MANAGED_CACHING_OPTIMIZED = "658327ea-f89d-4fab-a63d-7e88639e58f6";
export const MANAGED_CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
export const MANAGED_ALL_VIEWER_EXCEPT_HOST = "b689b0a8-53d0-40ab-baf2-68738e2966ac";

/** The tag every grant on own distributions tests for the deployment. */
export const STACK_PREFIX_TAG = "starkeep:stackPrefix";
/** The tag a per-app temp policy tests for the app. */
export const OWN_ADDRESS_APP_TAG = "starkeep:ownAddressApp";

/**
 * The comment teardown finds own distributions by. One prefix never matches
 * another's distributions: the comment continues with a space after the
 * prefix.
 */
export function ownDistributionComment(stackPrefix: string, appId: string): string {
  return `${stackPrefix} own address: ${appId}`;
}

export interface OwnDistributionProgramContext {
  stackPrefix: string;
  appId: string;
  region: string;
  accountId: string;
  parts: OwnDistributionParts;
  /** The gateway's execute-api host, from the cloud config's apiGatewayUrl. */
  gatewayHost: string;
  /** CloudFront's origin secret, from `_cloudfront-origin`. */
  originSecret: string;
}

export function buildOwnDistributionProgram(ctx: OwnDistributionProgramContext) {
  return async () => {
    const gatewayOriginId = "api-gateway";
    const appAssetsOriginId = "app-assets-s3";
    const router = [{ eventType: "viewer-request", functionArn: ctx.parts.routerArn }];
    const buildFiles = (pathPattern: string) => ({
      pathPattern,
      targetOriginId: appAssetsOriginId,
      viewerProtocolPolicy: "redirect-to-https",
      allowedMethods: ["GET", "HEAD"],
      cachedMethods: ["GET", "HEAD"],
      cachePolicyId: MANAGED_CACHING_OPTIMIZED,
      compress: true,
      responseHeadersPolicyId: ctx.parts.frameOptionsPolicyId,
      functionAssociations: router,
    });

    const distribution = new aws.cloudfront.Distribution("own-distribution", {
      enabled: true,
      comment: ownDistributionComment(ctx.stackPrefix, ctx.appId),
      // The installer waits for the deployment itself, so the compute stack
      // deploys meanwhile and the platform sync waits for several apps at once.
      waitForDeployment: false,
      // As on the platform distribution, whose aliases have no AAAA records.
      isIpv6Enabled: false,
      origins: [
        {
          originId: gatewayOriginId,
          domainName: ctx.gatewayHost,
          customHeaders: [{ name: ORIGIN_HEADER, value: pulumi.secret(ctx.originSecret) }],
          customOriginConfig: {
            httpPort: 80,
            httpsPort: 443,
            originProtocolPolicy: "https-only",
            originSslProtocols: ["TLSv1.2"],
          },
        },
        {
          // The bootstrap bucket's policy admits every distribution in the
          // account on the two build-file prefixes, so this one reads them
          // with no bucket change.
          originId: appAssetsOriginId,
          domainName: `${appAssetsBucketName(ctx.stackPrefix, ctx.accountId, ctx.region)}.s3.${ctx.region}.amazonaws.com`,
          originAccessControlId: ctx.parts.oacId,
        },
      ],
      orderedCacheBehaviors: [
        buildFiles(`/apps/${ctx.appId}/_immutable/*`),
        buildFiles(`/apps/${ctx.appId}/_static/*`),
      ],
      defaultCacheBehavior: {
        targetOriginId: gatewayOriginId,
        viewerProtocolPolicy: "redirect-to-https",
        allowedMethods: ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"],
        cachedMethods: ["GET", "HEAD"],
        cachePolicyId: MANAGED_CACHING_DISABLED,
        originRequestPolicyId: MANAGED_ALL_VIEWER_EXCEPT_HOST,
        compress: true,
        responseHeadersPolicyId: ctx.parts.frameOptionsPolicyId,
        functionAssociations: router,
      },
      restrictions: { geoRestriction: { restrictionType: "none" } },
      viewerCertificate: { cloudfrontDefaultCertificate: true },
      tags: {
        "starkeep:managed": "true",
        [STACK_PREFIX_TAG]: ctx.stackPrefix,
        [OWN_ADDRESS_APP_TAG]: ctx.appId,
      },
    });

    return { host: distribution.domainName, distributionId: distribution.id };
  };
}
