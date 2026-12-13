/**
 * The question after an update that left an app on an own address its app
 * client cannot sign members in on (STA-392, APP-LIFE-342, F101).
 *
 * Moving the app changes its address for every member, so the update asks,
 * and Enter alone answers no. Without a terminal, under `--yes` and under
 * `--json`, the default applies: the app stays, and the update's warning
 * names the command that moves it.
 *
 * One run asks at most once about an app: `starkeep update --all` reports
 * an app after the platform's address sync and again after the app's own
 * install.
 */
import { SHARED_ADDRESS_MOVE_CONSENT } from "@starkeep/admin-installer/consent-text";
import { runCloud } from "./cloud";
import type { Io } from "./io";

export interface UnusableOwnAddress {
  appId: string;
  version: string;
  /** Whether the app keeps offline copies in members' browsers (APP-LIFE-312). */
  offline: boolean;
}

/** The apps each run already asked about, by the run's terminal. */
const askedBy = new WeakMap<Io, Set<string>>();

/** Ask, for each app, whether to move it to the shared address. */
export async function offerSharedAddress(
  io: Io,
  apps: readonly UnusableOwnAddress[],
  yes: boolean,
): Promise<void> {
  if (apps.length === 0 || yes || io.json || !io.interactive()) return;
  const asked = askedBy.get(io) ?? new Set<string>();
  askedBy.set(io, asked);
  for (const app of apps) {
    if (asked.has(app.appId)) continue;
    asked.add(app.appId);
    if (app.offline) {
      io.print();
      io.print(SHARED_ADDRESS_MOVE_CONSENT);
    }
    if (!(await io.confirm(`Move ${app.appId} to the shared address?`, { yes: false }))) {
      io.print(`Not moved: ${app.appId}.`);
      continue;
    }
    await runCloud(io, {
      name: "set-cloud-app-address",
      input: { appId: app.appId, address: "shared" },
      owner: `${app.appId} (address)`,
      lock: `app-${app.appId}`,
      command: `starkeep update ${app.appId} --cloud --shared-address`,
    });
  }
}
