/**
 * An app's own CloudFront distribution on a deployment without a custom
 * domain (STA-95 PR 6). The design lives in
 * ~/projects/starkeep/plan-sta-95-pr6-own-distributions-2026-12-03.md, and the
 * edge rules in builtin-programs/edge-functions.ts.
 */

/**
 * What every own distribution takes from the cloud data server stack. The
 * installer keeps it in the cloud config beside `ownAddressStoreArn`; a
 * config written before PR 6 lacks it, and then gives no app an own
 * distribution.
 */
export interface OwnDistributionParts {
  /** The `<prefix>-own-address-router` function, published. */
  routerArn: string;
  /** The origin access control that signs the platform's S3 origin requests. */
  oacId: string;
  /** The platform's frame header policy (ACCESS-247). */
  frameOptionsPolicyId: string;
}
