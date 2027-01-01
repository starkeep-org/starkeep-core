/** The cloud entry: the platform's web adapter in front of the app. */
import { mintIdToken } from "@starkeep/app-client/auth";
import { honoUpstream } from "@starkeep/app-client/hono";
import { createWebAppHandler } from "@starkeep/app-client/web";
import manifest from "../starkeep.manifest.json" with { type: "json" };
import { APP_ID, createApp } from "./app.js";

const app = createApp(async (req) => {
  const minted = await mintIdToken(req, APP_ID);
  if (!minted) return null;
  const { token, claims, setCookie } = minted;
  return { id: claims.sub, caller: { userToken: token }, setCookie };
});

export const handler = await createWebAppHandler({
  basePath: `/apps/${APP_ID}`,
  assetsDir: new URL("./assets/", import.meta.url),
  staticPaths: manifest.infraRequirements.compute.handlers[0]!.staticAssetPaths,
  immutablePaths: ["/_immutable/*"],
  shellPaths: ["/"],
  requestUpstream: Promise.resolve({ handler: honoUpstream(app) }),
});
