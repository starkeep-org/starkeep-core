# STA-359 review of batches B5 and B6

Fresh reviewer `rev-359-b5b6`, 2026-12-11. Scope: starkeep-core commits `02d2a9ed`..`2a0e73e7` (B5) and `dff07343`..`aafb9c7d` (B6) on `chore/sta-359-confirm-suspected-defects`, read at `aafb9c7d`, with the results files `pipeline/sta-359/results/B5.md` and `pipeline/sta-359/results/B6.md`. The review ran in autonomous mode of the `write-self-code-review` skill.

## Problems found

1. The DRIVE-031 test disconfirmed the claim without reading the cloud listing that Drive's "Synced" status comes from. The test showed the file and its bytes on the second computer, but not the half of the scenario's first `Then` that Drive's records route decides. Fixed: the test now reads that listing through the second computer's cloud proxy, and still passes.
2. The APP-LIFE-295 rewrite dropped a correct assertion of the old test: the sync records nothing for "chess", which chose the shared address. Fixed.
3. The RESIDENCY-036 test asserted more than the scenario's `Then` stated. Today's report, "Kept 1 that the cloud could not yet be shown to hold.", already counts the original among the files kept. The scenario's title and its `Given` (the cloud holds a verified copy) make the false reason the defect. Fixed: the `Then` now says the report gives no such reason.
4. APP-LIFE-114 and APP-LIFE-289 lacked `# Coverage: partial.` lines, although their tests leave part of a `Then` clause unasserted. Fixed.

No verdict changed. Every confirmed row's test failed unmarked with the claimed or the recorded observed behaviour, and DRIVE-031 passes on the claimed path.

## Verdicts

Each confirmed test ran once without its `it.fails` marker on `aafb9c7d` (markers removed in the working tree only), with a throwaway Vitest config that sets `chaiConfig.truncateThreshold` to 0. Every failure matched the scenario's `# Fails with:` line:

- B5: APP-LIFE-114 (both references, below), APP-LIFE-289, APP-LIFE-290 (both tests), APP-LIFE-291, APP-LIFE-295, CLOUD-SETUP-050, CLOUD-SETUP-055, CLOUD-SETUP-140, CLOUD-SETUP-141 and CLOUD-SETUP-142. The CLOUD-SETUP-142 page showed "Error: The cloud data server runs 1 commit(s) that this checkout lacks: … deploy anyway with `starkeep update --platform --force`." with "Retry install", as the `# Defect:` line says.
- B6: BYTES-011, BYTES-013, BYTES-017, BYTES-022, BYTES-041, LDS-058, LDS-074, LDS-075, LDS-096 and RESIDENCY-036.
- APP-LIFE-170 stays not exercisable. `scripts/teardown-cloud-apps.sh` makes only Lambda, IAM, log and STS calls, and nothing in it reaches the cloud registry, so the unit tier's fake `aws` CLI cannot show the claim.

Marked runs of every touched file, each with `--reporter=json`, all exit 0: admin-web (3 files), admin-installer (3 files), the CLI's integration `cloud-commands.test.ts`, sync-engine's `stand-in-residency.test.ts`, and the five data-server integration files. `readReports` from `scripts/scenario-marks.mjs` found every `# Test:` line of the 21 rows in those reports, except the two `e2e-aws-custom-domain` lines of APP-LIFE-295, which the aws tier runs. Each confirmed row's new test reads as an expected failure, and the DRIVE-031 test reads as a pass.

### Extra check 1: DRIVE-031 reaches the claimed path

The test runs two real data servers against one fake cloud over HTTP. The first server's watcher ingests `notes.xyz` from a temporary folder, the record and its bytes go up through the Drive channel, and the second server pulls them down. The test then reads the record's type (`other/other`) and its bytes from the second server. No shortcut writes into the second server or the cloud.

Drive's row reads "Synced" when the cloud's listing holds the local record at the same version or later (`apps/drive/src/routes/records.ts`). The test did not read that listing, so the review added the read through the second computer's `/cloud/data/records` proxy, as Drive does. The record is there as `other/other`, and the test still passes. The `# Coverage: partial.` line now names what stays open: Drive's rendered row, the download's name, and a real cloud.

The fake cloud models no IAM. The project memory says that Drive's role could not write `shared/unknown/*`. Current code gives Drive the `shared/*` ceiling (`packages/admin-installer/src/iam.ts`, `temp-policies.ts`), and `packages/admin-installer/src/dsql-ddl.ts` says Drive's read and write authority comes by app id. Code reading therefore finds no cloud gate either, but no tier-1 test can show the policy. The memory note `project_drive_unknown_type_deferred.md` predates the move from `unknown` to `other/other` and describes a mechanism the code no longer has.

### Extra check 2: LDS-096 cannot reach a real data folder

- The server comes from `startLocalDataServer()` with no folder, so the harness creates a fresh `mkdtemp` folder (`packages/testkit/src/local-data-server.ts`), and the test asserts that the folder sits under `tmpdir()`.
- The script runs with an environment built from nothing but `PATH`, an exported `STARKEEP_DIR` (that folder), a temporary `HOME`, a temporary `STARKEEP_ENV_DIR` and `STARKEEP_PORT`. No shell variable, including the shell's `STARKEEP_DIR` or `HOME`, reaches the script.
- The script's own guards: `scripts/load-env.sh` reads `.env.local` and `.env` from `STARKEEP_ENV_DIR` when it is set, so the checkout's dotfiles are never read, and it sets only keys that are unset, so the exported `STARKEEP_DIR` wins. The script falls back to `$HOME/.starkeep` only when `STARKEEP_DIR` is empty, and `HOME` is a temporary folder too. The script itself checks nothing else: it prints its plan, asks unless given `--yes`, then deletes.
- Before the deleting run, a run answered "n" with decoy dotfiles that name another folder proves that the plan never names the decoy.
- The unmarked run printed paths under `/var/folders/…/T/starkeep-lds-…`, the harness's folder.

### Extra check 3: BYTES-017's lines say what was observed

The unmarked run failed with "the video's record on the other computer, through the cloud: expected [ 'notes.xyz' ] to include 'holiday.mp4'". A throwaway run wrote the first server's log line to a scratch file: "Skipping large file (6144MB): …/holiday.mp4". The `# Fails with:` and `# Defect:` lines match both. The `# Review:` line keeps the upload suspicion as code reading, and the code agrees: `apps/local-data-server/sync-supervisor.ts` builds its `HttpObjectStorageAdapter` without `hashFileParts` and `uploadFileRange`, and without both the adapter keeps the single PUT for every file. The multipart threshold is 64 MiB (`MULTIPART_THRESHOLD_BYTES`). The line names no observation it lacks.

### Extra check 4: B5's scenario lines survived the rebase

Every line that `bfea8db5` and `2a0e73e7` added to `scenarios/app-lifecycle.md` and `scenarios/cloud-setup.md` is present at `aafb9c7d`. The only two missing lines are the two `# Fails with:` lines that `2a0e73e7` replaced. No removed `# Review:` or `# Test:` line came back.

### Extra check 5: APP-LIFE-114's defect line

Two unmarked runs, one in the committed order and one with the folder's path first, showed both observations that the `# Defect:` line states. By id, the command said only "No app "broken" in the discovery folders. Add its folder with `starkeep source add <dir>`, or install it by path.", because discovery leaves out a folder whose manifest is invalid. By path, it said "The manifest in <folder> failed validation: fileAccess: type "other/other" is in the Drive-only "other" category …", the first error alone, without the other errors or the warning. The line uses the scenario's app id "dice" where the test's stand-in is "broken"; the words are otherwise the observed ones.

## 1. Are these the right problems, framed sensibly?

No concerns. Each row tests the claim on its scenario, and both batches record observed text where it differs from the claim (APP-LIFE-114, BYTES-017, CLOUD-SETUP-142, LDS-074).

## 2. Are these functional changes the right solution?

No production code changed. RESIDENCY-036's test asserted an outcome the `Then` did not state (problem 3). Fixed in the scenario rather than the test, because the title and the `Given` already carry the intent.

## 3. Is the design sound?

- CLOUD-SETUP-050's stand-in deploy sits at `installCloudDataServer`, so the test fails on the name that `installCloudDataServerOp` passes down. Code reading confirms that the real deploy writes that name to the sign-in page through `configureAppSignInClients` and `ensureBranding`. The results file already warns that a fix below the stand-in needs the stand-in moved. Declined as a finding.
- BYTES-017's test cannot pass once the watcher limit goes: the fake cloud buffers each upload, and a 6 GB sparse file would take far longer than the 60-second timeout. The results file's notes say so; the fixer of STA-192 rewrites the fake. Declined as a finding, because no tier-1 fake can hold the real bytes today.

## 4. Is the test coverage strong enough?

- The DRIVE-031 test lacked the cloud listing behind "Synced" (problem 1). Fixed.
- The APP-LIFE-295 rewrite lost the "chess" assertion (problem 2). Fixed, and the test still fails unmarked with "expected 'shared' not to be 'shared'".
- The BYTES-022 test asserts only that the damaged copy's refusal differs from an unfinished upload's, and its `# Coverage: partial.` line says that no test renders the page's words. Declined as a finding: until the data server tells the two apart, no page test can assert the words.
- BYTES-041's `# Defect:` line says the computer keeps the mismatched bytes. The test observes only the 204; the existing test "per-app file namespace" in `app-data.test.ts` states that bytes are present after a 204. Declined.

## 5. Is it as simple as it can be?

No concerns.

## 6. Do the scenarios hold up?

`pnpm check:scenarios` and `pnpm check:scenarios:strict` printed "1974 scenarios in 16 files; 0 errors." after the review's last scenario commit. Problems 3 and 4 were the scenario findings. The `# Fails with:` lines name the file by its base name in B5 and by its path in B6; both match the pattern.

## Fixed

- `2c0f9f21`: the APP-LIFE-295 test asserts again that the sync records nothing for "chess". Alternative: leave the dropped half to the fixer. Chosen because the old test asserted it correctly, and a rewrite keeps every correct assertion.
- `42e9fdb3`: the DRIVE-031 test reads the cloud listing through the second computer's proxy; the scenario's `# Coverage: partial.` line names what stays open. Alternative: keep the verdict on bytes alone. Chosen because "Synced" is half of the scenario's first `Then`, and a tier-1 test reaches it.
- `10985864`: `# Coverage: partial.` lines for APP-LIFE-114 (the words that say the manifest is not valid) and APP-LIFE-289 (the dialog test matches only the first sentence of the setting's line).
- `39da9533`: RESIDENCY-036's `Then` now reads "And the report counts it among the files kept, without saying that the cloud could not be shown to hold it". Alternatives: flip the verdict to disconfirmed, or raise an owner question. Chosen because the scenario's own `Given` states that the cloud holds a verified copy, so a report that says the opposite cannot be the intended behaviour, and the suspected-defect line came from the scenario's author.

## Declined

- CLOUD-SETUP-050's stand-in level, BYTES-017's future fake and BYTES-022's partial page check, each argued in sections 3 and 4.
- The stale `# Note: Coverage before the migration` line on APP-LIFE-114 stays: it records the coverage before the migration, which stays true as history.

## For the user

None.

## Patterns for the remaining batch implementers

- A disconfirming test reads the state that the scenario's screen reads, such as the cloud listing behind Drive's "Synced", not only the bytes.
- A rewrite under `it.fails` keeps every correct assertion of the old test, including what must not happen to a bystander, such as "chess" in APP-LIFE-295.
- When a test asserts more than the `Then` states, change the scenario when its `Given` and title already make the intent plain, or raise the question; never leave a confirmed verdict on an outcome the scenario does not state.
- A `# Defect:` line that states two observations needs a run that reaches both; a loop that fails on its first case never reaches the second.

Reviewed head: aafb9c7d52882482a13656ba826d3bdae3449ffa
