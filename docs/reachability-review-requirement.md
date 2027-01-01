# Reachability review requirement

The reachability review traces each credential, signing capability, role assumption and privileged operation in a change to the least-authenticated party that can make it run. Run the review during any code review, security review or functional review that touches one of these. The review produces a table, and later reviews compare their tables against it to catch a capability whose reachable caller became weaker.

## The procedure

For each **credential, signing capability, or privileged operation** in the code
under review — an HMAC secret, a CloudFront or S3 signing key, an
`sts:AssumeRole`, a presign call, a token minter, an unbounded delete, anything
that spends money — trace _outward_, away from the code and toward its callers,
until you reach the least-authenticated party that can cause it to run. Write
that party down.

Produce a table. The table is the deliverable; a paragraph saying "the auth
looks fine" is not the same artifact and does not compose.

| Capability                                                            | Where it lives                                                             | Least-authenticated reachable caller                                                                                                                                                                         |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Signs data-plane requests with the app's HMAC secret                  | `photos/app/api/local-data/[...path]/route.ts`                             | anonymous internet                                                                                                                                                                                           |
| Mints CloudFront signed URLs for `common-data/*`                      | `cloud-data-server/src/api-handler.ts` (`signCommonDataCloudFrontUrl`)     | any app with a valid HMAC signature and a matching grant                                                                                                                                                     |
| Assumes a per-app role                                                | `cloud-data-server` broker path                                            | any app with a valid HMAC signature                                                                                                                                                                          |
| Reads another person's records through a view                         | `cloud-data-server/src/library-views.ts` (`viewRead`)                      | the signed-in member who accepted the owner's link, and any cloud app's script on the shared address in that member's browser                                                                                |
| Reads another person's app rows through a view                        | `cloud-data-server/src/library-views.ts` (`readViewRows`)                  | the same two callers, for the columns that the manifest lists                                                                                                                                                |
| Signs links to another person's files through a view                  | `cloud-data-server/src/api-handler.ts` (`signCommonDataCloudFrontUrl`)     | the same two callers, and anyone who holds the link, for one hour                                                                                                                                            |
| Reads entries that all users of an app keep together                  | `cloud-data-server/src/app-shared-data.ts` (`sharedEntries`)               | any signed-in account that may use the app, and any cloud app's script on the shared address in that account's browser                                                                                       |
| Changes such an entry, by the rule of its table                       | `storage-aurora-dsql/src/app-syncable/apply-shared.ts`                     | the same two callers. Under the rule "author", the author, and an admin for a deletion, each also through such a script                                                                                      |
| Reads such entries of a table marked for computers, through a sync    | `storage-aurora-dsql/src/app-syncable/shared-exchange.ts` (`readNews`)     | whoever holds the device ID token of an account with common data that may use the app: that person, and any program that runs as that person on a signed-in computer or phone                                |
| Changes such an entry through a sync, by the rule of its table        | `storage-aurora-dsql/src/app-syncable/shared-exchange.ts` (`judge`)        | the same callers. Under the rule "author", the author's, and an admin's for a deletion                                                                                                                       |
| Reads and changes the copy of such entries on a computer              | `apps/local-data-server/shared-data-routes.ts` (`answerSharedDataRequest`) | any program on the computer that reaches the app's local server, while the owner of the copy is signed in                                                                                                    |
| Deletes that copy with the changes that wait                          | `storage-sqlite/src/app-syncable/shared-copy.ts` (`removeSharedCopies`)    | an admin who takes the app from the person, or who installs a version without the mark                                                                                                                       |
| Deletes each such copy without a waiting change                       | `storage-sqlite/src/app-syncable/shared-copy.ts` (`endClosedCopies`)       | the person who signs the computer out, and any program on the computer that reaches the local data server's sign-out                                                                                         |
| Deletes the entries of deleted cloud data from a computer             | `storage-sqlite/src/app-syncable/shared-copy.ts` (`endDeletedEntries`)     | a cloud operator who deletes the app's data and installs the app again                                                                                                                                       |
| Reads the names of an app's users and authors through a sync          | `storage-aurora-dsql/src/app-syncable/shared-exchange.ts` (`readPeople`)   | whoever holds the device ID token of an account with common data that may use the app, in an app that marks a shared table                                                                                   |
| Reads the names of an app's users and authors                         | `cloud-data-server/src/app-shared-data.ts` (`answerPeople`)                | the same two callers, in an app that has a shared table. The list holds no email address. An account with "All apps" stays in the list after it lost "Common data", although the account can then use no app |
| Reads or changes the entries of a group                               | `cloud-data-server/src/group-routes.ts` (`answerSharedDataRequest`)        | a signed-in person on the group's list who may use the app, and any cloud app's script on the shared address in that person's browser                                                                        |
| Changes who reads a group                                             | `cloud-data-server/src/group-routes.ts` (`answerGroup`)                    | the owner of the group, and the same script in the owner's browser                                                                                                                                           |
| Signs a link that opens a file that all users of an app keep together | `cloud-data-server/src/app-shared-files.ts` (`linksOf`)                    | any signed-in user of the app for whom the app's server asks, and any cloud app's script on the shared address in that user's browser. Then anyone who holds the link, for five minutes                      |
| Signs a link that stores such a file, 25 MB at most                   | `cloud-data-server/src/app-shared-files.ts` (`startFile`)                  | the same two callers. Then anyone who holds the link, for these exact bytes and five minutes                                                                                                                 |
| Deletes the bytes of such a file                                      | `cloud-data-server/src/app-shared-files.ts` (`removeFile`)                 | the same two callers                                                                                                                                                                                         |
| Deletes such uploads that nobody confirmed for two hours              | `cloud-data-server/src/app-shared-files.ts` (`deleteLeftovers`)            | the same two callers, without a choice of the file                                                                                                                                                           |
| Reads the preview picture of a public link                            | `cloud-data-server/src/public-share-previews.ts` (`answerPublicPreview`)   | anonymous internet with the link, through CloudFront. The edge answers all but one request a minute for each link and edge location                                                                          |
| Answers the page of a public link, with the link's title in it        | `cloud-data-server/src/public-link-page.ts` (`answerLinkPage`)             | anonymous internet through CloudFront, also with a made-up code. The title comes from a signed-in member or a program that acts for the member, and the page opens where members are signed in               |
| Makes the cloud look up a link                                        | `cloud-data-server/src/api-handler.ts` (`openPublicShare`)                 | anonymous internet, also with a made-up code                                                                                                                                                                 |
| Stores, replaces or removes the preview picture of a link             | `cloud-data-server/src/public-share-previews.ts` (`changePreview`)         | a signed-in member for the member's own links, and any program on the member's computer that can read the app's local secret. On the shared address, also any cloud app's script in the member's browser     |
| Deletes every public link of an app, with the pictures                | `admin-installer/src/dsql-ddl.ts` (`deletePublicShares`)                   | the cloud operator's admin sign-in, through Manager                                                                                                                                                          |
| Creates and deletes the consent pages' own address and its DNS record | `admin-installer/src/temp-policies.ts` (`buildTempDomainAddressesPolicy`)  | the cloud operator's admin sign-in, through Manager                                                                                                                                                          |
| Names the host that the consent links forward to                      | `admin-installer/src/app-creds.ts` (`putConnectAddressParameter`)          | the cloud operator's admin sign-in, through Manager                                                                                                                                                          |
| Approves an outside program or a job on `connect.<domain>`            | `cloud-data-server/src/connect-routes.ts`, `oauth-authorize.ts`            | a signed-in member who clicks on the page. Anonymous internet reaches the page, which asks for the sign-in                                                                                                   |
| Creates and deletes the sign-in page's own address                    | `admin-installer/src/temp-policies.ts` (`buildTempDomainAddressesPolicy`)  | the cloud operator's admin sign-in, through Manager                                                                                                                                                          |
| Names the host that new sign-ins open                                 | `admin-installer/src/app-creds.ts` (`putSignInAddressParameter`)           | the cloud operator's admin sign-in, through Manager                                                                                                                                                          |
| Clears other hosts' cookies for the sign-in page, by six fixed names  | `cloud-data-server/src/sign-in-address.ts` (`pageCookieDeletions`)         | anonymous internet, for the caller's own browser. Any website can send a browser to the start of a sign-in                                                                                                   |
| Disturbs a sign-in on `auth.<domain>`                                 | the browser's cookie rules for one domain, no code of Starkeep             | any app's page on the domain, and any website under a parent of the domain. Neither opens the member's own account                                                                                           |
| Copies and deletes every user's files during a move                   | `admin-installer/src/temp-policies.ts` (`buildTempMoveObjectsPolicy`)      | the cloud operator's admin sign-in, through Manager                                                                                                                                                          |

## Rules

- **Trace outward, not inward.** The question is never "what does this check?"
  It is "who can get here?" A caller that arrives through three hops, two of
  which check nothing, is still this capability's caller.
- **Follow the weakest path, not the intended one.** When two paths reach a
  capability, the answer is the weaker one. The intended path is usually the one
  the comments describe, which is why reading comments is not this pass.
- **Client-side checks are not checks.** `AuthGate`, a disabled button, a
  validated form — none of them constrain a caller. Cross them out and keep
  tracing.
- **A name that implies a boundary is not a boundary.** `/api/local-data` was
  accurate at first and later named the primary cloud data path. Check the
  route table, not the identifier.
- **Name a party, not a mechanism.** "Anonymous internet", "any signed-in user",
  "any installed app", "operator on the local machine" are answers. "Behind the
  proxy", "requires the signature" are not — keep going until you can name who.
- **Trace what the output reaches, not only who reaches the code.** A signed
  URL, a token or a redirect outlives the request that minted it. Ask who ends
  up holding it, how long it works, and whether it can be forwarded. When the
  output is something a browser opens, ask what the browser does with the
  response on the origin that serves it. A file whose type lets it run script
  runs with every cookie and permission of that origin. The response's type
  and disposition then decide reach as much as the signer's checks do, and
  the type stored by whoever uploaded the file is not a check. Write the widest
  consequence into the caller column, for example "anonymous internet, and any
  signed-in user who opens the link".
- **Record the unsurprising rows too.** The value is the table existing, so a
  later review can diff it. The defect this pass catches is a capability whose
  answer got _weaker_ between two revisions while each individual change looked
  locally correct.

## Where the answers live in this system

Five facts about the platform decide most rows, and all five are easy to get
wrong from memory:

- The cloud data plane has **no JWT authorizer**. It authenticates the _app_ via
  HMAC, not the end user. End-user identity is each app's own responsibility —
  see `data-roles-and-permissions.md`, "How data access actually flows at
  runtime", and `authoring-an-app.md` §10.
- **CloudFront authenticates no one.** The API Gateway origin stays directly
  reachable by design. CloudFront's secret origin header separates two
  origins: an app's routes refuse a request without it, and the consent and
  connections pages refuse a request with it, also on `connect.<domain>`, which
  a second gateway leads to the broker. The broker's data plane answers
  either way. Any row that ends at "the edge blocks it" is wrong.
- **One CloudFront distribution serves everything.** The cloud apps' pages
  and APIs, and every signed `common-data/*` file, share one origin, the main
  address. A file that renders as a page there runs as the signed-in apps, so a
  signed file URL's response type is part of its reach. An app on its own
  address (`<appId>.<domain>`, STA-95) gets its own origin, but sibling hosts
  under one domain stay one site: the browser sends that app's cookies on a
  request from another app's own address, and only the session authorizer's
  `Sec-Fetch-Site` refusal stops a cookie-authenticated one.
- **No author declares a route anonymous.** `auth: "public"` is retired. The
  only anonymous app routes are the ones a `session` handler's `publicPaths`
  derive, and the validator bounds those to platform pages and the handler's
  static files. A `delegated` route admits anyone holding a delegation token
  for that app, which any signed-in user can create for their own data.
- **The broker answers some routes before anyone signs in.** The OAuth
  routes take anonymous callers by design. `GET /connect/authorize` makes the
  broker fetch any public `https` URL a caller names as a `client_id`; the
  address checks, a 5 KB cap, a 3-second timeout and a route throttle bound
  that fetch. `POST /connect/token` admits anyone who holds a code with its
  PKCE verifier, or a refresh token. On a custom domain, both routes and the
  authorization server metadata also answer on `connect.<domain>`, where the
  stage's general throttle applies. The protected resource metadata tells
  anyone which apps serve outside clients and at which paths. A row about a
  credential these routes issue starts from "anonymous internet" and names
  what the caller must already hold.
