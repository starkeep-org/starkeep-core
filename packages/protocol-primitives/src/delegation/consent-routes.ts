/**
 * Every route of the consent and connections pages, in one table. The
 * installer declares each one on the gateway, and the broker answers each one.
 */
import {
  CONNECT_APPROVE_ROUTE,
  CONNECT_AUTHORIZE_APPROVE_ROUTE,
  CONNECT_AUTHORIZE_ROUTE,
  CONNECT_CALLBACK_ROUTE,
  CONNECT_JOB_APPROVE_ROUTE,
  CONNECT_JOB_ROUTE,
  CONNECT_JWKS_ROUTE,
  CONNECT_ROUTE,
  CONNECT_TOKEN_ROUTE,
  CONNECTIONS_ROUTE,
  jobRevokePath,
  jobSchedulePath,
  connectionRevokePath,
} from "./index.js";

export interface ConsentRoute {
  /**
   * The route's name in the broker and in the deployment's stack, where
   * `route-<name>` names the gateway's route. A new name for a deployed route
   * would replace the route.
   */
  readonly name: string;
  readonly method: "GET" | "POST";
  /** The path as the gateway declares it. `{id}` stands for one row's id. */
  readonly path: string;
  /** Whether a person's browser opens the route. A program reads the others, and gets no page. */
  readonly browserPage: boolean;
}

export const CONSENT_ROUTES = [
  { name: "connect", method: "GET", path: CONNECT_ROUTE, browserPage: true },
  { name: "connect-approve", method: "POST", path: CONNECT_APPROVE_ROUTE, browserPage: true },
  { name: "connect-callback", method: "GET", path: CONNECT_CALLBACK_ROUTE, browserPage: true },
  { name: "connect-jwks", method: "GET", path: CONNECT_JWKS_ROUTE, browserPage: false },
  { name: "connect-job", method: "GET", path: CONNECT_JOB_ROUTE, browserPage: true },
  {
    name: "connect-job-approve",
    method: "POST",
    path: CONNECT_JOB_APPROVE_ROUTE,
    browserPage: true,
  },
  { name: "connect-authorize", method: "GET", path: CONNECT_AUTHORIZE_ROUTE, browserPage: true },
  {
    name: "connect-authorize-approve",
    method: "POST",
    path: CONNECT_AUTHORIZE_APPROVE_ROUTE,
    browserPage: true,
  },
  { name: "connect-token", method: "POST", path: CONNECT_TOKEN_ROUTE, browserPage: false },
  { name: "connections", method: "GET", path: CONNECTIONS_ROUTE, browserPage: true },
  {
    name: "connections-revoke",
    method: "POST",
    path: connectionRevokePath("{id}"),
    browserPage: true,
  },
  {
    name: "connections-job-schedule",
    method: "POST",
    path: jobSchedulePath("{id}"),
    browserPage: true,
  },
  {
    name: "connections-job-revoke",
    method: "POST",
    path: jobRevokePath("{id}"),
    browserPage: true,
  },
] as const satisfies readonly ConsentRoute[];

export type ConsentRouteName = (typeof CONSENT_ROUTES)[number]["name"];

const ID = "[A-Za-z0-9_-]{1,64}";

const PATTERNS = CONSENT_ROUTES.map((route) => ({
  route,
  pattern: new RegExp(`^${route.path.replaceAll(".", "\\.").replace("{id}", `(${ID})`)}$`),
}));

/** The route that answers `method` at `path`, with the id its path names, or null. */
export function findConsentRoute(
  method: string,
  path: string,
): { route: (typeof CONSENT_ROUTES)[number]; id: string | undefined } | null {
  for (const { route, pattern } of PATTERNS) {
    const match = route.method === method ? pattern.exec(path) : null;
    if (match) return { route, id: match[1] };
  }
  return null;
}
