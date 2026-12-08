# STA-297 and STA-299: decisions

### STA-297 · step 5 · 2026-12-07

- Question: How should the retrying own-address store recover from a session open that failed on a dropped connection?
- Alternatives: drop the session only when the open fails, and keep it on a transient error from a store call; drop the session on every failure.
- Choice: drop the session only when the open fails, because a failed open's promise can never succeed, while a session whose store call met a socket error stays good, and keeping it saves two AssumeRole calls per retry.
- Cost to reverse: low, one `catch` in `retrying` in `packages/admin-installer/src/own-address-access.ts`.
- Tags: iam, retry

### STA-297 · step 5 · 2026-12-07

- Question: How many attempts should each AssumeRole hop get when the retrying store opens an install-infra session?
- Alternatives: the role chain's default of 30 attempts per hop, inside the store's 24-attempt retry; one attempt per hop, with the store's retry alone covering propagation.
- Choice: one attempt per hop, because Manager and install-infra exist since bootstrap, `RoleChainOptions.assumeAttempts` in `packages/admin-installer/src/session.ts` prescribes one attempt for that case, and the nested retry turned a real trust defect into a wait of well over an hour. The store's retry still waits about 3.5 minutes on a denied assume, which covers a trust policy that has not propagated.
- Cost to reverse: low, one option in `installInfraOwnAddressStore`.
- Tags: iam, retry

### STA-297 · step 6 · 2026-12-07

- Question: Should the second review fix the local installer's copy of the STA-299 ledger hole on this branch?
- Alternatives: clear the local uninstall ledger at the start of `installLocal` here, with a new local scenario and test; hand the defect to the owner for a ticket.
- Choice: hand it to the owner, because the defect sits in a different installer, needs a new local scenario, and is not the cloud tier-3 blocker this fast track exists to clear.
- Cost to reverse: low, one ledger clear in `installLocal` in `packages/admin-installer/src/local/installer.ts` and a local twin of APP-LIFE-159.
- Tags: ledger, scope

### STA-297 · step 6 · 2026-12-07

- Question: Does the branch need a third review after Reviewer B's commits?
- Alternatives: no third review; Reviewer C on commits 21381dd7, 016ade47 and c13a93e4.
- Choice: no third review, because Reviewer B's commits 21381dd7, 016ade47 and c13a93e4 add tests, a run-log line and a decision entry only, with no logic change. The coordinator decided.
- Cost to reverse: low, one review of three small commits.
- Tags: review, process
