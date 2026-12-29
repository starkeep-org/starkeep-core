/**
 * admin-web's server half: every `/api/*` route, on one Hono app.
 *
 * The route table used to be the shape of the `app/api/` directory tree, which
 * meant the paths were only readable by walking it. Here it is a list, and the
 * list is the thing to read.
 *
 * Each handler is a plain `(request, params?) => Response`, imported from its
 * own module under `./routes/`. That keeps them testable without a server —
 * `__tests__` calls most of them directly — while `__tests__/api-routing.test.ts`
 * drives this app to prove the paths and methods above actually reach them,
 * which is the half no per-module test can cover.
 *
 * **admin-web has no mount prefix and never will.** It carries no manifest,
 * installs nothing and never reaches Lambda, so there is no `/apps/<appId>` to
 * strip and no `honoUpstream` here. A deployed app's server half is the same
 * shape with that one wrapper around it.
 */

import { Hono } from "hono";

import * as appsList from "./routes/apps-list";
import * as appsInstall from "./routes/apps-install";
import * as appsUninstall from "./routes/apps-uninstall";
import * as appsData from "./routes/apps-data";
import * as appsCloudList from "./routes/apps-cloud-list";
import * as appsCloudInstall from "./routes/apps-cloud-install";
import * as appsCloudAddress from "./routes/apps-cloud-address";
import * as appsDependencies from "./routes/apps-dependencies";
import * as appsInstallStatus from "./routes/apps-install-status";
import * as cloudDataServerInstall from "./routes/cloud-data-server-install";
import * as cognitoOutputs from "./routes/cognito-outputs";
import * as config from "./routes/config";
import * as costs from "./routes/costs";
import * as costReport from "./routes/cost-report";
import * as customDomain from "./routes/custom-domain";
import * as thisMachine from "./routes/this-machine";
import * as libraryViews from "./routes/library-views";
import * as users from "./routes/users";
import * as deploymentSettings from "./routes/deployment-settings";
import * as driveInstall from "./routes/drive-install";
import * as cloudDeployStatus from "./routes/cloud-deploy-status";
import * as execDaemon from "./routes/exec-daemon";
import * as execDaemonStatus from "./routes/exec-daemon-status";
import * as execDeployOutputs from "./routes/exec-deploy-outputs";
import * as execStream from "./routes/exec-stream";
import * as runtimeConfig from "./routes/runtime-config";
import * as standIns from "./routes/stand-ins";
import * as publicShares from "./routes/public-shares";
import * as auth from "./routes/auth";

export const api = new Hono().basePath("/api");

// Apps: discovery, local install, cloud install.
api.get("/apps/list", () => appsList.GET());
api.post("/apps/install", (c) => appsInstall.POST(c.req.raw));
api.post("/apps/uninstall", (c) => appsUninstall.POST(c.req.raw));
api.post("/apps/cloud/list", (c) => appsCloudList.POST(c.req.raw));
// Every public link in the deployment, and turning one off.
api.post("/public-shares/list", (c) => publicShares.list(c.req.raw));
api.post("/public-shares/revoke", (c) => publicShares.revoke(c.req.raw));
api.post("/public-shares/drive-capability", (c) => publicShares.driveCapability(c.req.raw));
// `:appId` before the two static `/apps/*` routes above would swallow them, so
// the static paths are declared first and Hono's router prefers them anyway —
// stated in both places rather than relying on either alone.
api.post("/apps/:appId/cloud-install", (c) =>
  appsCloudInstall.POST(c.req.raw, { params: Promise.resolve(c.req.param()) }),
);
// Move an installed cloud web app between its own and the shared address.
api.post("/apps/:appId/cloud-address", (c) =>
  appsCloudAddress.POST(c.req.raw, { params: Promise.resolve(c.req.param()) }),
);
// The dependency install Install runs first: which command, then the run.
api.get("/apps/:appId/dependencies", (c) =>
  appsDependencies.GET(c.req.raw, { params: Promise.resolve(c.req.param()) }),
);
api.post("/apps/:appId/dependencies", (c) =>
  appsDependencies.POST(c.req.raw, { params: Promise.resolve(c.req.param()) }),
);
api.get("/apps/:appId/install-status", (c) =>
  appsInstallStatus.GET(c.req.raw, { params: Promise.resolve(c.req.param()) }),
);
// The app's own data on this machine, which uninstall keeps: its counts, and
// the separate action that deletes it.
api.get("/apps/:appId/data", (c) =>
  appsData.GET(c.req.raw, { params: Promise.resolve(c.req.param()) }),
);
api.post("/apps/:appId/delete-data", (c) =>
  appsData.POST(c.req.raw, { params: Promise.resolve(c.req.param()) }),
);

// Cloud setup: the two installs the wizard runs, and the config they write.
api.post("/cloud-data-server/install", (c) => cloudDataServerInstall.POST(c.req.raw));
api.post("/drive/install", (c) => driveInstall.POST(c.req.raw));
api.get("/cloud-deploy/status", () => cloudDeployStatus.GET());
api.get("/config", () => config.GET());
api.patch("/config", (c) => config.PATCH(c.req.raw));
api.get("/exec/deploy-outputs", () => execDeployOutputs.GET());
// The cloud's custom domain, which the next cloud data server install acts on.
api.put("/custom-domain", (c) => customDomain.PUT(c.req.raw));
api.post("/custom-domain/check", (c) => customDomain.CHECK(c.req.raw));
api.post("/custom-domain/zone", (c) => customDomain.ZONE(c.req.raw));
// The two bootstrap outputs the wizard looks up after sign-in.
api.post("/cognito-outputs", (c) => cognitoOutputs.POST(c.req.raw));

// Cloud operations against the operator's own AWS credentials.
api.post("/costs", (c) => costs.POST(c.req.raw));
api.post("/costs/report", (c) => costReport.POST(c.req.raw));
api.post("/users/list", (c) => users.LIST(c.req.raw));
api.post("/users", (c) => users.CREATE(c.req.raw));
api.post("/users/group", (c) => users.SET_GROUP(c.req.raw));
api.post("/users/apps", (c) => users.SET_APPS(c.req.raw));
api.post("/users/name", (c) => users.SET_NAME(c.req.raw));
api.post("/users/enabled", (c) => users.SET_ENABLED(c.req.raw));
api.post("/users/password", (c) => users.RESET_PASSWORD(c.req.raw));
api.post("/users/sign-out", (c) => users.SIGN_OUT_EVERYWHERE(c.req.raw));
api.post("/users/views/list", (c) => libraryViews.LIST(c.req.raw));
api.post("/users/views/end", (c) => libraryViews.END(c.req.raw));
// The admin session both admin-web and the CLI share.
api.get("/admin-session", (c) => auth.SESSION(c.req.raw));
api.post("/admin-session/sign-out", (c) => auth.SIGN_OUT(c.req.raw));
api.get("/this-machine", () => thisMachine.GET());
api.post("/this-machine/confirm", (c) => thisMachine.POST_CONFIRM(c.req.raw));
api.post("/this-machine/sign-out", (c) => thisMachine.POST_SIGN_OUT(c.req.raw));
api.post("/this-machine/cloud", (c) => thisMachine.POST_CLOUD(c.req.raw));

// Daemons and long-running commands.
api.post("/exec/daemon", (c) => execDaemon.POST(c.req.raw));
api.get("/exec/daemon/status", (c) => execDaemonStatus.GET(c.req.raw));
api.post("/exec/stream", (c) => execStream.POST(c.req.raw));

// The local data server, proxied — see `routes/stand-ins.ts` for why these go
// through the server rather than straight from the browser.
api.get("/residency/stand-ins", () => standIns.GET());
api.put("/residency/stand-ins", (c) => standIns.PUT(c.req.raw));
api.post("/residency/free-up-space", (c) => standIns.POST_FREE_UP_SPACE(c.req.raw));
api.post("/residency/reap", (c) => standIns.POST_REAP(c.req.raw));
api.post("/sync/verify", () => standIns.POST_VERIFY());
api.get("/sync/not-stored", () => standIns.GET_NOT_STORED());
api.get("/library/stand-in-standards", () => standIns.GET_LIBRARY_STANDARDS());
api.get("/deployment-settings", () => deploymentSettings.GET());
api.put("/deployment-settings", (c) => deploymentSettings.PUT(c.req.raw));

api.get("/runtime-config", () => runtimeConfig.GET());

// An unrouted `/api/*` path is a mistake in the browser half, and saying so in
// JSON keeps it from being parsed as the SPA shell — which is what a fallback
// to the client router would hand it.
api.all("*", (c) => c.json({ error: `No API route for ${c.req.method} ${c.req.path}` }, 404));

/**
 * The managed login page's way in and back, outside `/api` because the
 * browser navigates to both rather than fetching them. See `routes/auth.ts`.
 */
export const authPages = new Hono().basePath("/auth");
authPages.get("/start", (c) => auth.START(c.req.raw));
authPages.get("/callback", (c) => auth.CALLBACK(c.req.raw));
