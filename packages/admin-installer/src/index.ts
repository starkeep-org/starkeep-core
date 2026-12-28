export { installApp, uninstallApp } from "./orchestrator";
export type { InstallerConfig, InstallInput, UninstallInput, InstallResult } from "./orchestrator";

export { runAppInstallDdl, runAppUninstallDdl } from "./dsql-ddl";
export type { DsqlDdlOptions } from "./dsql-ddl";

export { initializeCloudSchema, installerPgUser } from "./dsql-schema-init";
export type { SchemaInitOptions } from "./dsql-schema-init";

export {
  installCloudDataServer,
  uninstallCloudDataServer,
  installDrive,
  uninstallDrive,
  cloudDataServerBundleSha256Base64,
} from "./builtin-installs";
export type {
  CloudDataServerInstallConfig,
  CloudDataServerInstallOutputs,
} from "./builtin-installs";

export { formatAnonymousRouteReport } from "./anonymous-route-report";

export { roleChain } from "./session";
// The rights of the consent pages' address, which only the live domain suite
// can try: the IAM simulator knows no resource type for them.
export { attachTempDomainAddressesPolicy, detachTempDomainAddressesPolicy } from "./iam";
export type { AwsCredentials } from "./session";

export { regionFromUserPoolId, getIdentityPoolCredentials } from "./cognito-auth";
export type {
  CognitoUserPoolRef,
  CognitoIdentityPoolRef,
  IdentityPoolCredentials,
} from "./cognito-auth";

export {
  installLocal,
  uninstallLocal,
  deleteAppDataLocal,
  AppInstalledError,
  NoRetainedDataError,
  LocalInstallError,
  ManifestValidationError,
  ProtocolVersionError,
  TableChangeError,
} from "./local/installer";
export { protocolRefusal } from "./protocol-check";
export type { InstallLocalResult, DeleteAppDataLocalOptions } from "./local/installer";
export {
  listAppRegistry,
  appRegistryRow,
  updateAppRegistryManifest,
  listInstallSteps,
  listRetainedAppData,
  getRetainedAppData,
} from "./local/registry";
export type { RegisteredApp, InstallStepRow, RetainedAppData } from "./local/registry";

// The cloud registry — the authoritative list of apps installed against a
// stack. Exported so the tier-3 suite can ask what is deployed instead of
// naming apps it happens to know about; see e2e-aws/src/journey.test.ts.
export { createDsqlRegistry } from "./registry";
export type { InstalledApp, Registry, RegistryOptions } from "./registry";

// The install-time anonymous-surface probe, exported for the same reason: the
// e2e asserts the deployed reality with the code the installer uses.
export {
  probeAnonymousSurface,
  formatProbeReport,
  COLD_START_WARN_RATIO,
  COLD_START_FAIL_RATIO,
  type ColdStartResult,
  type ProbeOptions,
} from "./post-install-probe";
export type { ProbeReport, ProbeResult } from "./post-install-probe";
export { SITE_SANDBOX_POLICY } from "./builtin-programs/site-headers-function";
