# STA-404 Test isolation fixes (fast track, with STA-405)

- ID: STA-404
- Short name: Test isolation fixes
- Operator: amkoller
- Ticket: STA-404, STA-405
- Size: tiny (fast track, two defects batched)
- Order: 2
- Step: 7 done (tiers in `tiers.md`, section "STA-404 step 7: test tiers on the final head"; PR opened, not draft)
- Next: 8 Ready to merge (merge gate); waits for #302, which shares `scenarios/run-log.md`, and rebases once after #302 merges
- Blocked by: #302 merges first, because both change `scenarios/run-log.md`; this branch then rebases once
- PR: #303
- IDs: 390…399, F150…159, A150…159, Q136…140
- Updated: 2026-12-19 13:55

## Request

Defect tickets filed by the coordinator during the STA-397 work on 2026-12-16, batched as one fast track by section "Keeping capacity busy" of the coordinator skill.

## Tickets

STA-404, "local-scenarios integration tests fail when the checkout's install record is stale" (verbatim): "15 tests in starkeep-core's `local-scenarios.test.ts` run the checkout's own `scripts/starkeep.mjs`. That script warns when `node_modules/.starkeep-install.json` names another commit than the checkout's, and the warning breaks the tests' expected output. A developer who pulls or switches commits without rerunning `pnpm install` gets 15 red integration tests that have nothing to do with the change. The STA-397 third reviewer hit this on 2026-12-16; a `pnpm install` cleared it. Done when those tests pass in a checkout whose install record names another commit, for example by giving the child processes their own install state or silencing the warning for them." No comments.

STA-405, "A core unit test reads another test's expected-failure flag, so a markers-off run can never pass" (verbatim): "In starkeep-core, `e2e-aws/src/failure-record.unit.test.ts` holds a test that reads the `fails` flag of a sibling test marked as an expected failure. STA-397's markers-off run switches that flag off, so the sibling check fails and core's unit markers-off run always exits 1, whatever the known failures do. Done when core's unit run with `--markers-off` can exit 0: the test no longer depends on another test's marker, or the markers-off mode leaves it a way to tell. Found by the STA-397 shipper on 2026-12-16." No comments.
