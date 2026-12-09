# STA-290 decisions

### STA-290 · step 4 · Tue Dec 8 22:09:54 EST 2026

- Question: What does the marks tool write in place of a mark whose commit is not an ancestor of the run's commit, for example after a rebase?
- Alternatives: (A) When this run reports the scenario's tests, rewrite the mark and each stored test state to this run's date, tier and commit, even when the state did not change, and leave marks the run does not cover alone. (B) Map the old commit to its rebased copy by `git patch-id` and keep the original date. (C) Reset every such mark to `not run yet`, whether or not the run covered it.
- Choice: A, because a mark names the run that showed its state, and only a run on the branch can show it. A rewrites only on evidence from this run, so a scenario that this tier does not cover keeps its mark until a run of its own tier corrects it. B fails when git has dropped the old commit or a rebase changed the patch, and C throws away results that no run contradicted. A resets the "since" date of a rebased mark to the first run after the rebase; the scenario file's git history keeps the earlier date. Without a git repository, or when the run's commit does not resolve, the tool cannot tell, and keeps the mark.
- Cost to reverse: low, one condition in `scripts/scenario-marks.mjs` and its tests.
- Tags: process, tooling

### STA-290 · step 4 · Tue Dec 8 22:09:54 EST 2026

- Question: Which command is the one unit command of every package, given that the cloud harnesses `e2e-aws` and `e2e-aws-custom-domain` keep their live journey as the default vitest config?
- Alternatives: (A) `pnpm test` in the package folder, backed by `vitest run --project unit` in every package and by `vitest run --config vitest.unit.config.ts --project unit` in the two harnesses. (B) `vitest run --project unit` everywhere, which needs the harnesses' default config to hold both the journey and a unit project, and `test:aws` to name its project.
- Choice: A, because `pnpm test` is the script turbo, CI and the marks tool already run, and it needs no change to the journey config that core #277 reworks. A bare `vitest run --project unit` still works in every package with a `vitest.config.ts` project list, which is every package but the two harnesses.
- Cost to reverse: low, two configs and two scripts.
- Tags: process, tooling

### STA-290 · step 4 · Tue Dec 8 22:09:54 EST 2026

- Question: Should the unit setup also hide the operator's `~/.aws` files, for example by pointing `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` at an empty file?
- Alternatives: (A) Clear every `AWS_*` variable and nothing more, as the ticket states. (B) Clear them and then set the two file variables to an empty file.
- Choice: A, because the socket guard already stops any in-process call, and B would not reach the processes that matter most: the installer's children start from `withoutAwsVariables` (`packages/admin-installer/src/aws-env.ts`), which drops both file variables again. A child process of a unit test can still read the default profile in `~/.aws`; no unit test starts the real `aws` CLI or an SDK child today, and the teardown script tests put a fake `aws` first on the path.
- Cost to reverse: low, two lines in `vitest.unit-setup.ts`.
- Tags: tooling, aws

### STA-290 · step 4 · Tue Dec 8 22:09:54 EST 2026

- Question: How does the unit setup treat a connection it refuses?
- Alternatives: (A) Destroy the socket with an `ECONNREFUSED` error at once, and fail the test in `afterEach`, even when the code under test swallowed the error. (B) Throw from `connect`. (C) Only destroy the socket.
- Choice: A, because code under test often retries or swallows network errors, so C can hide the call, and B breaks code paths that expect an asynchronous socket error. A behaves like a refused connection for the code and still fails the test.
- Cost to reverse: low, one hook in `vitest.unit-setup.ts`.
- Tags: tooling

### STA-290 · step 4 · Tue Dec 8 22:09:54 EST 2026

- Question: Six cloud data server unit test files point `AURORA_ENDPOINT` at an unreachable name so the handler's database connection fails; under the socket guard two of them failed. How do those tests and the guard fit together?
- Alternatives: (A) Move the tests' endpoint to a name under the reserved `.invalid` domain, which the guard refuses without failing the test. (B) Stub the database connection in each of the six files. (C) Point the endpoint at a closed loopback port.
- Choice: A, because no `.invalid` name ever reaches a host (RFC 2606), so the guard's promise holds, and the refusal now happens before any DNS query leaves the machine. B rewrites six suites for no gain in what they assert. C connects to a real Postgres when a developer runs one on port 5432.
- Cost to reverse: low, one condition in `vitest.unit-setup.ts` and one constant per test file.
- Tags: tooling

### STA-290 · step 5 · Tue Dec 8 22:37:23 EST 2026

- Question: Decision 3 kept the operator's `~/.aws` files readable in a unit run. Does that hold, now that a test shows the SDK reading them?
- Alternatives: (A) Keep decision 3. (B) Point `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` at an empty file (`os.devNull`) after clearing the `AWS_*` variables.
- Choice: B, which reverses decision 3 on the reviewer's brief. With every `AWS_*` variable cleared, an SDK client in a unit test still resolved the default profile's keys from `~/.aws/credentials` (test "keeps the SDK's default credential chain away from the operator's ~/.aws files" in `packages/cli/__tests__/unit-setup.test.ts`). The socket guard stops the request, but the chain also runs a profile's `credential_process` and SSO refresh, and a run that holds the operator's keys differs from CI, which has no `~/.aws`. Decision 3's point about the installer's children still stands: `withoutAwsVariables` drops both file variables, so those children read `~/.aws` again.
- Cost to reverse: low, two lines in `vitest.unit-setup.ts` and one test.
- Tags: tooling, aws

### STA-290 · step 5 · Tue Dec 8 22:55:54 EST 2026

- Question: Review 1, Q1 (section "For the user" of ~/projects/starkeep/2026-12-08-sta-290-review-1.md): which marks may a run rewrite when their commit is not an ancestor of the run's commit? This entry reverses decision 1.
- Alternatives: (A) Decision 1: every mark and stored state the run covers. (B) Only the branch's own marks and states, the ones that differ from the merge base with `main`, and a mark only when the run reported every test its scenario cites. (C) Drop the rewrite from STA-290.
- Choice: B, decided by the coordinator on the reviewer's recommendation, because A misread rebase merges. Both repositories merge by rebase, so marks on `main` name commits that `main` holds only as copies. Under A, the unit run on aba46f2a rewrote 93 such marks, 54 of which were aws or aws-custom-domain marks that now claimed a unit run. Every later PR would rewrite them again. B fixes the problem the ticket names, a branch's own marks after its own rebase. It leaves inherited marks alone, and marks that need another tier's tests. 1d93e333 reverts the 93 marks.
- Cost to reverse: low, one function in `scripts/scenario-marks.mjs` and its tests.
- Tags: process, tooling

### STA-290 · step 6 · Tue Dec 8 23:32:02 EST 2026

- Question: Review 2, Q1 (section "For the user" of ~/projects/starkeep/2026-12-08-sta-290-review-2.md): should the unit guard also refuse direct `node:dns` queries?
- Alternatives: (A) Leave the gap documented in the header of `vitest.unit-setup.ts`. (B) Patch `dns.lookup`, the resolve and reverse functions of `node:dns` and `node:dns/promises`, and their `Resolver` classes, with the guard's refusal rule, about 30 functions. (C) File a ticket for B and leave STA-290 as it is.
- Choice: A, decided by the coordinator on the reviewer's recommendation. The guard does not refuse direct `node:dns` queries, and the gap stays documented in the guard's header, because every unit test that resolves names stubs `node:dns`. A DNS query reaches neither AWS nor a remote service, and B patches many Node internals for a path that no test uses.
- Cost to reverse: medium, a patch of about 30 `node:dns` functions in `vitest.unit-setup.ts`, with `module.syncBuiltinESMExports()` for ESM named imports, and its tests.
- Tags: tooling

### STA-290 · step 6 · Tue Dec 8 23:32:02 EST 2026

- Question: Does review 3 of the second review's commits need a fourth review after it?
- Alternatives: (A) No fourth review unless review 3's commits change logic. (B) A fourth review after every review that commits a fix. (C) No fourth review in any case.
- Choice: A, decided by the coordinator. Commits that change only tests, comments or docs carry little risk, and the unit tier, lint, typecheck and the scenario checker still run on them. A change of logic gets a fresh reviewer.
- Cost to reverse: low, one more review step.
- Tags: process

### STA-290 · step 6 · 2026-12-08 — no fifth review

Decided by the coordinator. Review 4's only logic change, 06a8847a, peels the main refs before the single merge-base call so a ref that names no commit drops out instead of failing the lookup, with tests; review 4 also showed that the single call matches the pairwise rule for every history. Alternatives: a fifth review of 06a8847a. Cost to reverse: one small review.
