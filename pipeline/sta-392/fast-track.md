# STA-392 fast track: stale local services and own-address moves

Steps 1 to 3 in one document. The request and intake notes are in `pipeline/sta-392/state.md`. Evidence comes from `~/projects/starkeep/2026-12-13-photos-sync-and-cloud-sign-in-findings.md`, sections "Problem 1" and "Problem 2".

## Problems

1. A local operator's laptop stopped receiving phone photos. `starkeep update` left the data server on Dec 10 code after the checkout was pulled by hand, and every cloud sync failed with 426 (sync version 1 against 2). Evidence: findings, section "Problem 1"; `packages/cli/src/commands/platform.ts:243` restarts only on `options.pulled || restartPending()`. Affects the local operator and members.
2. Members could not sign in to cloud Photos. The update moved Photos to its own address, and Photos' `@starkeep/app-client` 0.12.0 reads only `sk_session`, not `__Host-sk_session`. Evidence: findings, section "Problem 2". Affects members and the cloud operator.
3. `starkeep doctor` printed "Everything checks out." while the data server ran Dec 10 code. Evidence: the owner's report in `state.md`. Affects the local operator.
4. admin-web showed the Data Server as Running with no warning while sync failed. Evidence: the owner's report in `state.md`. The cause is a hypothesis: the running server predates the `updateRequired` field of `/health` (b19db6bd, a0d30d19), so admin-web's existing "Update required" badge (SYNC-077) could not appear.
5. `starkeep status` reports "SYNC signed in as …" while every sync fails with 426. Hypothesis, from code reading: `statusCommand` in `packages/cli/src/commands/services.ts` reads only `/auth/status`.

## Goals and non-goals

Goals mirror the problems:

1. `starkeep update` restarts the data server and Drive whenever they run older code than the checkout.
2. The platform never moves an app onto its own address when the app's code cannot read the own-address cookies, and keeps it on the shared address with a warning.
3. `starkeep doctor` warns about each service on older code.
4. admin-web marks the data server and Drive when they run older code.
5. `starkeep doctor` and `starkeep status` surface a sync that waits for an update.

Non-goals:

- A Photos release on a current app client. The owner decided it in the findings document.
- A restart of the operator's live services.
- `starkeep setup`'s restart rule (`setup.ts:151`). The request names the update.
- Local apps on older code than their own folders. Apps run from their own repositories, and the request names platform services.
- An old admin-web's own display. An admin-web on older code cannot show what its code lacks; the doctor names it.
- Source edits made after a service started without a HEAD move.
- Built packages older than the checkout. The wrapper's install warning (CLI-009) and the doctor's Install line cover them.
- The cloud install's consent wording (decision "consent" in `decisions.md`).

## Requirements

1. With local scope, `starkeep update --platform` and `--all` restart the running data server and Drive when either runs older code than the checkout, even when the update pulled nothing (LDS-170).
2. A service runs older code than a checkout when its process started before the checkout's HEAD last moved. The judge reads the process that holds the service's port, else its recorded pid.
3. The update restarts nothing when the services run the checkout's code, nothing was pulled, and no restart marker exists (LDS-171).
4. The update judges only services whose working folder lies in this checkout. Services from another checkout keep today's rule (pull or marker).
5. When the platform cannot judge, because git has no HEAD log or `ps` or `lsof` fails, the update keeps today's rule, and the doctor and admin-web show no warning.
6. A cloud install that deploys a web app reads the `@starkeep/app-client` version that the app's folder resolves. A version below 0.16.0 makes the app unable to use an own address.
7. When such an app follows the default or a stored own choice, the install deploys it on the shared address, keeps the choice, and prints the reason (APP-LIFE-340).
8. When the operator asks for an own address with `--own-address`, the dialog's setting, or Admin's "Turn on own address", the platform refuses before it deploys or moves anything, and exits 1 in the terminal (APP-LIFE-341).
9. The platform's address sync and Admin's address move look up the app's folder on this computer. They judge the app by the folder only when the folder holds the commit the cloud runs, without uncommitted changes. Otherwise they cannot judge (F100, answered 2026-12-13: option 1).
10. The sync never moves an app it cannot judge from the shared address onto an own address, and names it with `starkeep update <app> --cloud` (APP-LIFE-343, F100). An app already on an own address that it cannot judge stays there.
11. The sync and the install leave an app that already answers on an own address it cannot use where it is, and warn with the command that moves it to the shared address. At a terminal, `starkeep update` then asks whether to move the app to the shared address, with No as the default. Without a terminal, under `--yes` or under `--json`, the default applies (APP-LIFE-342, APP-LIFE-344, F101, answered 2026-12-13).
12. `starkeep doctor` adds one line for each running data-server, drive and admin-web: "ok" when it runs the checkout's code, "warn" with "runs older code than the checkout" and the fix otherwise (CLI-080). The doctor adds no line for a service it cannot judge.
13. `starkeep doctor` adds a sync line when the data server's `/health` reports `updateRequired`, naming the side and the fix (SYNC-100).
14. admin-web's Data Server card and Drive section show the badge "Restart needed" and the message "Run `starkeep restart`." for a service on older code. The badge outranks "Update required" and "Running", and yields to "Offline" and "Upgrading" (LDS-172).
15. `starkeep status` ends a stale service's line with "restart needed", and its SYNC line says "waiting for an update of this computer" or "of the cloud" while sync waits (CLI-081, SYNC-101). JSON output carries `stale` per service and `updateRequired`.

## Assumptions

The project has no `<system constraints>` document, so the evidence stays here.

1. Git appends to the worktree's HEAD log (`git rev-parse --git-path logs/HEAD`) at every HEAD move: pull, checkout, reset, commit and rebase. A no-op pull writes nothing. To confirm by a probe on a temporary repository in step 1.
2. `ps -o lstart= -p <pid>` prints a start time that `Date` parses under `LC_ALL=C`, on macOS and Linux. To confirm in step 1; contingency 1 covers a failure.
3. `lsof -a -p <pid> -d cwd -Fn` names a process's working folder on macOS and Linux. The CLI already depends on `lsof` (`pidByPort` in `packages/operator/src/daemons.ts`).
4. `@starkeep/app-client` 0.16.0 is the first release whose session code reads `__Host-` cookies. Confirmed by source reading: commit 41193edd is in release commit fc48a6a5 (version 0.16.0), and 0.15.1 (73c4b86d) predates it.
5. The package's `exports` map omits `./package.json`, so the check reads `node_modules/@starkeep/app-client/package.json` by walking up from the app folder. Confirmed by reading `packages/app-client/package.json`.
6. Install operations run on the operator's computer and can scan its app folders (`resolveAppDir` in `packages/admin-installer/src/app-cli-config.ts`, `scanApps` in `app-discovery.ts`). To confirm in step 6.

## Corner conditions

1. A service started in the same second as the HEAD move counts as current. Accepted: a one-second window.
2. A data server that replaced itself after a settings change (LDS-013) has a newer process and counts by that process. Planned unit test.
3. An orphan service adopted by its port has no pid file. The judge reads the port holder. Planned unit test.
4. A worktree's services run another checkout (requirement 4). Planned unit test.
5. No HEAD log, no git, or a failing `ps` or `lsof` (requirement 5). Planned unit test.
6. A HEAD move that changes no service code, such as a docs commit, counts as a change. Accepted: a restart is harmless.
7. An app client linked from the workspace, as Probe and the example app use, reports the linked package's version. Planned unit test.
8. A prerelease version, such as `0.16.0-next.1`, compares by its numeric part; an unparseable version counts as able, with a warning. Planned unit test.
9. A site-only app keeps today's rule (SITES-039). No change.
10. A folder with uncommitted changes, or at another commit than the cloud runs, cannot judge (requirement 9). Planned unit test.
11. The sync's conditional write may run its decision twice. The folder check runs once per app, before the write. Planned unit test.
12. JSON output of the doctor and of status. Planned unit test.

## Design

### Part 1 and 3: services on older code

A new module `packages/operator/src/service-freshness.ts` exports `serviceFreshness(id)`, returning `{ state: "current" | "stale", checkout } | { state: "unknown" }`. It reads the port holder (else the recorded pid), its start time, its working folder's checkout root, and the mtime of that checkout's HEAD log. Decision 1 of `decisions.md` names the alternatives.

- `applyPlatform` restarts when `pulled || restartPending() || stale`, where `stale` counts only services whose checkout is this one. The marker stays as the fallback for requirement 5. The alternative, removing the marker, touches the wrapper and setup for no gain once the check exists.
- `checkServices()` in `doctor.ts` adds the service lines; a separate `checkSync()` reads `/health`. Separate lines beat extending the port lines, because the port lines describe ports.
- `exec-daemon-status.ts` adds `stale: boolean` for each service; `dataServerCard` and `LocalDriveSection` add the badge. The browser half never imports the operator package.
- `statusCommand` adds the marks and reads `/health` for the SYNC line.

### Part 2: own addresses

A new function `ownAddressReadiness(appDir)` in `packages/admin-installer/src/own-address-readiness.ts` returns `"ready" | "not-ready" | "unknown"`, with the version for messages. Decision 2 of `decisions.md` names the alternatives.

- `install-cloud-app.ts` checks the folder it deploys: requirements 7, 8 and 11.
- `set-cloud-app-address.ts` and `syncAllAddresses` receive a `readiness(appId)` callback. The callback finds the local folder and compares its commit with `registry.deployedSource(appId)`. `RecordedAppAddress` gains no field, so `registry.ts` stays untouched.
- `install-cloud-data-server.ts` passes the callback in `syncAppAddresses` only, away from the hunks of #286 and #289.
- The alternatives for the paths without a folder are F100's options. The registry column option is out, because it needs a ledger migration beside #286 and #288.

## Modules touched

- `packages/operator/src/service-freshness.ts` (new)
- `packages/cli/src/commands/platform.ts`, `doctor.ts`, `services.ts`
- `apps/admin-web/src/routes/exec-daemon-status.ts`, `src/lib/data-server-card.ts`, `src/pages/Dashboard.tsx`, `src/components/LocalDriveSection.tsx`
- `packages/admin-installer/src/own-address-readiness.ts` (new), `own-address-sync.ts`, `operations/install-cloud-app.ts`, `operations/set-cloud-app-address.ts`, `operations/install-cloud-data-server.ts`
- `docs/upgrading-to-own-addresses.md`: apps on an app client below 0.16.0 stay on the shared address.
- Scenarios: `scenarios/local-data-server.md`, `command-line.md`, `sync.md`, `app-lifecycle.md`

## Collisions with open PRs

- #286 changes `platform.ts` from its line 236 on, next to the restart line, and `install-cloud-data-server.ts` at its lines 30, 86, 242, 324, 346 and 406, outside `syncAppAddresses`. Expect a small rebase in `platform.ts`.
- #288 changes `platform.ts` at its lines 79, 313 and 328, and `registry.ts`. This plan leaves `registry.ts` alone.
- #289 touches the same files as #286, plus `scenarios/app-lifecycle.md`, `command-line.md` and `sync.md`. New scenarios sit at section ends, so conflicts stay textual.

## Test plan

Scenario tests, each at the unit tier:

| Scenario                            | Test file                                                                                                             |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| LDS-170, LDS-171                    | `packages/cli/__tests__/update-platform.test.ts`, with a stubbed freshness probe                                      |
| LDS-172                             | `apps/admin-web/__tests__/data-server-card.test.ts`, and a Drive section test                                         |
| CLI-080, SYNC-100                   | `packages/cli/__tests__/doctor.test.ts`                                                                               |
| CLI-081, SYNC-101                   | the `starkeep status` tests in `packages/cli/__tests__/`                                                              |
| APP-LIFE-340, 341, 342              | `packages/admin-installer/__tests__/operations/install-cloud-app.test.ts`, with a fixture folder on app client 0.12.0 |
| APP-LIFE-341 (Admin), 343, 294, 295 | `own-address-sync.test.ts`, `install-cloud-data-server.test.ts`, the set-address operation's test                     |

Further tests:

- `service-freshness`: a real child process and a temporary git repository; a commit after the start makes it stale; corner conditions 2 to 5.
- `own-address-readiness`: versions 0.12.0, 0.16.0, 0.17.0, a prerelease, a workspace link, no dependency, an unparseable version.
- The sync's readiness callback runs once per app across a retried write.

Existing tests that assert the old behaviour, to update with a "ready" callback or a folder fixture: the APP-LIFE-294 test in `install-cloud-data-server.test.ts`, and the APP-LIFE-295 tests in `own-address-sync.test.ts`. The tier-3 custom-domain suite moves Probe, whose workspace app client is 0.17.0, so it needs no change.

## Steps

Each step is one commit and runs `pnpm scenario-marks unit` for its tests.

1. Add `service-freshness.ts` with its tests, and confirm assumptions 1 to 3.
2. Restart stale services in `applyPlatform` (requirements 1 to 5): LDS-170, LDS-171.
3. Add the doctor's service and sync lines and the status marks (requirements 12, 13, 15): CLI-080, CLI-081, SYNC-100, SYNC-101.
4. Add `stale` to the status route, and the badge (requirement 14): LDS-172.
5. Add `own-address-readiness.ts` and the install's guard (requirements 6 to 8, 11): APP-LIFE-340, 341, 342.
6. Add the readiness callback to the sync and the address move (requirements 9 to 11), update the APP-LIFE-294 and 295 tests and `docs/upgrading-to-own-addresses.md`: APP-LIFE-343.
7. Run the scenario checker and the local CI checks.

## Invariants touched

- The browser half of admin-web never imports `@starkeep/operator` (`packages/operator/src/commands.ts`). The staleness check runs in the status route.
- An address move records the choice before the store write (`set-cloud-app-address.ts`). The guard runs before both.
- The sync's decision runs inside the store's conditional write and may repeat. The readiness check runs before it.

## Contingency steps

1. If `lstart` parsing fails on a platform, compute the start from `ps -o etime=`.
2. If the HEAD log's mtime proves unreliable, as after `git reflog expire`, read the newest entry's time with `git reflog -1 --date=unix --format=%gd`.
3. If an operation cannot scan app folders, the CLI and admin-web pass the readiness map in the operation's input.
4. If the owner picks option 2 or 3 of F100, step 6 changes as that option's scope says.
