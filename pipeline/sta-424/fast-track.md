# STA-424 fast track: file responses run no script

This document covers steps 1 to 3 of STA-424 and STA-181: requirements, scenarios and the implementation plan. The developer-operator's findings of 2026-12-18 (outside the repository) hold the full investigation. Every code reference below was re-read on this branch, whose code matches `origin/main` at 35761848.

## Problems

1. A member who opens a common-data file link on a cloud deployment can have script in the file run on the deployment's main address. Shared-address cloud apps also run on that address, so the script acts with the member's sign-in to those apps. Evidence: the `common-data/*` behaviour in `packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts` (section "Part B") carries no response headers policy and no viewer-response function, so the edge returns the file under the type its uploader stored. In the local browser check (section "Browser check"), an HTML file and an SVG file served under their own types ran script in Chrome 159, Chromium 158, Firefox 159 and WebKit 27.2, and the script read the stand-in app cookie. No one opened a planted file on a deployment.
2. A file link from the `file-url` and `file-urls` routes works for as long as the asking app wants, up to the year 2262 in the cloud. Evidence: the cloud's `GET /data/records/<id>/file-url` passes `parseInt(expiresIn)` unbounded to the signer, and `POST /data/records/file-urls` takes any positive `expiresIn` (`packages/admin-installer/builtin-apps/cloud-data-server/src/api-handler.ts`, handlers for both routes). The local data server's handlers for the same routes do the same (`apps/local-data-server/server.ts`). The cloud's `content-url` route already clamps its lifetime to six hours (`VARIANT_URL_TTL_SECONDS`).
3. A member who opens an HTML or SVG file from local Drive has the file's script run on Drive's address, and a link from another website can choose the type that Drive serves a file under. Evidence: DRIVE-036 fails as expected under STA-181 (`unit`, 0e63bd4a); `apps/drive/src/routes/record-file.ts` takes `type` from the query string and serves `inline`.
4. A member who opens a local data server file link of a web page or drawing has the file's script run on `127.0.0.1:9820`. Evidence: the `GET /data/files/:token` handler in `apps/local-data-server/server.ts` sends only `Content-Type` (the record's stored type), `Accept-Ranges` and caching headers. The reach there is smaller than in problem 1; the findings' section 5 describes it.

## Goals and non-goals

- Goal: no file opened from a common-data link, a local data server link or Drive runs script, for links issued before and after the fix.
- Goal: photos, other images, video, audio and PDFs still show in a tab and inside app pages.
- Goal: file links from `file-url` and `file-urls` expire within six hours.
- Non-goal: revoking links issued before the fix. They stop running script after the update but keep returning bytes until their own expiry. Revocation needs signing-key rotation, which does not exist yet (follow-up ticket, see the report).
- Non-goal: pinning a response type at the signer (findings option D). Section "Option D" gives the reason.
- Non-goal: a separate cookieless origin for file bytes (findings option F).

## Requirements

1. Every response of the cloud's `common-data/*` behaviour carries `X-Content-Type-Options: nosniff`, and every such response except a video or audio type carries `Content-Security-Policy: sandbox`, whatever header the origin sent. The rule covers every signer that mints `common-data/*` links (`file-url`, `file-urls`, `/files/<key>/presign`, `content-url`, variants, public direct links and public-share display children) and every copy the edge holds in its cache.
2. Photos and other images, video, audio and PDFs keep showing when a member opens their link in a tab and when an app page loads them in `<img>` or `<video>`, in current Chrome, Firefox and Safari.
3. The cloud's `file-url` and `file-urls` clamp the asked lifetime to between 60 seconds and six hours, take one hour when the request names none or names no number, and state the clamped lifetime in the answer's `expiresIn`.
4. The local data server's `file-url` and `file-urls`, and its app-data `file-url` and `file-urls`, apply the same clamp as requirement 3.
5. The local data server's `GET /data/files/:token` sends the headers of requirement 1.
6. Drive's file route takes the file's type from the file's record and ignores the link's `type` parameter.
7. Drive's file route sends the headers of requirement 1.
8. Existing deployments get requirements 1 and 3 through `starkeep update --platform` of the release that carries the fix, with no data migration.
9. Each teardown path removes every cloud resource the fix adds: Pulumi's destroy and `scripts/teardown-cloud-data-server.sh`, which deletes CloudFront functions by name (project profile, section "Design rules").
10. Public direct links keep their inline view under their pinned type (SHARED-161, SHARED-164, SHARED-165).
11. Drive saves HTML and SVG files as downloads instead of opening them, as F181 recommends. A different answer to F181 replaces this requirement.

## Requirement | Scenarios

| Requirement | Scenarios                                |
| ----------- | ---------------------------------------- |
| 1           | SHARED-441, SHARED-442                   |
| 2           | SHARED-440, SHARED-088, SHARED-214       |
| 3           | SHARED-443                               |
| 4           | SHARED-443                               |
| 5           | SHARED-441, SHARED-440                   |
| 6           | DRIVE-440, DRIVE-033                     |
| 7           | DRIVE-441                                |
| 8           | SHARED-442                               |
| 9           | CLOUD-SETUP-118, CLOUD-SETUP-119         |
| 10          | SHARED-161, SHARED-164, SHARED-165       |
| 11          | DRIVE-036 (unclear Q26, carried by F181) |

SHARED-440 describes a flow that the fix touches and that no scenario described: opening a photo, PDF or video link in a tab. The branch commits it first, as the flow works today. No requirement changes it. SHARED-443 narrows SHARED-088's "time-limited URL" to six hours; today's unbounded lifetime breaks SHARED-088's own design of a time-limited URL, so no confirmed scenario states the old behaviour (decision "Unbounded lifetime is a defect").

## Owner questions

- F180 (Blocking for the first push and the PR) stays open: where the fix may be developed and reviewed.
- F181 (Merge-safe): whether Drive shows or downloads an HTML or SVG file. Requirement 7 stops script either way, so the answer changes only what the member sees. Step 6 applies the recommendation before the answer, because the scope lets the change merge first (decision "Drive downloads before F181's answer"). A different answer reverts step 6 as one small change.

## Owner action items

None.

## Browser check

All browsers ran headless through Playwright 1.65.0 from the worktree. No visible window opened. A local Node server served six files under each candidate header set, in a fresh browser context per file, after a stand-in app page at `/apps/demo/` set a cookie. The HTML and SVG files report any script run through a same-origin request that carries `document.cookie`. The scripts and raw results stay in the agent's scratch folder (`STA-424-s1b/browser/`).

Commands, run from the scratch folder with `<pw>` the worktree's `node_modules/.pnpm/playwright@1.65.0/node_modules/playwright`:

- `node check.mjs <pw> files out`: every browser, header sets "today", "A" and "C" (run 1).
- `node play.mjs <pw> files out`: presses play on a video opened in a tab, header sets "today" and "A".
- `MODES=S1,S2 node check2.mjs <pw> files out2 chrome firefox webkit`, then `MODES=S1,S2 SKIP=doc.pdf node check2.mjs <pw> files out2 webkit` after WebKit hung on the PDF under S1 (run 2 stopped by hand after 10 minutes, rerun as run 3 without the PDF).
- `node frames.mjs <pw>`: a stored page frames a same-origin app page that runs script, and loads an image from the origin.
- `node polyglot.mjs <pw> files`: the HTML and SVG files served under `video/mp4` and `audio/mpeg` with `nosniff`.

Header sets: "today" sends only `Content-Type`. "A" adds `nosniff` and `CSP: sandbox`. "S1" adds `nosniff` and `CSP: sandbox allow-same-origin`. "S2" adds `nosniff` and `CSP: script-src 'none'`. "C" follows the findings' option C: `nosniff` on every file, `CSP: sandbox` on the SVG, and the HTML file as `application/octet-stream` with `attachment`.

Observed, opened in a tab:

| File      | Today                             | A                                                                                                  | S1                       | S2                      | C         |
| --------- | --------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------ | ----------------------- | --------- |
| PDF       | Shows (Chrome, Chromium, Firefox) | Shows (Chrome, Chromium, Firefox; screenshots)                                                     | Shows (Chrome, Firefox)  | Shows (Chrome, Firefox) | Shows     |
| PNG       | Shows                             | Shows                                                                                              | Shows                    | Shows                   | Shows     |
| WebM, MP4 | Plays                             | Chrome and Chromium: player shows, never loads, also after a press on play. Firefox, WebKit: plays | Plays                    | Plays                   | Plays     |
| SVG       | Script runs and reads the cookie  | No script; drawing shows                                                                           | No script; drawing shows | No script               | No script |
| HTML      | Script runs and reads the cookie  | No script; text shows                                                                              | No script; text shows    | No script; text shows   | Downloads |

- Inside an app page, `<img>` and `<video>` loaded under every header set in every browser (ready state 4).
- Chromium's headless shell and WebKit download a PDF opened in a tab under every header set, today's included, so neither shows the PDF result. Safari did not load a main-frame PDF under `CSP: sandbox` until Safari 18.4, which fixed it ("Fixed main frame PDFs served with a CSP sandbox header not loading. (141166987)", [WebKit Features in Safari 18.4](https://webkit.org/blog/16574/webkit-features-in-safari-18-4/); [WebKit bug 284594](https://bugs.webkit.org/show_bug.cgi?id=284594)).
- Under S1, a stored page's image request to the origin carried the member's cookie in Chrome, Firefox and WebKit. Under A it carried none. Under both, a framed same-origin app page ran no script.
- Served under a video or audio type with `nosniff`, neither the HTML file nor the SVG file ran script in Chrome, Firefox or WebKit.

## Design

The fix applies one response rule on all three surfaces:

- Every file response carries `X-Content-Type-Options: nosniff`.
- Every file response whose type is a single `video/*` or `audio/*` type carries no CSP.
- Every other file response carries `Content-Security-Policy: sandbox`.

The browser then opens any page or drawing in an opaque origin with no script, no forms and no popups. Images, PDFs, page text and drawings still show. Video and audio carry no sandbox, because the sandbox stops Chrome's player.

### Choice of mechanism in the cloud

| Option                                                                                                              | Stops script | Keeps a video playing in a Chrome tab | Opaque origin for pages                                                              | Cost                        | Edge code |
| ------------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------- | --------- |
| A. Response headers policy, `nosniff` and `CSP: sandbox`                                                            | Yes          | No (observed)                         | Yes                                                                                  | None                        | None      |
| A2. Response headers policy, `nosniff` and `CSP: sandbox allow-same-origin`                                         | Yes          | Yes                                   | No: a stored page's own requests to the origin carry the member's cookies (observed) | None                        | None      |
| S2. Response headers policy, `nosniff` and `CSP: script-src 'none'`                                                 | Yes          | Yes                                   | No; forms and frames stay live                                                       | None                        | None      |
| C. Viewer-response function from the findings: allowlisted types pass, HTML downloads as `application/octet-stream` | Yes          | Yes                                   | Yes for SVG; HTML downloads                                                          | One invocation per response | Yes       |
| **C2. Viewer-response function: the rule above**                                                                    | Yes          | Yes                                   | Yes                                                                                  | One invocation per response | Yes       |

Choice: C2, a CloudFront Function `<prefix>-common-data-headers` at viewer-response on the `common-data/*` behaviour.

- Option A breaks a flow that works today (SHARED-440): Chrome and Chromium never load a video that a member opens in a tab under `CSP: sandbox`.
- A2 keeps the deployment's origin for a stored page. A stored page's own requests to the deployment, such as an image's, then carry the member's cookies, although no script runs (observed for an image). A2 would also need a reviewer to accept `allow-same-origin`, which `site-headers-function.ts` forbids beside `allow-scripts`.
- S2 leaves a stored page's forms and frames live on the deployment's origin.
- C changes the type an app receives for every file outside its allowlist, so an app that reads a Markdown file's type through its link would get `application/octet-stream`. C2 keeps every stored type.
- The function follows the pattern of `site-headers` on `/sites/*` (`site-headers-function.ts`), and its code lives in a Pulumi-free module with a unit test.

Function rules:

- The function lowercases `content-type`, drops parameters after `;`, and exempts the response from the sandbox only when the value is one `video/<x>` or `audio/<x>` type with no comma. A missing type gets the sandbox.
- A 304 that carries no `content-type` passes unchanged, as `site-headers` passes a 304. A 304 that carries one gets the rule. Assumption C3 holds the open point.
- CloudFront runs no viewer-response function on an origin answer of 400 or above. S3's error answers are XML and run no script.

### Cost

The AWS pricing page for pay-as-you-go CloudFront states: "Invocation pricing is $0.10 per 1 million invocations ($0.0000001 per invocation)", and the always-free tier includes "2,000,000 CloudFront Function invocations per month" for the account ([Amazon CloudFront pricing, pay-as-you-go](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/), read 2026-12-18). The page names no charge for response headers policies.

- The `common-data/*` behaviour already runs the viewer-request function `common-data-file-path` on every request, so C2 at most doubles the function invocations of file responses.
- The extra charge passes 10 cents a month only when the account's invocations pass the free 2,000,000 and the file responses add more than 1,000,000 a month beyond that, about 33,000 file responses a day. A household's photo browsing likely stays far below that, so the change stays under the owner's cost bar and needs no approval. The decision entry records the estimate.

### Option D

The reporter proposed pinning a response type in `signCommonDataCloudFrontUrl`. The fix leaves it out, because links issued before the fix keep their stored type until they expire, and C2 covers those links at once. D also needs each caller's record type, which `GET /files/<key>/presign` lacks, and it changes every cache key once. D remains useful as defence in depth; the report asks for a follow-up ticket.

### Local data server and Drive

- A module `packages/protocol-primitives/src/file-response/headers.ts` holds the rule: the header names and values, the exempt prefixes, and `fileResponseSecurityHeaders(contentType)`. The local data server and Drive call the function. The cloud function's code interpolates the same constants, as `site-headers-function.ts` interpolates its own. Alternative: three copies of the rule, rejected because they can drift. Alternative: a module in `@starkeep/app-client`, rejected because the local data server has the package only as a development dependency.
- The local data server adds the headers in `GET /data/files/:token` and clamps the lifetime in a helper `fileUrlLifetime(requested)` that every file-url route calls. The helper also backs `createFileToken`, so a future route cannot mint a longer token.
- Drive reads the record through the data server's `GET /data/records/:id` and passes the record's `type` to `httpContentType`. It drops the query's `type`. Alternative: add `type` to the `file-url` answer, rejected because it changes an app-facing contract for one caller. Drive keeps the query's `name`, which only names a download.
- Drive then applies the rule to the type it serves. Step 6 adds `attachment` for `text/html`, `application/xhtml+xml` and `image/svg+xml`, on F181's recommendation.

### Lifetime clamp in the cloud

A helper `fileUrlLifetime(requested)` in `api-handler.ts` returns `min(max(requested || 3600, 60), VARIANT_URL_TTL_SECONDS)`. `file-url`, `file-urls` and the existing `content-url` clamp call it. The answer's `expiresIn` states the clamped value. Alternative: a cap without the 60-second floor, rejected because `content-url` already floors at 60 seconds and one rule is simpler.

### Upgrade path and teardown

- The function and its association ship in the cloud data server's Pulumi program. An existing deployment gets them, and the clamp, at its next `starkeep update --platform`, with no data migration. The function then applies to links issued before the update and to edge-cached copies.
- A browser copy fetched before the update keeps its old headers until the browser fetches the file again. S3 sends no `Cache-Control` for these objects, so a browser keeps such a copy only for its heuristic lifetime.
- Pulumi's destroy removes the function. `scripts/teardown-cloud-data-server.sh` gets a `<prefix>-common-data-headers` entry beside `site-headers`, so the fallback path deletes it by name. `scripts/teardown-bootstrap.sh` needs no change, because the bootstrap stack does not own the function.
- The fix reaches operators through a core release. Releasing a package needs the operator's explicit direction (project profile, section "Permission levels").

### Invariants and constraints touched

- The repository has no `<system constraints>` document yet. The project profile's design rules apply: the teardown rule holds through requirement 9.
- `site-headers` on `/sites/*` stays unchanged.
- The frame-options policy stays off `common-data/*`, so own-address app pages may still frame a file.

## Assumptions

- C1. A viewer-response function sees the origin's `content-type` and runs on cache hits and misses, but not on origin answers of 400 or above. Confirmed by documentation ([CloudFront Functions event structure](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-event-structure.html)) and by `site-headers`, which reads S3 metadata headers at viewer-response in production. Step 7's tier-3 assertion fetches each file twice to cover a cache hit.
- C2. One behaviour holds a viewer-request and a viewer-response function together. Confirmed by code: `/sites/*` carries both and deploys in tier 3.
- C3. Whether CloudFront sends `content-type` on a 304 is unconfirmed. Contingency: the function passes a typeless 304 unchanged; step 3's implementer probes a conditional request on the `sktest` stack during step 7 and records the result here. If a 304 carries the type, nothing changes.
- C4. The browser results of section "Browser check" are observed in Chrome 159, Chromium 158, Firefox 159 and WebKit 27.2. Safari before 18.4 shows no PDF opened in a tab under `CSP: sandbox`; current Safari does (documented, cited above).
- C5. A file served under a video or audio type with `nosniff` runs no script. Observed in Chrome, Firefox and WebKit with the polyglot check.
- C6. No first-party caller asks `file-url` or `file-urls` for more than an hour. Confirmed by search: no literal lifetime above 9,999 seconds in core, and no `expiresIn` passed to a file-url route in starkeep-apps `origin/main` (c97f974).

## Corner conditions

- A content type with parameters, mixed case or a comma: the function's parsing rule handles each case, and unit tests cover them.
- A missing content type: the sandbox applies.
- Ranged requests (206): the function runs on them like on 200, so video seeking keeps the exemption.
- Links issued before the fix: covered by the edge rule (SHARED-442); their lifetime stays as issued (non-goal).
- Public direct links and public-share pages: the rule applies to their file bytes, and their pinned inline types are images, video and PDFs, which still show (requirement 10).
- Own-address apps: they load file bytes from the main address as subresources, which ignore CSP (SHARED-214).
- The local data server's restart already invalidates every file token, because `TOKEN_SECRET` is random per process.

## Test plan

### Scenario tests

| Scenario                         | Tier and test                                                                                                                                                                                                                                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SHARED-440                       | `e2e`: a Playwright suite in the e2e package against a real local data server opens a photo, a PDF and a video link in Chromium (new headless) and asserts each shows or plays. `aws`: the journey asserts the cloud headers per type. Coverage partial: no automated test opens a cloud link in a browser |
| SHARED-441                       | `unit`: the rule's table and the cloud function's code. `integration`: the local data server's `/data/files/:token` headers. `e2e`: the Playwright suite asserts that no script runs for HTML and SVG on the local data server. `aws`: the journey asserts `nosniff` and `sandbox` on an HTML file         |
| SHARED-442                       | `unit`: the function code ignores the URL's signing time. `aws`: the journey's header assertion on a link signed before a second fetch. Coverage partial: no test signs a link before a platform update                                                                                                    |
| SHARED-443                       | `unit`: `routes-db.test.ts` for both cloud routes. `integration`: the local data server's file-url tests for both routes                                                                                                                                                                                   |
| DRIVE-440                        | `unit`: `apps/drive/__tests__/file-route.test.ts`, a `type=document/html` query on a `text/txt` record serves `text/plain`                                                                                                                                                                                 |
| DRIVE-441                        | `unit`: the same file, an `other/other` record declared `text/html` gets `nosniff` and `sandbox`. `e2e`: `drive-smoke.spec.ts` gains the script check                                                                                                                                                      |
| CLOUD-SETUP-118, CLOUD-SETUP-119 | `unit`: `teardown-cloud-data-server-script.test.ts` lists and deletes `<prefix>-common-data-headers`                                                                                                                                                                                                       |
| DRIVE-036                        | `unit`: the existing test, whose `it.fails` marker step 6 removes on F181's recommendation                                                                                                                                                                                                                 |

### Further tests

- Unit tests of `fileResponseSecurityHeaders` cover `video/mp4; codecs=avc1`, `VIDEO/MP4`, `video/mp4, text/html`, an empty type, `image/svg+xml`, `application/pdf` and `text/html`.
- Unit tests of `fileUrlLifetime` in both servers cover a missing value, `abc`, `0`, `30`, `3600` and `172800`.
- `cloudfront-distribution.test.ts` asserts the viewer-response association on `common-data/*` and keeps the assertion that the frame policy stays off it.

### Removed or narrowed behaviour

- `cloudfront-distribution.test.ts` › "the frame header (ACCESS-247) › sets it on every behavior that can answer a page, and not on the signed file bytes" keeps passing; no test asserts the absence of a function on `common-data/*`.
- A search of the scenario files and test suites found no test that asks a file-url route for more than six hours.
- DRIVE-036's `it.fails` test passes after step 6, which drops the marker.

## Steps

Each step is one commit, with its tests and its scenarios' `# Test:` lines.

1. Add `packages/protocol-primitives/src/file-response/headers.ts` with its unit tests, and apply it in the local data server's `GET /data/files/:token` with an integration test (requirements 1 and 5; SHARED-441 local).
2. Clamp the local data server's four file-url routes and `createFileToken` through `fileUrlLifetime` (requirement 4; SHARED-443 local).
3. Add the `common-data-headers` function module, its unit test, its association on `common-data/*`, the distribution test, and the teardown script entry with its test (requirements 1, 8 and 9; SHARED-441, SHARED-442, CLOUD-SETUP-118, CLOUD-SETUP-119).
4. Clamp the cloud's `file-url` and `file-urls` through `fileUrlLifetime`, and move `content-url` onto the helper (requirement 3; SHARED-443 cloud).
5. Take Drive's served type from the record and apply the rule (requirements 6 and 7; DRIVE-440, DRIVE-441).
6. Serve HTML and SVG as downloads in Drive on F181's recommendation, and drop DRIVE-036's `it.fails` marker (requirement 11). On another answer to F181, revert this step and rewrite DRIVE-036 and its test.
7. Add the Playwright suite for SHARED-440 and SHARED-441 on the local data server, the Drive script check, and the tier-3 journey assertions; run the tiers through `pnpm scenario-marks`.

## Reachability

| Capability                                                                          | Where it lives                                                                           | Least-authenticated reachable caller                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mints CloudFront signed URLs for `common-data/*` through `file-url` and `file-urls` | `api-handler.ts` (`signCommonDataCloudFrontUrl`)                                         | Any installed app, device, read delegation or OAuth MCP client with read on the category. A new link works for at most six hours (was: until 2262) and reaches anyone it is forwarded to. A link issued before the fix keeps its expiry |
| Serves `common-data/*` bytes under the uploader's stored type on the main address   | CloudFront `common-data/*` behaviour, new viewer-response function `common-data-headers` | Anyone who holds a link, and any signed-in member who opens it. After the fix the browser runs no script from the file on the main address; a page or drawing opens in an opaque origin                                                 |
| Mints public direct-link and public-share display URLs                              | `api-handler.ts` (`signPublicFileCloudFrontUrl`, `signPublicShareCloudFrontUrl`)         | The anonymous internet. The same edge rule applies to their bytes                                                                                                                                                                       |
| Serves local file tokens under the stored type                                      | `apps/local-data-server/server.ts` `GET /data/files/:token`                              | Any local app with read on the type, and anyone it hands the link to on this computer. A token works for at most seven hours and dies at the data server's restart; no script runs on `127.0.0.1:9820`                                  |
| Serves any local record's bytes on Drive's address                                  | `apps/drive/src/routes/record-file.ts`                                                   | Any web page, through a cross-site navigation, that knows a record's id. After the fix the record decides the type, and no script runs on Drive's address                                                                               |
| Deletes the new function by name                                                    | `scripts/teardown-cloud-data-server.sh`                                                  | The cloud operator with the AWS account's credentials                                                                                                                                                                                   |
