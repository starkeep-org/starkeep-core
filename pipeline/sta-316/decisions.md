# STA-316: decisions

### STA-316 · step 1 · 2026-12-08

- Question: How does Photos' tier-3 run get past the STA-95 browser-key step while Photos pins a published app-client without browser keys?
- Alternatives: (a) the journey gates app-client features that apps adopt after release on the app's adoption; (b) release app-client with browser keys and bump Photos, a manual release and the owner's step; (c) link core's app-client into Photos, uncommitted, for one run.
- Choice: (a). Probe tests unreleased app-client through `workspace:*` and covers every platform feature, so the step keeps running for Probe in core's own tier 3. An app that has not adopted the feature skips the step with a visible skip reason, never a silent pass. The coordinator decided.
- Cost to reverse: low, remove the gate from the STA-95 step in `e2e-aws/src/journey.ts`.
- Tags: e2e, app-client, scope

### STA-316 · step 3 · 2026-12-08

- Question: Which signal tells the journey that an app has adopted an app-client feature?
- Alternatives: the app-client that the app's directory resolves, checked for the feature's marker export; an opt-in field on `JourneyApp`; a probe of the deployed session route.
- Choice: the resolved app-client, because the app's dependency already states the adoption, core keeps no per-app list, and a bump of the dependency turns the step on with no other edit. The workspace app-client always counts as serving every feature, so Probe fails rather than skips when the feature breaks. A route probe would let a broken Probe skip.
- Cost to reverse: low, one function in `e2e-aws/src/app-client-adoption.ts`.
- Tags: e2e, app-client

### STA-316 · step 5 · 2026-12-08

- Question: Does ACCESS-241's `# Coverage:` line state that the journey skips the step for an app whose app-client lacks browser keys, as section "Scenario change" of `fast-track.md` planned?
- Alternatives: keep the added sentence; reword the sentence as a gap; leave the line as `main` has it.
- Choice: leave the line as `main` has it, because the `write-scenarios` skill reserves `# Coverage: partial.` for what no test asserts, and the gate changes no assertion. The cited journey test is Probe's, and Probe always runs the step, so the scenario's coverage is unchanged. Reviewer A decided.
- Cost to reverse: low, one sentence on one metadata line.
- Tags: scenarios, e2e

### STA-316 · step 6 · 2026-12-08

- Question: Does #275 need a second review, and on which code does tier 3 run?
- Alternatives: Reviewer B; tier 3 on #275 alone, which fails on #272's defects at SITES-012 and cli-delete-app-data.
- Choice: No second review: review 1's commits f5ba1264..f3b175ed add tests, a rename and a scenario-metadata revert, with no logic change. Tier 3 runs on a local combination of #272 and #275, because #272 merges first and the rebased #275 then equals that combination. The coordinator decided.
- Cost to reverse: one review; one run after #272 merges.
- Tags: review, e2e

### STA-316 · step 8 · 2026-12-08 — no tier-3 rerun after the rebase onto #274

Decided by the coordinator. The core tier-3 run on the local combination 4bdd4aa4 (103/0/0) covers head bcd5073e without a rerun. bcd5073e differs from 4bdd4aa4 only by #274's own changes (admin-installer bundle and served-file deletion retries, its docs and scenario lines), byte for byte as #274 merged them. #274 passed a cold extended tier 3 (97/0/0 with teardown) with main's journey, and this branch changes only the e2e harness, whose gate returns "serves" for Probe's workspace app-client, so core's own journey runs exactly as on main. The two changes share no file.

- Alternatives: core tier 3 standard on `sktest95` at bcd5073e (about 40 minutes of the stack, which #254's step 7 holds now).
- Cost to reverse: one standard run on `sktest95`.
