# @starkeep/e2e-aws-custom-domain — live custom-domain suite

Custom domains attach an address the operator owns, such as
`photos.example.com`, to the cloud's CloudFront distribution. This suite runs
that feature against real AWS and real DNS. It covers what no unit test or IAM
simulation can:

- ACM issues the certificate through real DNS validation, and CloudFront accepts
  the certificate and the alias.
- IAM's record-name condition admits Route53's own normalization of real
  requests, and refuses nothing the install needs.
- The temp policy's read wildcards admit every call Pulumi's AWS provider makes.
- `PutRolePolicy` accepts the temp policy that names two domains during a change.
- Sessions work on both hosts, the custom domain and the `cloudfront.net` name,
  in a real browser: sign-in, session refresh and sign-out.
- The installer's preflight refuses a record it did not write, reading real
  `ListResourceRecordSets` output.
- The teardown scripts delete what an attach created.
- API Gateway accepts the domain name `connect.<domain>` with its tags and its
  mapping, and the installer's temporary policy may create and delete them. The
  IAM simulator does not model these rights.
- `connect.<domain>` leads to the broker and not through CloudFront, and a
  browser keeps the cookies of an app's page away from the consent pages.
- Cognito accepts the address `auth.<domain>` under the installer's temporary
  policy, and gives it up again. AWS checks some of these rights only inside its
  own calls.
- A real browser signs in on `auth.<domain>` through the one long answer that
  starts a sign-in, and that answer clears the cookies that another page set.

Custom domains are optional, and the suite needs a domain you control, so the
suite lives apart from the platform journey in `e2e-aws`. `pnpm test:aws` never
runs it.

## Requirements

- **A domain you control**, and a subdomain of it for testing, such as
  `e2e.example.com`. The suite writes every record in that subdomain's own zone,
  under names unique to each run, and writes nothing in your domain's zone.
- **The test zone, set up once** in the AWS account the test stack runs in:

  ```bash
  scripts/setup-e2e-dns-zone.sh e2e.example.com
  ```

  The script creates the public Route53 zone and delegates it. When your
  domain's zone sits in the same account, the script shows the one NS record it
  will add there and asks first. When your domain's DNS lives elsewhere, the
  script prints the four name servers to add as an NS record at your provider.
  It then waits for public DNS and prints the line for the repository's `.env`:

  ```bash
  STARKEEP_AWS_CUSTOM_DOMAIN_ZONE=e2e.example.com
  ```

  `scripts/setup-e2e-dns-zone.sh --delete e2e.example.com` removes the zone and
  its delegation again. It refuses while the zone holds test records.

- **The Playwright browser**, as for the journey:
  `pnpm exec playwright install chromium`.

## Running

```bash
STARKEEP_AWS_TESTS=1 pnpm test:aws:custom-domain     # from the repository root
```

Without `STARKEEP_AWS_TESTS=1`, or without `STARKEEP_AWS_CUSTOM_DOMAIN_ZONE`, the
suite reports skipped and makes no AWS call. The suite reads the repository's
`.env` and `.env.local`, so the zone can live there.

`STARKEEP_AWS_STACK_PREFIX`, `STARKEEP_AWS_E2E_REGION` and
`STARKEEP_AWS_TEARDOWN` work as in `e2e-aws`. The suite checks the region
whenever `STARKEEP_AWS_TESTS=1` is set, so a run without
`STARKEEP_AWS_E2E_REGION` fails even when the zone is unset. A region that a
live deployment uses prints a warning, and the run goes on.

The suite shares the journey's run-state directory, so it
reuses a stack that a journey run kept warm with `STARKEEP_AWS_TEARDOWN=none`,
and it creates the bootstrap stack, the cloud data server, Drive and the Probe app when
they are missing. A failed run tears nothing down.

`pnpm test` runs only the unit tests of the suite's own checks
(`src/*.unit.test.ts`), which need no AWS.

## What a run does

Each run picks a random six-character id. The two test names are
`<prefix>-<id>.<zone>` and `<prefix>-<id>-b.<zone>`.

1. **Preconditions.** The run refuses to start unless the test prefix differs
   from every live deployment's prefix in `~/.starkeep/config.json` (and in
   `$STARKEEP_DIR`), the zone exists and public DNS delegates to it, the zone
   holds nothing besides its NS and SOA records and earlier runs' records, and
   the installer's zone lookup resolves both test names to the test zone. A test
   name of more than 58 characters is too long for `auth.<name>`, so the run
   refuses it. The run then snapshots the parent zone, when it sits in the account, and each
   live deployment's custom domain, records and certificate.
2. **Preflight refusal.** The run writes `<first name> A 192.0.2.1` (TEST-NET-1,
   which routes nowhere), installs with the first name, and expects the install
   to fail naming the record, with no certificate requested. It then deletes the
   record.
3. **Attach.** On a stack without a cloud, the run first installs the cloud
   without a domain, so that members have a page to open. The install then
   attaches the first name: the certificate issues for
   the name and its wildcard name, one A alias for each points at the
   distribution and no AAAA record exists, the distribution answers on both, the
   public base URL names the domain, and the signing config lists both hosts.
   The same install brings the sign-in page to `auth.<first name>`: the user
   pool has the address under the domain's certificate, new sign-ins open it, and
   the zone holds no record for it.
   The install also brings the consent pages to `connect.<first name>`: one API,
   one name, one regional certificate and one A record carry the stack's tags or
   name, and the gateway's links forward there. CloudFront serves no consent
   page under any name, and the name serves no app. With the setup's temporary
   policy, the broker's role deletes an API that carries the address's tags, and
   IAM refuses the delete of an API without them.
4. **The sign-in page on `auth.<first name>`**, in Chromium. First, without a
   browser, the answers of `/auth/start` and of the connections page arrive
   whole, with close to 8,000 bytes of cookie deletions. A browser then signs in
   from each of the two and lands on the page that it asked for. Last, a page on
   the first name plants cookies for the sign-in page, plain and partitioned, for
   the domain and for its parent. After the next start of a sign-in, the planted
   cookies are gone and AWS's own cookie is still there. The steps print no
   token, no cookie value and no page.
5. **Sessions on both hosts**, in Chromium: an anonymous page lands on the app's
   sign-in page on the same host; a sign-in finishes on the host it began on; a
   session refresh and a sign-out succeed on each host; a refresh with a foreign
   `Origin` returns 403.
   The official MCP SDK then connects to the probe app through the domain. Its
   link, its token address and its issuer all name `connect.<first name>`, where
   the member approves.
   The run then returns new sign-ins to the AWS address for some minutes, as the
   installer does before a change of the domain. A browser's session and a
   connected program keep working through both switches.
6. **Signed bytes.** A signed URL names the custom host, serves the bytes, and
   CloudFront refuses a tampered or missing signature.
   Then **an app's own address**: the probe app, installed with
   `--shared-address`, returns to the default and moves to
   `<probe>.<first name>` without a redeploy. A navigation on the main address gets a 301 there;
   the own address answers 404 for another app's pages and build files, the
   root and the public-share pages, and so does a name no app owns. The session
   authorizer refuses the member's `__Host-` cookie on a `same-site` request
   and a plain `sk_token` on the own address. In Chromium, a sign-in on the own
   address returns through the main host's callback and finishes on the own
   address with `__Host-` cookies, and a refresh and a sign-out succeed there.
   A page on the probe app's own address plants the consent pages' cookies for
   the whole domain. The browser refuses the `__Host-` names, and an approval
   beside the others names the member's own account and waits for the click.
   A token and a background job come into being on `connect.<first name>`, each
   after a click on a page that names the account. A sign-in that the member did
   not start creates neither.
   The probe app then returns to the shared address, and its old own address
   forwards a bookmark to the main address and answers 404 for anything else.
   Last, the probe app goes back to the default.
7. **Change** to the second name: it serves, and the first name's records are
   gone. The sign-in page moves from `auth.<first name>` over the AWS address to
   `auth.<second name>`. The first address holds the first certificate until the
   end of the install, so a later update deletes the certificate. The probe app follows
   the default to `<probe>.<second name>`. Afterwards the connections page answers on `connect.<second name>`, and nothing of
   `connect.<first name>` is left. AWS holds a certificate for some minutes
   after its last use, so the suite may run the update once or twice more.
   A program from the first name asks for one new approval on the second.
   Before a program connects on another main address, here and in the next two
   steps, the run installs the probe app again. The build writes the program's
   client document for the address of that install.
8. **Removal**: the second name's A records are gone, the distribution no longer
   answers on the name, and the public base URL returns to the
   `cloudfront.net` name. The distribution keeps the certificate with no
   alias, and the validation record stays so the certificate keeps renewing.
   The probe app follows the default back to the shared address. The consent
   pages answer on the gateway's address again, and nothing of
   `connect.<second name>` is left. New sign-ins open the AWS address, and AWS
   holds no `auth.<second name>`. A program connects at this point.
   ACM holds a certificate for up to an hour after CloudFront falls back to its
   default certificate, so a removal never takes that path.
9. **Teardown with a domain attached**: the run reattaches the first name,
   which swaps the kept certificate out and deletes it with its validation
   record. The program from step 8 renews its access without a new approval, and
   the member ends it on `connect.<first name>`. Pointed at the first name, the
   same program asks for one new approval there. The run then runs the teardown `STARKEEP_AWS_TEARDOWN` asks for:
   `all` runs both teardown scripts, and `apps` uninstalls the probe app and
   runs `scripts/teardown-cloud-data-server.sh` alone, while both addresses are
   attached. No step runs the installer's own uninstall of the cloud data server.
   Afterwards no record and no certificate of this stack remains at either test
   name: deleting the distribution releases its certificate at once. No API,
   name, certificate or parameter of the consent pages' address remains, and no
   address or parameter of the sign-in page. With
   `STARKEEP_AWS_TEARDOWN=none` the stack stays up, with the second name's
   certificate kept.
10. **What the switches showed.** During the first attach, the change and the
    removal, and for 90 seconds after each, three loops open the connections page
    from the gateway's link every quarter of a second, and one loop starts a
    sign-in every five seconds. When this computer does not find a name, the look
    asks once more after a second, and the run prints it. The run prints each look
    that found no page, with its time, and fails at the end when there was one, or
    when the last page came from another host than the switch leads to. The run
    also measures how late Parameter Store answers after 50 first writes,
    overwrites and deletes of a parameter of its own, and compares the longest
    time with the margin of the installer's wait.
11. **Postconditions**, whatever happened above: the parent zone and each live
    deployment must match the step 1 snapshot exactly. Any difference fails the
    run and prints it.

Steps 3, 7, 8 and 9 each wait on a CloudFront deployment, and a new name waits
on ACM validation, so a run can take more than an hour on a warm stack. The
admin's AWS credentials end after an hour, so each installer call signs the admin
in again.

## Safety

Several independent layers keep a run away from live resources:

1. **Zone isolation.** The installer, the Pulumi program and the teardown
   script each pick the longest zone that ends a name, so every per-run record
   lands in the test zone. Step 1 refuses to start when that resolution fails.
2. **A dedicated zone only.** Step 1 refuses a zone that serves records no run
   wrote, so a mistyped variable cannot aim the suite at a live zone. The setup
   script refuses a name that public DNS already delegates elsewhere.
3. **IAM confines the installer's record writes** to the test names, their
   wildcard names and `_*.<test name>`, through the temp policy's record-name
   condition.
4. **The suite's own writes go through one helper**, `TestZoneWriter`, which
   refuses any zone but the test zone and any name outside this run. It writes
   with `CREATE`, never `UPSERT`, and Route53 deletes only an exactly matching
   record set.
5. **The stack never overwrites an alias.** Its alias record leaves
   `allowOverwrite` unset, and the installer's preflight refuses first.
6. **Certificate deletion is confined to the test prefix** by the temp policy's
   `aws:ResourceTag/starkeep:stackPrefix` condition, and ACM refuses to delete a
   certificate in use.
7. **Separate stack, separate prefix.** Step 1 refuses a live deployment's
   prefix.
8. **The suite deletes little itself.** The rights check creates two empty APIs,
   named after the run, and deletes both at its end. The switch of the sign-in
   address deletes the test stack's own parameter and writes it again, also after
   a failure.
9. **Unique names per run**, so a failed run's leftovers never collide with the
   next run, and CloudFront refuses an alias another distribution holds.
10. **Snapshot comparison** in steps 1 and 11 reports any change outside the test
    zone. It detects a failure of the layers above after the fact rather than
    preventing it.

## Cost

The test zone costs $0.50 a month. Certificates cost nothing. External DNS mode,
where the operator adds records at another provider, stays a manual check.
