// Unified bootstrap (replaces self-hosted + SaaS distinction)
export {
  generateBootstrapTemplate,
  getCloudFormationCreateStackUrl,
  getBootstrapStackOutputsUrl,
  managerPolicyStatements,
  adminAppPolicyStatements,
  appPermissionsBoundaryStatements,
  foundationalPermissionsBoundaryStatements,
  installDdlBoundaryStatements,
  installInfraBoundaryStatements,
  MAX_STACK_PREFIX_LENGTH,
  MAX_DEPLOYMENT_NAME_LENGTH,
  isDeploymentName,
  normalizeDeploymentName,
  MAX_INLINE_TEMPLATE_BYTES,
  inlineTemplateBody,
  storedStackParameters,
  LOCAL_CALLBACK_URLS,
  BOOTSTRAP_VERSION,
  bootstrapVersionForUpdate,
  bootstrapVersionParameterName,
  BOOTSTRAP_CAPABILITIES,
  bootstrapCapabilitiesParameterName,
  parseBootstrapCapabilities,
  type BootstrapCapability,
  type BootstrapVersion,
  type GenerateBootstrapTemplateInput,
} from "./bootstrap/index.js";

// IAM rendering utilities for CloudFormation template generators
export { renderStatementsYaml, type IamStatement, type CfnValue } from "./iam-utils.js";
