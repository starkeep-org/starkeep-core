/**
 * The installer's operations: one function per cloud or local install step
 * that admin-web and the CLI start, each with a typed input, structured
 * events and a typed result. `run.ts` runs one by name.
 */
import type { Operation } from "./context";
import { backUpBeforeUpgradeOp, backUpDatabaseOp } from "./back-up-database";
import { ensureBackupsOp } from "./ensure-backups";
import { deleteAppDataOp } from "./delete-app-data";
import { installCloudAppOp } from "./install-cloud-app";
import { installCloudDataServerOp } from "./install-cloud-data-server";
import { installDriveOp } from "./install-drive";
import { installLocalAppOp } from "./install-local-app";
import { setCloudAppAddressOp } from "./set-cloud-app-address";
import { cleanUpOldLayoutOp, moveObjectsOp, surveyOldLayoutOp } from "./old-layout";
import { refreshAppRolesOp } from "./refresh-app-roles";
import { uninstallCloudAppOp } from "./uninstall-cloud-app";
import { uninstallCloudDataServerOp } from "./uninstall-cloud-data-server";

export const OPERATIONS = {
  "install-cloud-data-server": installCloudDataServerOp,
  "install-drive": installDriveOp,
  "install-cloud-app": installCloudAppOp,
  "install-local-app": installLocalAppOp,
  "set-cloud-app-address": setCloudAppAddressOp,
  "uninstall-cloud-app": uninstallCloudAppOp,
  "uninstall-cloud-data-server": uninstallCloudDataServerOp,
  "delete-app-data": deleteAppDataOp,
  "back-up-database": backUpDatabaseOp,
  "back-up-before-upgrade": backUpBeforeUpgradeOp,
  "ensure-backups": ensureBackupsOp,
  "survey-old-layout": surveyOldLayoutOp,
  "move-objects": moveObjectsOp,
  "clean-up-old-layout": cleanUpOldLayoutOp,
  "refresh-app-roles": refreshAppRolesOp,
} as const satisfies Record<string, Operation<never, unknown>>;

export type OperationName = keyof typeof OPERATIONS;

/** The input type of the operation `N`. */
export type OperationInput<N extends OperationName> = Parameters<(typeof OPERATIONS)[N]>[1];

export function isOperationName(name: string): name is OperationName {
  return Object.prototype.hasOwnProperty.call(OPERATIONS, name);
}

export * from "./events";
export * from "./errors";
export type { Operation, OperationContext, OperationOverrides } from "./context";
export type { AppSurface } from "../orchestrator";
export type { InstallCloudAppInput, InstallCloudAppResult } from "./install-cloud-app";
export type {
  InstallCloudDataServerInput,
  InstallCloudDataServerResult,
} from "./install-cloud-data-server";
export type { UninstallCloudAppInput } from "./uninstall-cloud-app";
export type { SetCloudAppAddressInput, SetCloudAppAddressResult } from "./set-cloud-app-address";
export type { DeleteAppDataInput, DeleteAppDataResult } from "./delete-app-data";
export type { InstallLocalAppInput } from "./install-local-app";
export type { BackUpInput, BackUpResult } from "./back-up-database";
export type { EnsureBackupsOpResult } from "./ensure-backups";
export type {
  CleanUpInput,
  CleanUpResult,
  MoveObjectsInput,
  MoveObjectsResult,
  OldLayoutSurvey,
  SurveyInput,
  SurveyResult,
} from "./old-layout";
export type { RefreshAppRolesResult } from "./refresh-app-roles";
