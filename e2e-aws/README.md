# @starkeep/e2e-aws — Tier-3 cloud journey

The Tier-3 test of the four-tier test plan: the full
install → sync → use → uninstall journey driven against **real AWS** through the
same admin-installer CLIs an operator runs. It is the only suite that touches a
live account, so it is **inert unless explicitly enabled**.

```bash
echo 'STARKEEP_AWS_E2E_REGION=us-west-2' >> .env.local   # once, from the repo root
STARKEEP_AWS_TESTS=1 pnpm test:aws          # from repo root (turbo) or this dir
```

Without `STARKEEP_AWS_TESTS=1` the suite reports skipped and makes no AWS calls.
`pnpm test` (the default unit suite) never runs it.

## The test region

`STARKEEP_AWS_E2E_REGION` has no default, and an enabled run without it fails at
once. Pick a region that none of your live deployments use, and that offers
Aurora DSQL. The test stack and a live deployment in one region share every
regional service, including Cognito. A teardown command that names the wrong
prefix in that region reaches the live deployment's resources. A separate
region confines that mistake to the global services (IAM, CloudFront, Route53
and the `us-east-1` certificates), where the prefix still separates them.

The suite reads the repository's `.env.local`, so set the region there once. An
exported variable wins over the file. When the region matches the region of a
live deployment, the run prints a warning and goes on. The suite finds live
deployments in `~/.starkeep/config.json` and in the config that `STARKEEP_DIR`
names. `scripts/teardown-bootstrap.sh` prints the same kind of warning when
`--region` holds another deployment.

To move an existing test stack, tear it down in its old region first. The run
state in `~/.local/state/starkeep-e2e/<prefix>/` describes one region at a time.

Custom domains have a live suite of their own, `e2e-aws-custom-domain`, which
needs a DNS zone you control and never runs under `pnpm test:aws`. Its
[README](../e2e-aws-custom-domain/README.md) explains the setup.

The browser steps (real Chromium) need the Playwright browser installed once:

```bash
pnpm exec playwright install chromium
```

## Which app the journey runs against

The journey is app-agnostic. `src/journey.ts` exports `defineCloudJourney(app)`,
which registers only **platform** assertions; the app arrives as a `JourneyApp`
describing what differs between apps — its id, its directory, the label keys and
table its manifest declared, the route behind its JWT authorizer, and the common-data
file it writes.

| `STARKEEP_AWS_APP_DIR` | What runs                                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| _(unset)_              | `test-apps/probe`, the fixture core ships. Needs no other checkout on the machine.                                                                  |
| a path                 | That app. The same platform journey, against a real application — which is what proves a genuine framework app survives the bundle-and-deploy path. |

A path holding no `starkeep.manifest.json` **fails the run** rather than falling
back. Asking for a real app and silently getting the fixture would report a
green journey that never tested what was asked for.

A configured app writes its common-data file in the first `readwrite` grant that also
holds `metadataWrite`. An image grant writes the journey's default PNG. Any other
grant writes a line of text under the grant's first type, and its metadata write
sets the category's first integer column. A manifest with no such grant fails
the run.

App-level assertions — anything true of one application and not of the platform
— live in that application's own repository, which consumes this package the way
`starkeep-apps/photos` does:

```ts
import { defineCloudJourney } from "@starkeep/e2e-aws";
defineCloudJourney(myApp, { runStateDir: resolve(APP_DIR, "e2e-aws") });
```

With `runStateDir`, the run keeps its state in `<runStateDir>/.run/<prefix>/`:
the dir holds that run's Cognito admin password and its registry database,
which must not land in a checkout you do not own. Without it, the run shares
core's folder for the prefix (section "Run state").

## An app's own browser suite in the cloud

An app's tier-2 Playwright suite can walk its page on the test stack, too.
`src/app-cloud-run.ts` gives it the cloud. A Playwright suite cannot import this
package, because Playwright refuses to load twice in one process. The suite runs
the file as a child process instead:

```bash
pnpm --dir <core>/e2e-aws exec tsx src/app-cloud-run.ts prepare \
  --app-dir <app> --out <file> --signed-in-control "Sign out" --holder-pid <suite pid>
pnpm --dir <core>/e2e-aws exec tsx src/app-cloud-run.ts finish --out <file> --passed --holder-pid <suite pid>
```

- `prepare` brings the bootstrap stack up to date and installs the cloud data
  server, Drive and the app, in the order admin-web's setup wizard uses. It
  creates a new member of `starkeep-users` for the run,
  so the suite starts from an empty library on a kept-up stack. It signs that
  user in to the app in Chromium and creates a `read` and a `readwrite`
  delegation token. It writes the app's URL, the user, the tokens and a
  Playwright storage-state file to `--out`.
- `finish --passed` deletes the run's user and tears down as
  `STARKEEP_AWS_TEARDOWN` says. `finish --failed` leaves the stack and the user
  up for debugging.

The run uses this package's run-state dir unless `--run-state-dir` names
another, so a stack the journey kept up serves it. The run holds the prefix's
run lock (see "Run state") from `prepare` to `finish`, so a journey or another
app cloud run refuses to start on the prefix while the suite runs.
`--holder-pid` names the suite's own process, such as the Playwright runner,
because the lock must outlive the `prepare` child. `prepare` keeps the lock for
that process when it succeeds, and touches `--out` only once it holds the lock,
so a refused `prepare` leaves another suite's run file as it found it. `finish`
with the same `--holder-pid` works under that lock and gives it back after a
pass or a failure. A finish without it, such as one by hand, holds the lock
under its own process while it works. A suite that crashes leaves a lock whose
process has ended, and the next run takes it over. Without `--holder-pid`, each
command holds the lock only while it works. Without `STARKEEP_AWS_TESTS=1`,
`prepare` writes `{ "enabled": false }` and makes no AWS call. The example app's
`e2e/playwright.cloud.config.ts` is the worked example.

For checks by hand, `install` installs an app on the test stack without a test
run:

```bash
STARKEEP_AWS_TESTS=1 pnpm --dir <core>/e2e-aws exec tsx src/app-cloud-run.ts install --app-dir <app>
```

It brings the stack up to date, installs the cloud data server, Drive and the
app, and prints the app's address and the path of `admin.json`, which holds the
test admin's sign-in. The test admin can use apps. The command creates no user,
opens no browser, holds the run lock only while it works, and never tears down.
Without `STARKEEP_AWS_TESTS=1` it makes no AWS call and exits 1.

## The entries that all users of an app keep together (`src/shared-data-steps.ts`)

Two members change shared entries of League at the same moment, against the real
database. No local test has the refusal that Aurora DSQL gives at `COMMIT`. The
steps need a test cloud with League:

```bash
export STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=<prefix>
pnpm --filter @starkeep/league-app bundle
pnpm --dir <core>/e2e-aws exec tsx src/app-cloud-run.ts install --app-dir <core>/test-apps/league
pnpm --filter @starkeep/e2e-aws shared-data-steps
```

The steps create the accounts Sam and Kim on the first run and keep them. Their
passwords are in `shared-data-accounts.json` in the run state of the prefix, for
a try by hand. The steps delete the entries that they add.

## Groups in app shared data (`src/group-steps.ts`)

Two members create, share and leave groups at the same moment on real AWS, and
the steps measure what the check of a group's list costs. The test cloud needs the
fixture app Huddle, and nobody else may use the cloud during the measurement:

```bash
export STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95
pnpm --filter @starkeep/e2e-aws exec tsx src/app-cloud-run.ts install --app-dir fixtures/huddle
pnpm --filter @starkeep/e2e-aws group-steps
```

The run takes about 20 minutes, mostly for the numbers of CloudWatch. The groups
go at the end, also when a step fails, and their entries stay in the database.
Uninstall Huddle and delete its kept data to remove them.

## The news of an exchange (`src/news-steps.ts`)

An offline copy asks the cloud for its news at each sync, mostly without any. The
steps fail when this question costs more database units than a fixed number, in five
groups with 400 entries in each of two tables. One of the tables has two key columns.
Run them after a change of the exchange's queries or of the indexes of app shared data.
The test cloud needs the fixture app Gazette:

```bash
export STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=<prefix>
pnpm --filter @starkeep/e2e-aws exec tsx src/app-cloud-run.ts install --app-dir fixtures/gazette
pnpm --filter @starkeep/e2e-aws news-steps
```

The run takes some minutes and deletes its entries at the end.

## Entries that belong together (`src/linked-entry-steps.ts`)

Two members add tasks at the same moment, and one of them deletes tasks with up to
5,000 comments, on real AWS. The steps read the plan of each statement under the app's
role, and measure one transaction with 500 comments of nearly 16 KiB. When Aurora DSQL
takes no such transaction, the step fails and names the bytes, the time and the count
that one transaction holds. A deletion in a group of 2,000 comments and 2,000 relations
fails above a fixed number of database units. The test cloud needs Huddle, as above. Run
the install again after a change of the indexes:

```bash
export STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95
pnpm --filter @starkeep/e2e-aws exec tsx src/app-cloud-run.ts install --app-dir fixtures/huddle
pnpm --filter @starkeep/e2e-aws linked-entry-steps
```

Every step runs, also after one failed. The groups and the long comments go at the end.

## Files in groups (`src/file-steps.ts`)

One member stores, opens and removes files in a group on real AWS. The steps try the
sessions of the product against the folders of other groups and of a person, and
delete a group with 1,200 files. The test cloud needs Huddle, as above:

```bash
export STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95
pnpm --filter @starkeep/e2e-aws file-steps
```

The steps end with the ID of one group and of one file that stay. After you uninstall
Huddle, keep its data and install it again, the same command with both IDs opens the
file:

```bash
pnpm --filter @starkeep/e2e-aws file-steps <group> <file>
```

## An app's long entries (`src/answer-size-steps.ts`)

A device gets an app's long entries from a real cloud, in answers that the
function can send. The steps show the seconds and the memory of each answer, the
query plan of the measuring on Aurora DSQL, and the units of an answer. They need
a test cloud with Probe, first with the cloud data server of main and then with
the one under test:

```bash
export STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=<prefix>
export STARKEEP_RELEASED_PACKAGES=<empty folder>
npm install --prefix "$STARKEEP_RELEASED_PACKAGES" \
  @starkeep/sync-engine @starkeep/storage-sqlite @starkeep/storage-adapter
pnpm --dir <core of main>/e2e-aws exec tsx src/app-cloud-run.ts install --app-dir <core of main>/test-apps/probe
pnpm --filter @starkeep/e2e-aws answer-size-steps before
pnpm --dir <core>/e2e-aws exec tsx src/app-cloud-run.ts install --app-dir <core>/test-apps/probe
pnpm --filter @starkeep/e2e-aws answer-size-steps after
pnpm --filter @starkeep/e2e-aws answer-size-steps units
```

The released packages act as a device from before the change. The steps create a
member on the first run and keep the member, with the password, in
`answer-size.json` in the run state of the prefix. `after` and `units` delete the
rows. `before` and `units` wait about 15 minutes for CloudWatch.

### The same entries on their way to the cloud

A device sends long entries in requests that the function can take. The steps
show that a computer of the last release cannot, the seconds and the memory of
each request, and the units of an import. The largest loads show whether the
function survives. They need only a test cloud with Probe and the released
packages, and no phase of the steps above:

```bash
pnpm --filter @starkeep/e2e-aws answer-size-steps send-before   # a cloud without the limit of answers
pnpm --filter @starkeep/e2e-aws answer-size-steps send-after    # a cloud with the limit of answers
pnpm --filter @starkeep/e2e-aws answer-size-steps send-loads    # the loads of send-after alone
```

Each phase deletes its rows. `send-after` waits some minutes for CloudWatch, and
three more between the tries of an entry that no request can carry. It runs each
step, also after one failed, and fails at its end.

The loads print each request with its bytes, its answer and "Max Memory Used":

- **Devices of this checkout** send 64 full requests of long texts, of texts of
  almost 1 MiB, and of the latter while news of another device waits. A load
  fails when a request fails, or when the memory of the container rises over the
  second half. At least 60 requests have to meet one container.
- **The last release** sends ten requests just below 6 MB, twice. The steps report
  each failure, and fail only when an entry gets lost.

## What it does (ordered steps)

1. Create-if-missing the bootstrap CloudFormation stack; read its outputs. Then
   run `scripts/update-bootstrap.sh` in preview mode and require it to find
   nothing to change, so the operator's update script renders the template the
   suite deploys. A stack that the suite creates is a new cloud, so its
   `EmailCanChange` parameter is `yes`. A stack from an older checkout keeps
   fixed addresses, and has `no` or no value. A checkout from before the
   parameter cannot update a stack that holds `yes`: AWS refuses, and the stack
   rolls back.
2. Create-if-missing a Cognito admin user (per-run password) and sign in through
   the real Cognito + Identity Pool chain.
3. Install cloud-data-server via `cli-install-cloud-data-server` (real Pulumi up:
   DSQL cluster, Lambda, API Gateway).
4. Boot a local-data-server (testkit) pointed at the real cloud.
5. Sign in through the LDS `/auth/tokens` handoff (real Cognito→STS exchange).
6. Install Drive via the real install CLI. Its cloud secret is read back from
   SSM and must differ from the local one: the cloud install creates its own.
7. Install the app under test in the cloud **before** any local install, and
   have the cloud app write an app-private row. Then sign the machine out,
   install the app locally (it works at once; its sync channel does not
   start), sign back in, and assert the channel starts and pulls the row down.
8. Create a record of the app's common-data file type locally, `POST /sync/now`, and
   assert the row + blob landed in the cloud under Drive with the app as origin.
9. Cross-app labels against real DSQL: write, hydrate, reverse query, retract.
   The keys come from the app's manifest, because the broker rejects an
   undeclared key with a 400 and an invented one would fail here rather than at
   the thing the step tests.
10. Re-run the Drive cloud install and assert the cloud secret did not rotate
    and sync still validates.
    - **A deletion and a later write that had not heard of it** (SYNC-550). The
      signed-out machine deletes a photo, the app in the cloud records its
      measurements, and the machine signs in and syncs. The photo must be gone
      on both sides. The only coverage of the record merge on real DSQL.
    - **Rows ahead of bytes, Drive channel.** A photograph and its 320 px
      smaller stand-in lose their local bytes before sync. Both rows must reach
      the cloud anyway, S3 must lack both files, and the cloud's bytes
      watermark must stop below the original. Once the bytes return, both
      files must reach S3 and the watermark must pass both rows. This is the
      only coverage of `_starkeep_byte_coverage` on real DSQL and of the
      cloud's walk against real S3. While a file is owed, the detail route,
      the `stand-in-urls` listing's size summary, `file-url` and the batch
      `file-urls` sign no URL for it and report it as awaiting upload, and
      `/sync/verify` counts it in `filesOwed`. Afterwards every read signs a
      URL that fetches the bytes, and `filesOwed` reads 0. Skipped for an app
      whose common-data file is not an image, since stand-ins exist only for images
      and video.
    - **A file in S3 ahead of the cloud's walk.** The bytes land through the
      cloud's own upload route while the desktop is paused, so no exchange
      moves the watermark. They land in the phone's order. Once the stand-in
      lands, the reads must find it with a real S3 HEAD and serve it while
      the original still reads as awaiting upload, and the watermark must stay
      below the original. Once the original lands, every read serves both.
      Skipped for an app whose common-data file is not an image.
    - **Rows ahead of bytes, the app's own channel.** The same property for an
      app-private file in `_starkeep_sync_records`, through the per-app
      handler and the app's own role. Skipped for an app whose manifest
      declares no private files.
11. Static handler; 12. the app root's trailing-slash spelling is gated (a
    platform limit, pinned so a change is deliberate).
12. The cloud-served `/api/local-data` proxy (list + a write verb).
13. The **negative** case: every app in the cloud registry, probed on both its
    broker mount and its proxy mount with no token, no cookie and no prior state,
    must answer `401`/`403`. It names no app — the list comes from the registry.
14. A valid app signature is not enough; the broker demands an end user too.
15. One URL that answers `200` with a session cookie and `401` without it.
16. A full **browser** journey in real Chromium (Cognito sign-in → upload through
    the live file input → see it), exercising presign → S3 PUT →
    `POST /data/records` end-to-end. This is the only coverage of S3 CORS on a
    real presigned PUT. Skipped for an app that declares no browser surface.
17. The cloud-origin browser upload syncs back **down** to the local data server.
18. The app's JWT-gated route on the gateway **and** through CloudFront (proving
    `Authorization` survives the edge).
19. An app-private row through the cloud `/app-data` plane.
20. Part A: shell + `_immutable` assets through the CloudFront distribution (edge hit).
    Part B: common-data bytes via CloudFront signed URL — edge hit, tamper rejected,
    `apps/*` isolated.
21. The app's own steps (`extraSteps`), if it has any.
    - **The apps an account may use** (`src/entitlement-steps.ts`), for an app
      that declares `accountApps`: an operator takes the app from a member and
      gives it back, and then takes and gives back common data. See the section
      below.
22. A public site over its whole life, for an app that declares one: a
    site-only app is installed with no Lambda, turns its sandbox off and on
    again, changes and drops pages, loses its web app, gains and drops compute,
    drops its site from the manifest and is uninstalled (`src/site-steps.ts`). This is the only
    coverage of the sandbox opt-out's upload on S3, of the two settings' ETags,
    and of CloudFront handing the marker to the response function.
23. Uninstall; assert the app plane is gone but common records survive.
24. Only when the run tears the stack down: reinstall the app, write a row, run
    `scripts/teardown-cloud-apps.sh`, and read the cloud registry. The step fails
    as expected until STA-164 is fixed.

## The apps an account may use (`src/entitlement-steps.ts`)

An operator takes Probe from a member's account. The member's sign-in, open
page, app server, computer, token, job and public link must then be refused,
and all but the job must work again after the operator gives Probe back. The
steps take up to 45 minutes, mostly to wait out the two minutes that each
container keeps an account's apps, and once the fifteen minutes that the cloud
keeps a program's rights.

The steps then invite an account with Probe alone, and clear and tick the
member's "Common data" box. Such an account must keep Probe's own notes, also
through the member's outside program, and get the code `NO_COMMON_DATA` for
records and files of common data.

Two steps check the update of a cloud that already has members. They run only on
a kept-up stack that has Probe installed, and skip on any other. To compare the
code of `main` with a branch, put the stack on `main` first, from a built
checkout of `main`, and then run the branch's journey on the same prefix:

```bash
STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=<prefix> \
  pnpm --dir <main>/e2e-aws exec tsx src/app-cloud-run.ts install --app-dir <main>/test-apps/probe
```

The steps print one `[tier3] account-apps` JSON line before the update and one
after it. Each line holds the durations of ten exchanges after a pause of more
than two minutes and of ten right after those, with cold starts apart, and the
answers to eight sessions that ask for data at once.

## The upgrade from release 1 (`src/common-data-upgrade.test.ts`)

The upgrade suite takes a test stack from release 1's storage layout to the
common data layout, and checks that each record still opens. The suite runs only
when `STARKEEP_AWS_RELEASE_1_DIR` names an installed and built checkout of
release 1, because release 1's own code writes the data that the upgrade meets.

1. Create the checkout once: `git worktree add --detach <dir> 391985a6`, then
   `pnpm install --frozen-lockfile` and `pnpm turbo run build` in it.
2. Put the stack on release 1 from this checkout:

   ```bash
   STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=<prefix> STARKEEP_AWS_RELEASE_1_DIR=<dir> \
     pnpm --filter @starkeep/e2e-aws release-1-stack
   ```

   Release 1's own code brings up the bootstrap stack, the test admin, the cloud
   data server and Drive, and nothing else of release 1's journey runs. The
   command ends with the suite's first-step checks, and says that the stack is
   ready or names each condition that fails. On a cloud that a later release
   already upgraded, it installs nothing and prints the teardown preview. It
   never tears down and reruns safely (`src/release-1-stack.ts`).

3. Run the suite from this checkout, with the prefix of that stack:

   ```bash
   STARKEEP_AWS_TESTS=1 STARKEEP_AWS_TEARDOWN=none \
   STARKEEP_AWS_STACK_PREFIX=<prefix> STARKEEP_AWS_RELEASE_1_DIR=<dir> \
     pnpm --filter @starkeep/e2e-aws test:aws src/common-data-upgrade.test.ts
   ```

A run changes the stack for good. Before another run, tear the stack down and
start again at step 2. The suite stops at its first step when the stack is not on
release 1's layout.

One step stops an update on purpose, once the cloud answers no requests. The next
step is the operator's second update, which takes the hold over and finishes.

A run that stopped after the suite filled the library can continue on the same
stack. Find the cause of the stop first. Then run the command of step 3 with
`STARKEEP_AWS_UPGRADE_CONTINUE=1`: the suite skips the steps that passed, and
reads what it made from `upgrade-journey.json` in the prefix's run state.

The suite calls the code of `starkeep update --platform` through
`src/update-platform.ts`, because the command deploys a hardened cloud data
server, which a test stack's files bucket refuses. A test stack's bucket has no
lifecycle rules and no versions, so the suite does not cover the rule that
deletes old versions of the originals.

## The upgrade of a full database (`src/full-database.test.ts`)

Aurora DSQL allows ten schemas. This suite fills a test stack's database with
empty schemas until DSQL refuses one more, and runs the operator's update. The
suite ends that update's install while tables move, as a computer that loses
power does, and checks that the cloud answers 503. A second update then takes the
hold over and finishes. The suite checks that migration `0003_app_data` freed a
place through the `platform` schema, that every row sits in `app_data`, and that
only the suite's own schemas are left. Then it removes them.

The stack must hold `0002_common_data` and not `0003_app_data`. The upgrade
suite leaves that state when it runs from a checkout that has no `0003_app_data`,
with `STARKEEP_AWS_TEARDOWN=none`. Then run this suite from the newer checkout:

```bash
STARKEEP_AWS_TESTS=1 STARKEEP_AWS_FULL_DATABASE=1 STARKEEP_AWS_TEARDOWN=none \
STARKEEP_AWS_STACK_PREFIX=<prefix> \
  pnpm --filter @starkeep/e2e-aws test:aws src/full-database.test.ts
```

The suite refuses every stack that is not a disposable test stack: the prefix
must start with `sktest`, no deployment on this computer may have it, and the
database must carry the prefix's tag and no deletion protection.

The suite never tears the stack down. The same command continues a run that
stopped: the rows from before the update are kept in `full-database.json` in the
prefix's run state until the suite removed its schemas. After a full run the
stack holds `0003_app_data`, so another run needs a new stack.

The suite looks at the database about ten times a second while tables move. When
the update ends before the suite saw a table on its way, the step that stops the
update fails, and a repeat needs a new stack. The last step wants a sighting of an
app's table in `platform`. When that step alone fails, every other check passed.

## A test cloud for Android emulators (`src/emulator-cloud.test.ts`)

No live cloud accepts an Android emulator's key, because the emulator's key
lives in software and its chain ends at a self-signed root of a Google test
authority, which no live cloud trusts.
A contributor who tests a phone app on an emulator prepares a disposable test
stack for emulators:

```bash
STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=<prefix> \
  pnpm --filter @starkeep/e2e-aws exec tsx src/app-cloud-run.ts install --emulators --app-dir <app>
```

The preparation refuses a stack that is not a disposable test stack, and also a
stack whose database has deletion protection, before any change. It installs
the cloud data server from another build, in which the test tools' list of
proofs (`src/emulator-cloud/phone-proofs.ts`) replaces the cloud's own, then
Drive and the app. It brings up the stack first when none is up, prints the
cloud's address, and never tears down. It writes `emulators.json` in the
prefix's run state with the build's hash and the cloud's address.
`emulatorCloud()` refuses a stack whose broker runs other code than that build.

The next ordinary update of the stack ends the acceptance: the preparation
records its deploy without a fingerprint, so the update deploys the ordinary
build. A journey on the stack, or `app-cloud-run.ts install` without
`--emulators`, is such an update. Keys that an emulator registered then stop
working, and nothing deletes them before the stack's teardown.

The proof trusts a self-signed root named
`CN=Droid Unregistered Device CA, O=Google Test LLC`, with a key in the
emulator's software Keystore. No private key or other secret enters the
repository for it: anyone can make a root with that name. Any account in the
prepared stack's data group can therefore register a key from any computer,
without an emulator, and act as any phone app registered on that stack, for the
account's own library. The root's name and the key's software levels come from
a chain that the emulator image
`google/sdk_gphone64_arm64/emu64a:17/CE2A.260420.051.A2` (Android 17, Google
Play) made on 2026-12-21. An image whose chain ends at another root is refused
with the message for an unknown root.

The suite prepares the stack with Probe, which declares an Android build,
registers and syncs with an emulator's chain that the suite makes itself, and
checks the refusals that do not concern the hardware. It then runs the
operator's update and checks that the registered key no longer syncs and that a
new one no longer registers. The suite never tears the stack down:

```bash
STARKEEP_AWS_TESTS=1 STARKEEP_AWS_EMULATOR_CLOUD=1 \
STARKEEP_AWS_STACK_PREFIX=<prefix> \
  pnpm --filter @starkeep/e2e-aws test:aws src/emulator-cloud.test.ts
```

## Environment contract (`src/env.ts`)

Every cloud suite and command changes a disposable test stack alone: the
journey, the vault rotation suite, the upgrade suites, the custom-domain suite,
`src/app-cloud-run.ts` and `release-1-stack`. A disposable test stack has a
prefix that starts with `sktest`, and neither `~/.starkeep/config.json` nor the
configuration in the folder that `STARKEEP_DIR` names holds the prefix. Any
other prefix stops the run with "This suite changes a disposable test stack
alone." and the reason, before the first AWS call, before the run lock and
before any change to the prefix's run state. A refused run fails and tears
nothing down, whatever `STARKEEP_AWS_TEARDOWN` says
(`src/disposable-stack.ts`).

| Var                           | Default                       | Meaning                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STARKEEP_AWS_TESTS`          | _(unset)_                     | Must be `1` to run; otherwise the suite skips.                                                                                                                                                                                                                                                              |
| `STARKEEP_AWS_APP_DIR`        | _(unset)_                     | The app to run against. Unset selects `test-apps/probe`. A path with no manifest fails the run.                                                                                                                                                                                                             |
| `STARKEEP_AWS_STACK_PREFIX`   | `sktest`                      | The test stack's prefix. A suite refuses a stack that is not disposable (see above).                                                                                                                                                                                                                        |
| `STARKEEP_AWS_FULL_DATABASE`  | _(unset)_                     | `1` runs the suite that upgrades a database with no schema left (see "The upgrade of a full database").                                                                                                                                                                                                     |
| `STARKEEP_AWS_EMULATOR_CLOUD` | _(unset)_                     | `1` runs the suite of a test cloud prepared for emulators (see "A test cloud for Android emulators").                                                                                                                                                                                                       |
| `STARKEEP_AWS_E2E_REGION`     | _(required)_                  | The region of the test stack. Choose one that no live deployment uses (see "The test region").                                                                                                                                                                                                              |
| `STARKEEP_AWS_TEARDOWN`       | `all`                         | What to tear down **after a fully passing run**: `all` → `teardown-bootstrap.sh`; `apps` → `teardown-cloud-data-server.sh`; `none` → keep everything up. Any other value keeps everything up too, with a warning. A run with **any failed step never tears down**, so a broken stack is left for debugging. |
| `STARKEEP_E2E_STATE_DIR`      | `~/.local/state/starkeep-e2e` | The folder that holds each prefix's run state (see "Run state").                                                                                                                                                                                                                                            |
| `HMAC_CACHE_TTL_MS`           | `0` (in this suite)           | Baked into the broker Lambda at install. The suite sets `0` so a just-rotated/revoked app secret isn't served from the broker's cache. Real installs leave it unset → broker keeps its 5-min default.                                                                                                       |

AWS credentials come from the ambient profile/role (the default profile during
development). The runner authenticates the admin user itself and hands the
Cognito-derived temporary credentials to the CLIs via `--non-interactive`.

Turbo sanitizes the environment, so `turbo.json`'s `test:aws` task declares all
of the above (plus the AWS credential vars, and `STARKEEP_DIR` for the region
check) under `passThroughEnv` — without that, the gate var never reaches vitest
and the suite silently skips.

## Run state (`src/run-state.ts`)

Per-prefix state lives in `~/.local/state/starkeep-e2e/<prefix>/`, outside every
checkout, so every worktree that runs a prefix reads the one stack's state.
`STARKEEP_E2E_STATE_DIR` replaces the root folder. A caller that passes
`runStateDir` keeps its state in `<runStateDir>/.run/<prefix>/` (gitignored)
instead. The folder doubles as `STARKEEP_DIR` for the
spawned CLIs **and** the booted LDS — they read and rewrite `config.json` and
share the registry `data.db`, so a dedicated shared dir is what keeps a run from
clobbering the operator's live `~/.starkeep`. This one-dir layout mirrors
production, where config.json and data.db both live under `~/.starkeep`.
`admin.json` (0600) holds the generated test-admin password; it unlocks only the
disposable test stack.

A journey holds its prefix with `run.lock` in the folder, which records the
run's pid and checkout. A second journey on the prefix refuses to start and
names the holder, because its reset of the local node state would delete the
first run's live database. A lock whose process has ended is taken over with a
note. A run takes over a stale lock only while it holds `run.lock.takeover`, so
exactly one of several starting runs wins. A run that ended midway through a
takeover leaves that file behind, and the next run takes it over the same way.

Until STA-324, the state lived in the worktree that last ran the prefix, at
`e2e-aws/.run/<prefix>/`. A run whose new folder holds no `config.json` while
its own checkout's old folder holds one prints the copy command. To move a
kept-up stack's state from any worktree, copy the two files that outlive a run
and leave the old folder alone. The command copies nothing and names the file
when the new folder already holds either file, because a later run wrote newer
state there:

```bash
PREFIX=sktest95
FROM="<worktree>/e2e-aws/.run/$PREFIX"
TO=${STARKEEP_E2E_STATE_DIR:-$HOME/.local/state/starkeep-e2e}/$PREFIX
(
  for f in config.json admin.json; do
    if [ -e "$TO/$f" ]; then echo "Not copying: $TO/$f exists" >&2; exit 1; fi
  done
  mkdir -p "$TO" && cp -p "$FROM/config.json" "$FROM/admin.json" "$TO/"
)
```

A run without the copy still works: it re-seeds `config.json` from the stack
and sets a new admin password.

Before each uninstall of the app under test, the journey reads the app's cloud
function logs, because an uninstall deletes them. The journey prints each error
line since the run began with its function's name, and appends the same report
to `app-logs/<run start>-<app>.log` in the prefix's run state, which no run
start empties (`src/app-logs.ts`).

## Command-line children (`src/cli-process.ts`)

Each installer CLI, teardown script, the update-bootstrap preview and the
custom-domain suite's `starkeep` commands run in their own process group under a
limit below their step's timeout (`INSTALLER_TIMEOUT_MS` and
`TEARDOWN_TIMEOUT_MS` in `src/installers.ts`). A teardown may run 75 minutes,
because a healthy one waits up to 28 minutes for a CloudFront distribution
alone, and the journey's teardown hook allows 90. A call past its limit fails
with the last lines of its output. The harness sends the call's process group
SIGTERM, then SIGKILL after 10 seconds. Pulumi starts its plugins in process
groups of their own and stops them itself on SIGTERM; before a SIGKILL, the
harness finds them by ancestry with `ps` and kills them too. When `ps` is
missing, fails or gives no listing within 5 seconds, the call's failure message
says that such processes may still run. An installer call stopped
midway leaves its Pulumi stack locked, so the next install fails with "the stack
is currently locked". The call's failure message names the command that deletes
the lock; a teardown deletes it too. The journey's `afterAll` stops every group
that still runs, so nothing a timed-out step started outlives the run.

## Cost / time / lifecycle

- **~26 min per full run** against the fixture. A real app adds whatever its own
  build and boot cost — for a Next application, a cold first compile.
  First run is dominated by the cloud-data-server Pulumi up (DSQL cluster
  provisioning); the app install/uninstall add a Pulumi up + destroy each.
- **A passing run tears the whole stack down by default** (`STARKEEP_AWS_TEARDOWN=all`)
  so nothing stale is left behind. To iterate against a warm stack, run with
  `STARKEEP_AWS_TEARDOWN=none`: bootstrap + cloud-data-server + Drive then
  persist between runs (idle ≈ $0), and re-runs reuse the warm stack and the
  orchestrator's step ledger.
- **A failed run never tears down** — the real cloud resources are left up for
  debugging regardless of `STARKEEP_AWS_TEARDOWN`. `bail: 1` stops at the first
  failure, and the next run is idempotent against (and eventually tears down)
  the same disposable stack.

## Gotchas learned bringing this green

- **Two secrets per app.** The ephemeral local-data-server re-mints each app's
  local HMAC secret on every boot, and the cloud install creates a separate one
  in SSM. Steps that stand in for an app's cloud compute (`cloudApp`) sign with
  the SSM secret, read back with ambient credentials; steps against the local
  data server sign with the local one. The uploaded content must be unique per
  run (the cloud dedupes identical content on live rows, otherwise `shipped: 0`).
- **Two auth models.** The broker's data/sync/app-data planes are HMAC-signed
  (app identity); an app's _own_ routes sit behind the gateway's Cognito JWT
  authorizer (user identity, `Authorization: Bearer`).
- **A locally-run app needs its creds file.** admin-web writes
  `app-creds/<appId>.json` (the local secret and `dataServerUrl`) at local
  install; this suite has no admin-web, and the cloud install writes nothing
  locally, so a step that boots the app locally writes the file itself first.
  Without `dataServerUrl`, `@starkeep/app-client` falls back to the production
  port 9820.
- **Playwright must be loaded once.** `src/browser.ts` owns the single instance
  and exports `chromium` plus the sign-in and diagnostic helpers. A consumer
  importing `@playwright/test` out of its own `node_modules` while the harness
  imports core's fails with "Requiring @playwright/test second time".
- **An app's declared vocabulary is read, never copied.** Label keys, the
  app-private table and the JWT route arrive on the `JourneyApp` profile so they
  move with the app's manifest. This suite already spent a run discovering that
  `photos/thumbnail` had become `photos/rendition`; a copy in this repository
  would fail the same way but silently.
- **`/sync/now` needs an app signature** — it is not one of the LDS's
  loopback-exempt paths.
