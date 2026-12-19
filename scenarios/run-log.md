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
| 2026-12-07 | e4c27cf4 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 38/0/0 |
| 2026-12-07 | 5e22e065 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5506/0/0 |
| 2026-12-07 | 8a5be05c | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5509/1/0 |
| 2026-12-07 | 8a5be05c | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 19/0/0 |
| 2026-12-07 | 74929767 | aws | `pnpm turbo run test:aws --continue` | no: sktest DSQL cluster at its 10-schema limit (STA-296): the cloud-data-server install's shared-schema DDL refused with 'more than 10 schemas not allowed'; 3 passed, 1 failed, 79 skipped | 0/0/0 |
| 2026-12-07 | 88dacd6c | aws | `pnpm turbo run test:aws --continue` | yes | 74/1/8 |
| 2026-12-07 | ac4bcedd | aws | `pnpm turbo run test:aws --continue` | yes | 11/0/72 |
| 2026-12-07 | ac4bcedd | aws | `pnpm turbo run test:aws --continue` | yes | 11/0/72 |
| 2026-12-07 | ac4bcedd | aws | `pnpm turbo run test:aws --continue` | yes | 11/0/72 |
| 2026-12-07 | ac4bcedd | aws | `pnpm turbo run test:aws --continue` | yes | 11/0/72 |
| 2026-12-07 | ac4bcedd | aws | `pnpm turbo run test:aws --continue` | yes | 11/0/72 |
| 2026-12-08 | 38533602 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 1029/0/0 |
| 2026-12-08 | 0d19bf54 | aws | `pnpm turbo run test:aws --continue` | yes | 11/0/86 |
| 2026-12-08 | 0d19bf54 | aws | `pnpm turbo run test:aws --continue` | yes | 11/0/86 |
| 2026-12-07 | c8bd3383 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5501/0/0 |
| 2026-12-07 | 21381dd7 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 995/0/0 |
| 2026-12-07 | 02b449fc | aws | `pnpm turbo run test:aws --continue` | yes | 82/1/0 |
| 2026-12-07 | 7a610f19 | aws | `pnpm turbo run test:aws --continue` | yes | 82/1/0 |
| 2026-12-08 | 2a039c8a | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 806/0/0 |
| 2026-12-08 | 43d253e1 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 806/0/0 |
| 2026-12-08 | 6f8207bf | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5511/0/0 |
| 2026-12-08 | 07da43de | aws | `pnpm turbo run test:aws --continue` | yes | 82/1/0 |
| 2026-12-08 | 10fffb68 | aws | `pnpm turbo run test:aws --continue` | yes | 82/1/0 |
| 2026-12-08 | 74fc234b | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5520/0/0 |
| 2026-12-08 | d56e2032 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5525/0/0 |
| 2026-12-08 | 39b45677 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5528/0/0 |
| 2026-12-08 | 9045f350 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5529/0/0 |
| 2026-12-08 | 4a3a0687 | aws | `STARKEEP_AWS_STACK_PREFIX=sktest pnpm turbo run test:aws --continue` | yes | 93/0/0 |
| 2026-12-08 | 67a8d952 | aws | `STARKEEP_AWS_STACK_PREFIX=sktest pnpm turbo run test:aws --continue` (extended, cold install) | yes | 77/1/5 |
| 2026-12-08 | 73f5ed6f | aws | `STARKEEP_AWS_STACK_PREFIX=sktest pnpm turbo run test:aws --continue` (extended, warm rerun, teardown) | yes | 93/0/0 |
| 2026-12-08 | 176879d2 | aws | `STARKEEP_AWS_STACK_PREFIX=sktest95 pnpm turbo run test:aws --continue` (standard, after the rebase onto 8e237295) | yes | 97/0/0 |
| 2026-12-08 | 176879d2 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5533/0/0 |
| 2026-12-08 | 42ab107d | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 1012/0/0 |
| 2026-12-08 | 53446873 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5533/0/0 |
| 2026-12-08 | b6253006 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 1017/0/0 |
| 2026-12-08 | c2d4508a | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 1017/0/0 |
| 2026-12-08 | ba654d8e | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 1018/0/0 |
| 2026-12-08 | 66331f9a | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5544/0/0 |
| 2026-12-08 | bba3a36b | aws | `pnpm turbo run test:aws --continue` | yes | 97/0/0 |
| 2026-12-08 | 7e308a59 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 1020/0/0 |
| 2026-12-08 | 4bdd4aa4 (local combination of #272 at 2225c9dc and #275 at f032368c) | aws | `pnpm turbo run test:aws --continue` | yes | 103/0/0 |
| 2026-12-08 | 7e28a2f1 | aws | `pnpm turbo run test:aws --continue` (tier 3 standard on `sktest95`, `STARKEEP_AWS_TEARDOWN=none`, us-west-2) | yes | 143/0/0 |
| 2026-12-08 | 1aa2091d | aws | `pnpm turbo run test:aws --continue` (tier 3 extended on `sktest`, cold start, us-west-2; red on STA-331, stack left up) | yes | 79/1/3 |
| 2026-12-08 | d43c13fb | aws | `pnpm turbo run test:aws --continue` (tier 3 extended rerun on `sktest`, warm start, us-west-2; teardown completed) | yes | 143/0/0 |
| 2026-12-08 | 4efd62c9 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 1024/0/0 |
| 2026-12-08 | 71572b44 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5561/0/0 |
| 2026-12-08 | ed2861e3 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5562/0/0 |
| 2026-12-08 | 8bf1228f | aws | `pnpm turbo run test:aws --continue` | yes | 103/0/0 |
| 2026-12-09 | 35d3f637 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 5651/0/0 |
| 2026-12-08 | aba46f2a | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5582/0/0 |
| 2026-12-08 | 77698e85 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5585/1/0 |
| 2026-12-08 | 5a5dd623 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5587/0/0 |
| 2026-12-08 | 8123ef8e | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5588/0/0 |
| 2026-12-08 | 4dbe91d6 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5591/0/0 |
| 2026-12-08 | 95f1b480 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5593/0/0 |
| 2026-12-08 | 06a8847a | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5597/0/0 |
| 2026-12-09 | 69d11e16 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 5686/0/0 |
| 2026-12-09 | 2370ce2b | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 5700/0/0 |
| 2026-12-09 | 788a70f2 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 76/0/0 |
| 2026-12-09 | af860946 | example-app-e2e-cloud | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm --dir example-app run test:e2e:cloud --workers=2` | yes | 35/0/6 |
| 2026-12-09 | 9729cba3 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 76/0/0 |
| 2026-12-09 | d2426274 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws --filter=@starkeep/cli -- --maxWorkers=2` | yes | 404/0/0 |
| 2026-12-09 | 9d6c28f8 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws --filter=@starkeep/cli -- --maxWorkers=2` | yes | 408/0/0 |
| 2026-12-09 | 20be7e50 | example-app-e2e-cloud | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm --dir example-app run test:e2e:cloud --workers=2` | yes | 35/0/6 |
| 2026-12-07 | 1aeffd96 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 2159/0/0 |
| 2026-12-07 | c0d3c5e3 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5602/0/0 |
| 2026-12-07 | dea0219c | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5631/0/0 |
| 2026-12-07 | 4143f036 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 887/0/0 |
| 2026-12-07 | 67471f5a | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5641/3/0 |
| 2026-12-07 | 006dda64 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 1054/0/0 |
| 2026-12-07 | cde2196c | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5649/0/0 |
| 2026-12-07 | 4d30f05d | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5651/0/0 |
| 2026-12-07 | 3174fc55 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5680/0/0 |
| 2026-12-07 | 1a10a057 | aws | `pnpm turbo run test:aws --continue` | yes | 76/1/9 |
| 2026-12-07 | 0acc96a5 | aws | `pnpm turbo run test:aws --continue` | yes | 76/1/9 |
| 2026-12-07 | 5a3abe97 | aws | `pnpm turbo run test:aws --continue` | no: network outage: getaddrinfo ENOTFOUND sts.us-west-2.amazonaws.com during the cloud data server install | 0/0/0 |
| 2026-12-07 | da05db1b | aws | `pnpm turbo run test:aws --continue` | yes | 77/1/8 |
| 2026-12-08 | ca02716a | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5717/0/0 |
| 2026-12-08 | 594b35dd | aws | `STARKEEP_AWS_STACK_PREFIX=sktest pnpm turbo run test:aws --continue` (extended, cold install; stopped on one ECONNRESET in "every app-facing data route answers through the cloud-served probe proxy") | yes | 39/1/46 |
| 2026-12-08 | 4a2d4c87 | unit | `vitest run --project unit --maxWorkers=2` in `packages/admin-installer` (the only package the rebase onto 36c5d4cd changed) | yes | 1063/0/0 |
| 2026-12-08 | ea6aa437 | aws | `STARKEEP_AWS_STACK_PREFIX=sktest pnpm turbo run test:aws --continue` (extended, warm rerun after the ECONNRESET, teardown) | yes | 100/0/0 |
| 2026-12-09 | a56493d8 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 5835/0/0 |
| 2026-12-09 | c4391a71 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 5884/0/0 |
| 2026-12-09 | 30e7e975 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 146/0/0 |
| 2026-12-09 | 0ae9b8d8 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 5911/0/0 |
| 2026-12-09 | da07bc61 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 164/0/1 |
| 2026-12-04 | 24db525c | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5529/0/0 |
| 2026-12-07 | be375e20 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5660/0/0 |
| 2026-12-07 | 6c47feb0 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5672/0/0 |
| 2026-12-07 | d23819c9 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5674/0/0 |
| 2026-12-07 | 4c234304 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5676/0/0 |
| 2026-12-08 | f2e1d1a9 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5713/0/0 |
| 2026-12-08 | 86aebdea | aws | `STARKEEP_AWS_STACK_PREFIX=sktest95 pnpm turbo run test:aws --continue` (standard; the row-ahead step failed with 9 files owed, bail skipped the rest) | yes | 14/1/68 |
| 2026-12-08 | f4970784 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5724/0/0 |
| 2026-12-08 | e3d8e3ca | aws | `STARKEEP_AWS_STACK_PREFIX=sktest95 pnpm turbo run test:aws --continue` (standard, rerun; the row-ahead step failed again with 9 files owed behind two files an earlier run lost, bail skipped the rest) | yes | 14/1/68 |
| 2026-12-08 | ba1ac520 | aws | `STARKEEP_AWS_STACK_PREFIX=sktest95 pnpm turbo run test:aws --continue` (standard, with a vitest name filter that leaves out the row-ahead step; the next step, a file reaching S3 before the walk, failed on the same 9 owed files, STA-321; bail skipped the rest) | yes | 14/1/68 |
| 2026-12-09 | 3a919e44 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6091/0/0 |
| 2026-12-09 | 9c962992 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 61/1/65 |
| 2026-12-09 | 5ac2012d | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 164/0/1 |
| 2026-12-08 | c5944de0 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5664/0/0 |
| 2026-12-08 | c5944de0 | integration | `pnpm turbo run test:integration --continue --concurrency=2` | yes | 1042/0/0 |
| 2026-12-08 | c5944de0 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose` | yes | 45/0/0 |
| 2026-12-08 | a9a229a6 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5680/0/0 |
| 2026-12-08 | a9a229a6 | integration | `pnpm turbo run test:integration --continue --concurrency=2` | yes | 1042/0/0 |
| 2026-12-08 | 1b492c8f | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5682/0/0 |
| 2026-12-08 | 7c99736c | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 5688/0/0 |
| 2026-12-09 | a2335bbc | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6099/0/0 |
| 2026-12-09 | 1bfb557a | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 102/1/28 |
| 2026-12-09 | 1d79ee32 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 29/1/60 |
| 2026-12-09 | 1d79ee32 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 168/0/1 |
| 2026-12-09 | c6ee3aab | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 169/0/0 |
| 2026-12-09 | 36ecb9b9 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6100/0/0 |
| 2026-12-09 | ee063cf8 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6281/0/0 |
| 2026-12-09 | 778d787b | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 168/0/1 |
| 2026-12-09 | be8e3cbb | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2` | yes | 454/0/0 |
| 2026-12-09 | a5af4d8c | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/storage-sqlite --filter=@starkeep/builtin-cloud-data-server -- --maxWorkers=2` | yes | 1138/0/0 |
| 2026-12-09 | 15762136 | browser | `pnpm turbo run build --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts --maxWorkers=2` | yes | 311/0/1 |
| 2026-12-09 | c5f39887 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2` | yes | 454/0/0 |
| 2026-12-09 | c9fbb607 | browser | `pnpm turbo run build --filter=@starkeep/app-client; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts --maxWorkers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2` | no: STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2 wrote no report | 46/0/0 |
| 2026-12-10 | 88f30e0b | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/protocol-primitives --filter=@starkeep/storage-adapter --filter=@starkeep/storage-sqlite --filter=@starkeep/admin-installer --filter=@starkeep/builtin-cloud-data-server --filter=@starkeep/sync-engine --filter=@starkeep/testkit --filter=@starkeep/operator --filter=@starkeep/cli --filter=admin-web --filter=@starkeep/app-client --filter=@starkeep/local-data-server -- --maxWorkers=2` | yes | 5347/0/0 |
| 2026-12-10 | 13fb75f8 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2 __tests__/operations/install-cloud-data-server.test.ts __tests__/dsql-schema-init.test.ts` | yes | 72/0/0 |
| 2026-12-10 | a95ee2dd | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2` | yes | 454/0/0 |
| 2026-12-10 | 0680f1f1 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/storage-sqlite --filter=@starkeep/admin-installer --filter=@starkeep/builtin-cloud-data-server -- --maxWorkers=2` | yes | 2354/0/0 |
| 2026-12-10 | 0680f1f1 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 __tests__/integration/data-upgrades.test.ts` | yes | 7/0/0 |
| 2026-12-10 | 0680f1f1 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2 __tests__/integration/dsql-migrations.test.ts` | yes | 16/0/0 |
| 2026-12-10 | 4c495ce9 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 45/1/85 |
| 2026-12-10 | 4c495ce9 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 47/1/83 |
| 2026-12-10 | 4003f7fc | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2` | yes | 1227/0/0 |
| 2026-12-10 | 4003f7fc | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2` | yes | 43/0/0 |
| 2026-12-10 | 3ea1bc37 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 81/1/8 |
| 2026-12-10 | 02d781d4 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 168/0/1 |
| 2026-12-10 | 3ea1bc37 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 169/0/0 |
| 2026-12-10 | ff102ca6 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6415/0/0 |
| 2026-12-10 | 82e874d4 | browser | `pnpm turbo run build --filter=@starkeep/app-client --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts --maxWorkers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts --maxWorkers=2` | no: STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2 wrote no report | 357/0/1 |
| 2026-12-10 | a141aa05 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1067/0/15 |
| 2026-12-10 | 425f143f | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2` | yes | 455/0/0 |
| 2026-12-10 | 29e22890 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose` | yes | 45/0/0 |
| 2026-12-10 | aa081ddf | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6418/0/0 |
| 2026-12-10 | f0ab2636 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 168/0/1 |
| 2026-12-10 | f0ab2636 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 57/1/73 |
| 2026-12-10 | f0ab2636 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 169/0/0 |
| 2026-12-11 | 08029a6d | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue -- --bail=0`, with the uncommitted tests of BYTES-038 and APP-LIFE-170 unmarked; the run rewrote no mark | yes | 169/2/0 |
| 2026-12-11 | 0e63bd4a | browser | `pnpm turbo run build --filter=@starkeep/app-client --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts --maxWorkers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts --maxWorkers=2` | yes | 370/0/1 |
| 2026-12-11 | 0e63bd4a | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6466/0/0 |
| 2026-12-11 | 0e63bd4a | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1097/0/0 |
| 2026-12-11 | 0e63bd4a | example-app-unit | `pnpm --dir example-app run test --maxWorkers=2` | yes | 230/0/0 |
| 2026-12-11 | 83205b52 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 171/0/0 |
| 2026-12-11 | b6f08db1 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1090/0/0 |
| 2026-12-11 | 182ec6f2 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6439/0/0 |
| 2026-12-11 | 182ec6f2 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1097/0/0 |
| 2026-12-11 | 2ea51151 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue -- src/common-data-upgrade.test.ts` | yes | 1/1/14 |
| 2026-12-11 | 18d38557 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue -- src/common-data-upgrade.test.ts` | yes | 3/1/13 |
| 2026-12-11 | c205e064 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue -- src/common-data-upgrade.test.ts` | no: One of several hundred file requests failed on a DNS lookup of the CloudFront name on the test machine (ENOTFOUND). The update and both checks before it passed. | 7/1/9 |
| 2026-12-11 | 84d65a83 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue -- src/common-data-upgrade.test.ts -t '^(?!.*a file link saved before the move)'` | yes | 7/0/10 |
| 2026-12-11 | c5a981ba | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6642/0/0 |
| 2026-12-11 | b85b64cc | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1123/0/0 |
| 2026-12-11 | 873b7c4e | browser | `pnpm turbo run build --filter=@starkeep/app-client --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts --maxWorkers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts --maxWorkers=2` | yes | 386/0/1 |
| 2026-12-11 | c72a4105 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose` | yes | 45/0/0 |
| 2026-12-11 | 532a7bb7 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue -- src/common-data-upgrade.test.ts` | no: The suite's own late upload used a URL that had expired: release 1 signed it with a cached session that had about a minute left. The update itself finished. | 4/1/12 |
| 2026-12-11 | 0302c7e0 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue -- src/common-data-upgrade.test.ts` | yes | 17/0/0 |
| 2026-12-11 | f9ffef9f | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6643/0/0 |
| 2026-12-11 | 5af02bc5 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1123/0/0 |
| 2026-12-11 | f36d4442 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6654/0/0 |
| 2026-12-11 | bb47c0cd | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1123/0/0 |
| 2026-12-12 | 9d056f8b | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6663/0/0 |
| 2026-12-12 | c21a5a7f | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1124/0/0 |
| 2026-12-12 | bbc0e97e | browser | `pnpm turbo run build --filter=@starkeep/app-client --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts --maxWorkers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts --maxWorkers=2` | yes | 386/0/1 |
| 2026-12-12 | f2dcc680 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose` | yes | 45/0/0 |
| 2026-12-12 | 68d1539f | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6673/0/0 |
| 2026-12-12 | 81d12eb8 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1125/0/0 |
| 2026-12-12 | 5ead61da | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6675/0/0 |
| 2026-12-12 | 5ead61da | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1126/0/0 |
| 2026-12-12 | 968e7c08 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6690/0/0 |
| 2026-12-12 | 968e7c08 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1159/0/0 |
| 2026-12-12 | 968e7c08 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose -- --workers=2` | yes | 45/0/0 |
| 2026-12-12 | fd8ac735 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6695/0/0 |
| 2026-12-12 | fd8ac735 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1162/0/0 |
| 2026-12-12 | 427912e8 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue -- src/common-data-upgrade.test.ts` | yes | 17/0/0 |
| 2026-12-12 | 560c9065 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6701/0/0 |
| 2026-12-12 | 3f231189 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue -- src/full-database.test.ts` | yes | 7/0/0 |
| 2026-12-12 | d0be91a7 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6701/0/0 |
| 2026-12-12 | d0be91a7 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1162/0/0 |
| 2026-12-12 | d0be91a7 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose -- --workers=2` | yes | 45/0/0 |
| 2026-12-12 | 58f733bb | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6701/0/0 |
| 2026-12-12 | 58f733bb | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1169/0/0 |
| 2026-12-12 | 50cba65b | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 182/0/30 |
| 2026-12-12 | 2f202d21 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue -- src/common-data-upgrade.test.ts` | yes | 23/0/0 |
| 2026-12-12 | 11f02027 | aws-custom-domain | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=apps pnpm turbo run test:aws:custom-domain --continue` | yes | 40/0/0 |
| 2026-12-13 | b4db6dc7 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2 __tests__/update-platform.test.ts` | yes | 100/0/0 |
| 2026-12-13 | 59916c23 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2 __tests__/update-platform.test.ts __tests__/cost-and-doctor.test.ts __tests__/status-stale.test.ts` | yes | 126/0/0 |
| 2026-12-13 | 160983d8 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=admin-web -- --maxWorkers=2 __tests__/data-server-card.test.ts __tests__/local-drive-section.test.tsx` | yes | 11/0/0 |
| 2026-12-13 | 063b120a | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/operator --filter=@starkeep/cli --filter=@starkeep/admin-installer --filter=admin-web -- --maxWorkers=2` | yes | 2714/0/0 |
| 2026-12-13 | 063b120a | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/cli --filter=admin-web --filter=@starkeep/admin-installer --filter=@starkeep/operator -- --maxWorkers=2` | yes | 351/0/0 |
| 2026-12-13 | cee2a818 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/operator --filter=@starkeep/cli --filter=@starkeep/admin-installer --filter=admin-web -- --maxWorkers=2` | yes | 2717/0/0 |
| 2026-12-13 | 16bf15cc | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 6759/0/0 |
| 2026-12-13 | 2d71d0f2 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 524/0/0 |
| 2026-12-13 | 2d71d0f2 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 153/0/0 |
| 2026-12-13 | 42a6a171 | unit | `pnpm turbo run test --continue --concurrency=2` | yes | 6760/0/0 |
| 2026-12-13 | 42a6a171 | integration | `pnpm turbo run test:integration --continue --concurrency=2` | yes | 1171/0/0 |
| 2026-12-13 | 42a6a171 | browser | `pnpm turbo run build --filter=@starkeep/app-client --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts` | yes | 387/0/1 |
| 2026-12-13 | 42a6a171 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose` | yes | 45/0/0 |
| 2026-12-13 | 42a6a171 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 182/0/30 |
| 2026-12-14 | 710737f7 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- watcher.test.ts` | yes | 0/0/17 |
| 2026-12-14 | 710737f7 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- watcher.test.ts` | yes | 15/2/0 |
| 2026-12-14 | 12a4adfe | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- watcher.test.ts watcher-tracking.test.ts sync-over-wire.test.ts` | yes | 65/0/0 |
| 2026-12-14 | 12a4adfe | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/local-data-server` | yes | 69/0/0 |
| 2026-12-14 | b0f10123 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/storage-fs -- adapter.test.ts` | yes | 32/0/0 |
| 2026-12-14 | b0f10123 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- supervisor-lifecycle.test.ts -t 'disables redirect'` | yes | 0/1/7 |
| 2026-12-14 | 54496ea9 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- supervisor-lifecycle.test.ts watcher.test.ts watcher-tracking.test.ts sync-over-wire.test.ts` | yes | 73/0/0 |
| 2026-12-14 | 54496ea9 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/local-data-server` | yes | 69/0/0 |
| 2026-12-14 | 3e96713c | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- watcher-tracking.test.ts` | yes | 24/1/0 |
| 2026-12-14 | 3e96713c | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- watcher-tracking.test.ts -t 'picks up a copy'` | yes | 0/1/24 |
| 2026-12-14 | 3e96713c | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- watcher-tracking.test.ts watcher.test.ts` | yes | 42/0/0 |
| 2026-12-14 | 5039480a | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6760/0/0 |
| 2026-12-14 | 5039480a | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1174/0/0 |
| 2026-12-14 | 5039480a | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose -- --workers=2` | yes | 45/0/0 |
| 2026-12-16 | 07f49fa5 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer --filter=@starkeep/aws-bootstrap -- --maxWorkers=2` | yes | 1454/0/0 |
| 2026-12-16 | de21dcd4 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2 __tests__/operations/install-cloud-data-server.test.ts` | yes | 49/0/0 |
| 2026-12-16 | f1ee0bef | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer --filter=@starkeep/aws-bootstrap -- --maxWorkers=2` | yes | 1460/0/0 |
| 2026-12-16 | 38d5d52a | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2` | yes | 1359/0/0 |
| 2026-12-16 | ae31ad6c | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2` | yes | 1363/0/0 |
| 2026-12-16 | 6157a882 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer --filter=@starkeep/aws-bootstrap -- --maxWorkers=2` | yes | 1470/0/0 |
| 2026-12-16 | 69ffe40d | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer --filter=@starkeep/aws-bootstrap -- --maxWorkers=2` | yes | 1471/0/0 |
| 2026-12-16 | f96cef86 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer --filter=@starkeep/aws-bootstrap --filter=@starkeep/builtin-cloud-data-server --filter=@starkeep/e2e-aws-custom-domain -- --maxWorkers=2` | yes | 2317/0/0 |
| 2026-12-16 | f96cef86 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/admin-installer --filter=@starkeep/builtin-cloud-data-server -- --maxWorkers=2` | yes | 274/3/0 |
| 2026-12-16 | e6633c62 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/admin-installer --filter=@starkeep/builtin-cloud-data-server -- --maxWorkers=2` | yes | 277/0/0 |
| 2026-12-16 | e6633c62 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 127/1/39 |
| 2026-12-16 | e6633c62 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | no: the cloud data server install hung for 30 minutes in the role chain before Pulumi started, with no STS call logged; a client-side hang unrelated to the change, rerun | 4/1/87 |
| 2026-12-16 | e6633c62 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | no: the cloud data server install stopped at the harness's 25-minute limit while building workspace packages; the machine had 29.7 of 30 GB swap in use and a load average near 27 | 4/1/87 |
| 2026-12-16 | c962a513 | aws | manual, by hand: the F142 upgrade rehearsal on `sktest95`, us-west-2, from main 9388948f with a custom domain and the old store to c962a513 through `pnpm tsx src/update-platform.ts` in `e2e-aws/` (`--platform --bootstrap --cloud`); CLOUD-SETUP-380 and APP-LIFE-383's edge drain window checked by hand, the member's browser during the update and the browser drain not run | yes | 2/0/0 |
| 2026-12-17 | 8f517e5f | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | no: the test machine slept on battery from 13:30Z to 14:20Z mid-journey, so BACKUP-005 took 31 minutes and BACKUP-012's step timed out across the sleep; the bail skipped the rest, rerun | 65/1/26 |
| 2026-12-17 | 8f517e5f | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 180/0/32 |
| 2026-12-17 | 8f517e5f | aws-custom-domain | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws:custom-domain --continue` | yes | 41/0/0 |
| 2026-12-17 | 8f517e5f | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 182/0/30 |
| 2026-12-17 | 8f517e5f | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6812/0/0 |
| 2026-12-17 | 8f517e5f | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1179/0/0 |
| 2026-12-17 | 8f517e5f | browser | `pnpm turbo run build --filter=@starkeep/app-client --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts --maxWorkers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts --maxWorkers=2` | yes | 387/0/1 |
| 2026-12-17 | 8f517e5f | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose -- --workers=2` | yes | 45/0/0 |
| 2026-12-18 | ee4a0849 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/protocol-primitives --filter=@starkeep/local-data-server --filter=@starkeep/admin-installer --filter=@starkeep/builtin-cloud-data-server --filter=@starkeep/drive -- --maxWorkers=2` | yes | 2892/2/0 |
| 2026-12-18 | ee4a0849 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=1 __tests__/cli-install-app-local.test.ts __tests__/teardown-bootstrap-script.test.ts` | yes | 37/4/0 |
| 2026-12-18 | ee4a0849 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2` | yes | 480/0/0 |
| 2026-12-18 | ee4a0849 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose` | yes | 51/0/0 |
| 2026-12-18 | ee4a0849 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose -- tests/file-links.spec.ts` | yes | 5/0/0 |
| 2026-12-18 | ee4a0849 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=1 -t 'retries a throttled role listing\|succeeds against an account that holds nothing\|CLOUD-SETUP-246\|CLOUD-SETUP-247' __tests__/teardown-bootstrap-script.test.ts` | yes | 5/0/32 |
| 2026-12-18 | e4296675 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2 __tests__/teardown-cloud-data-server-script.test.ts` | yes | 29/0/0 |
| 2026-12-18 | 1505dd96 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2 __tests__/teardown-cloud-data-server-script.test.ts` | yes | 29/0/0 |
| 2026-12-18 | 47b4e44d | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2 __tests__/teardown-cloud-data-server-script.test.ts` | yes | 29/0/0 |
| 2026-12-18 | d41e3a84 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 183/0/30 |
| 2026-12-18 | 457fd97b | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6837/1/0 |
| 2026-12-18 | 457fd97b | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1187/0/0 |
| 2026-12-18 | 457fd97b | browser | `pnpm turbo run build --filter=@starkeep/app-client --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts --maxWorkers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts --maxWorkers=2` | yes | 387/0/1 |
| 2026-12-18 | 457fd97b | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose` | yes | 51/0/0 |
| 2026-12-18 | 457fd97b | example-app-unit | `pnpm --dir example-app run test` | yes | 230/0/0 |
| 2026-12-18 | 457fd97b | example-app-e2e | `pnpm --dir example-app run test:e2e` | yes | 30/0/11 |
| 2026-12-18 | 457fd97b | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/protocol-primitives -- --maxWorkers=1 __tests__/stored-names-guard.test.ts` | yes | 3/0/0 |
| 2026-12-15 | 3f317dd5 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 97/0/0 |
| 2026-12-15 | 7dfc79e2 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws-custom-domain -- --maxWorkers=2` | yes | 10/0/0 |
| 2026-12-15 | b5a2cf48 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 100/0/0 |
| 2026-12-15 | 7950dd1d | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 104/0/0 |
| 2026-12-15 | d53f2e9d | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 108/0/0 |
| 2026-12-15 | 75419302 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 117/0/0 |
| 2026-12-15 | 8772b65b | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 131/0/0 |
| 2026-12-15 | 8772b65b | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws-custom-domain -- --maxWorkers=2` | yes | 10/0/0 |
| 2026-12-15 | 6fae4102 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 131/0/0 |
| 2026-12-15 | 67c122e0 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 136/0/0 |
| 2026-12-15 | 53a56b05 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 139/0/0 |
| 2026-12-15 | 53a56b05 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws-custom-domain -- --maxWorkers=2` | yes | 10/0/0 |
| 2026-12-15 | 554c6879 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 139/0/0 |
| 2026-12-15 | c4c7371a | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws --filter=@starkeep/e2e-aws-custom-domain -- --maxWorkers=2` | yes | 149/0/0 |
| 2026-12-15 | c4c7371a | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 230/0/32 |
| 2026-12-16 | c4c7371a | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue -- src/common-data-upgrade.test.ts -t 'finds the stack on release 1'\''s layout'` | yes | 1/0/22 |
| 2026-12-15 | c4c7371a | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest pnpm --dir e2e-aws exec tsx src/app-cloud-run.ts install --app-dir test-apps/probe` (hand run, APP-DEV-375, warm `sktest`, us-west-2) | yes | exit 0; Probe answered 200 after the command ended |
| 2026-12-15 | c4c7371a | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_RELEASE_1_DIR=<release 1 at 391985a6> pnpm --filter @starkeep/e2e-aws release-1-stack` (hand run, CLOUD-SETUP-374, `sktest` on the current layout, us-west-2) | yes | exit 1 as the scenario says; named the bootstrap version condition and the teardown preview; cloud data server code hashes unchanged |
| 2026-12-15 | c4c7371a | aws | `scripts/teardown-bootstrap.sh --yes --prefix sktest --region us-west-2` (teardown of `sktest` after its `--dry-run` preview) | yes | exit 0; no `sktest` stack left in us-west-2 |
| 2026-12-16 | c4c7371a | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_RELEASE_1_DIR=<release 1 at 391985a6> pnpm --filter @starkeep/e2e-aws release-1-stack` (hand run, CLOUD-SETUP-373, from a torn-down `sktest`, us-west-2) | yes | exit 0; "sktest is on release 1's layout and ready for the upgrade suite" |
| 2026-12-16 | c4c7371a | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_RELEASE_1_DIR=<release 1 at 391985a6> pnpm --filter @starkeep/e2e-aws release-1-stack` (hand run, second preparation on the same stack, requirement 8) | yes | exit 0; ready again |
| 2026-12-16 | c4c7371a | aws | `scripts/teardown-bootstrap.sh --yes --prefix sktest --region us-west-2` (teardown of the release 1 stack after its `--dry-run` preview) | yes | exit 0; no `sktest` stack left in us-west-2 |
| 2026-12-16 | c4c7371a | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6811/0/0 |
| 2026-12-16 | c4c7371a | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1174/0/0 |
| 2026-12-16 | c4c7371a | browser | `pnpm turbo run build --filter=@starkeep/app-client --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts --maxWorkers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts --maxWorkers=2` | yes | 387/0/1 |
| 2026-12-16 | c4c7371a | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose -- --workers=2` | yes | 45/0/0 |
| 2026-12-16 | c4c7371a | example-app-unit | `pnpm --dir example-app test` | yes | 230/0/0 |
| 2026-12-16 | c4c7371a | example-app-e2e | `STARKEEP_CORE_DIR=<this checkout> pnpm --dir example-app run test:e2e` | yes | 30/0/11 |
| 2026-12-19 | 7546ccda | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 233/0/30 |
| 2026-12-19 | 4b7b026c | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6889/0/0 |
| 2026-12-19 | 4b7b026c | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1187/0/0 |
| 2026-12-19 | 4b7b026c | browser | `pnpm turbo run build --filter=@starkeep/app-client --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts --maxWorkers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts --maxWorkers=2` | yes | 387/0/1 |
| 2026-12-19 | 4b7b026c | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose` | yes | 51/0/0 |
| 2026-12-19 | 4b7b026c | example-app-unit | `pnpm --dir example-app run test` | yes | 230/0/0 |
| 2026-12-19 | 4b7b026c | example-app-e2e | `pnpm --dir example-app run test:e2e` | yes | 30/0/11 |
| 2026-12-15 | 2ecd55a0 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 572/0/0 |
| 2026-12-15 | 2ecd55a0 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 160/0/0 |
| 2026-12-15 | b000195d | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 572/0/0 |
| 2026-12-15 | b000195d | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 160/0/0 |
| 2026-12-15 | b59e2568 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 575/0/0 |
| 2026-12-16 | 3dd2e22a | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 576/0/0 |
| 2026-12-16 | 3dd2e22a | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 162/0/0 |
| 2026-12-16 | f3b1e0e9 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 576/0/0 |
| 2026-12-16 | f3b1e0e9 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 131/15/16 |
| 2026-12-16 | f3b1e0e9 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 162/0/0 |
| 2026-12-16 | 73515c11 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6812/0/0 |
| 2026-12-16 | 73515c11 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1183/0/0 |
| 2026-12-16 | 73515c11 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | no: markers off, no mark changed | 6772/40/0 |
| 2026-12-16 | 73515c11 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | no: markers off, no mark changed | 1169/14/0 |
| 2026-12-16 | 7f4ea007 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 577/0/0 |
| 2026-12-19 | 9de3a412 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6942/0/0 |
| 2026-12-19 | 9de3a412 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1196/0/0 |
| 2026-12-19 | 9de3a412 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose -- --workers=2` | yes | 51/0/0 |
| 2026-12-19 | 9de3a412 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` | yes | 231/0/32 |
| 2026-12-18 | e89f855a | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/builtin-cloud-data-server --filter=@starkeep/protocol-primitives --filter=@starkeep/iam-permission-tests -- --maxWorkers=2` | yes | 1521/0/0 |
| 2026-12-18 | 0f0526d7 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/builtin-cloud-data-server --filter=@starkeep/protocol-primitives --filter=@starkeep/iam-permission-tests -- --maxWorkers=2` | yes | 1559/0/0 |
| 2026-12-18 | e52eb733 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/builtin-cloud-data-server -- --maxWorkers=2` | yes | 907/0/0 |
| 2026-12-18 | 6463f3f6 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/builtin-cloud-data-server -- --maxWorkers=2` | yes | 916/0/0 |
| 2026-12-18 | 55cf79ff | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/builtin-cloud-data-server -- --maxWorkers=2` | yes | 922/0/0 |
| 2026-12-18 | 55cf79ff | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/protocol-primitives -- --maxWorkers=2` | yes | 502/0/0 |
| 2026-12-18 | 55cf79ff | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2` | yes | 87/0/0 |
| 2026-12-18 | 55cf79ff | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2` | yes | 1389/0/0 |
| 2026-12-18 | 798e63c6 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2` | yes | 87/0/0 |
| 2026-12-18 | 798e63c6 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2` | yes | 482/0/0 |
| 2026-12-18 | 798e63c6 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/builtin-cloud-data-server -- --maxWorkers=2` | yes | 168/0/0 |
| 2026-12-18 | 798e63c6 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/testkit -- --maxWorkers=2` | yes | 31/0/0 |
| 2026-12-18 | 36325c86 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 __tests__/integration/push-notices.test.ts` | yes | 11/0/0 |
| 2026-12-18 | 36325c86 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 __tests__/notice-connection.test.ts` | yes | 20/0/0 |
| 2026-12-18 | 36325c86 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/builtin-cloud-data-server -- --maxWorkers=2 __tests__/handler-push-ticket.test.ts __tests__/handler-device-token.test.ts __tests__/handler-mobile-key.test.ts __tests__/handler-browser-key.test.ts` | yes | 126/0/0 |
| 2026-12-18 | d8586b83 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 -t 'fifteen-minute tickets' __tests__/integration/push-notices.test.ts` | yes | 2/0/11 |
| 2026-12-18 | cbbee28c | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 __tests__/bytes-drain-scheduler.test.ts __tests__/notice-connection.test.ts` | yes | 26/0/0 |
| 2026-12-18 | cbbee28c | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 __tests__/integration/push-notices.test.ts` | yes | 14/0/0 |
| 2026-12-18 | 1b8ee04c | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/local-data-server --filter=@starkeep/admin-installer --filter=@starkeep/builtin-cloud-data-server --filter=@starkeep/protocol-primitives --filter=@starkeep/iam-permission-tests --filter=@starkeep/e2e-aws --filter=@starkeep/testkit -- --maxWorkers=2` | yes | 3171/0/0 |
| 2026-12-18 | 1b8ee04c | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/testkit -- --maxWorkers=2` | yes | 31/0/0 |
| 2026-12-18 | 1b8ee04c | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose` | yes | 45/0/0 |
| 2026-12-18 | 1b8ee04c | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 -t SYNC-076 __tests__/integration/sync-version.test.ts __tests__/integration/push-notices.test.ts` | yes | 3/0/14 |
| 2026-12-18 | 1b8ee04c | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 -t SYNC-076 __tests__/integration/sync-version.test.ts __tests__/integration/push-notices.test.ts` | yes | 3/0/14 |
| 2026-12-18 | e8404180 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 __tests__/bytes-drain-scheduler.test.ts` | yes | 8/0/0 |
| 2026-12-18 | e8404180 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/builtin-cloud-data-server -- --maxWorkers=2 __tests__/notices-bytes.test.ts` | yes | 7/0/0 |
| 2026-12-18 | e8404180 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 __tests__/integration/push-notices.test.ts` | yes | 14/0/0 |
| 2026-12-18 | 3a8451d1 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 __tests__/bytes-drain-scheduler.test.ts` | yes | 9/0/0 |
| 2026-12-18 | 7e4fea5d | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/local-data-server -- --maxWorkers=2 __tests__/bytes-drain-scheduler.test.ts` | yes | 10/0/0 |
| 2026-12-19 | c70c5602 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 7055/1/0 |
| 2026-12-19 | c70c5602 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=admin-web -- --maxWorkers=2 __tests__/custom-domain-route.test.ts` | yes | 24/0/0 |
| 2026-12-19 | 5af467b9 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 112/1/63 |
| 2026-12-19 | 5af467b9 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2` | yes | 1392/0/0 |
| 2026-12-19 | 926b0f74 | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 197/0/30 |
| 2026-12-19 | 926b0f74 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-installer -- --maxWorkers=2 __tests__/cloud-data-server-push.test.ts` | yes | 10/0/0 |
| 2026-12-19 | 9f3577db | aws | `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` | yes | 198/0/30; note: of the broker's 8 log streams from the journey's start, 6 held S3 invocations through `notices` and API requests, 0 held only S3, 2 held only API; the one stream whose first invocation was S3 began with an Init Duration of 786.74 ms |
| 2026-12-19 | 92647ce4 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6623/0/0 |
| 2026-12-19 | 92647ce4 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1214/0/0 |
| 2026-12-19 | 92647ce4 | browser | `pnpm turbo run build --filter=@starkeep/app-client --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts` | yes | 387/0/1 |
| 2026-12-19 | 92647ce4 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose` | yes | 51/0/0 |
| 2026-12-19 | 92647ce4 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/protocol-primitives -- --maxWorkers=2` | yes | 511/0/0 |
| 2026-12-19 | 50d8e976 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 7187/0/0 |
| 2026-12-19 | 50d8e976 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1223/0/0 |
| 2026-12-19 | 50d8e976 | browser | `pnpm turbo run build --filter=@starkeep/app-client --filter=@starkeep/storage-sqlite; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts --maxWorkers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/storage-sqlite exec vitest run --config vitest.browser.config.ts --maxWorkers=2` | yes | 378/9/1 |
| 2026-12-19 | 50d8e976 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose -- --workers=2` | yes | 51/0/0 |
| 2026-12-19 | 50d8e976 | example-app-unit | `pnpm --dir example-app run test --maxWorkers=2` | yes | 230/0/0 |
| 2026-12-19 | 50d8e976 | example-app-e2e | `pnpm --dir example-app run test:e2e --workers=2` | yes | 30/0/11 |
| 2026-12-19 | 50d8e976 | browser | `pnpm turbo run build --filter=@starkeep/app-client; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec vitest run --config vitest.browser.config.ts --maxWorkers=2 __tests__/browser/offline.test.ts; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/app-client exec playwright test --config playwright.shell.config.ts --workers=2 __tests__/browser/offline.test.ts` | yes | 46/0/0 |
| 2026-12-19 | 45dc17e9 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli --filter=@starkeep/e2e-aws -- --maxWorkers=2` | yes | 715/0/0 |
| 2026-12-19 | 45dc17e9 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 162/0/0 |
| 2026-12-19 | 45dc17e9 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | no: stopped by SIGTERM | 0/0/0 |
| 2026-12-19 | 45dc17e9 | integration | `pnpm turbo run test:integration --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2` | yes | 162/0/0 |
| 2026-12-19 | 45dc17e9 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | no: markers off, no mark changed | 137/0/0 |
| 2026-12-19 | 45dc17e9 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | no: markers off, no mark changed | 6904/37/0 |
| 2026-12-19 | cc51f1dd | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 6941/0/0 |
| 2026-12-19 | cc51f1dd | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | no: markers off, no mark changed | 137/0/0 |
| 2026-12-19 | cc51f1dd | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1196/0/0 |
| 2026-12-19 | cc51f1dd | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose -- --workers=2` | yes | 51/0/0 |
| 2026-12-19 | 1eee48b6 | unit | `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=2` | yes | 7186/0/0 |
| 2026-12-19 | 1eee48b6 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/e2e-aws -- --maxWorkers=2` | no: markers off, no mark changed | 143/0/0 |
| 2026-12-19 | 1eee48b6 | integration | `pnpm turbo run test:integration --continue --concurrency=2 -- --maxWorkers=2` | yes | 1223/0/0 |
| 2026-12-19 | 1eee48b6 | e2e | `pnpm turbo run test:e2e --continue --env-mode=loose -- --workers=2` | yes | 51/0/0 |
