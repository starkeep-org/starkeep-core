/** `pnpm dev`: League for three people, on a stand-in for the cloud. */
import { serveLocal } from "@starkeep/app-client/local";
import { ALEX, KIM, SAM, startStandIn } from "./stand-in.js";
import { STATIC_FILES } from "./static-files.js";

const { cloud, leagueOf } = startStandIn();
await cloud.serveFiles();
globalThis.fetch = cloud.fetch as typeof fetch;

for (const [name, id, port] of [
  ["Sam", SAM, 4101],
  ["Kim", KIM, 4102],
  ["Alex, an admin", ALEX, 4103],
] as const) {
  serveLocal({
    app: leagueOf(id),
    port,
    static: STATIC_FILES,
    onListen: ({ url }) => console.log(`${name}: ${url}`),
  });
}
