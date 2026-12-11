# STA-359 review of batches B2 and B3

Fresh reviewer `rev-359-b2b3`, 2026-12-11. Scope: starkeep-core commits `6a684e0e`..`5ea09bf4` (B2) and `ea65654f`..`ebba1b43` (B3) on `chore/sta-359-confirm-suspected-defects`, with the results files `pipeline/sta-359/results/B2.md` and `pipeline/sta-359/results/B3.md`. The review ran the `write-self-code-review` skill in autonomous mode.

## Problems found

1. The Drive test setup kept a `STARKEEP_DIR` that the shell already set. B3's fake data server deletes `data.db` and `config.json` in that folder. A probe run with `STARKEEP_DIR` set to a scratch folder holding both files left the folder empty. Fixed.
2. The APP-DATA-157 test required the run's message after a `<br>` in the Last run cell. The scenario says only that the message sits beside "Succeeded on <time>". Fixed.
3. The APP-DEV-128 test pinned the reason to "Session expired". The scenario reads "Refresh session failed: <reason>". Fixed.
4. The APP-DEV-110 test asserted the `indexed` flag but not "no keywords", which the scenario's second `Then` clause states. Fixed.
5. The DRIVE-044 test does not check that Drive says why the restore failed, and the scenario had no `# Coverage: partial.` line. Fixed.
6. DRIVE-035 and DRIVE-044 differ from the recommendations of Q25 and Q28. The results notes said so, but the scenario lines did not. Fixed.
7. `pipeline/sta-359/results/B3.md` failed `prettier --check`, which `pnpm format:check` runs over the whole repository. Fixed for B3. B7, B8, B9 and B10 fail the same check.
8. The marks tool has no tier for `example-app/web` unit tests, so five B2 rows keep `# Result: not run yet` after step 7. Decision D12, logged while this review ran, settles it: the shipper adds an `example-app-unit` tier before step 7. No action here.

No verdict changed. All 21 rows stay confirmed.

## Verdicts

I removed every `it.fails` marker from the B2 and B3 test files at `5ea09bf4` (temporarily, never committed) and ran each file with `env -u NODE_OPTIONS`:

- `npx vitest run --project unit --maxWorkers=2 __tests__/connect-routes.test.ts __tests__/routes-db.test.ts -t 'APP-DATA-157|CLOUD-RUN-027'` in the cloud-data-server package printed 2 failures.
- `npx vitest run --project unit --maxWorkers=2 __tests__/jobs.test.ts -t CLOUD-RUN-022` in `packages/app-client/` printed 1 failure: `promise rejected "Error: Listing probe's jobs answered 503" instead of resolving`.
- `npx vitest run --maxWorkers=2` in `example-app/web/` printed "5 failed | 205 passed (210)".
- `npx vitest run --project unit --maxWorkers=2 __tests__/page.test.tsx __tests__/file-route.test.ts` in `apps/drive/` printed "13 failed | 35 passed (48)".

Each failure matched the results tables' column "Failure message (unmarked run)". Code reading backs each claimed path:

- APP-DATA-157: `describeLastRun` in `src/job-consent.ts` of the cloud-data-server returns only the status word and time, and `describeAttention` shows the message only for `attention: "failed"`.
- APP-DEV-010: the platform guard `localRequestRefusal` in `packages/app-client/src/local-guard.ts` refuses `Origin: null`. The example's own guard in `example-app/web/src/server/local.ts` checks only `Sec-Fetch-Site`. The test starts the real server in a child process with `STARKEEP_DIR` in a temporary folder.
- APP-DEV-128: `run` in `src/browser/main.ts` reports "done" because `api.refreshSession` returns a `Result` and never throws. The stub's 401 body `{"error":"Session expired"}` is the platform route's own answer (`packages/app-client/src/auth/routes.ts`).
- APP-DEV-129: `notesByDay` in `src/browser/api.ts` sends the current offset. The test drives the page's request into the server route.
- APP-DEV-110: the confirmation rests on the B2 note that the cloud names every file whose bytes S3 lacks in `awaitingUpload`. The test's 30-day-old records are the only signal today's cloud answer leaves, and Q6 recommends giving up after seven days.
- CLOUD-RUN-022 and CLOUD-RUN-027: the failures come from `listJobs` and from the row route's catch-all 400.
- B3: `apps/drive/__tests__/fake-lds.ts` answers as the real data server. The 500-record cap matches `MAX_LIMIT` in `packages/common-data-api/src/query/parse.ts`. The restore refusal matches `packages/common-data-api/src/stand-ins/delete.ts`. The file-url 502 text matches `apps/local-data-server/server.ts`. The publish refusal matches the cloud-data-server's `api-handler.ts`. Drive's own routes and client produce every page failure text.

### DRIVE-035 and DRIVE-044 against Q25 and Q28

Both tests assert the scenarios as written, by decision D1. The DRIVE-035 test asserts that the name is not a link, and that the cell, a title or a tooltip says that the file has not reached this computer. The DRIVE-044 test asserts that Drive says "notes.txt" could not be restored, and that a table stays on screen. Both rows stay defects under either answer. Today's plain-text name fails Q25's recommendation, which wants a link that opens the file from the cloud. Today's "Couldn't load records" with no table fails Q28's recommendation, which wants the Trash refreshed. Each scenario now carries a `# Note:` line that names its question and says that such an answer rewrites the scenario, the test and the `# Defect:` text in one commit. The B3 results note says the same.

### The jsdom dependency

`example-app/web/package.json` gained `jsdom` `^30.1.3` as a dev dependency. The diff of `example-app/pnpm-lock.yaml` replaces only the `vitest@5.1.0(...)` entries, which gain `(jsdom@30.1.3)`. It adds `jsdom@30.1.3` and 34 packages that jsdom pulls in, such as `parse5`, `tough-cookie`, `whatwg-url` and the `@csstools` parsers. No existing package changed version. `env -u NODE_OPTIONS pnpm --dir example-app install --frozen-lockfile` passed.

## 1. Are these the right problems, framed sensibly?

No concerns. Each test targets one claimed failure, and each `# Defect:` line states the observed text.

## 2. Are these functional changes the right solution?

No concerns. `git diff 6a684e0e~1 07ed042f --stat` and `git diff ea65654f~1 125617f1 --stat` list only tests, the test fake, scenario files, `example-app/web/package.json` and the example's lockfile. No production code changed.

## 3. Is the design sound?

- Finding 1 (defect, fixed in `3305258c`). `apps/drive/__tests__/setup.ts` used `process.env.STARKEEP_DIR ??= mkdtempSync(...)`, and its comment said that nothing reads the database. B3's `removeDriveRegistry` and `removeCloudConfig` in `fake-lds.ts` delete `data.db` and `config.json` in that folder. The app-client guard refuses only `~/.starkeep`, so a shell that points `STARKEEP_DIR` at another stack's state, such as an `e2e-aws/.run/<prefix>` folder, lost both files. The setup now always creates its own folder. A rerun of the Drive suite with `STARKEEP_DIR` set to a scratch folder printed "148 passed | 13 expected fail (161)" and left the folder's files in place.

## 4. Is the test coverage strong enough?

- Finding 2 (defect, fixed in `c6f29a82`). `connect-routes.test.ts` › "the connections list > shows a successful run's message beside the run (APP-DATA-157)" now reads the whole Last run cell and checks that the cell holds both "Succeeded on <time>" and "3 new workouts". The unmarked run fails with `expected 'Succeeded on Thu, 10 Dec 2026 06:00:0…' to contain '3 new workouts'`.
- Finding 3 (defect, fixed in `c9ddade1`). `page-session.test.ts` › "Refresh session in the cloud > reports a refused refresh in the status line, and shows the member signed out (APP-DEV-128)" now matches `/^Refresh session failed: \S/`. The unmarked run fails with `expected 'Refresh session: done.' to match /^Refresh session failed: \S/`.
- Finding 4 (defect, fixed in `6253dfec`). The APP-DEV-110 test now also asserts the `keyword` labels: "kettle" for R1 and none for R2, as the neighbouring test for an unsigned file does. The unmarked run still fails on "1 has no bytes to read".
- Declined: the DRIVE-017 and DRIVE-045 tests expect all 800 rows in one table. A fix that pages the list behind a "Load more" button would satisfy "can reach every one" and still fail. Any test of "reach" must name the control that reaches the rest, and no such control exists today. A test that guesses the control's name would be as brittle. The fix for STA-174 updates the test together with the control.

## 5. Is it as simple as it can be?

No concerns. `fake-lds.ts` is long, but nine page tests share it, and it keeps the failure texts coming from Drive's own code instead of from fixtures.

## 6. Do the scenarios hold up?

- Finding 5 (defect, fixed in `af7ecdb3`). DRIVE-044 now carries `# Coverage: partial. The test checks that Drive names "notes.txt" as not restored and keeps the Trash table, not that Drive says why.`
- Finding 6 (defect, fixed in `af7ecdb3`). DRIVE-035 and DRIVE-044 carry the `# Note:` lines described under "DRIVE-035 and DRIVE-044 against Q25 and Q28".
- Finding 7 (defect, fixed with this review). `prettier --write` formatted `pipeline/sta-359/results/B3.md`.
- `pnpm check:scenarios` and `pnpm check:scenarios:strict` printed "1974 scenarios in 16 files; 0 errors." after `af7ecdb3`. `npx tsc --noEmit` exited 0 in `example-app/web`, `apps/drive` and the cloud-data-server package. The marked runs of the touched files printed "13 passed | 1 expected fail (14)" for `connect-routes.test.ts` and "14 passed | 2 expected fail (16)" for `page-session.test.ts` and `jobs.test.ts` in `example-app/web`.
- Every new `# Test:` line carries `# Result: not run yet`, by criterion 8 as the coordinator changed it.
- The `# Fails with:` lines name the test file differently: B2 uses the base name, and B3 uses the repository path. The standard allows both.

## Fixed

- `3305258c`: the Drive test setup always makes its own state folder. The alternative was to refuse a preset `STARKEEP_DIR` outside the temporary folder. A fresh folder needs no rule about which presets are safe, and nothing in the Drive suite reads a preset value, so it won.
- `c6f29a82`: APP-DATA-157 checks the whole cell. The alternative was to keep the `<br>` layout and add a `# Note:`. The scenario names no layout, so a fix that writes the message on the same line deserves a pass.
- `c9ddade1`: APP-DEV-128 accepts any reason. The alternative was to keep "Session expired", which is the route's text today. The scenario leaves the reason open, and a fix may word it in its own terms.
- `6253dfec`: APP-DEV-110 asserts "no keywords". The alternative was a `# Coverage: partial.` line. The neighbouring test already shows the label shape, so the assertion costs six lines.
- `af7ecdb3`: the DRIVE-044 coverage line and the Q25 and Q28 notes. The alternative for DRIVE-044 was to match a reason such as "not deleted". Q28 may change what Drive says, so a guessed reason would be brittle.
- This review's commit: `results/B2.md` shows the review run's failure messages for APP-DATA-157 and APP-DEV-128, and `results/B3.md` is formatted and notes the review's changes.

## Declined

- DRIVE-017 and DRIVE-045 expect one table of 800 rows (section "4. Is the test coverage strong enough?").

## For the user

- Finding 8 needs no action: decision D12 has the shipper add an `example-app-unit` tier to `scripts/scenario-marks.mjs` before step 7.
- Decision D13 adopts B3's rule that assertions on unclear scenarios match the stable part of the wanted wording. This review keeps it, and fixes 2 and 3 apply the same rule to B2.
- Pattern for the remaining batches: run `prettier --check` on the results file before landing. `results/B7.md`, `B8.md`, `B9.md` and `B10.md` fail it now.

No owner question.

Reviewed head: 5ea09bf4e3a25a68cd1bfd3be4402dfe55e43676
