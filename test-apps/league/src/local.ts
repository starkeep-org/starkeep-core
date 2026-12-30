/** League on a computer, as admin-web starts it with the manifest's `localRun`. */
import { serveLocal } from "@starkeep/app-client/local";
import { createApp, personHere } from "./app.js";
import { STATIC_FILES } from "./static-files.js";

serveLocal({ app: createApp(() => personHere()), static: STATIC_FILES });
