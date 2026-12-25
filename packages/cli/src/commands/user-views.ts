/**
 * `starkeep user views` (STA-461): who views whose library, as admin-web's Users
 * section lists it. A member starts a view in an app, so no command does.
 */
import { readConfig } from "@starkeep/operator/config";
import { endLibraryView, readLibraryViews, viewsDatabase } from "@starkeep/operator/library-views";
import { adminCredentialsOrSignIn } from "../cloud";
import { stringFlag, type Command } from "../command";
import { CliError, usageError } from "../errors";

const HEADINGS = ["ID", "OWNER", "VIEWER", "APP"];

export const userViewsCommand: Command = {
  name: "user views",
  summary: "List who views whose library, or end a view",
  usage: "[--end <id>]",
  lane: "admin",
  flags: { end: { type: "string", description: "End the view with this ID." } },
  details:
    "A member lets another member view the own library in an app, such as Photos. Only the\n" +
    "member can start a view. The end takes effect within two minutes.",
  async run(io, args) {
    if (args.positionals.length > 0) throw usageError("Name a view with --end <id>.");
    const id = stringFlag(args, "end");
    if (id === "") throw usageError("Name a view with --end <id>.");
    const config = readConfig() ?? {};
    if (typeof config.auroraEndpoint !== "string") {
      throw new CliError("This computer has no cloud. Run `starkeep setup --cloud` first.");
    }
    const database = viewsDatabase(await adminCredentialsOrSignIn(io), config);
    if (!database) throw new CliError("The cloud setup on this computer is not complete.");

    if (id !== undefined) {
      const ended = await endLibraryView(database, id);
      if (!ended) throw new CliError(`No view has the ID ${id}.`, 1, "NOT_FOUND");
      io.event({
        type: "progress",
        message: `Ended the view. ${ended.viewerEmail} loses the library of ${ended.ownerEmail} within two minutes.`,
      });
      io.event({ type: "result", ok: true, data: { id, ...ended } });
      return;
    }

    const views = await readLibraryViews(database);
    if (io.json) {
      io.event({ type: "result", ok: true, data: { views } });
      return;
    }
    if (views.length === 0) {
      io.print("No views.");
      return;
    }
    const rows = [HEADINGS, ...views.map((v) => [v.id, v.ownerEmail, v.viewerEmail, v.app.id])];
    const widths = HEADINGS.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)) + 2);
    for (const row of rows) {
      io.print(
        row
          .map((cell, i) => cell.padEnd(widths[i]!))
          .join("")
          .trimEnd(),
      );
    }
  },
};
