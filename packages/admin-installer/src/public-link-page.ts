import type { AppManifest } from "@starkeep/admin-manifest";
import { unzipSync } from "fflate";
import { StaticAssetsError } from "./static-assets";

/** The database reads the page at each visit that the edge does not answer. */
const MAX_BYTES = 100_000;

/**
 * The page of an app's public links out of `dist.zip`
 * (`infraRequirements.publicLinkPage`), or undefined for an app without one.
 *
 * The cloud data server puts a link's title in the place of the page's one
 * `<title>`, and sends the page with a rule that runs script files of the
 * cloud's own address alone (`public-link-page.ts` there). A page that could
 * not take the title, or that would not run under the rule, refuses the
 * install before any step, because every visitor would meet it.
 */
export function readPublicLinkPage(manifest: AppManifest, zip: Uint8Array): string | undefined {
  const path = manifest.infraRequirements.publicLinkPage;
  if (path === undefined) return undefined;
  const refuse = (why: string): never => {
    throw new StaticAssetsError(`The page of the public links, ${path} in dist.zip, ${why}`);
  };
  const file = unzipSync(zip, { filter: ({ name }) => name === path })[path];
  if (!file) return refuse("does not exist. Check the bundle script's zip command.");
  if (file.length > MAX_BYTES) return refuse(`holds more than ${MAX_BYTES} bytes.`);
  let page: string;
  try {
    page = new TextDecoder("utf-8", { fatal: true }).decode(file);
  } catch {
    return refuse("is not UTF-8 text.");
  }
  // PostgreSQL stores no NUL.
  if (page.includes("\0")) return refuse("is not UTF-8 text.");
  const markup = page.replace(/<!--[\s\S]*?-->/g, "");
  if (
    page.match(/<title/gi)?.length !== 1 ||
    !/<head[\s>][\s\S]*<title>[^<]*<\/title>[\s\S]*<\/head>/.test(markup)
  ) {
    return refuse("needs exactly one <title> without attributes in its <head>, and no other.");
  }
  for (const [tag] of markup.matchAll(/<script(?=[\s>/])[^>]*>/gi)) {
    const src = /\ssrc\s*=\s*["']?([^"'\s>]*)/i.exec(tag)?.[1];
    if (!src || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) {
      return refuse(
        "holds an inline script or one from another address. Move the script into a file of the app.",
      );
    }
  }
  return page;
}
