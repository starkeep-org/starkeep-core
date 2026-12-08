# STA-316: the cloud journey gates app-client features on the app's adoption

This fast-track document replaces steps 1 to 3 (requirements, scenarios, plan) for one tiny defect on `main` at `8e237295`.

## Problems

1. Core's cloud journey runs the step "a browser registers an offline-copy key for <app> and syncs both channels with it (STA-95)" for every app with a browser surface. The step needs the session action `POST /api/session/browser-key`, which only unreleased app-client code serves. No published `@starkeep/app-client` (latest 0.15.1) exports `registerBrowserKey`.
2. Photos pins the published app-client 0.12.0, so cloud Photos answers the action with 404 "Unknown session action". The journey bails at that step, so every Photos tier-3 run on core main stops before any Photos step, whatever the Photos change.

## Evidence

STA-316 records the failure on 2026-12-08 with core #272's head `2225c9dc` and starkeep-apps PR #78 at `f20893f`. `photos/package.json` in starkeep-apps pins `"@starkeep/app-client": "0.12.0"`. In core, `packages/app-client/src/auth/routes.ts` answers `browser-key` only since commit `78f3051b`, which postdates the 0.15.1 release commit `73c4b86d`.

## Requirements

- R1. The journey runs a step that needs an app-client feature only for an app whose app-client serves the feature.
- R2. The journey learns the app's adoption from the app-client the app's own directory resolves. Core keeps no list of apps and their adoption.
- R3. An app that has not adopted the feature skips the step with a visible reason that names the app-client version and the missing feature. The step never passes silently.
- R4. Probe, which resolves core's workspace app-client through `workspace:*`, always runs the step. A Probe that lacked the feature would fail the step, not skip it.
- R5. The step keeps its title, so `scenarios/test-states.json` and the scenario's `# Test:` line keep matching.

## Scenario change

ACCESS-241 ("An app developer registers a browser's key for the signed-in member, and the browser's copy syncs", `scenarios/users-and-access.md`) keeps its title, steps, intent, `# Test:` lines and result mark. The cited journey test keeps its assertions; the gate only decides whether the test runs for a given app. The `# Coverage:` line gains one sentence: the journey runs the step for Probe and for each app whose app-client serves browser keys, and skips it with a reason for any other app.

## Plan

### Chosen: gate on the app's resolved app-client

- A new module `e2e-aws/src/app-client-adoption.ts` holds a table of app-client features that the journey drives through an app's own server. Each feature names the app-client export that marks a version serving it. The table holds one feature, `browserKey`, marked by `registerBrowserKey`.
- `appClientServes(appDir, feature)` finds the `@starkeep/app-client` package that `appDir` resolves, by Node's `node_modules` lookup from `appDir` upward. The app's deployed bundle builds from the same directory, so the resolved package is the app-client the cloud app runs.
- A resolved package whose real path is core's own `packages/app-client` serves every feature (R4). The function does not load that package, because its `dist/` may not exist outside a build.
- For any other package, the function loads the package's CommonJS entry and checks for the marker export. A missing package, a failed load or a missing export returns `serves: false` with a reason (R3).
- The STA-95 step calls the gate first. On `serves: false`, the step prints the reason with `console.warn` and calls vitest's `ctx.skip(reason)`, which records the reason as the skip note (R3, R5).

### Alternatives

- Alternative B: release app-client with browser-key and bump Photos. Rejected for now, because a release is the owner's manual step, and the next unreleased app-client feature would break Photos' run again.
- Alternative C: link core's app-client into Photos, uncommitted, for one run. Rejected, because the link fixes one run and leaves every later run broken.
- Alternative D: an opt-in field on `JourneyApp`, such as `browser.offlineKeys: true`, as `job`, `vault` and `publicSite` work. Rejected, because the field duplicates what the app's dependency already states, and an app that bumps app-client would also have to remember the flag.
- Alternative E: probe the deployed session route and skip on 404 "Unknown session action". Rejected, because a Probe whose route lost the action would then skip instead of fail (R4).

### Decision

The coordinator decided on 2026-12-08 that the journey gates app-client features that apps adopt after release on the app's adoption, instead of releasing app-client now or linking it temporarily. `decisions.md` holds the entry.

### Other journey steps checked

Only two app-client commits postdate the 0.15.1 release: `78f3051b` (browser keys) and `41193edd` (`__Host-` session cookies for an app on its own address). The journey drives an app on its own address nowhere, so the browser-key step is the only step that needs an unreleased app-client feature from a non-Probe app. The features that app-client 0.13.0 to 0.15.1 added over Photos' 0.12.0 (jobs, the vault, consent-page URLs and the outside-client 401's resource metadata) run only under the opt-in fields `job`, `vault` and `outsideClient`, which Photos does not set. The gate's table takes any later feature with one entry, so no ticket is needed.

### Files

- `e2e-aws/src/app-client-adoption.ts`: the feature table and `appClientServes`.
- `e2e-aws/src/app-client-adoption.unit.test.ts`: the unit tests.
- `e2e-aws/src/journey.ts`: the gate in the STA-95 step.
- `e2e-aws/src/journey-app.ts`: one sentence on the gate in the browser surface's comment.
- `e2e-aws/package.json`: the new unit test in the `test` script.
- `scenarios/users-and-access.md`: ACCESS-241's `# Coverage:` line.

### Collisions with open PRs

- #272 (`fix/sta-297-sta-299-site-uninstall`, head `2225c9dc`) changes no file under `e2e-aws/` and leaves ACCESS-241 alone in `scenarios/users-and-access.md`. No collision.
- #274 (`fix/sta-312-artifacts-delete-retry`, stacked on #272) changes no file under `e2e-aws/` and does not touch `scenarios/users-and-access.md`. No collision.
- #271 (`feat/sta-148-cost-source`) adds hunks to `e2e-aws/src/journey.ts` at the imports (line 89, `costReportSteps`), after the bootstrap steps (line 929, `costReport.defineBaseline()`) and after the install (line 964, `costReport.defineAfterInstall()`). This branch changes the imports near line 89 and the STA-95 step near line 2003. The import hunks sit side by side and may need a trivial merge; the other hunks do not overlap. #271 also edits `scenarios/users-and-access.md` in other scenarios.
- #273 (`feat/sta-309-database-backups`) adds hunks to `e2e-aws/src/journey.ts` at the imports (line 88, `defineBackupSteps`) and before the route sweep (line 2674). The import hunks sit side by side and may need a trivial merge; the other hunk does not overlap.
- #254 (`feat/sta-95-browser-node`) changes no file under `e2e-aws/` and edits `scenarios/users-and-access.md` in other scenarios. No collision.

## Test plan

- Unit: an app whose resolved app-client exports `registerBrowserKey` serves the feature.
- Unit: an app whose resolved app-client lacks the export does not serve it, and the reason names the version and the export.
- Unit: an app that resolves no app-client does not serve it, and the reason says so.
- Unit: an app in a workspace resolves an app-client hoisted to a parent `node_modules`.
- Unit: Probe's directory resolves core's workspace app-client and serves the feature without loading it.
- Each unit test fails before the gate exists.
- Tiers: the e2e-aws unit suite, typecheck, lint and the scenario checker on this branch. Core tier 3 and a Photos tier-3 rerun come at step 7: the core run decides that Probe still runs the step, and the Photos run decides that Photos skips it with the reason and reaches its own steps.
