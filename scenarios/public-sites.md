# Public sites

This file specifies public sites: static websites that a cloud app ships in its bundle and that anyone on the internet can read without signing in. The app developer declares the site's folder in the manifest. The cloud operator sees the publication before the install, installs the app, and finds the site's address in the install output and in admin-web. The visitor reads the site at `https://<deployment>/sites/<appId>/`. A member who is signed in sees the same site as a visitor.

Related files:

- [app-lifecycle.md](app-lifecycle.md): installing, reinstalling, and uninstalling cloud apps, and publishing an app's build files at install.
- [common-data.md](common-data.md): public links to single items, which a visitor also opens without signing in.
- [users-and-access.md](users-and-access.md): the signed-out redirect that sends a visitor of a member's app to its sign-in page.
- [cloud-setup.md](cloud-setup.md): updating the bootstrap stack and reinstalling the cloud data server.

## Reading a public site

```gherkin
@cloud
Scenario: [SITES-001] A visitor reads a public site's home page without signing in
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a visitor reads probe's public site signed out, served from S3"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/journey.ts` "a visitor reads probe's public site signed out, served from S3", tier-3 AWS, cloud; `packages/admin-installer/__tests__/site-paths-function.test.ts`, unit.
  Given a cloud operator installed an app whose manifest declares a public site
  And the visitor holds no account on the deployment
  When the visitor opens "https://<deployment>/sites/<appId>/"
  Then the visitor sees the site's home page
  And no sign-in page appears
```

```gherkin
@cloud
Scenario: [SITES-002] A visitor follows a link to a page in a site's subfolder
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a visitor reads probe's public site signed out, served from S3"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/journey.ts` "a visitor reads probe's public site signed out, served from S3", tier-3 AWS, cloud.
  Given a cloud operator installed an app whose public site holds an "about/" folder with its own home page
  When the visitor opens the site's home page
  And the visitor follows a link to "about/"
  Then the visitor sees the about page
```

```gherkin
@cloud
Scenario Outline: [SITES-003] A visitor who leaves off the trailing slash still lands on the page, with its images
  # Intent: confirmed
  # Review: e2e/tests/public-sites.spec.ts › "a visitor who types /sites/blog lands on /sites/blog/" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: e2e/tests/public-sites.spec.ts › "a visitor who types /sites/blog lands on /sites/blog/"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a visitor reads probe's public site signed out, served from S3"
  # Test: packages/admin-installer/__tests__/site-paths-function.test.ts › "site-paths function > keeps the query string across the redirect"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e/tests/public-sites.spec.ts` "a visitor who types /sites/blog lands on /sites/blog/" and the tests beside it, tier-2 end-to-end, drive a browser through every address, with script and without it; `e2e-aws/src/journey.ts` "a visitor reads probe's public site signed out, served from S3", tier-3 AWS, cloud, checks the live redirect, page and image.
  # Note: The site's root answers a redirect. A folder deeper in the site answers a small page at its bare name that moves the browser, so the move needs script or a meta refresh. A name the site holds as a file loads that file, whatever its name (SITES-020).
  Given a cloud operator installed an app whose public site holds an "about/" folder with a page that shows an image by a relative link
  When the visitor types "<address>" into the browser
  Then the browser moves to "<lands on>"
  And the visitor sees the page with its image

  Examples:
    | address                                   | lands on                                     |
    | https://<deployment>/sites/<appId>                | https://<deployment>/sites/<appId>/                |
    | https://<deployment>/sites/<appId>/about          | https://<deployment>/sites/<appId>/about/          |
    | https://<deployment>/sites/<appId>?ref=mail       | https://<deployment>/sites/<appId>/?ref=mail       |
    | https://<deployment>/sites/<appId>/about?ref=mail | https://<deployment>/sites/<appId>/about/?ref=mail |
```

```gherkin
@cloud
Scenario: [SITES-020] A visitor opens a file whose name has no extension
  # Intent: confirmed
  # Test: e2e/tests/public-sites.spec.ts › "a visitor sees the contents of a file whose name has no extension"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a visitor reads probe's public site signed out, served from S3"
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "collectStaticAssets: public site > serves a file whose name has no extension as itself"
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "collectStaticAssets: public site > types a site file by its name, and by its contents when the name has no extension"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/journey.ts` "a visitor reads probe's public site signed out, served from S3", tier-3 AWS, cloud, checks the type.
  # Note: Flutter's web build loads `assets/NOTICES` for its licenses page. An edge that already holds a file keeps its old content type when a platform update changes the type and the file's bytes stay the same, because the file's validator does not change.
  Given a cloud operator installed an app whose public site holds a file named "NOTICES"
  When the visitor opens "https://<deployment>/sites/<appId>/NOTICES"
  Then the visitor sees the file's contents
```

```gherkin
@cloud
Scenario: [SITES-004] A visitor who opens a page the site does not have sees a not-found answer
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a visitor reads probe's public site signed out, served from S3"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/journey.ts` "a visitor reads probe's public site signed out, served from S3", tier-3 AWS, cloud asks for `missing.html`.
  Given a cloud operator installed an app whose public site has no "missing.html"
  When the visitor opens "https://<deployment>/sites/<appId>/missing.html"
  Then the browser shows a "404 Not Found" answer
```

```gherkin
@cloud
Scenario: [SITES-019] A visitor sees the platform's plain not-found answer, not the site's own page
  # Intent: confirmed
  # Suboptimal: A site should be able to show its own not-found page. CloudFront's error pages apply to the whole deployment, so a per-site page needs a function on the origin's response.
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a page the site does not have answers the platform's 404, not the site's own"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/site-steps.ts` "a page the site does not have answers the platform's 404, not the site's own", tier-3 AWS, cloud.
  Given a cloud operator installed an app whose public site holds a "404.html" page
  When the visitor opens a page the site does not have
  Then the browser shows the storage service's plain "404 Not Found" answer
  And the site's own "404.html" does not appear
```

```gherkin
@cloud
Scenario: [SITES-005] A signed-in member sees the same public site as a visitor
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a visitor reads probe's public site signed out, served from S3"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/journey.ts` "a visitor reads probe's public site signed out, served from S3", tier-3 AWS, cloud, fetches the home page with a member's session cookie and expects the visitor's exact page.
  Given a member is signed in to the deployment's cloud apps in a browser
  And a cloud operator installed an app whose manifest declares a public site
  When the member opens "https://<deployment>/sites/<appId>/"
  Then the member sees the same home page a visitor sees
  And the page shows none of the member's data
```

```gherkin
@cloud
Scenario: [SITES-006] Visits to a public site run none of the deployment's app code
  # Intent: confirmed
  # Review: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "/sites/* — public sites" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "/sites/* — public sites > serves public sites from the app assets bucket, so no visit reaches Lambda"
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "/sites/* — public sites > runs the site-paths and site-headers functions, not the signed-out redirect"
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "/sites/* — public sites > reaches a site's _static/x.html only through /sites/*"
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "/sites/* — public sites > reaches a site's docs/_immutable/x.html only through /sites/*"
  # Result: passing since 2026-12-03 (unit, f754629c)
  # Coverage: partial. The tier-3 public-site step asserts that S3 answered each visit, and `packages/admin-installer/__tests__/cloudfront-distribution.test.ts` "/sites/\* — public sites", unit, checks the behavior targets the bucket. No test measures members' apps under a burst of visitors.
  Given a cloud operator installed an app whose manifest declares a public site
  When many visitors read the site at the same moment
  Then the AWS console shows no Lambda invocation for any of the visits
  And members' cloud apps answer as quickly as before the visits
```

## Keeping a public site apart from members' apps

A browser treats a public site's pages as a website of their own, although they share the deployment's address with members' cloud apps. An app developer can turn this off for a site that needs the browser's storage.

```gherkin
@cloud
Scenario: [SITES-022] A public site's script cannot act as a member who opens the site
  # Intent: confirmed
  # Review: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "/sites/* — public sites" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: e2e/tests/public-sites.spec.ts › "a site's script cannot act as the member who opens the site"
  # Test: e2e/tests/public-sites.spec.ts › "a site's background request carries no sign-in"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a visitor reads probe's public site signed out, served from S3"
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "/sites/* — public sites > reaches a site's _static/x.html only through /sites/*"
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "/sites/* — public sites > reaches a site's docs/_immutable/x.html only through /sites/*"
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "app build output — served from the app assets bucket > names only the two reserved prefixes under /apps/"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e/tests/public-sites.spec.ts` "a site's script cannot act as the member who opens the site" and "a site's background request carries no sign-in", tier-2 end-to-end, drive a browser through the attack; `packages/admin-installer/__tests__/site-headers-function.test.ts`, unit; `e2e-aws/src/journey.ts` "a visitor reads probe's public site signed out, served from S3", tier-3 AWS, cloud, checks that the deployment sends the header. `packages/admin-installer/__tests__/cloudfront-distribution.test.ts` "reaches a site's %s only through /sites/\*", unit, and the same tier-3 step check that no address under "/apps/" serves a site's page from a folder named "\_static" or "\_immutable".
  Given a cloud operator installed an app whose public site runs a script
  And a member is signed in to the deployment's cloud apps in a browser
  When the member opens the site in that browser
  Then the site's script cannot read anything members' cloud apps keep in the browser
  And the site's script cannot read any of the member's data from a cloud app
  And a background request the site's script sends to a cloud app does not carry the member's sign-in
```

```gherkin
@cloud
Scenario: [SITES-026] A public site's page loads its own scripts and data, and opens links and downloads
  # Intent: confirmed
  # Test: e2e/tests/public-sites.spec.ts › "a site's page loads its own module and data, opens a link and saves a download"
  # Result: passing since 2026-12-03 (e2e, f754629c)
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/site-headers-function.test.ts`, unit.
  Given a cloud operator installed an app whose public site's page loads a script module and a data file from the site
  And the page links to another website in a new tab and offers a file to download
  When a visitor opens the page
  Then the page shows the data
  And the link opens the other website, which keeps its own storage and sign-in
  And the download saves the file
```

```gherkin
@cloud
Scenario: [SITES-027] A public site's page cannot keep anything in the browser
  # Intent: confirmed
  # Test: e2e/tests/public-sites.spec.ts › "a site's page cannot keep anything in the browser, and the rest works"
  # Result: passing since 2026-12-03 (e2e, f754629c)
  # Note: A site that needs the browser's storage turns the sandbox off (SITES-028).
  Given a cloud operator installed an app whose public site's script writes to the browser's storage
  When a visitor opens the site
  Then the browser refuses the write
  And the rest of the page works
```

```gherkin
@cloud
Scenario: [SITES-028] A public site that turns the sandbox off can use the browser's storage
  # Intent: confirmed
  # Suboptimal: A site with storage should run on its own hostname, so its script cannot reach members' apps. STA-114 tracks a separate hostname for sites.
  # Test: e2e/tests/public-sites.spec.ts › "a site that turns the sandbox off keeps storage between visits"
  # Test: e2e/tests/public-sites.spec.ts › "a site that turns the sandbox off can call a member's app as the member"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > turning the sandbox off reaches a visitor who holds the sandboxed page"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/site-steps.ts` "turning the sandbox off reaches a visitor who holds the sandboxed page", tier-3 AWS, cloud; `packages/admin-installer/__tests__/site-headers-function.test.ts` and `packages/admin-installer/__tests__/static-assets.test.ts`, unit.
  Given a cloud operator installed an app whose manifest sets the public site's "sandbox" to false
  When a visitor opens the site and the site's script writes to the browser's storage
  Then the script reads the value back when the visitor opens the site again
  And the site's script can call members' cloud apps as a member who opens the site
```

```gherkin
@cloud
Scenario: [SITES-029] Turning the sandbox back on reaches visitors who already hold the page
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > turning the sandbox back on reaches a visitor who holds the unsandboxed page"
  # Test: e2e/tests/public-sites.spec.ts › "a site's script cannot act as the member who opens the site"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/site-steps.ts` "turning the sandbox back on reaches a visitor who holds the unsandboxed page", tier-3 AWS, cloud, revalidates the page the visitor holds and reads the sandbox header; `e2e/tests/public-sites.spec.ts` "a site's script cannot act as the member who opens the site", tier-2 end-to-end, shows what the header does.
  # Note: A service worker that the site registered while the sandbox was off keeps answering for the site until the visitor clears the site's data.
  Given a cloud operator installed an app whose manifest sets the public site's "sandbox" to false
  And a visitor opened the site in a browser that keeps a copy of the page
  And the app developer removed "sandbox" from the manifest and changed no file of the site
  When the cloud operator reinstalls the app
  And the visitor opens the site in the same browser a minute later
  Then the site's script cannot read anything members' cloud apps keep in the browser
```

## Installing an app with a public site

```gherkin
@cloud
Scenario: [SITES-007] A cloud operator sees before installing that the app publishes a public website
  # Intent: confirmed
  # Review: apps/admin-web/__tests__/consent-cli-parity.test.tsx › "the consent dialog and the terminal install say the same words" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: apps/admin-web/__tests__/consent-cli-parity.test.tsx › "the consent dialog and the terminal install say the same words > for a public website"
  # Result: passing since 2026-12-03 (unit, f754629c)
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/public-site-consent.test.ts`, unit.
  # Note: A local install of the same app shows no such section (SITES-023), so the cloud install of a locally approved app opens the dialog too (APP-LIFE-311).
  Given an app's manifest declares a public site
  When the cloud operator opens the app's install dialog in admin-web
  Then the dialog shows a "Public website" section
  And the section says that the app, when installed in the cloud, publishes a website at "/sites/<appId>/" that anyone on the internet can read without signing in
```

```gherkin
@cloud
Scenario: [SITES-024] A redeploy whose manifest adds a public site asks the cloud operator again
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app with a public site > asks before a redeploy whose manifest adds a public site"
  # Result: passing since 2026-12-03 (unit, f754629c)
  Given a cloud operator installed an app whose manifest declared no public site
  And the app developer added a public site to the manifest
  When the cloud operator chooses "Redeploy" on the app's card in admin-web
  Then the install dialog opens with a "Public website" section
  And nothing deploys until the cloud operator approves
```

```gherkin
@cloud
Scenario: [SITES-030] A cloud operator sees before installing that a public site turns the sandbox off
  # Intent: confirmed
  # Review: apps/admin-web/__tests__/consent-cli-parity.test.tsx › "the consent dialog and the terminal install say the same words" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: apps/admin-web/__tests__/consent-cli-parity.test.tsx › "the consent dialog and the terminal install say the same words > for a public website with its sandbox off"
  # Result: passing since 2026-12-03 (unit, f754629c)
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/public-site-consent.test.ts`, unit.
  Given an app's manifest declares a public site and sets its "sandbox" to false
  When the cloud operator opens the app's install dialog in admin-web
  Then the "Public website" section says the site's scripts can reach the other apps of a member who opens the site
```

```gherkin
@cloud
Scenario: [SITES-031] A redeploy whose manifest turns the sandbox off asks the cloud operator again
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app with a public site > asks before a redeploy whose manifest turns a public site's sandbox off"
  # Result: passing since 2026-12-03 (unit, f754629c)
  Given a cloud operator installed an app whose manifest declared a public site
  And the app developer set the public site's "sandbox" to false
  When the cloud operator chooses "Redeploy" on the app's card in admin-web
  Then the install dialog opens with a "Public website" section
  And nothing deploys until the cloud operator approves
```

```gherkin
@cloud
Scenario: [SITES-008] The cloud install prints the site's address and checks that it answers
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > installs a site-only app: its site answers, and the app has no Lambda"
  # Test: packages/admin-installer/__tests__/public-site-probe.test.ts › "probePublicSite > reports the site's address and that it answered"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/site-steps.ts` "installs a site-only app: its site answers, and the app has no Lambda", tier-3 AWS, cloud, reads the install output.
  Given an app's manifest declares a public site
  When the cloud operator runs the app's cloud install
  Then the install output names the site's address "https://<deployment>/sites/<appId>/"
  And the install output reports that the address answered
```

```gherkin
@cloud
Scenario: [SITES-009] A cloud operator sees which installed cloud apps publish a public site
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app with a public site > links the installed app's public site, and no other app's tile shows one"
  # Result: passing since 2026-12-03 (unit, f754629c)
  Given a cloud operator installed an app whose manifest declares a public site
  And the cloud operator installed another app without one
  When the cloud operator opens the Cloud section of the admin-web dashboard
  Then the card of the app with a site shows a "Public site" link to "https://<deployment>/sites/<appId>/"
  And the other app's card shows no such link
```

```gherkin
@cloud
Scenario: [SITES-025] A site-only app's card links its public site and no app
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app with a public site > gives a site-only app a web tile that links only the site"
  # Result: passing since 2026-12-03 (unit, f754629c)
  Given a cloud operator installed an app whose manifest declares a public site and no compute
  When the cloud operator opens the Cloud section of the admin-web dashboard
  Then the app's card shows a "Public site" link
  And the card shows no "Open" link, because the app has no page under "/apps/"
```

```gherkin
@cloud
Scenario: [SITES-014] A site-only app installs without any Lambda
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > installs a site-only app: its site answers, and the app has no Lambda"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > installs a site-only app with no exec role, bundle or compute stack"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/site-steps.ts` "installs a site-only app: its site answers, and the app has no Lambda", tier-3 AWS, cloud.
  Given an app's manifest declares a public site and no compute
  When the cloud operator runs the app's cloud install
  Then the install finishes
  And the visitor reads the site at "https://<deployment>/sites/<appId>/"
  And the AWS console shows no Lambda function for the app
```

```gherkin
@cloud
Scenario: [SITES-039] A site-only app answers only on the cloud's main address, on a cloud that gives apps their own addresses
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/set-cloud-app-address.test.ts › "setCloudAppAddressOp > refuses an own address for a site-only app, and writes nothing (SITES-039)"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > keeps a site-only app on the shared address, and moves one that dropped its compute there (SITES-039)"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "on an app's own address (CLOUD-RUN-078) > answers 404 on a shared-address app's name for anything but a navigation to its pages"
  # Result: passing since 2026-12-04 (unit, c8e5303e)
  # Coverage: partial. `packages/admin-installer/__tests__/operations/install-cloud-app.test.ts` › "a site-only app (SITES-039)", `packages/admin-installer/__tests__/operations/set-cloud-app-address.test.ts` › "refuses an own address for a site-only app, and writes nothing (SITES-039)", `packages/admin-installer/__tests__/own-address-sync.test.ts` › "keeps a site-only app on the shared address, and moves one that dropped its compute there (SITES-039)" and `apps/admin-web/__tests__/cloud-apps-section.test.tsx` › "a site-only app (SITES-039)" (unit, cloud). `packages/admin-installer/__tests__/edge-router.test.ts` › "answers 404 on a shared-address app's name for anything but a navigation to its pages" covers the "not found" answer on the app's name. No tier-3 test installs a site-only app on a custom domain.
  # Note: A site-only app has no pages under "/apps/", and a public site answers on the main address only (CLOUD-RUN-078), so an own address would serve nothing. A reinstall whose manifest drops the app's compute moves the app back to the shared address. Its own-address choice stays recorded and applies again once the manifest declares compute.
  Given the cloud answers on the custom domain "cloud.example.com"
  And "blog"'s manifest declares a public site and no compute
  When the cloud operator installs "blog" in the cloud
  Then the install dialog offers no "Own address" setting, and the app's card offers no "Use own address"
  And "starkeep install blog --cloud --own-address" and "starkeep update blog --cloud --own-address" refuse with "blog has only a public site, which answers on the main address."
  And the visitor reads the site at "https://cloud.example.com/sites/blog/"
  And "https://blog.cloud.example.com/" shows a "not found" page
```

```gherkin
@cloud
Scenario: [SITES-015] An install on a cloud data server that predates public sites warns and names the update
  # Intent: confirmed
  # Review: The migration could not match packages/admin-installer/__tests__/public-site-probe.test.ts › "names the bootstrap update and the cloud data server reinstall" to one test; add the test line or correct the coverage. The scenario was graded partial coverage, but the migration found no test it could cite.
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/public-site-probe.test.ts` "names the bootstrap update and the cloud data server reinstall", unit. No test runs the install against an outdated deployment.
  Given the cloud operator updated the bootstrap stack since public sites arrived and did not reinstall the cloud data server
  And an app's manifest declares a public site
  When the cloud operator runs the app's cloud install
  Then the install output warns that the site's address does not answer
  And the warning tells the cloud operator to update the bootstrap stack, then reinstall the cloud data server, then install the app again
```

```gherkin
@cloud
Scenario: [SITES-036] An install on a bootstrap stack that predates public sites stops and names the update
  # Intent: confirmed
  # Review: packages/admin-installer/__tests__/static-assets.test.ts › "uploadStaticAssets" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "uploadStaticAssets > names the bootstrap update when the boundary denies the site (unsandboxed: undefined)"
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "uploadStaticAssets > names the bootstrap update when the boundary denies the site (unsandboxed: true)"
  # Result: passing since 2026-12-03 (unit, f754629c)
  # Coverage: partial. `packages/admin-installer/__tests__/static-assets.test.ts` "names the bootstrap update when the boundary denies the site (unsandboxed: %s)", unit, with S3 faked. No test runs the install against an outdated deployment.
  Given the cloud operator did not update the bootstrap stack since public sites arrived
  And an app's manifest declares a public site
  When the cloud operator runs the app's cloud install
  Then the install stops with an error that tells the cloud operator to update the bootstrap stack, then reinstall the cloud data server, then install the app again
  And no address on the internet serves the site
```

## Updating and removing a public site

```gherkin
@cloud
Scenario: [SITES-010] A visitor sees an updated site soon after the cloud operator reinstalls the app
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a reinstall shows the new version and drops the page it removed"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/site-steps.ts` "a reinstall shows the new version and drops the page it removed", tier-3 AWS, cloud.
  Given a cloud operator installed an app whose public site's home page reads "Version one"
  And the app developer changed the home page to read "Version two"
  When the cloud operator reinstalls the app
  And a visitor opens the site's home page a minute later
  Then the visitor sees "Version two"
```

```gherkin
@cloud
Scenario: [SITES-011] A page the new version removed no longer loads
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a reinstall shows the new version and drops the page it removed"
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "uploadStaticAssets > drops a site page the new deployment removed at once, unlike build files"
  # Result: passing since 2026-12-07 (aws, 88dacd6c)
  # Note: Coverage before the migration: `e2e-aws/src/site-steps.ts` "a reinstall shows the new version and drops the page it removed", tier-3 AWS, cloud.
  Given a cloud operator installed an app whose public site holds "old.html"
  And the app developer removed "old.html" from the site
  When the cloud operator reinstalls the app
  And a visitor opens "https://<deployment>/sites/<appId>/old.html" a minute later
  Then the browser shows a "404 Not Found" answer
```

```gherkin
@cloud
Scenario Outline: [SITES-012] A site disappears when the cloud operator uninstalls its app
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > removing the web app alone takes the site down, and an install brings it back"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > uninstalls the site-only app"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > uninstalls probe: app plane gone, common records persist"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "uninstall > empties the site's files on uninstalling a site-only app"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "uninstall > empties the app's files and compute even when the stored manifest declares neither"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "uninstall > empties the site's files on removing a site-only app's web app alone"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "uninstall > removes the site again when the web app alone goes after a failed removal and a reinstall"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "the web app's address (STA-95, STA-409) > removes the site and drops the app from the map when the web app alone goes and CloudFront refuses its first call"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "uninstall > hands the bundle deletion an opener that assumes install-infra once per hop on each call"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "uninstall > hands the site deletion an opener that assumes install-infra once per hop on each call"
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "deleting the app's served files while IAM propagates the temp policy (STA-312) > removes the build files and the site on a new session when S3 refuses the first one"
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "deleting the app's served files while IAM propagates the temp policy (STA-312) > removes the build files and the site on a new session when S3 refuses the first session's deletes"
  # Test: packages/admin-installer/__tests__/s3-retry.test.ts › "deleteAppArtifactsObjects while IAM propagates the temp uninstall policy (STA-312) > deletes the bundle when S3 refuses the first calls"
  # Test: packages/admin-installer/__tests__/s3-retry.test.ts › "deleteAppArtifactsObjects while IAM propagates the temp uninstall policy (STA-312) > takes a new install-infra session after each refusal"
  # Result: passing since 2026-12-16 (unit, f1ee0bef)
  # Note: Coverage before the migration: `e2e-aws/src/site-steps.ts` "removing the web app alone takes the site down, and an install brings it back" and "uninstalls the site-only app", tier-3 AWS, cloud; `e2e-aws/src/journey.ts` "uninstalls probe: app plane gone, common records persist", tier-3 AWS, cloud.
  Given a cloud operator installed an app whose manifest declares a public site
  When the cloud operator runs "<command>"
  And a visitor opens the site's home page a minute later
  Then the browser shows a "404 Not Found" answer

  Examples:
    | command                           |
    | starkeep uninstall <appId> --cloud |
    | starkeep uninstall <appId> --web   |
```

```gherkin
@cloud
Scenario: [SITES-013] A site disappears when a reinstall's manifest no longer declares it
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a reinstall whose manifest drops the site takes it down"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > deletes the site's files when a reinstall's manifest drops the site"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > deletes the site when a site-only app's manifest drops it"
  # Result: passing since 2026-12-07 (aws, 02b449fc)
  # Note: Coverage before the migration: `e2e-aws/src/site-steps.ts` "a reinstall whose manifest drops the site takes it down", tier-3 AWS, cloud, for a site-only app; `packages/admin-installer/__tests__/orchestrator.test.ts` "deletes the site's files when a reinstall's manifest drops the site" and "deletes the site when a site-only app's manifest drops it", unit, for an app with compute and one without.
  Given a cloud operator installed an app whose manifest declares a public site
  And the app developer removed the public site from the manifest
  When the cloud operator reinstalls the app
  And a visitor opens the site's home page a minute later
  Then the browser shows a "404 Not Found" answer
```

```gherkin
@cloud
Scenario Outline: [SITES-032] A site that an app's manifest no longer declares disappears at the app's next install, whatever the install adds
  # Intent: confirmed
  # Review: packages/admin-installer/__tests__/orchestrator.test.ts › "install" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > deletes a dropped site on an install of [ 'mobile' ], and keeps the web app's build files"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > deletes a dropped site on an install of [], and keeps the web app's build files"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > deletes a dropped site whose upload failed"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > deletes a dropped site after the mobile app was uninstalled on its own"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > deletes a dropped site on a rerun after the delete failed"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > deletes a dropped site after a web install that had no bundle"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > empties the app's files after the compute stack, whatever the last install recorded"
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "deletePublicSiteFiles > removes the app's site, and neither its build files nor another app's site"
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "deleting the app's served files while IAM propagates the temp policy (STA-312) > removes the site alone on a new session when S3 refuses the first one"
  # Result: passing since 2026-12-03 (unit, f754629c)
  # Coverage: partial. `packages/admin-installer/__tests__/orchestrator.test.ts` "deletes a dropped site on an install of $surfaces, and keeps the web app's build files", "deletes a dropped site whose upload failed", "deletes a dropped site after the mobile app was uninstalled on its own", "deletes a dropped site on a rerun after the delete failed", "deletes a dropped site after a web install that had no bundle" and "empties the app's files after the compute stack, whatever the last install recorded", unit, with the steps faked; `packages/admin-installer/__tests__/static-assets.test.ts` "removes the app's site, and neither its build files nor another app's site" and "removes the site alone on a new session when S3 refuses the first one", unit, with S3 faked. No tier-3 run installs an app with a mobile build.
  Given a cloud operator installed an app whose manifest declares compute, a mobile app and a public site
  And the app developer removed the public site from the manifest
  And <earlier install>
  When the cloud operator runs "<command>"
  And a visitor opens the site's home page a minute later
  Then the browser shows a "404 Not Found" answer
  And members' web app still loads

  Examples:
    | earlier install                                               | command                           |
    | no install ran since                                          | starkeep install <appId> --mobile |
    | an install of the changed app failed before it finished       | starkeep install <appId> --web    |
    | the cloud operator ran "starkeep install <appId> --mobile"    | starkeep install <appId> --web    |
```

```gherkin
@cloud @mobile
Scenario Outline: [SITES-038] Installing an app's mobile app waits for no infrastructure permission when no public site needs removing
  # Intent: confirmed
  # Review: packages/admin-installer/__tests__/orchestrator.test.ts › "install" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > attaches no infra policy on an install of [ 'mobile' ] for an app that never published a site"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > attaches no infra policy on an install of [] for an app that never published a site"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > attaches no infra policy on a mobile install beside a web app with build files"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > attaches no infra policy once a mobile install removed the dropped site"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > attaches no infra policy once a web install removed the dropped site"
  # Result: passing since 2026-12-03 (unit, f754629c)
  # Coverage: partial. `packages/admin-installer/__tests__/orchestrator.test.ts` "attaches no infra policy on an install of $surfaces for an app that never published a site", "attaches no infra policy on a mobile install beside a web app with build files" and "attaches no infra policy once a $removedBy install removed the dropped site", unit, with the steps faked. No tier-3 run installs an app with a mobile build.
  # Note: An install that has a dropped site to remove still waits for the permission (SITES-032).
  Given an app's manifest declares a mobile app and no public site
  And <earlier install>
  When the cloud operator runs "starkeep install <appId> --mobile"
  Then the install finishes
  And the AWS account's activity log shows no permission added to the deployment's install-infra role

  Examples:
    | earlier install                                                                        |
    | no install of the app ever published a public site                                     |
    | the cloud operator installed the app's web app, which has build files and never a site |
    | an earlier install removed a public site that the app's manifest had dropped           |
```

```gherkin
@cloud
Scenario: [SITES-033] An app with compute off publishes its site and nothing else
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "collectStaticAssets: public site > publishes no handler's files for an app with compute off"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > uploads no handler's files for an app with compute off"
  # Result: passing since 2026-12-03 (unit, f754629c)
  # Coverage: partial. No test installs such an app and asks for the handler's files.
  Given an app's manifest turns compute off, declares a handler with build files, and declares a public site
  When the cloud operator runs the app's cloud install
  Then the visitor reads the site at "https://<deployment>/sites/<appId>/"
  And no address under "https://<deployment>/apps/<appId>/" serves the handler's build files
```

```gherkin
@cloud
Scenario: [SITES-034] Every public site disappears when the cloud operator removes every cloud app
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-cloud-apps-script.test.ts › "teardown-cloud-apps.sh > removes every public site, and leaves the other deployment's"
  # Test: packages/admin-installer/__tests__/teardown-cloud-apps-script.test.ts › "teardown-cloud-apps.sh > removes a public site that outlived its app"
  # Result: passing since 2026-12-03 (unit, f754629c)
  # Coverage: partial. `packages/admin-installer/__tests__/teardown-cloud-apps-script.test.ts` "removes every public site, and leaves the other deployment's" and "removes a public site that outlived its app", unit, against a stubbed AWS CLI. No tier-3 run removes the apps of a deployment that holds a site.
  Given a cloud operator installed an app whose manifest declares a public site
  When the cloud operator runs "scripts/teardown-cloud-apps.sh"
  And a visitor opens the site's home page a minute later
  Then the browser shows a "404 Not Found" answer
  And the site stays gone when the cloud operator installs a cloud data server on the same bootstrap stack later
```

```gherkin
@cloud
Scenario: [SITES-021] A reinstall whose manifest drops compute and keeps the site removes the app's Lambda
  # Intent: confirmed
  # Review: The migration could not match packages/admin-installer/__tests__/orchestrator.test.ts › "a manifest that drops compute" to one test; add the test line or correct the coverage.
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a reinstall whose manifest drops compute removes the Lambda and keeps the site"
  # Result: failing since 2026-12-16 (aws, e6633c62): test 1 fails: Error: cli-install-app probe-site --app-dir /tmp/starkeep-probe-site-u1gVXR exited with code 1
  # Note: Coverage before the migration: `e2e-aws/src/site-steps.ts` "a reinstall whose manifest drops compute removes the Lambda and keeps the site", tier-3 AWS, cloud; `packages/admin-installer/__tests__/orchestrator.test.ts` "a manifest that drops compute", unit.
  # Note: An app that drops compute and has no site loses its Lambda the same way, and its web app then no longer shows as installed. Turning compute back on and reinstalling brings the app back.
  Given a cloud operator installed an app whose manifest declares compute and a public site
  And the app developer removed compute from the manifest
  When the cloud operator reinstalls the app
  Then the visitor still reads the site
  And "https://<deployment>/apps/<appId>/" no longer answers with the app
  And the AWS console shows no Lambda function for the app
```

```gherkin
@cloud
Scenario: [SITES-037] A reinstall whose manifest drops compute removes the app's Lambda after the mobile app was uninstalled
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > a manifest that drops compute > removes the Lambda after the mobile app was uninstalled on its own"
  # Test: packages/admin-installer/__tests__/integration/registry-pglite.test.ts › "the registry's surfaces > clears one operation's ledger alone and keeps the other's"
  # Result: passing since 2026-12-03 (integration, f754629c)
  # Coverage: partial. `packages/admin-installer/__tests__/orchestrator.test.ts` "removes the Lambda after the mobile app was uninstalled on its own", unit, with the steps faked; No tier-3 run installs an app with a mobile build.
  Given a cloud operator installed an app whose manifest declares compute, a mobile app and a public site
  And the cloud operator ran "starkeep uninstall <appId> --mobile"
  And the app developer removed compute from the manifest
  When the cloud operator reinstalls the app's web app
  Then the visitor still reads the site
  And "https://<deployment>/apps/<appId>/" no longer answers with the app
  And the AWS console shows no Lambda function for the app
```

## Declaring a public site

```gherkin
@cloud
Scenario: [SITES-016] A manifest that declares a site but no cloud target is refused
  # Intent: confirmed
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "public site > refuses a site on an app with no cloud install"
  # Result: passing since 2026-12-03 (unit, f754629c)
  Given an app developer's manifest declares a public site
  And the manifest's targets omit "cloud"
  When the app developer validates the manifest
  Then validation fails with an error that says a public site is published only from the cloud
```

```gherkin
@cloud
Scenario Outline: [SITES-017] A bundle without a usable site folder is refused before the install changes anything
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "collectStaticAssets: public site > refuses a bundle without the site's folder"
  # Test: packages/admin-installer/__tests__/static-assets.test.ts › "collectStaticAssets: public site > refuses a site without index.html"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > refuses a site bundle without index.html before any step"
  # Result: passing since 2026-12-03 (unit, f754629c)
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/orchestrator.test.ts` "refuses a site bundle without index.html before any step", unit, with the steps faked.
  Given an app developer's manifest declares a public site in the folder "site"
  And the app's bundle <problem>
  When the cloud operator runs the app's cloud install
  Then the install stops with an error that names <named>
  And the deployment holds nothing new from the install

  Examples:
    | problem                                    | named                        |
    | has no "site" folder                       | the missing folder           |
    | has a "site" folder without "index.html"   | the missing home page        |
```

```gherkin
@cloud
Scenario: [SITES-035] A manifest whose site shares a folder with a handler's build files is refused
  # Intent: confirmed
  # Review: packages/admin-manifest/__tests__/validate.test.ts › "public site" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "public site > refuses a site in "dist" beside a handler's assets in "dist""
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "public site > refuses a site in "dist/site" beside a handler's assets in "dist""
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "public site > refuses a site in "dist" beside a handler's assets in "dist/assets""
  # Result: passing since 2026-12-03 (unit, f754629c)
  Given an app developer's manifest declares a public site and a handler with build files
  And one of the two folders is the other, or holds it
  When the app developer validates the manifest
  Then validation fails with an error that names both folders and says a public site needs a folder of its own
```

```gherkin
@local
Scenario: [SITES-018] A local install of an app with a site publishes nothing
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cli-install-app-local.test.ts › "cli:install-app-local > shows no cloud-only line for an app with a site, jobs and an offline copy, and publishes nothing"
  # Result: passing since 2026-12-09 (unit, 3a919e44)
  # Coverage: partial. `packages/admin-installer/__tests__/cli-install-app-local.test.ts` "shows no cloud-only line for an app with a site, jobs and an offline copy, and publishes nothing", unit, checks that the install registers the app with the computer's data server alone. No test runs the app afterward.
  Given an app's manifest declares a public site and targets both a computer and the cloud
  When the local operator installs the app on a computer
  Then the app runs on the computer as any local app does
  And no address on the internet serves the site
```

```gherkin
@local
Scenario: [SITES-023] A local install of an app with a site says nothing about the site, because only a cloud install publishes it
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cli-install-app-local.test.ts › "cli:install-app-local > shows no cloud-only line for an app with a site, jobs and an offline copy, and publishes nothing"
  # Test: apps/admin-web/__tests__/consent-cli-parity.test.tsx › "the local install's dialog > shows no public website, background jobs or offline copy"
  # Result: passing since 2026-12-09 (unit, 3a919e44)
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/public-site-consent.test.ts`, unit.
  # Note: The cloud install of the same app asks again and shows the "Public website" line, a locally approved app included (SITES-007, APP-LIFE-311). Reversed on the owner's answer to F13a (2026-12-05).
  Given an app's manifest declares a public site and targets both a computer and the cloud
  When the local operator runs "starkeep install <appId> --local"
  Then the install prompt shows no "Public website" line
```
