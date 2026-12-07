# Run log

One line per test run, newest last. A run that changed no mark still gets a line. `pnpm scenario-marks` appends the lines. The result column counts passed, failed and skipped tests.

| Date | Commit | Tier | Command | Conclusive | Result |
| --- | --- | --- | --- | --- | --- |
| 2026-12-03 | f754629c | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5126/0/0 |
| 2026-12-03 | f754629c | integration | `pnpm turbo run test:integration --continue --concurrency=2` | yes | 1020/0/0 |
| 2026-12-03 | f754629c | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose` | yes | 45/0/0 |
| 2026-12-03 | f754629c | example-app-e2e | `pnpm --dir example-app run test:e2e` | yes | 30/0/11 |
| 2026-12-03 | 4df3f7d6 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5138/0/0 |
| 2026-12-03 | 73c5b49e | integration | `pnpm turbo run test:integration --continue --concurrency=2` | yes | 41/0/0 |
| 2026-12-04 | c8e5303e | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5463/0/0 |
| 2026-12-04 | c8e5303e | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5463/0/0 |
| 2026-12-04 | c8e5303e | integration | `pnpm turbo run test:integration --continue --concurrency=2` | yes | 1035/0/0 |
| 2026-12-04 | a775f2a0 | aws-custom-domain | `pnpm turbo run test:aws:custom-domain --continue` | yes | 38/1/1 |
| 2026-12-04 | a3c4ad07 | aws-custom-domain | `pnpm turbo run test:aws:custom-domain --continue` | yes | 40/0/0 |
| 2026-12-07 | 02dc8184 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5140/0/0 |
| 2026-12-07 | ebc777e7 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5473/0/0 |
| 2026-12-07 | ebc777e7 | integration | `pnpm turbo run test:integration --continue --concurrency=2` | yes | 28/0/0 |
| 2026-12-07 | 6c25a37b | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5481/0/0 |
