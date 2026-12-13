Reviewed head: 78f732997cb922d8dc1a69098a52d2d24e27d8fd

# STA-392 review 1 (Reviewer A)

## Problems found

1. The judge timed a HEAD move by the HEAD log file's mtime. `git gc` and `git reflog expire` rewrite that file without moving HEAD, so running services looked stale (fixed).
2. The cloud install read the app client from `node_modules` before the install ran the app's dependency install. An app whose lockfile already moved to 0.16.0 or later counted as unable, and the update offered to move it off its own address (fixed).
3. A stored own choice on an old app client also printed "this cloud cannot serve an own address now", which is false (fixed).
4. On a domain change, the sync moved an app that this computer cannot check from its own address to the shared address, against requirement 10 (fixed).
5. Three own-address messages had two sentences each, against the UI copy rules (fixed).
6. `--yes` leaves an app on an unusable own address, while `--yes` approves every other question of the update. No decision entry or owner question covers it (F102, Merge-safe).

## 1. Problems and framing

No concerns. Problems 1 to 3 carry evidence; problems 4 and 5 carry the label "hypothesis", and the code confirms both.

## 2. Functional solution

- Question, raised as F102: `offerSharedAddress` treats `--yes` as No. The help of `starkeep update` says "--yes approves" for the offline-copies move. F101's answer did not address `--yes`, so the behaviour meets the condition "changes what a user can rely on".
- Question, low: `deployedReadiness` requires the folder's HEAD to equal the deployed commit. In a repository that holds several apps, any later commit makes every app "unknown", so a domain setup keeps them on the shared address until each app updates. F100's option 1 reads "holds the commit", so the stricter reading stays. A looser check, an ancestor commit with no change under the app's folder and lockfile, would keep more apps moving.
- The decision entries pass the owner-question rules, apart from the gap that F102 fills.

## 3. Design and behaviour

The judge's false positives and negatives, as traced:

- `git gc`, `git reflog expire`: false positive. Fixed (see Fixed 1).
- `git commit`, `git checkout -b`, `git stash`: a HEAD move without a code change counts as a change. Accepted by corner condition 6.
- A service from another worktree or checkout: no warning and no restart, because the judge compares real paths. Tests cover it.
- Clock skew: both times come from this computer's clock. A rebase under `--committer-date-is-author-date` writes old reflog times, a rare false negative that the fix accepts.
- No reflog (`core.logAllRefUpdates=false`): "unknown", so the earlier rule holds.
- `restartPlatformServices` restarts every running platform service when one is stale, including a service from another checkout. This matches the earlier pull rule, so no finding.
- The restart runs only with local scope: the `||` chain evaluates `staleServices` only after `options.scope.local`. A test covers `--cloud`.
- In-flight work: the restart uses the same `stopById` as the pull path. No new risk beyond more frequent restarts.
- admin-web reads `stale` once per Dashboard load while the server is online, so the spawned `lsof`, `ps` and `git` do not poll.
- The F101 question never blocks: `offerSharedAddress` returns before asking under `--yes`, `--json` or without a terminal.
- The version read walks `node_modules` the way Node resolves, falls back to the declared range's lowest version, and counts a link as ready. A range such as `>=0.12.0` reads as 0.12.0 and keeps the app shared; this errs on the safe side.

The change is fully hooked up: the judge feeds the update, the doctor, `status` and admin-web's route; the readiness check feeds the install, the address move and the platform sync. Nothing unneeded is implemented, apart from the return value that Fixed 5 removes.

Reachability:

| Capability                                         | Where it lives                                                          | Least-authenticated reachable caller                                                    |
| -------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Moves an app to the shared address                 | `packages/cli/src/own-address-offer.ts` through `set-cloud-app-address` | the cloud operator at a terminal, with an admin sign-in, who answers "y"                |
| Stops and starts the local data server and Drive   | `applyPlatform` in `packages/cli/src/commands/platform.ts`              | the local operator who runs `starkeep update` with local scope                          |
| Spawns `lsof`, `ps` and `git` with fixed arguments | `apps/admin-web/src/routes/exec-daemon-status.ts`                       | any process or page that reaches admin-web's loopback port (unchanged route; read-only) |

## 4. Tests

Each requirement has a test. Fixes 1, 2 and 4 each added a test that failed before the fix. Unit tier on cee2a818: 2717 passed, 0 failed; typecheck, lint and format pass.

## 5. Simplicity

`offerSharedAddress` returned the moved apps, and no caller read them (fixed).

## 6. Scenarios

- The checker copy passes on the branch. The skill's newer checker with `--diff origin/main` also reported LDS-122's kept mark after a test line left it. The unit run on cee2a818 now marks LDS-122. That checker's two remaining errors sit in `e2e-aws/src/failure-record.unit.test.ts` and `scripts/vitest-marker-reporter.mjs`, which this branch does not change.
- The update onto a current app client had no scenario. APP-LIFE-345 now covers it.
- APP-LIFE-344 is now `# Intent: unclear F102`; under a Merge-safe question it keeps its tests.
- Every requirement maps to a scenario: 1 to 5 to LDS-170 and LDS-171 (with unit tests for 4 and 5), 6 to 8 to APP-LIFE-340 and 341, 9 and 10 to APP-LIFE-343, 11 to APP-LIFE-342 and 344, 12 to CLI-080, 13 to SYNC-100, 14 to LDS-172, 15 to CLI-081 and SYNC-101.

## UI strings

| Words | String                                                                                                                                      | Rule                            |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| 2     | Restart needed (badge, status mark)                                                                                                         | label                           |
| 3     | Run `starkeep restart`.                                                                                                                     | message                         |
| 6     | runs older code than the checkout                                                                                                           | message                         |
| 4     | runs the checkout's code                                                                                                                    | message                         |
| 6     | stop admin-web, then run `starkeep admin`                                                                                                   | message                         |
| 5     | this computer needs an update / the cloud needs an update                                                                                   | message                         |
| 7     | waiting for an update of this computer / of the cloud                                                                                       | message                         |
| 7     | data-server runs older code than the checkout.                                                                                              | message                         |
| 6     | Move photos to the shared address?                                                                                                          | message                         |
| 3     | Not moved: photos.                                                                                                                          | message                         |
| 11    | photos stays on the shared address: its @starkeep/app-client 0.12.0 predates 0.16.0.                                                        | message, cut from two sentences |
| 12    | photos cannot answer on its own address: its @starkeep/app-client 0.12.0 predates 0.16.0.                                                   | message, cut from two sentences |
| 18    | photos's @starkeep/app-client 0.12.0 cannot sign members in on its own address: `starkeep update photos --cloud --shared-address` moves it. | message, cut from two sentences |
| 13    | dice keeps its address until `starkeep update dice --cloud --own-address` checks its code.                                                  | message                         |
| 14    | dice stays on the shared address until `starkeep update dice --cloud` checks its code.                                                      | message                         |
| 12    | could not read @starkeep/app-client version "x", so its own-address support is unchecked.                                                   | message                         |

## Fixed

1. 612bb76a: `headMovedAt` reads the newest reflog entry's time (`git log -g -1 --date=unix`), the plan's contingency 2. A probe confirmed that `git reflog expire --all` and `git gc` move the file's mtime. The alternative, keeping the mtime, leaves warnings after any automatic gc.
2. fffb7a56: the install judges the app client after the dependency install and before the bundle build. A refusal of `--own-address` still comes before anything deploys, but after the dependency install. The alternative, running the dependency install before every refusal, reorders the backward-commit check and the anonymous-route report.
3. fffb7a56: the "cannot serve an own address now" warning no longer follows a refusal for the app client.
4. a601efda: the sync blocks an unknown app only when it sits on the shared address.
5. cee2a818: `offerSharedAddress` returns nothing.
6. a6547b83: one sentence per own-address message; scenarios and tests follow.
7. 6142a58e: APP-LIFE-345.

## Declined

- Strict commit equality in `deployedReadiness` (section 2): it follows F100's answered wording, and errs on the safe side.

## For the user

- F102: whether `--yes` approves the move off an unusable own address. Recommendation: no, and the help says so.
