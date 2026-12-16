# Test changes: project profile

This profile holds starkeep-core's values for the `test-changes` skill.

## Tiers

- Tier 1: `pnpm format:check`, `pnpm check:icons`, `pnpm turbo run lint typecheck`, `pnpm changeset status --since=origin/main` and the unit tests (next item). Runs on every change, needs no approval, and leaves nothing to tear down. CI runs it on every PR.
- Unit: `pnpm test` at the root runs every package's unit tests through turbo, and `pnpm test` in a package's folder runs that package's alone, as `vitest run --project unit`; the two cloud harnesses add `--config vitest.unit.config.ts`, because their default config holds the live suite. Test files or `-t "<pattern>"` after the package's `pnpm test` narrow the run. The cloud data server is a package of its own: run its unit tests in `packages/admin-installer/builtin-apps/cloud-data-server/`, because admin-installer's run leaves `builtin-apps/` out. Every unit project starts with `vitest.unit-setup.ts`, which clears every `AWS_*` variable, hides the `~/.aws` profiles, and fails a test that connects to any host but loopback.
- Browser: `pnpm test:browser` at the root runs every package's `test:browser` script, the suites that run in real browsers through Vitest's browser mode and Playwright. Runs on changes to a package with a `test:browser` script, and needs no approval. CI runs it on every PR. Locally, set `STARKEEP_BROWSERS=chromium,firefox` (section "Known pitfalls"). `pnpm scenario-marks browser` runs each Vitest and Playwright part of every `test:browser` script, and its row names `STARKEEP_BROWSERS` whenever the variable is set. The browser suites rerun unit tests under the same names, and `test-states.json` keeps one state per test, so the `browser` and `unit` tiers overwrite each other's state for those tests; STA-330 tracks keeping browser-only failures. After `--`, `-t "<pattern>"` reaches Vitest parts as `-t` and Playwright parts as `--grep`, test files reach every part, and other options reach a part only when the tool lists them for the part's runner, such as `--project`; the tool refuses the rest.
- Exchange-round model: `./check-all.sh` in `specs/exchange-round`, with `tla2tools.jar`. Runs on changes to the exchange-round protocol or its TLA+ specification, and needs no approval. CI runs it on every PR.
- Integration: `pnpm test:integration`. Runs on every change to a package with integration tests, and needs no approval. CI runs it on every PR.
- Tier 2: `pnpm test:e2e`, the local end-to-end suite with Probe. Runs on every change to platform or app-client code, and needs no approval. CI runs it on every PR.
- Tier 3 standard: `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_TEARDOWN=none pnpm test:aws`, with `STARKEEP_AWS_E2E_REGION` from `.env.local`. Runs on every change to cloud code, and needs no approval. The stack stays up after a green run and after a red run, so the next run starts warm.
- Tier 3 extended: the same command with the default `STARKEEP_AWS_TEARDOWN=all`, from a torn-down stack. The run covers a cold install, the whole lifecycle and the teardown. Runs on changes to install, uninstall, delete-data, bootstrap or vault code, and needs no approval. A green run tears down; a red run leaves the stack up.
- Custom domain: `pnpm test:aws:custom-domain`. Runs on changes to the cloud domain code, and needs no approval.
- Marks: run each tier through `pnpm scenario-marks <tier>`, so the run-log row holds the command that ran. A partial run uses the tool's options instead of a hand command: `--filter <package>` for the touched packages, `--workers <n>` for the worker limit, and `-- -t "<pattern>" <files>` for a filtered rerun. A cloud tier's row names the stack prefix, the region and the teardown mode from the environment and `.env.local`. The tool exits 0 after a passing run, 1 after a failing run, 2 when it stops before any test runs, as on a refused argument or a failed build, 3 after an inconclusive run, and 130 or 143 when SIGINT or SIGTERM stopped it; its last line states the verdict. `pnpm scenario-marks <tier> --markers-off` checks that each known failure still fails for its recorded reason, and changes no mark.
- Saved reports: `pnpm scenario-marks <tier> --reports <file>... --command "<the command that wrote them>"`, with `--commit <sha>` when `HEAD` moved after the run. An inconclusive verdict on the tool's own run, `pnpm scenario-marks <tier> --inconclusive "<reason>"`, takes the run's start commit and command from the tool's run record.

## Environments

- The cloud test stacks are personal. Each developer deploys them into their own AWS account, and the operator's `<my environments>` lists the prefixes the operator may use. Starkeep has no shared test environment.
- The local tiers are personal, because each run boots its own servers on the developer's machine (section "Development environments").
- `STARKEEP_AWS_STACK_PREFIX` selects a cloud test stack. A stack whose prefix starts with `sktest` is a disposable test stack, and every other stack counts as live.
- Parallel runs use separate prefixes from `<my environments>`. A prefix holds at most 16 characters (`MAX_STACK_PREFIX_LENGTH`).
- A prefix is in use while an e2e-aws or Playwright cloud process names it, or while its run-state folder `~/.local/state/starkeep-e2e/<prefix>/` belongs to a running journey.

## Live deployment

- The live deployment uses the prefix `starkeep`, with its IDs in `~/.starkeep/config.json`. Each developer has their own AWS account, which holds that developer's live deployment and test stacks. Tests run in a region no live deployment uses, and a run in a live region prints a warning.

## Fixtures

- Probe (`test-apps/probe`) builds from the checkout and covers every platform feature, local and cloud, operator routes included.
- The example app (`example-app`) builds from published packages and covers every feature an app can use, local and cloud. The example adopts a new feature on a branch stacked on the feature, merged after the release.

## Other values

- `<expected-failure marker>`: `it.fails`, over the correct assertion, with the defect's ticket in a comment.
- `<transient errors>`: 429 and 503, mostly from the account's Lambda concurrency cap of 10. A review checks that every new server-side platform call and page polling loop survives a throttle. A test that fails on a transient error shows a robustness defect in Starkeep, never noise, and the run's report names the defect.

## Development environments

- Tier 1 and integration run in-process or in temporary folders. Any number of sessions may run them at once.
- Tier 2 boots its own local data server, admin-web and Drive on ephemeral ports in throwaway temporary folders, and never touches `~/.starkeep`. Any number of sessions may run it at once.
- Tier 3 deploys a stack under the run's prefix in the operator's own AWS account. The run's state lives outside every worktree in `~/.local/state/starkeep-e2e/<prefix>/` (`STARKEEP_E2E_STATE_DIR` replaces the root), so every worktree reads the same state for a prefix. The folder doubles as `STARKEEP_DIR`, so the run never touches the operator's `~/.starkeep`. State that an older checkout kept in `e2e-aws/.run/<prefix>/` moves with the copy command in section "Run state" of `e2e-aws/README.md`. Within one account, two sessions keep apart only through separate prefixes. Each operator lists their prefixes, the AWS profile and the region as `<my environments>` in `~/.claude/skill-profiles/development-process.md`, and every prefix starts with `sktest`.
- A build rewrites `dist/`, and unit suites read other packages' builds, such as the cloud data server's `dist.zip` in admin-installer's tests, so a suite fails at random when a build lands mid-run. Never run `pnpm build`, `pnpm install` or a tier that builds, such as tier 2 or tier 3, in the worktree of a running unit run. A tier-3 run builds packages in its worktree, so no build, typecheck, lint or other test tier runs in that worktree while the run builds; wait for the run or use another worktree.

## Known pitfalls

- The vitest browser mode cannot start WebKit on macOS developer machines: `STARKEEP_BROWSERS=webkit pnpm test:browser` fails with "Failed to connect to the browser session [webkit]". Run the browser suites locally with `STARKEEP_BROWSERS=chromium,firefox`, and leave the vitest WebKit leg to CI. Playwright's own launchers, such as `launchPersistentContext`, start WebKit locally.
- `page.waitForFunction` with an async predicate resolves at once, because the returned promise counts as truthy. Poll a page-side async condition with `expect.poll(() => page.evaluate(...))`.
- In Firefox, `context.setOffline(true)` leaves a service worker's own fetches online and serves pages from the HTTP cache. Offline tests in Firefox cut the network at the test server, and use `setOffline` only in Chromium and WebKit.
- The app-client shell suite (`packages/app-client/__tests__/shell/shell.spec.ts`, run by `pnpm test:browser`) fails ACCESS-240 and APP-LIFE-315 in local WebKit on code that passes in CI. Judge those two tests in WebKit by the CI run, and run them locally in Chromium and Firefox only.
- Unit tests run the CloudFront Function sources in Node, which accepts syntax that the deployed `cloudfront-js-2.0` runtime refuses. The runtime refused an `await` inside call arguments at the function's first request ("SyntaxError: await in arguments not supported"), and every app page then answered 503. The check `awaitsInArguments` in `packages/admin-installer/__tests__/cloudfront-distribution.test.ts` guards that one limit for every deployed function, and only a tier-3 run that reaches the app pages shows another limit.
