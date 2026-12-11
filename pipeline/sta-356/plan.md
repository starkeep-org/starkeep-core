# STA-356 Scenario standard version 3 in starkeep-core and starkeep-apps: requirements and plan

Fast track: this document holds steps 1 to 3 (requirements, scenarios, plan). The change is a format migration, so it adds no scenario and changes no scenario prose.

Sources read:

- Standard version 3: amkoller/skills branch `chore/evidence-tests-and-constraints` (PR #52, the combination branch that supersedes `chore/tests-and-scenarios`, PR #48) at commit `4f2f4bba8ad728a78bbe790c873a207162513d9e`. The files are `skills/write-scenarios/SKILL.md` (section "Migrate a scenario folder"), `templates/README.md`, `templates/defects.md` and `scripts/check-scenarios.mjs`.
- starkeep-core: this branch at `139716b8`, stacked on core #283.
- starkeep-apps: `origin/feat/sta-295-common-data-rename` (apps #90) at `63f10da`, read with `git show` and `git archive` into a scratch folder.
- The Linear text of every core defect ticket and of 19 apps defect tickets (section "Defect inventory").

## Problems

1. The skill's checker checks standard version 3, and both scenario READMEs declare version 1, so the checker reports a `readme-version` error on both folders.
2. Both checker copies come from skills `d8ddc67` and miss the version 2 and 3 checks.
3. Both READMEs carry the version 1 text of section "The standard".
4. 146 `# Defect:` lines (55 in core, 91 in apps) name defects that no test and no recorded run has shown, which version 3 forbids.
5. 11 core scenarios start from a fault in a `Given` step without a cause, which version 3 forbids.
6. 191 core `# Test:` lines in 105 scenarios cite names that the runner fills in from parameters, which version 2 forbids.
7. Both `skill-profiles/development-process.md` files name skills PR #29 as `<skills version>`.

## Done criteria

STA-356's criteria, widened from version 2 to version 3:

1. Each repository's `scenarios/README.md` declares `Standard version: 3`. Its section "The standard" matches the version 3 template, apart from Prettier's table padding in core. The project part is unchanged.
2. Each `scripts/check-scenarios.mjs` matches the skills file byte for byte, except for line 2, the "Copied from" line. Before merge, line 2 names the skills commit on amkoller/skills `main` that holds the file.
3. No area file holds a `# Defect:` line without an observed failure. Every converted line survives as a `# Review:` line with its ticket ID and its text.
4. Every scenario in section "Fault inventory" carries a `# Review:` line that asks for the fault's cause or for the scenario's removal.
5. Every scenario in subsection "Case tables" of section "Test-name inventory" carries a `# Review:` line for each test file to rewrite. Each shared suite of that section has one ticket, and its scenarios get no `# Review:` line (decision D7: STA-357 and STA-358).
6. `pnpm check:scenarios` and `pnpm check:scenarios:strict` report 0 errors in both repositories on the PR heads, and on `main` after merge.
7. Both `skill-profiles/development-process.md` files name `amkoller/skills PRs #52, #53 and #54` as `<skills version>`.
8. The ticket list of section "Defect inventory" serves as the upgrade report for the ticket tracker. Owner question F70 settles the tickets.

Out of scope: the private app's repository, which STA-356 also names, gets its own branch and plan. STA-333 asks for the version 2 upgrade of the same folders. STA-356 covers STA-333's core and apps part.

## Rules the migration follows

Section "Migrate a scenario folder" of the `write-scenarios` skill sets these rules:

- The upgrade makes one scripted commit per repository, followed by a checker run. The script changes metadata lines only. Titles, steps, `# Test:` lines and `# Result:` lines stay byte for byte.
- The commit keeps every ID and changes no mark. A metadata edit keeps `# Reviewed:` lines.
- Every judgment the script cannot make becomes a `# Review:` line.

Three more rules come from the checker and the decisions in `pipeline/sta-356/decisions.md`:

- `# Review:` is repeatable, one item per line, since skills `a6ca66d`. The lines sit after `Intent`, `Reviewed` and `Suboptimal` and before `Out of scope`, `Test`, `Result`, `Fails with`, `Defect`, `Coverage` and `Note`, in this order: the existing review lines, the suspected defects in their old order, the fault item, and the test-name items (decision D6, which replaces D2).
- A converted defect line reads `# Review: Suspected defect <ID>, not yet observed. <the old line's text>` (decision D1).
- The new `# Review:` lines go right after the old ones. Without an old one, the line goes right after the last `Intent`, `Reviewed` or `Suboptimal` line. The line keeps the indentation of the scenario's other metadata lines.

## Steps per repository

Each repository gets one upgrade commit, in this order of work. In core, the commit also updates `pipeline/sta-356/state.md`.

### starkeep-core (branch `chore/sta-356-scenario-standard-v3`)

1. In `scenarios/README.md`, replace everything from `## The standard` to the end with the same part of the version 3 template, and change line 3 to `Standard version: 3`. Keep the project part and its sections "Development rule" and "Links and notes". Run `pnpm prettier --write scenarios/README.md`, because CI runs `pnpm format:check` and core pads its tables.
2. Replace `scripts/check-scenarios.mjs` whole with the skills file. Insert line 2: `// Copied from amkoller/skills commit <short sha>, skills/write-scenarios/scripts/check-scenarios.mjs. Replace the copy whole; never edit it here.` `.prettierignore` already excludes the copy.
3. Version 1 to 2: run the checker with `--fixed-names`, add the `# Review:` lines of subsection "Case tables", and file one ticket per shared suite (decision D7).
4. Version 2 to 3, defects: convert every `# Defect:` line of the area files (section "Defect inventory": all 55 convert). Core uses the ticket tracker, so it has no `defects.md` and needs no `Observed:` lines.
5. Version 2 to 3, faults: add the `# Review:` lines of section "Fault inventory".
6. In `skill-profiles/development-process.md`, change `<skills version>` to `amkoller/skills PRs #52, #53 and #54.`
7. Run the checks of section "Test plan", then commit `STA-356: Upgrade the scenario folder to standard version 3` with `pipeline/sta-356/state.md`.

Steps 3 to 5 run as one throwaway script under the scratch folder, never committed. The script reads each area file, finds each scenario's metadata block (the comment lines between the `Scenario:` line and the first step), and applies the rules above.

### starkeep-apps (new branch `chore/sta-356-scenario-standard-v3` on `feat/sta-295-common-data-rename`, apps #90)

1. Make the README change of core step 1. The apps README pads no tables and apps has no format check, so the template's text goes in as it stands.
2. Make the checker copy change of core step 2.
3. Version 1 to 2: no item, because no apps scenario cites a test.
4. Version 2 to 3, defects: convert all 91 `# Defect:` lines (section "Defect inventory").
5. Version 2 to 3, faults: no clear case (section "Fault inventory").
6. Make the profile change of core step 6.
7. Run the checks of section "Test plan", then commit `STA-356: Upgrade the scenario folder to standard version 3`.

### Before either PR is marked ready

- Skills PR #52 merges first. When #52's template or checker changes after the copy, repeat steps 1 and 2 and every conversion the new checker needs.
- amkoller/skills merges by rebase, so the copied commit's SHA changes on `main`. After #52 merges, find the `main` commit with `git cherry` and change line 2 of both checker copies to it (decision D5).
- Core #283 and apps #90 merge first. Then the two branches retarget to `main`.

## Defect inventory

Evidence came from four sources:

- No area file in either repository holds a `fails as expected` mark or a `# Fails with:` line.
- Core's `scenarios/run-log.md` names no ticket of this list. Apps keeps no run log.
- Core commit `625a8dd6` and apps commits `e41f938` and `9417e0d` (STA-152, 2026-12-07) wrote the lines. They turned prose "Implementation gap" notes, written from code reading, into `# Defect:` lines. Core commit `3e5cfff8` added the STA-95 lines, which name a missing feature.
- The tickets STA-153 to STA-194 (core) and STA-195 to STA-284 (apps) were filed in one batch on 2026-12-07 from 18:08 to 18:21 UTC. None was edited afterwards, apart from links that later tickets added to STA-190 and STA-193. Every ticket read uses one template: the scenario, "Today: …", an optional cause from the code, and "Done when". None cites a failing test or a run.

Verdict: no defect line has an observed failure, so all 146 lines convert. 125 tickets carry these lines: 43 in core and 82 in apps. The tickets stay open until F70 is answered. Each ticket's "Done when" names the scenario IDs, and the `# Review:` lines keep the ticket IDs, so `git grep <ticket>` still finds every line.

### starkeep-core: 55 lines, 0 keep, 55 convert

| Scenario        | File                         | Defect  | Evidence of an observed failure                                                                                         | Verdict |
| --------------- | ---------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------- | ------- |
| APP-DATA-157    | `app-data.md`                | STA-153 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| APP-DEV-010     | `app-development.md`         | STA-154 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| APP-DEV-034     | `app-development.md`         | STA-155 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| APP-DEV-128     | `app-development.md`         | STA-156 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| APP-DEV-129     | `app-development.md`         | STA-157 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| APP-DEV-110     | `app-development.md`         | STA-158 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| APP-LIFE-015    | `app-lifecycle.md`           | STA-159 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| APP-LIFE-060    | `app-lifecycle.md`           | STA-160 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| APP-LIFE-063    | `app-lifecycle.md`           | STA-161 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| APP-LIFE-109    | `app-lifecycle.md`           | STA-162 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| APP-LIFE-114    | `app-lifecycle.md`           | STA-163 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| APP-LIFE-289    | `app-lifecycle.md`           | STA-95  | Cited tests pass and cover other rows. No test or run shows the gap. STA-95 is the feature ticket, and it cites no run. | convert |
| APP-LIFE-290    | `app-lifecycle.md`           | STA-95  | Cited tests pass and cover other rows. No test or run shows the gap. STA-95 is the feature ticket, and it cites no run. | convert |
| APP-LIFE-291    | `app-lifecycle.md`           | STA-95  | Cited tests pass and cover other rows. No test or run shows the gap. STA-95 is the feature ticket, and it cites no run. | convert |
| APP-LIFE-295    | `app-lifecycle.md`           | STA-95  | Cited tests pass and cover other rows. No test or run shows the gap. STA-95 is the feature ticket, and it cites no run. | convert |
| APP-LIFE-170    | `app-lifecycle.md`           | STA-164 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| CLOUD-RUN-022   | `cloud-runtime.md`           | STA-109 | No test line. The ticket comes from a code review of core #226 and cites no run.                                        | convert |
| CLOUD-RUN-027   | `cloud-runtime.md`           | STA-166 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| CLOUD-SETUP-140 | `cloud-setup.md`             | STA-167 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| CLOUD-SETUP-141 | `cloud-setup.md`             | STA-168 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| CLOUD-SETUP-050 | `cloud-setup.md`             | STA-169 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| CLOUD-SETUP-142 | `cloud-setup.md`             | STA-170 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| CLOUD-SETUP-055 | `cloud-setup.md`             | STA-171 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-004       | `drive.md`                   | STA-172 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-072       | `drive.md`                   | STA-172 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-011       | `drive.md`                   | STA-173 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-017       | `drive.md`                   | STA-174 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-020       | `drive.md`                   | STA-175 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-021       | `drive.md`                   | STA-176 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-029       | `drive.md`                   | STA-177 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-030       | `drive.md`                   | STA-178 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-031       | `drive.md`                   | STA-179 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-035       | `drive.md`                   | STA-180 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-036       | `drive.md`                   | STA-181 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-037       | `drive.md`                   | STA-182 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-044       | `drive.md`                   | STA-183 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-045       | `drive.md`                   | STA-174 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-075       | `drive.md`                   | STA-177 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-074       | `drive.md`                   | STA-184 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| DRIVE-070       | `drive.md`                   | STA-185 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| LDS-014         | `local-data-server.md`       | STA-172 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| LDS-015         | `local-data-server.md`       | STA-172 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| LDS-016         | `local-data-server.md`       | STA-172 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| LDS-017         | `local-data-server.md`       | STA-172 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| LDS-058         | `local-data-server.md`       | STA-186 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| LDS-074         | `local-data-server.md`       | STA-187 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| LDS-075         | `local-data-server.md`       | STA-187 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| LDS-096         | `local-data-server.md`       | STA-188 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| RESIDENCY-036   | `residency-and-stand-ins.md` | STA-189 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| BYTES-011       | `uploads-and-file-bytes.md`  | STA-190 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| BYTES-013       | `uploads-and-file-bytes.md`  | STA-191 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| BYTES-017       | `uploads-and-file-bytes.md`  | STA-192 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| BYTES-022       | `uploads-and-file-bytes.md`  | STA-189 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| BYTES-038       | `uploads-and-file-bytes.md`  | STA-193 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |
| BYTES-041       | `uploads-and-file-bytes.md`  | STA-194 | No test line. The ticket states the gap from code reading and cites no run.                                             | convert |

### starkeep-apps: 91 lines, 0 keep, 91 convert

Tickets read in full: STA-195 to STA-210, STA-232, STA-266 and STA-284. STA-284 also collects defects of the private app's repository, and that repository's migration handles them.

| Scenario           | File                              | Defect  | Evidence of an observed failure                                                                                                | Verdict |
| ------------------ | --------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ | ------- |
| PHOTOS-IMPORT-004  | `photos-import-and-processing.md` | STA-195 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-005  | `photos-import-and-processing.md` | STA-196 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-009  | `photos-import-and-processing.md` | STA-197 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-016  | `photos-import-and-processing.md` | STA-198 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-017  | `photos-import-and-processing.md` | STA-199 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-023  | `photos-import-and-processing.md` | STA-200 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-032  | `photos-import-and-processing.md` | STA-201 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-035  | `photos-import-and-processing.md` | STA-202 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-036  | `photos-import-and-processing.md` | STA-202 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-041  | `photos-import-and-processing.md` | STA-203 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-043  | `photos-import-and-processing.md` | STA-204 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-044  | `photos-import-and-processing.md` | STA-205 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-IMPORT-045  | `photos-import-and-processing.md` | STA-206 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-LIB-002     | `photos-library.md`               | STA-207 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-LIB-012     | `photos-library.md`               | STA-208 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-LIB-013     | `photos-library.md`               | STA-208 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-LIB-014     | `photos-library.md`               | STA-199 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-LIB-017     | `photos-library.md`               | STA-209 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-LIB-018     | `photos-library.md`               | STA-210 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-LIB-019     | `photos-library.md`               | STA-196 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-LIB-052     | `photos-library.md`               | STA-211 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-LIB-053     | `photos-library.md`               | STA-212 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-LIB-061     | `photos-library.md`               | STA-213 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-LIB-066     | `photos-library.md`               | STA-196 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-LIB-068     | `photos-library.md`               | STA-214 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-LIB-076     | `photos-library.md`               | STA-215 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOBSYNC-003 | `photos-mobile-sync.md`           | STA-216 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOBSYNC-004 | `photos-mobile-sync.md`           | STA-217 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOBSYNC-006 | `photos-mobile-sync.md`           | STA-218 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOBSYNC-009 | `photos-mobile-sync.md`           | STA-219 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOBSYNC-017 | `photos-mobile-sync.md`           | STA-220 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOBSYNC-020 | `photos-mobile-sync.md`           | STA-221 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOBSYNC-023 | `photos-mobile-sync.md`           | STA-222 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOBSYNC-027 | `photos-mobile-sync.md`           | STA-223 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOBSYNC-030 | `photos-mobile-sync.md`           | STA-224 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOBSYNC-033 | `photos-mobile-sync.md`           | STA-225 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-018     | `photos-mobile.md`                | STA-226 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-030     | `photos-mobile.md`                | STA-227 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-034     | `photos-mobile.md`                | STA-228 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-042     | `photos-mobile.md`                | STA-229 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-044     | `photos-mobile.md`                | STA-230 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-057     | `photos-mobile.md`                | STA-231 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-058     | `photos-mobile.md`                | STA-232 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-MOB-059     | `photos-mobile.md`                | STA-233 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-060     | `photos-mobile.md`                | STA-234 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-088     | `photos-mobile.md`                | STA-235 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-064     | `photos-mobile.md`                | STA-236 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-066     | `photos-mobile.md`                | STA-237 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-067     | `photos-mobile.md`                | STA-238 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-074     | `photos-mobile.md`                | STA-239 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-076     | `photos-mobile.md`                | STA-232 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-MOB-077     | `photos-mobile.md`                | STA-240 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-080     | `photos-mobile.md`                | STA-241 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-082     | `photos-mobile.md`                | STA-242 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-MOB-112     | `photos-mobile.md`                | STA-266 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-PEOPLE-002  | `photos-people.md`                | STA-243 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-010  | `photos-people.md`                | STA-244 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-017  | `photos-people.md`                | STA-245 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-020  | `photos-people.md`                | STA-246 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-023  | `photos-people.md`                | STA-247 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-024  | `photos-people.md`                | STA-248 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-027  | `photos-people.md`                | STA-249 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-029  | `photos-people.md`                | STA-250 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-034  | `photos-people.md`                | STA-251 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-040  | `photos-people.md`                | STA-252 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-046  | `photos-people.md`                | STA-253 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-049  | `photos-people.md`                | STA-254 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-052  | `photos-people.md`                | STA-255 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-054  | `photos-people.md`                | STA-256 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-061  | `photos-people.md`                | STA-257 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-063  | `photos-people.md`                | STA-258 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-064  | `photos-people.md`                | STA-259 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-PEOPLE-065  | `photos-people.md`                | STA-260 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-005   | `photos-sharing-and-cloud.md`     | STA-261 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-007   | `photos-sharing-and-cloud.md`     | STA-262 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-015   | `photos-sharing-and-cloud.md`     | STA-263 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-016   | `photos-sharing-and-cloud.md`     | STA-264 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-017   | `photos-sharing-and-cloud.md`     | STA-265 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-021   | `photos-sharing-and-cloud.md`     | STA-266 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-SHARE-025   | `photos-sharing-and-cloud.md`     | STA-267 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-026   | `photos-sharing-and-cloud.md`     | STA-268 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-041   | `photos-sharing-and-cloud.md`     | STA-269 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-043   | `photos-sharing-and-cloud.md`     | STA-270 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-044   | `photos-sharing-and-cloud.md`     | STA-271 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-045   | `photos-sharing-and-cloud.md`     | STA-272 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-046   | `photos-sharing-and-cloud.md`     | STA-273 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-051   | `photos-sharing-and-cloud.md`     | STA-274 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-052   | `photos-sharing-and-cloud.md`     | STA-275 | No test line. Ticket text not read; the ticket is unedited since its batch filing from code-reading notes, so no run is known. | convert |
| PHOTOS-SHARE-053   | `photos-sharing-and-cloud.md`     | STA-284 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-SHARE-059   | `photos-sharing-and-cloud.md`     | STA-284 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |
| PHOTOS-SHARE-061   | `photos-sharing-and-cloud.md`     | STA-284 | No test line. The ticket states the gap from code reading and cites no run.                                                    | convert |

## Fault inventory

A keyword sweep of every `Given` phase in both repositories found 27 candidate scenarios. A person then read each candidate. The 11 clear cases below are all in core. Each `# Review:` text follows the prefix `# Review: `.

| Scenario      | File, line                        | Step without a cause                                                                                                | Proposed `# Review:` text                                                                                                                                                                                    |
| ------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| LDS-078       | `local-data-server.md`, 1398      | And a file's bytes arrive from the cloud corrupted                                                                  | The step "a file's bytes arrive from the cloud corrupted" names no cause for the damage. Name the cause, or remove the scenario.                                                                             |
| LDS-104       | `local-data-server.md`, 1408      | And a file's bytes arrive from the cloud corrupted                                                                  | The step "a file's bytes arrive from the cloud corrupted" names no cause for the damage. Name the cause, or remove the scenario.                                                                             |
| RESIDENCY-028 | `residency-and-stand-ins.md`, 338 | And some of those stand-ins' bytes disappeared from the computer's data folder                                      | The step "some of those stand-ins' bytes disappeared" names no cause for the loss. Name the cause, such as a member who removed the files by hand (as APP-DEV-061 does), or remove the scenario.             |
| BYTES-010     | `uploads-and-file-bytes.md`, 117  | Given the bytes of a member's new document disappeared from the computer's data folder before the document uploaded | The step "the bytes … disappeared from the computer's data folder" names no cause for the loss. Name the cause, such as a member who removed the file by hand (as APP-DEV-061 does), or remove the scenario. |
| SYNC-046      | `sync.md`, 869                    | Given the cloud lost one of the 120 records that a local operator's computer had synced                             | The step "the cloud lost one of the 120 records" names no cause for the loss. Name the cause, such as the direct database edit by a cloud operator that the note names, or remove the scenario.              |
| SYNC-048      | `sync.md`, 890                    | Given a local operator's computer lost one of the 120 records it had received from the cloud                        | The step "a local operator's computer lost one of the 120 records" names no cause for the loss. Name the cause, or remove the scenario.                                                                      |
| SYNC-052      | `sync.md`, 943                    | Given the cloud lost 30 records that a local operator's computer had synced, all written on the same day            | The step "the cloud lost 30 records" names no cause for the loss. Name the cause, such as the direct database edit by a cloud operator that SYNC-046's note names, or remove the scenario.                   |
| SYNC-055      | `sync.md`, 975                    | And the cloud lost a record that the local operator's computer had synced                                           | The step "the cloud lost a record" names no cause for the loss. Name the cause, such as the direct database edit by a cloud operator that SYNC-046's note names, or remove the scenario.                     |
| BYTES-013     | `uploads-and-file-bytes.md`, 150  | And the cloud's storage later lost the original's bytes                                                             | The step "the cloud's storage later lost the original's bytes" names no cause for the loss. Name the cause, or remove the scenario.                                                                          |
| BYTES-044     | `uploads-and-file-bytes.md`, 490  | Given a member's computer holds a photo's original, and the cloud's storage lost the original's bytes               | The step "the cloud's storage lost the original's bytes" names no cause for the loss. Name the cause, or remove the scenario.                                                                                |
| ACCESS-118    | `users-and-access.md`, 2372       | Given the installed credential file of an app developer's app was damaged on a member's computer                    | The step "the installed credential file … was damaged" names no cause for the damage. Name the cause, or remove the scenario.                                                                                |

BYTES-013 also has a converted defect, so its single `# Review:` line holds both items (rule D2). Rule D2 joins items on 12 core scenarios in all: APP-LIFE-291, BYTES-013, CLOUD-SETUP-081, CLOUD-SETUP-105, CLOUD-SETUP-202, CLOUD-SETUP-204, SHARED-072, SHARED-079, SHARED-186, SITES-003, SITES-021 and SITES-022.

Candidates left out, with the reason (decision D4):

- APP-DEV-061, APP-DEV-110, APP-LIFE-060, APP-LIFE-107, LDS-011, LDS-015, LDS-040, MIGRATE-010, SYNC-074 and BYTES-009 name a cause, such as a power loss, a crash, a hand edit or a lost computer.
- APP-LIFE-109, LDS-012, LDS-056, LDS-138, SYNC-026 and SYNC-047 describe a state or an earlier report, not damaged data or a wrong change.
- In apps, PHOTOS-PEOPLE-026 names "a damaged file" as one example of a file that Photos cannot decode. PHOTOS-SHARE-058 names the cause, a copy that dropped characters. Neither is a clear case.

## Test-name inventory

Method: a scratch copy of the version 3 checker matched each part of every cited name twice. The first pass used the checker's rules. The second pass accepted only exact string literals and skipped the placeholder patterns (`${…}`, `%s`, `$name`, `$#`). A line that passed the first pass and failed the second cites a name that the runner fills in from parameters. Core has 191 such lines in 105 scenarios. Apps cites no test.

The unmodified version 3 checker reports no `test-name` error in either repository, because its placeholder rule matches these names.

### Shared suites: 77 lines

Two suites take a group title from a parameter. A suite cannot loop over its cases the way a table can, so each one gets its own `# Review:` text (decision D3):

- Journey. `e2e-aws/src/journey.test.ts` runs the harness in `e2e-aws/src/journey.ts`, whose group title is `` `tier-3 cloud journey: ${app.appId}, on a real AWS account` ``. Text: `The tier-3 journey in e2e-aws/src/journey.test.ts takes its group title "tier-3 cloud journey: probe, on a real AWS account" from the app's id; give the suite a fixed title, so the test lines cite fixed names.`
  - 64 scenarios, 67 lines: BACKUP-005, BACKUP-012, BACKUP-013, BACKUP-018, CLOUD-SETUP-023, CLOUD-SETUP-040, CLOUD-SETUP-048, CLOUD-SETUP-058, CLOUD-SETUP-063, CLOUD-SETUP-069, CLOUD-SETUP-081, CLOUD-SETUP-105, CLOUD-SETUP-200, CLOUD-SETUP-201, CLOUD-SETUP-202, CLOUD-SETUP-204, CLOUD-SETUP-206, CLOUD-SETUP-240, CLOUD-SETUP-253, SHARED-007, SHARED-032, SHARED-033, SHARED-038, SHARED-039, SHARED-040, SHARED-046, SHARED-050, SHARED-051, SHARED-058, SHARED-060, SHARED-067, SHARED-070, SHARED-071, SHARED-072, SHARED-079, SHARED-081, SHARED-088, SHARED-099, SHARED-100, SHARED-111, SHARED-112, SHARED-114, SHARED-148, SHARED-186, SHARED-188, SHARED-211, SITES-001, SITES-002, SITES-003, SITES-004, SITES-005, SITES-008, SITES-010, SITES-011, SITES-012, SITES-013, SITES-014, SITES-019, SITES-020, SITES-021, SITES-022, SITES-028, SITES-029, ACCESS-241.
- Label contract. `packages/storage-sqlite/__tests__/label-conformance.test.ts` runs `describe.each(backends)("label contract — $name", …)`. Text: `packages/storage-sqlite/__tests__/label-conformance.test.ts takes its group title "label contract — <adapter>" from the adapter's name; give each adapter's suite a fixed title, so the test lines cite fixed names.`
  - 9 scenarios, 10 lines: SHARED-061, SHARED-062, SHARED-072, SHARED-074, SHARED-076, SHARED-079, SHARED-082, SHARED-107, SHARED-186.

CLOUD-SETUP-081 and SITES-021 already hold a `# Review:` line from the first migration. The journey item joins that line after `Also:`.

### Case tables: 114 lines in 43 scenarios

Each row gets the `# Review:` text `<test file> › "<group>"[, "<group>"…] takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.` The last column lists the groups to name. A row without a group names the test itself. APP-LIFE-291's line joins its converted STA-95 defect (rule D2). A scenario that also cites a shared suite gets one line that holds both items.

| Scenario        | File               | Test file                                                                                                    | Lines | Groups or tests to name                                                                          |
| --------------- | ------------------ | ------------------------------------------------------------------------------------------------------------ | ----- | ------------------------------------------------------------------------------------------------ |
| APP-LIFE-297    | `app-lifecycle.md` | `apps/admin-web/__tests__/consent-cli-parity.test.tsx`                                                       | 2     | "the consent dialog and the terminal install say the same words"                                 |
| APP-LIFE-089    | `app-lifecycle.md` | `apps/admin-web/__tests__/cloud-apps-list.test.ts`                                                           | 2     | "whether a row is behind its app's folder"                                                       |
| APP-LIFE-311    | `app-lifecycle.md` | `apps/admin-web/__tests__/cloud-apps-section.test.tsx`                                                       | 3     | "a locally approved app that asks for a cloud-only permission"                                   |
| APP-LIFE-112    | `app-lifecycle.md` | `packages/cli/__tests__/integration/cloud-commands.test.ts`                                                  | 3     | "install with a cloud target"                                                                    |
| APP-LIFE-291    | `app-lifecycle.md` | `packages/cli/__tests__/integration/cloud-commands.test.ts`                                                  | 2     | "a cloud app's address (APP-LIFE-291, APP-LIFE-292)"                                             |
| APP-LIFE-312    | `app-lifecycle.md` | `apps/admin-web/__tests__/cloud-apps-section.test.tsx`                                                       | 2     | "an app's own address (STA-95)"                                                                  |
| APP-LIFE-299    | `app-lifecycle.md` | `packages/admin-manifest/__tests__/validate.test.ts`                                                         | 14    | "the app id, which becomes the first label of the app's own address"                             |
| CLOUD-RUN-006   | `cloud-runtime.md` | `packages/operator/__tests__/costs.test.ts`                                                                  | 2     | "the cost report's rows"                                                                         |
| CLOUD-RUN-092   | `cloud-runtime.md` | `apps/admin-web/__tests__/costs-section.test.tsx`                                                            | 2     | "with the cost report off"                                                                       |
| CLOUD-RUN-092   | `cloud-runtime.md` | `apps/admin-web/__tests__/costs.test.ts`                                                                     | 2     | "a stack whose cost report is off"                                                               |
| CLOUD-RUN-095   | `cloud-runtime.md` | `packages/operator/__tests__/cost-explorer.test.ts`                                                          | 1     | "fetchCostExplorerCosts"                                                                         |
| CLOUD-RUN-096   | `cloud-runtime.md` | `packages/cli/__tests__/cost-and-doctor.test.ts`                                                             | 2     | "cloud cost from Cost Explorer"                                                                  |
| CLOUD-SETUP-153 | `cloud-setup.md`   | `packages/cli/__tests__/setup-cloud.test.ts`                                                                 | 4     | "setup --cloud"                                                                                  |
| CLOUD-SETUP-202 | `cloud-setup.md`   | `apps/admin-web/__tests__/install-stream.test.ts`                                                            | 1     | "the cloud-data-server pass"                                                                     |
| CLOUD-SETUP-204 | `cloud-setup.md`   | `apps/admin-web/__tests__/install-stream.test.ts`                                                            | 1     | "the cloud-data-server pass"                                                                     |
| CLOUD-SETUP-208 | `cloud-setup.md`   | `packages/cli/__tests__/cost-report.test.ts`                                                                 | 2     | "starkeep cloud cost report"                                                                     |
| CLOUD-SETUP-209 | `cloud-setup.md`   | `packages/cli/__tests__/cost-report.test.ts`                                                                 | 2     | "starkeep cloud cost report"                                                                     |
| CLOUD-SETUP-209 | `cloud-setup.md`   | `apps/admin-web/__tests__/install-stream.test.ts`                                                            | 2     | "the cloud-data-server pass"                                                                     |
| CLOUD-SETUP-082 | `cloud-setup.md`   | `packages/iam-permission-tests/test/custom-domain-records.test.ts`                                           | 4     | "install-cloud-data-server-custom-domain"                                                        |
| CLOUD-SETUP-084 | `cloud-setup.md`   | `packages/iam-permission-tests/test/admin-app-certificates.test.ts`                                          | 4     | "admin-app: ACM reads"                                                                           |
| CLOUD-SETUP-087 | `cloud-setup.md`   | `packages/admin-installer/__tests__/custom-domain.test.ts`                                                   | 5     | "validateCustomDomain"                                                                           |
| CLOUD-SETUP-096 | `cloud-setup.md`   | `packages/admin-installer/__tests__/custom-domain.test.ts`                                                   | 4     | "assertNoForeignRecords"                                                                         |
| CLOUD-SETUP-099 | `cloud-setup.md`   | `apps/admin-web/__tests__/custom-domain-section.test.tsx`                                                    | 3     | "external mode, certificate pending"                                                             |
| CLOUD-SETUP-104 | `cloud-setup.md`   | `e2e-aws-custom-domain/src/custom-domain.test.ts`                                                            | 2     | "custom domains on a dedicated, delegated test zone > sessions on both hosts, in a real browser" |
| CLOUD-SETUP-105 | `cloud-setup.md`   | `e2e-aws-custom-domain/src/custom-domain.test.ts`                                                            | 1     | "custom domains on a dedicated, delegated test zone"                                             |
| CLOUD-SETUP-107 | `cloud-setup.md`   | `e2e-aws-custom-domain/src/custom-domain.test.ts`                                                            | 1     | "custom domains on a dedicated, delegated test zone > sessions on both hosts, in a real browser" |
| CLOUD-SETUP-114 | `cloud-setup.md`   | `apps/admin-web/__tests__/custom-domain-section.test.tsx`                                                    | 3     | "a cleared domain whose removal has not run yet"                                                 |
| CLOUD-SETUP-138 | `cloud-setup.md`   | `e2e-aws-custom-domain/src/zone.unit.test.ts`                                                                | 5     | "TestZoneWriter"                                                                                 |
| SHARED-213      | `common-data.md`   | `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/public-shares-routes.test.ts` | 2     | "a visitor of a share holding a video with no playable stand-in"                                 |
| SHARED-167      | `common-data.md`   | `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/public-share-signing.test.ts`             | 5     | "publicFileResponse"                                                                             |
| SHARED-168      | `common-data.md`   | `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/public-shares-routes.test.ts` | 2     | "a record share"                                                                                 |
| SHARED-168      | `common-data.md`   | `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/public-share-signing.test.ts`             | 2     | "publicFileResponse"                                                                             |
| SHARED-173      | `common-data.md`   | `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/public-shares-routes.test.ts` | 2     | "a record share"                                                                                 |
| SITES-003       | `public-sites.md`  | `e2e/tests/public-sites.spec.ts`                                                                             | 1     | "a visitor who types /sites/blog lands on /sites/blog/"                                          |
| SITES-006       | `public-sites.md`  | `packages/admin-installer/__tests__/cloudfront-distribution.test.ts`                                         | 2     | "/sites/\* — public sites"                                                                       |
| SITES-022       | `public-sites.md`  | `packages/admin-installer/__tests__/cloudfront-distribution.test.ts`                                         | 2     | "/sites/\* — public sites"                                                                       |
| SITES-007       | `public-sites.md`  | `apps/admin-web/__tests__/consent-cli-parity.test.tsx`                                                       | 1     | "the consent dialog and the terminal install say the same words"                                 |
| SITES-030       | `public-sites.md`  | `apps/admin-web/__tests__/consent-cli-parity.test.tsx`                                                       | 1     | "the consent dialog and the terminal install say the same words"                                 |
| SITES-036       | `public-sites.md`  | `packages/admin-installer/__tests__/static-assets.test.ts`                                                   | 2     | "uploadStaticAssets"                                                                             |
| SITES-032       | `public-sites.md`  | `packages/admin-installer/__tests__/orchestrator.test.ts`                                                    | 2     | "install"                                                                                        |
| SITES-038       | `public-sites.md`  | `packages/admin-installer/__tests__/orchestrator.test.ts`                                                    | 4     | "install"                                                                                        |
| SITES-035       | `public-sites.md`  | `packages/admin-manifest/__tests__/validate.test.ts`                                                         | 3     | "public site"                                                                                    |
| SYNC-082        | `sync.md`          | `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-platform-state.test.ts`           | 2     | "the sync version gate"                                                                          |

Counts after the conversion, for the checks below:

| Repository    | Scenarios with a new `# Review:` line | Scenarios with an extended `# Review:` line | `# Defect:` lines left in area files |
| ------------- | ------------------------------------- | ------------------------------------------- | ------------------------------------ |
| starkeep-core | 167                                   | 2 (CLOUD-SETUP-081, SITES-021)              | 0                                    |
| starkeep-apps | 91                                    | 0                                           | 0                                    |

## Owner questions

`pipeline/sta-356/owner-questions.md` holds F70, under "Proceeding on a recommendation":

- F70. What happens to the 125 defect tickets that no run has confirmed? The recommendation is to cancel them with a comment, apart from STA-95, STA-109 and STA-284. The scope is Merge-safe, because the migration does not depend on the answer.

## Decisions

`pipeline/sta-356/decisions.md` holds D1 to D5:

- D1 sets the wording of a converted defect line.
- D2 puts one `# Review:` line on each scenario.
- D3 covers shared-suite titles.
- D4 limits the fault inventory to clear cases.
- D5 updates the "Copied from" commit after skills #52 merges.

## Test plan

Each check runs in each repository on the upgrade commit. The core commands run from the core worktree. The apps commands run from the apps branch's worktree.

1. Run `pnpm check:scenarios` and `pnpm check:scenarios:strict`. Each prints `0 errors`. Neither repository keeps `defects.md`, so neither run takes `--defects`.
2. Compare the checker copy with its source: `diff <(sed 2d scripts/check-scenarios.mjs) <(git -C ~/projects/skills show <sha>:skills/write-scenarios/scripts/check-scenarios.mjs)` prints nothing.
3. Compare the standard section with the template. In apps, `diff <(sed -n '/^## The standard/,$p' scenarios/README.md) <(git -C ~/projects/skills show <sha>:skills/write-scenarios/templates/README.md | sed -n '/^## The standard/,$p')` prints nothing. In core, the diff runs on a scratch copy of the template section after `prettier --write`, and prints nothing.
4. `git diff -- scenarios/README.md` changes no line above `## The standard` other than the version line.
5. `git diff -U0 -- scenarios | grep -E '^[-+] *(Scenario|Given|When|Then|And|But|# (Test|Result|Intent|Reviewed)):'` prints nothing. The conversion touches only `Defect` and `Review` lines.
6. `git grep -c '# Defect:' -- scenarios ':!scenarios/README.md'` prints nothing. `git grep -c '# Review: Suspected defect'` gives 55 in core and 91 in apps.
7. The counts of new and extended `# Review:` lines match the table above.
8. Core runs `pnpm format:check`.
9. The PR's CI passes. Core's Tier 1 job runs `pnpm format:check`, `pnpm check:scenarios` and, on main, `pnpm check:scenarios:strict`. Apps' CI runs both checker scripts.

No test tier runs. The change touches no code and no test, so no mark changes. The marks tool (`scripts/scenario-marks.mjs`) reads neither the version line nor `# Review:` lines. Neither repository keeps tests for its checker copy. The checker's own tests live in amkoller/skills (`node --test tests/*.test.mjs`), and skills PR #52 runs them.
