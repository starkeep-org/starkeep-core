/**
 * The page that a public link opens, `/apps/<appId>/p/<linkToken>` (STA-64).
 *
 * The app ships the page (`infraRequirements.publicLinkPage`), and an install
 * stores it in `platform.public_link_pages`. The cloud data server writes the link's
 * title and picture into it, so a visitor reaches no function of the app. The
 * page itself reads the link's items from the browser, as before.
 *
 * CloudFront asks at {@link LINK_PAGES_PREFIX} first and keeps the answer for a
 * minute. After {@link NO_PAGE}, CloudFront asks the app itself at the link's
 * address (`linkPageOriginGroupId` in cloud-data-server-program.ts), so an app
 * without a stored page keeps its own. A failure ends at the visitor.
 * Every link that shows nothing gets the page unchanged with status 200, so a
 * visitor learns nothing about it from this answer.
 */
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import { postgresCompiler, type DatabaseClient } from "@starkeep/storage-aurora-dsql";
import type { APIGatewayResponse } from "./handler-utils.js";
import {
  LINK_PAGE_CONTENT_POLICY,
  withLinkPreview,
  type LinkPreview,
} from "./link-preview-tags.js";
import { cameThroughEdgeCache } from "./origin-header.js";
import { shownPreviewOf, type OpenedLink } from "./public-share-previews.js";
import { LINK_TOKEN_PATTERN, PUBLIC_SHARE_CACHE_SECONDS } from "./public-shares.js";

const compiler = postgresCompiler;

/** MUST match LINK_PAGES_PREFIX in cloud-data-server-program.ts. */
export const LINK_PAGES_PREFIX = "/public-link-pages";

export interface LinkPageAddress {
  readonly appId: string;
  readonly linkToken: string;
}

/** Whether CloudFront asks for the page of a public link. */
export const isLinkPagePath = (rawPath: string): boolean =>
  rawPath.startsWith(`${LINK_PAGES_PREFIX}/`);

/** The app and the link that a page's path names, or null for any other path. */
export function linkPageAddress(rawPath: string): LinkPageAddress | null {
  if (!isLinkPagePath(rawPath)) return null;
  const m = /^\/apps\/([a-z0-9][a-z0-9._-]*)\/p\/([^/]+)$/.exec(
    rawPath.slice(LINK_PAGES_PREFIX.length),
  );
  return m && LINK_TOKEN_PATTERN.test(m[2]!) ? { appId: m[1]!, linkToken: m[2]! } : null;
}

const NO_PAGE: APIGatewayResponse = {
  statusCode: 404,
  headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  body: "Not found",
};

/**
 * The app's stored page and its name. The manifest of the last install has the
 * word: an installer from before the page leaves the stored page as it is, and
 * the script files that the old page names are then on their way out. One
 * statement reads both, so an install in the same moment mixes no two versions.
 */
async function storedPage(
  client: DatabaseClient,
  appId: string,
): Promise<{ page: string; appName: string } | null> {
  const { sql, parameters } = compiler
    .selectFrom(`${CLOUD_TABLES.appRegistry} as app`)
    .innerJoin(`${CLOUD_TABLES.publicLinkPages} as link`, "link.app_id", "app.app_id")
    .select(["app.name", "app.web_app", "app.manifest", "link.page"])
    .where("app.app_id", "=", appId)
    .compile();
  const row = (await client.query(sql, [...parameters])).rows[0] as
    | { name: string | null; web_app: boolean; manifest: string | null; page: string }
    | undefined;
  if (!row?.web_app || !row.manifest) return null;
  const manifest = JSON.parse(row.manifest) as {
    infraRequirements?: { publicLinkPage?: unknown };
  } | null;
  if (manifest?.infraRequirements?.publicLinkPage === undefined) return null;
  return { page: row.page, appName: row.name ?? appId };
}

export interface LinkPageDeps {
  /** A connection that may read the registry. */
  client(): Promise<DatabaseClient>;
  /** The link when it opens for a visitor, else null. */
  open(linkToken: string): Promise<OpenedLink | null>;
  /** The cloud's main address, from its own settings and from no header. */
  mainBaseUrl(): Promise<string>;
}

async function previewOf(
  { appId, linkToken }: LinkPageAddress,
  appName: string,
  deps: LinkPageDeps,
): Promise<LinkPreview | null> {
  const link = await deps.open(linkToken);
  // Another app's link opens on that app's page alone.
  if (!link || link.share.app_id !== appId) return null;
  const base = await deps.mainBaseUrl();
  const shown = await shownPreviewOf(link);
  return {
    title: link.share.title,
    appName,
    url: `${base}/apps/${appId}/p/${linkToken}`,
    picture: shown && {
      url:
        `${base}/public-shares/${linkToken}/preview/${shown.version}.` +
        (shown.format === "png" ? "png" : "jpg"),
      type: `image/${shown.format}`,
      width: shown.width,
      height: shown.height,
    },
  };
}

/**
 * Answer the address of a link's page. Only a request through the edge's copies
 * gets it, because the edge then answers all but one request a minute itself.
 */
export async function answerLinkPage(
  headers: Record<string, string | undefined>,
  rawPath: string,
  deps: LinkPageDeps,
): Promise<APIGatewayResponse> {
  const address = linkPageAddress(rawPath);
  if (!address || !cameThroughEdgeCache(headers)) return NO_PAGE;
  const stored = await storedPage(await deps.client(), address.appId);
  if (!stored) return NO_PAGE;
  let preview: LinkPreview | null = null;
  let cacheControl = `public, max-age=${PUBLIC_SHARE_CACHE_SECONDS}`;
  try {
    preview = await previewOf(address, stored.appName, deps);
  } catch (err) {
    // The visitor's page never fails with its preview. The name alone goes to
    // the log: a message can hold the link's code.
    console.error(`[public-link-page] no preview: ${err instanceof Error ? err.name : "unknown"}`);
    cacheControl = "no-store";
  }
  return {
    statusCode: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": cacheControl,
      "Content-Security-Policy": LINK_PAGE_CONTENT_POLICY,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    },
    body: preview ? withLinkPreview(stored.page, preview) : stored.page,
  };
}
