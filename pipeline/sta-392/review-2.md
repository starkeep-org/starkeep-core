Reviewed head: bfceab32fbd30c0ac8e11d65b9fee0f72e69e2c8

# STA-392 review 2 (Reviewer B)

## Problems found

1. The Drive section's "Running" test passed whatever the status route answered, because it judged the page before the status fetch landed (fixed).
2. No test covered the status route's `stale` field, the one wire between the judge and admin-web (fixed).
3. The question of APP-LIFE-342 follows only an update that deploys. In the scenario's own state, `starkeep update photos --cloud` and `starkeep update --platform` deploy nothing, so neither warns nor asks (for the user).

## 1. Problems and framing

No concerns.

## 2. Functional solution

- Question, medium (for the user): the warning and the question come from the install's and the sync's reports. `applyToCloud` in `packages/cli/src/commands/update.ts` returns "up to date" before the install when the cloud already runs the folder, and `applyPlatform` runs the sync only when `needsDeploy` holds. APP-LIFE-342 and APP-LIFE-344 give "this computer holds its folder at the commit the cloud runs" and then expect the warning after "updates photos in the cloud". The integration tests pass `codeBehind: true`, which contradicts that Given. The first update after this change merges redeploys the platform, so the 2026-12-13 deployment gets the question once; a "No" then holds until the next deploy. A failing test would be `update dice --cloud` with `codeBehind: false` expecting the question.
- Question, low: `starkeep update --all` may ask twice for the same app, once after the platform's sync and once after the app's install, when both deploy. No test covers it.
- The decision entries meet the question rules; F102 covers the `--yes` gap.

## 3. Design and behaviour

Checked and sound:

- The restart runs only with local scope; `--cloud` alone restarts nothing (test). It runs before the cloud steps, and a service that fails to start throws, so the update exits 1.
- `checkServiceCode` compares real paths: `repoRoot()` and the judge's checkout both pass through `realpathSync`.
- The status route judges only a running data server or Drive, and Dashboard reads it once per probe, which polls only while the server is down or starting.
- `offerSharedAddress` returns before any prompt under `--yes`, `--json` or without a terminal, and `confirm` defaults to No. Its `set-cloud-app-address` run reuses the app lock this process holds.
- `starkeep status` JSON carries `stale` per service, on `adminWeb`, and `updateRequired`.

Reviewer A's commits 612bb76a to dcba239e: each earlier finding is resolved as review 1 states. The reflog read handles an empty log as "unknown".

## 4. Tests

- Defect, fixed: the "shows Running" test in `apps/admin-web/__tests__/local-drive-section.test.tsx` found "Running" before the status answer. With a stale answer stubbed, it still passed. It now waits for the status fetch; with a stale answer it fails.
- Defect, fixed: `apps/admin-web/src/routes/exec-daemon-status.ts` had no test of `stale`.

## 5. Simplicity

No concerns.

## 6. Scenarios

The checker with the branch flags reports only the two known errors in untouched files. LDS-172 now cites the route test.

## UI strings

No new or changed strings.

## Fixed

1. b275d0ac: `apps/admin-web/__tests__/exec-daemon-status-route.test.ts` covers `stale` for the data server and Drive, false on current code, and no judging of a stopped service or an app.
2. 16bf15cc: the Drive section test waits for the status answer before it checks "Running".

## Declined

None.

## For the user

- The question of APP-LIFE-342 follows only an update that deploys (section 2). Options: (1) narrow APP-LIFE-342 and APP-LIFE-344 to an update that deploys, with a note naming `--redeploy-apps`; (2) let `starkeep update <app> --cloud` check an up-to-date app's address from the folder, and let `starkeep update --platform` run the sync without a deploy. Recommendation: option 1 now, because the first update after the merge redeploys and asks; option 2 as a follow-up ticket.
