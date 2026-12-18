# STA-424 fast track: file responses run no script (draft, wrapped up)

This draft stopped at a usage-limit wrap-up. `handoff/1.md` lists what remains. Only the sections below exist yet; requirements, the scenario table, the design decision, the test plan and the steps are still to write.

## Problems

1. A member who opens a common-data file link on a cloud deployment can have the file's script run on the deployment's main address, under the member's app sessions. The cloud serves the file under its stored type with no header that stops script. Evidence: the `common-data/*` behaviour in `packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts` sets no `responseHeadersPolicyId`, while the other page behaviours carry `frameOptionsPolicy`.
2. File links from the `file-url` and `file-urls` routes stay valid for whatever lifetime the caller asks, in the cloud and on the local data server, so a link can outlive any reasonable use. Evidence: the developer-operator's findings of 2026-12-18 (outside the repository), problems 4 and 6; still to re-verify against `api-handler.ts` and `apps/local-data-server/server.ts`.
3. A member who opens a stored HTML or SVG file from local Drive can have its script run on Drive's address, and Drive takes the response type from the link's query string. Evidence: DRIVE-036 fails as expected under STA-181; the query-string type is code reading of `apps/drive/src/routes/record-file.ts` from the findings, still to re-verify.
4. The local data server serves file tokens under the record's stored type with no `nosniff` and no `CSP: sandbox`. Evidence: findings problem 6, still to re-verify.

## Facts checked on this branch (c4dfcfc8)

- The cloud already uses a CloudFront viewer-response function on `/sites/*` (`site-headers`, `packages/admin-installer/src/builtin-programs/site-headers-function.ts`) to add a sandbox CSP. A function for option C would follow that pattern.
- `scripts/teardown-cloud-data-server.sh` deletes the `<prefix>-frame-options` response headers policy and every CloudFront function by name, as a fallback beside Pulumi's destroy. Option A's new policy and option C's new function each need a matching entry there, so the findings' claim that option A needs no teardown change does not hold.
- `skill-profiles/development-process.md` has no `<system constraints>` value, and the repository has no system constraints document. Confirmed assumptions go into this document until one exists.

## Browser check of `CSP: sandbox` (partial)

Setup: a local Node server served a PDF, a PNG, a WebM and an MP4 video, an SVG and an HTML file, each with only `Content-Type` ("today") and with `X-Content-Type-Options: nosniff` plus `Content-Security-Policy: sandbox` ("A"). The SVG and HTML files report any script run with a same-origin request. Playwright 1.65.0 drove the browsers headed. The script and the raw results stay in the agent's scratch folder and are not part of the repository.

Observed in Playwright Chromium 158.0.8127.18, headed:

| File | Today | Option A |
| --- | --- | --- |
| PDF | Shows in the PDF viewer | Shows in the PDF viewer (screenshot) |
| PNG | Shows | Shows; the harness could not read the page, to confirm by screenshot |
| WebM, MP4 | Play (ready state 4) | Player shows, but ready state 0 after 2.5 s: inconclusive, rerun needed |
| SVG | Script runs | No script runs |
| HTML | Script runs | No script runs; the page text still shows |

Not run yet: Google Chrome 159 (the run crashed after two files), Firefox 159 with pdf.js on, WebKit, and the `<img>` and `<video>` embed check from an app page in every browser. Safari itself cannot run under Playwright; WebKit stands in for it.
