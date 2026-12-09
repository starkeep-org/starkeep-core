# STA-325: the bootstrap teardown's dry run shows what exists, the fake AWS CLI changes state mid-run, and the size test prints its headroom

This fast-track document replaces steps 1 to 3 (requirements, scenarios, plan) for three small tooling problems. The owner approved them from themes B and F of ~/projects/starkeep/2026-12-08-friction-triage.md. The source friction entries are ship-312, rev1-309 and impl-309a in ~/projects/starkeep/coord/improvement-suggestions.md.

## Problems

1. The `scripts/teardown-bootstrap.sh` dry run prints every bootstrap resource name whether or not the resource exists. An operator who wants to confirm that a torn-down prefix holds no leftovers must probe CloudFormation, S3, SSM, IAM and Cognito by hand (ship-312).
2. The fake AWS CLI in `packages/admin-installer/__tests__/helpers/fake-aws.ts` serves one fixed account per run. No test can change the account between two calls, so a race such as a backup that completes mid-teardown cannot be fixed test-first (rev1-309).
3. The bootstrap template size test in `packages/aws-bootstrap/__tests__/bootstrap-template.test.ts` prints no size. Finding the headroom under CloudFormation's 51,200-byte inline limit takes a throwaway test (impl-309a).

## Requirements

- R1. The dry run of `teardown-bootstrap.sh` marks each bootstrap-layer resource it lists `present` or `absent`, from read-only AWS calls through the existing helpers in `scripts/teardown-common.sh`. A failed read marks the resource `unknown`, and the dry run reports the failed lookup and exits 1, as it does today.
- R2. The dry run lists each kind of resource that the script finds by lookup (the stored parameters under the two swept paths, the tagged certificates and the Cognito pools) as `absent` when the lookup finds none.
- R3. When every bootstrap-layer resource is absent and no lookup failed, the dry run ends with "Nothing to delete in the bootstrap layer." The section "Decisions" explains the wording.
- R4. The real run's output and AWS calls stay unchanged.
- R5. A test can give the fake account a list of state changes. Each change names a `match` (as the `errors` list does) and a count `after`. After the `after`-th call whose joined arguments contain `match`, the change runs once on the account. At least one test uses a change.
- R6. The template size test prints the worst-case size, the limit and the headroom on every run. STA-314 tracks moving the template out of the inline limit, so this change leaves the limit alone.

## Scenario change

- CLOUD-SETUP-126 (`scenarios/cloud-setup.md`, section "Removing everything") gains "and marks each one present" in its first `Then` step. The cited test gains assertions for the marks, so the result line resets to `not run yet` until the marks tool runs.
- CLOUD-SETUP-190 is new, the next free number in the file's git history (189 is the highest, and no open branch on origin uses a higher one). The scenario states that a dry run of a partly or wholly torn-down deployment marks each bootstrap resource present or absent, and ends with "Nothing to delete in the bootstrap layer." only when every one is absent.

## Plan

### Problem 1: dry-run marks

- Chosen: one helper in `teardown-bootstrap.sh`, `item <label> <name> [<aws read args...>]`, prints each line of the bootstrap listing. Outside a dry run, the helper prints the line exactly as today and calls nothing. In a dry run, the helper prefixes the line with `present`, `absent` or `unknown`, from one read through `aws_call`. The reads are `cloudformation describe-stacks`, `s3api head-bucket`, `ssm get-parameter`, `iam get-role` and `iam get-policy`, the same reads the real run's steps use before each deletion. A resource that the script found by lookup counts as present. The script counts present resources and prints the closing line before `finish_teardown`.
- Alternative A: a separate "Present in AWS" block after the unchanged listing. Rejected, because the operator would read every name twice and match the two lists by eye.
- Alternative B: mark the resources in all three layers, and print "Nothing to delete." for the whole chain. Rejected for this change: the cloud-data-server dry run lists CloudFront parts, Route53 records and fixed-name resources that its real run finds by name, so a truthful chain-wide line needs presence checks in `teardown-cloud-data-server.sh` and `teardown-cloud-apps.sh` as well. Open PR #273 also changes those scripts. A follow-up ticket carries the rest.
- Alternative C: put the helper in `scripts/teardown-common.sh`. Rejected, because only the bootstrap script uses the helper, and #273 appends to `teardown-common.sh`.

### Problem 2: state changes in the fake account

- Chosen: an optional `changes` list on `Account`, next to `errors`. Each entry holds `match`, `after` and `apply`, a function of the account. `createSandbox().run()` writes each `apply` into the state file as its source text. The fake CLI counts each matching call in the state file, and once a call reaches the `after`-th match, an exit handler runs `apply` on the account after the call has finished. So the `after`-th call itself sees the old account, and every later call sees the new one. Because `apply` runs inside the fake CLI, it cannot use the test's variables; the doc comment says so, and a failing `apply` fails the call with `FakeStateChange`.
- Alternative A: data-only changes, such as `add` and `remove` lists per top-level field. Rejected, because a nested change (a recovery point inside a vault, as #273 needs) cannot be written that way without replacing the whole vault, which loses the run's own deletions.
- Alternative B: keep a special-purpose list per race, as #273's `arrivals` does. Rejected, because each new race would need its own field and its own code in the fake.

### Problem 3: size output

- Chosen: the size test computes the byte count once, writes "Worst-case bootstrap template: <n> of 51200 inline bytes, <m> bytes of headroom." straight to stdout, and asserts on the same number. `console.info` is not enough: Vitest picks its minimal reporter when a coding agent runs it, and that reporter hides the console output of a passing test.
- Alternative: put the numbers in the test name. Rejected, because scenarios cite tests by fixed name.

## Collisions with open PRs

- #273 (STA-309, `feat/sta-309-database-backups`) changes the bootstrap listing (`teardown-bootstrap.sh`, the hunk that adds the backup role, the admin backup policy and the backup schedule lines). This change rewrites the same listing lines through `item`, so #273's rebase converts its three added lines to `item` calls. #273 also adds the `arrivals` field after `errors` in `Account`; `changes` sits in the same place, and #273 can replace `arrivals` with a change on `list-recovery-points-by-backup-vault`. The fake CLI's counting block sits above `function fail`, away from #273's `arrivals` block. The new tests sit after the existing dry-run test, away from #273's appended tests and import edits.
- #273 also edits the size test's comment and its email (`bootstrap-template.test.ts`, the "template size" hunk). This change touches only the `expect` lines below the email, with unchanged lines between the two edits.
- #271 (STA-148) changes the bootstrap template itself; the size test's output shows its effect on the headroom.

## Test plan

- Dry run, full deployment: the existing test "lists every layer's resources on --dry-run and deletes nothing" asserts a `present` mark on the stack, each bucket, the passphrase, each role, each policy and each pool, and no closing "Nothing to delete" line.
- Dry run, empty account: a new test asserts an `absent` mark on every bootstrap resource and each lookup kind, the closing line, and no destructive call.
- Dry run, partial account: a new test removes the stack and the roles and keeps one bucket and one policy, and asserts the mixed marks and no closing line.
- Real run: a new test asserts that the real run's listing carries no mark and makes no `get-policy` call before the cloud-data-server teardown starts.
- Fake state change: a new test removes the state bucket after the second `head-bucket` of that bucket (the cloud-data-server teardown makes the first), and asserts that the deletion step reports "Not found, skipping." and the run succeeds.
- Size output: the size test prints the line under Vitest's default reporter and under the reporter it picks for coding agents.
- Tiers: the admin-installer and aws-bootstrap unit suites through the marks tool, typecheck, lint, format check and `pnpm check:scenarios:strict`. One read-only dry run against the torn-down `sktest` prefix shows the closing line.

## Decisions

See `pipeline/sta-325/decisions.md`.
