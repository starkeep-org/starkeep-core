import type { Command } from "../command";
import { infoCommand, installCommand, listCommand, sourceCommand, uninstallCommand } from "./apps";
import {
  adminCommand,
  logsCommand,
  restartCommand,
  startCommand,
  statusCommand,
  stopCommand,
} from "./services";
import { linkCommand, resetLocalCommand, setupCommand } from "./setup";
import { updateCommand } from "./update";
import { loginCommand, logoutCommand } from "./account";
import { cloudBootstrapUpdateCommand, cloudStatusCommand } from "./cloud";
import { cloudCostCommand, cloudCostReportCommand } from "./costs";
import { doctorCommand } from "./doctor";
import { BACKUP_COMMANDS } from "./backup";
import { DOMAIN_COMMANDS } from "./domain";
import { FOLDER_COMMANDS } from "./folders";
import { userViewsCommand } from "./user-views";
import { USER_COMMANDS } from "./users";

/** Every command, in the order `starkeep help` lists them. */
export const COMMANDS: Command[] = [
  setupCommand,
  linkCommand,
  startCommand,
  stopCommand,
  restartCommand,
  statusCommand,
  logsCommand,
  adminCommand,
  listCommand,
  infoCommand,
  installCommand,
  uninstallCommand,
  updateCommand,
  sourceCommand,
  ...FOLDER_COMMANDS,
  loginCommand,
  logoutCommand,
  cloudStatusCommand,
  cloudBootstrapUpdateCommand,
  ...DOMAIN_COMMANDS,
  ...BACKUP_COMMANDS,
  cloudCostCommand,
  cloudCostReportCommand,
  ...USER_COMMANDS,
  userViewsCommand,
  resetLocalCommand,
  doctorCommand,
];
