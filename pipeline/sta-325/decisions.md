# STA-325: decisions

### STA-325 · step 1 · 2026-12-08

- Question: What does the dry run's closing line cover, and how does the line read?
- Alternatives: (a) "Nothing to delete." for the whole chain, after presence checks in all three teardown scripts; (b) "Nothing to delete." printed when the bootstrap layer alone is absent; (c) "Nothing to delete in the bootstrap layer." printed when every bootstrap-layer resource is absent.
- Choice: (c). The ticket asks for "Nothing to delete." when all listed resources are absent, and only the bootstrap layer's resources get marks in this change. The cloud-data-server dry run lists fixed-name resources, CloudFront parts and Route53 records that its real run finds by name, so (b) would tell an operator that nothing is left while a files bucket or a key group still exists, the very case the line exists for. Option (a) needs presence checks in `teardown-cloud-data-server.sh` and `teardown-cloud-apps.sh`, which open PR #273 also changes; STA-328 carries it. The fast-track agent decided.
- Cost to reverse: low, one line in `scripts/teardown-bootstrap.sh`, two tests and CLOUD-SETUP-190.
- Tags: scripts, teardown, scope

### STA-325 · step 1 · 2026-12-08

- Question: How does a test describe a state change in the fake AWS account?
- Alternatives: (a) a function of the account, sent to the fake CLI as source text; (b) data-only `add` and `remove` lists per top-level field; (c) one special-purpose field per race, as #273's `arrivals`.
- Choice: (a), because only a function reaches nested state, such as a recovery point inside a vault, without replacing the whole entry and losing the run's own deletions. The function cannot use the test's variables, since it runs inside the fake CLI; the doc comment says so, and a failing function fails the call with `FakeStateChange` instead of passing silently. The fast-track agent decided.
- Cost to reverse: low, one field and one block in `packages/admin-installer/__tests__/helpers/fake-aws.ts`, and the one test that uses it.
- Tags: tests, fake-aws

### STA-325 · step 1 · 2026-12-08

- Question: When does a change with `after: n` take effect?
- Alternatives: (a) after the n-th matching call has finished, so the n-th call sees the old account; (b) before the n-th matching call, so the n-th call sees the new account.
- Choice: (a), because the friction entry states the need as "after the 2nd list-recovery-points-by-backup-vault, add this point", and a change that lands after the last call still shows in the account that `run()` returns. The fast-track agent decided.
- Cost to reverse: low, one comparison in the fake CLI.
- Tags: tests, fake-aws

### STA-325 · step 5 · 2026-12-08

- Question: What does a dry run print for a kind of resource whose lookup failed and found nothing?
- Alternatives: (a) `unknown`, from a failure count taken before each lookup; (b) `unknown` for every empty kind once any failure is recorded; (c) `absent`, relying on the incomplete exit.
- Choice: (a), because (b) marks kinds unknown whose own lookup succeeded, and (c) shows a false `absent` for resources that may exist. The first reviewer decided, in ~/projects/starkeep/2026-12-08-sta-325-review-1.md.
- Cost to reverse: low, five assignments and one argument of `none` in `scripts/teardown-bootstrap.sh`.
- Tags: scripts, teardown

### STA-325 · step 5 · 2026-12-08

- Question: What happens to a fake-account state change that never applied during a run?
- Alternatives: (a) `run()` throws, and refuses a count below one; (b) `run()` returns the counts for each test to assert; (c) nothing, as before.
- Choice: (a), because no test wants an unapplied change, and a check that runs by default cannot be forgotten. The first reviewer decided.
- Cost to reverse: low, two loops in `createSandbox().run()` in `packages/admin-installer/__tests__/helpers/fake-aws.ts`.
- Tags: tests, fake-aws

### STA-325 · step 6 · 2026-12-08

- Question: How does a fake-account state change use a value that only the test knows, such as `REGION` or `ACCOUNT_ID`?
- Alternatives: (a) an optional `data` field, a plain JSON value that `apply` receives as its second argument; (b) no change, and each test inlines the values into the function's source as literals.
- Choice: (a), because a literal copied into the source drifts from the test's constants without a failure, and #273's rebase needs both values. The coordinator decided, on item 2 of section "For the user" in ~/projects/starkeep/2026-12-08-sta-325-review-1.md.
- Cost to reverse: low, one field, one argument in `packages/admin-installer/__tests__/helpers/fake-aws.ts` and one test.
- Tags: tests, fake-aws

### STA-325 · step 6 · 2026-12-08

- Question: Does the run-log row for 4efd62c9, which names the full unit tier's command for a run of the admin-installer suite alone, stay?
- Alternatives: (a) keep the row as the tool wrote it; (b) delete or correct the row by hand.
- Choice: (a), because the marks tool wrote the row, the 71572b44 row records a real full-tier run, and open PR #276 (STA-323) fixes the tool's logging going forward. The coordinator decided, on item 1 of section "For the user" in the first review.
- Cost to reverse: low, one line in `scenarios/run-log.md`.
- Tags: scenarios, process

### STA-325 · step 6 · 2026-12-08

- Question: The stale branch `origin/feat/sta-95-own-distributions` (no PR, last commit 2026-12-03) also uses CLOUD-SETUP-190. Which branch renumbers?
- Alternatives: (a) this PR keeps CLOUD-SETUP-190 and 191, and the stale branch renumbers if it is ever revived; (b) this PR renumbers to IDs above the stale branch's.
- Choice: (a), because the stale branch has no PR and may never merge, and the `write-scenarios` skill makes the branch that merges second renumber. The PR's section "Risk Areas" notes the collision in one sentence. The coordinator decided, on item 3 of section "For the user" in the first review.
- Cost to reverse: low, two scenario IDs and their marks.
- Tags: scenarios

### STA-325 · step 6 · 2026-12-08

- Question: Does the second review's head need a third review before tier 3?
- Alternatives: (a) no third review; (b) Reviewer C on 16d4d21f.
- Choice: (a), because review 2's only logic change, 16d4d21f, adds an optional `data` argument to the fake's state changes, which the coordinator asked for, with its own test that failed first; review 2's other commits add tests, marks and decision entries. The coordinator decided.
- Cost to reverse: low, one small review.
- Tags: process, review
