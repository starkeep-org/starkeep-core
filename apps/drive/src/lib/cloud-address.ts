import { readFileSync } from "node:fs";
import { join } from "node:path";
import { starkeepDir } from "@starkeep/app-client";

/**
 * The cloud's address, read from the machine's own `~/.starkeep/config.json`:
 * the CloudFront address when known, else the gateway's. Null on a machine
 * with no cloud. Photos reads the same file for its viewer's address.
 */
export function cloudBaseUrl(
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): string | null {
  try {
    const config = JSON.parse(read(join(starkeepDir(), "config.json"))) as {
      publicBaseUrl?: unknown;
      apiGatewayUrl?: unknown;
    };
    const base = [config.publicBaseUrl, config.apiGatewayUrl].find(
      (v): v is string => typeof v === "string" && /^https:\/\//.test(v),
    );
    return base ? base.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

/**
 * The address that a public link starts with: the main address that the cloud
 * names with its links, else the address of this computer's own config. The
 * config keeps the address that the computer joined at, so it can name the
 * cloudfront.net address of a cloud with a custom domain.
 */
export function linkBaseUrl(mainBaseUrl: unknown): string | null {
  return typeof mainBaseUrl === "string" && /^https:\/\//.test(mainBaseUrl)
    ? mainBaseUrl.replace(/\/+$/, "")
    : cloudBaseUrl();
}
