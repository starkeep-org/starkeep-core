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
