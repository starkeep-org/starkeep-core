# Cloud setup

This file specifies how a cloud operator brings a Starkeep deployment up in an AWS account, keeps its bootstrap layer current, and removes it again. The cloud operator works in admin-web's cloud setup wizard, in the AWS CloudFormation console, and with the scripts in `scripts/` and the installer commands in `packages/admin-installer`. The bootstrap stack creates the cloud operator's account, and the cloud operator signs in with it during setup. The file covers the bootstrap stack, the wizard's four steps, the cloud data server install and uninstall, the cloud address, custom domains, the permission limits as the cloud operator meets them, and teardown, including what each install, update and teardown does with the database's backups.

Related files:

- [app-lifecycle.md](app-lifecycle.md): installing, upgrading, and uninstalling apps, locally and in the cloud, and `scripts/teardown-cloud-apps.sh` run on its own.
- [users-and-access.md](users-and-access.md): admin-web sign-in and its refusal of an account without cloud operator rights, roles, the identity pool's credentials, which only cloud operator rights receive, device sign-in, and the sign-in page.
- [local-data-server.md](local-data-server.md): joining a cloud by its address, and `scripts/reset-local-data.sh`.
- [residency-and-stand-ins.md](residency-and-stand-ins.md): the deployment's library settings, which a first deploy seeds.
- [backups.md](backups.md): the database's backup schedule, backups on demand, the backup list and restoring a backup.
- [cloud-runtime.md](cloud-runtime.md): the dashboard's view of the running cloud, including the Data Server card's online state and costs.
- [drive.md](drive.md): what Drive does once the deploy has installed it.
- [app-data.md](app-data.md), [common-data.md](common-data.md), and [uploads-and-file-bytes.md](uploads-and-file-bytes.md): which data each session reaches, and signed file links on the cloudfront.net address.

## Starting cloud setup from the dashboard

```gherkin
@local
Scenario: [CLOUD-SETUP-001] A cloud operator on a computer with no cloud sees Deploy Starkeep Cloud and Join Existing Cloud
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/pages.test.tsx › "the dashboard > offers two ways in with no cloud: deploy one, or join one that exists"
  # Note: The join form that opens beneath the buttons belongs to local-data-server.md (LDS-022 and LDS-023).
  Given the cloud operator runs admin-web on a computer that has neither deployed nor joined a cloud
  When the cloud operator opens the dashboard
  Then the Cloud section shows a "Deploy Starkeep Cloud" button that opens the cloud setup page
  And the Cloud section shows a "Join Existing Cloud" button
  And pointing at "Deploy Starkeep Cloud" shows a line saying it creates a new cloud in the cloud operator's AWS account
  And pointing at "Join Existing Cloud" shows "Sync this computer with your existing cloud."
```

```gherkin
@local
Scenario: [CLOUD-SETUP-002] A cloud operator who deployed the cloud reopens the wizard from the Data Server card's Manage deployment… menu
  # Intent: confirmed
  # Note: Coverage before the migration: No test renders the dashboard with a deployed cloud.
  Given the cloud operator deployed the cloud from this computer
  When the cloud operator opens the dashboard
  Then the Cloud section no longer shows "Deploy Starkeep Cloud"
  And the cloud Data Server card's menu offers "Manage deployment…", which opens the cloud setup page
```

```gherkin
@local
Scenario: [CLOUD-SETUP-003] A cloud operator sees and copies the cloud address that phones and other computers sign in with
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-address.test.tsx › "the cloud address > names the cloud's address"
  # Test: apps/admin-web/__tests__/cloud-address.test.tsx › "the cloud address > copies the address"
  # Coverage: partial. No test checks that the dashboard prefers the public address over the gateway address.
  Given the cloud operator deployed the cloud from this computer
  When the cloud operator opens the dashboard
  Then the Cloud section shows "Cloud address:" followed by the cloud's CloudFront address, or its custom domain once one is attached
  And clicking the copy button puts the address on the clipboard and shows "Copied"
```

```gherkin
@local
Scenario: [CLOUD-SETUP-174] A cloud operator sees in the terminal the cloud address that phones and other computers sign in with
  # Intent: confirmed
  # Test: packages/cli/__tests__/status.test.ts › "the CLOUD line of starkeep status > shows the address other devices sign in with, not the gateway's (CLOUD-SETUP-174)"
  # Test: packages/cli/__tests__/status.test.ts › "the CLOUD line of starkeep status > shows the custom domain once one is attached (CLOUD-SETUP-174)"
  # Test: packages/cli/__tests__/status.test.ts › "the CLOUD line of starkeep status > shows the address while the data server is stopped (CLOUD-SETUP-174)"
  # Note: Coverage before the migration: `packages/cli/__tests__/status.test.ts` › "shows the address other devices sign in with, not the gateway's (CLOUD-SETUP-174)", "shows the custom domain once one is attached (CLOUD-SETUP-174)" and "shows the address while the data server is stopped (CLOUD-SETUP-174)" (unit, local, with a stand-in data server).
  # Note: The address is the one admin-web's Cloud address line shows (CLOUD-SETUP-003). A computer that joined a cloud shows the address it joined by (LDS-111).
  Given the cloud operator deployed the cloud from this computer
  When the cloud operator runs "starkeep status"
  Then the output shows "CLOUD" followed by the cloud's CloudFront address, or its custom domain once one is attached
  And the output shows the same address while the data server is stopped
```

```gherkin
@local
Scenario: [CLOUD-SETUP-004] A local operator on a computer that joined a cloud sees only that computer's link and no cloud sections
  # Intent: confirmed
  Given the local operator joined this computer to an existing cloud by its address
  And the computer's configuration holds no user pool
  When the local operator opens the dashboard on that computer
  Then the Cloud section shows only this computer's link to the cloud
  And the dashboard shows no Cloud address line, no cloud apps, no Custom Domain, no Cloud Users, and no Costs section
```

## Step 1: Bootstrap stack

### Deployment name, region, and stack prefix

```gherkin
@local
Scenario: [CLOUD-SETUP-005] A cloud operator cannot go on from step 1 until giving a region, a stack prefix, and a valid deployment name
  # Intent: confirmed
  # Review: The migration could not match apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "Sign in to existing admin account" to one test; add the test line or correct the coverage.
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the deployment name on step 1 > holds both ways forward until the name is filled in, and collapses extra spaces"
  # Coverage: partial. `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "the deployment name on step 1 holds both ways forward until the name is filled in, and collapses extra spaces" (unit, local) checks only "Sign in to existing admin account", and only for a missing name. No test holds the buttons on a missing region or checks "Stack is deployed — Continue".
  Given the cloud operator opened the cloud setup wizard on a computer with no cloud
  When the cloud operator leaves the region unchosen and the deployment name empty or invalid
  Then "Stack is deployed — Continue" and "Sign in to existing admin account" are disabled
  When the cloud operator chooses a region and enters a valid deployment name
  Then both buttons become enabled
```

```gherkin
@local
Scenario Outline: [CLOUD-SETUP-006] A cloud operator can download the template only for a deployment name of letters, digits, single spaces, hyphens, and underscores, up to 32 characters
  # Intent: confirmed
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the deployment name > accepts 1 to 32 letters, digits, single spaces, hyphens and underscores"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the deployment name > refuses punctuation, markup, braces and letters outside ASCII"
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the deployment name on step 1 > holds the download until the name uses only the allowed characters"
  # Note: The input field stops typing at 32 characters, so a longer name never reaches validation: the field keeps the first 32 characters.
  Given the cloud operator opened step 1 of the cloud setup wizard for a new deployment
  When the cloud operator enters "<name>" as the deployment name
  Then "Download bootstrap template" is <outcome>

  Examples:
    | name                              | outcome  |
    | Home Library                      | enabled  |
    | family_photos-2026                | enabled  |
    | Café                              | disabled |
    | My <b>cloud</b>                   | disabled |
    | Library {username}                | disabled |
```

```gherkin
@local
Scenario: [CLOUD-SETUP-007] A cloud operator finds the deployment name saved without spaces at either end or runs of inner spaces
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the deployment name on step 1 > holds both ways forward until the name is filled in, and collapses extra spaces"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the deployment name > normalizes away the spaces at either end and between words"
  Given the cloud operator opened step 1 of the cloud setup wizard
  When the cloud operator enters "  Home    Library " as the deployment name and continues
  Then step 1 shows the deployment name "Home Library" when the cloud operator next opens it
```

```gherkin
@local
Scenario: [CLOUD-SETUP-008] A cloud operator picks the region from the supported regions, with none chosen at first
  # Intent: confirmed
  Given the cloud operator runs admin-web on a computer with no cloud
  When the cloud operator opens step 1 of the cloud setup wizard
  Then the AWS Region field shows "Select a region"
  And the field lists only the regions Starkeep supports, each with its name and code
```

```gherkin
@local
Scenario: [CLOUD-SETUP-009] A cloud operator finds the stack prefix set to starkeep, typed in lowercase, and capped at 16 characters
  # Intent: confirmed
  # Note: CLOUD-SETUP-140 covers a prefix with characters the stack refuses.
  Given the cloud operator runs admin-web on a computer with no cloud
  When the cloud operator opens step 1 of the cloud setup wizard
  Then the Stack prefix field holds "starkeep"
  When the cloud operator types "MyStack" into the Stack prefix field
  Then the field shows "mystack"
  And the field accepts no more than 16 characters
```

```gherkin
@local
Scenario: [CLOUD-SETUP-010] A cloud operator who changes the stack prefix confirms first, then finds the later steps cleared
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "changing the stack prefix on step 1 > asks first, then saves the new prefix and the name and clears the outputs"
  # Test: apps/admin-web/__tests__/config.test.ts › "PATCH wizard-state persistence > a null value deletes the field (wizard back-navigation invalidation)"
  # Coverage: partial. `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "changing the stack prefix on step 1 asks first, then saves the new prefix and the name and clears the outputs" (unit, local) checks that the wizard asks once and saves the cleared configuration, but not the question's text or the step list's marks. `apps/admin-web/__tests__/config.test.ts` › "PATCH wizard-state persistence a null value deletes the field (wizard back-navigation invalidation)" (unit, local) checks that a cleared value leaves the saved configuration.
  Given the cloud operator completed the stack outputs step for the stack prefix "starkeep"
  When the cloud operator changes the stack prefix to "other" on step 1 and continues
  Then the wizard asks "Changing the stack prefix will clear stack outputs and all later configuration. Continue?"
  When the cloud operator confirms
  Then step 1 holds the new prefix and the deployment name
  And the stack outputs step and every later step show as not done
```

```gherkin
@local
Scenario: [CLOUD-SETUP-011] A cloud operator who cancels a stack prefix change keeps the old prefix and its stack outputs
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "changing the stack prefix on step 1 > saves nothing when the operator cancels"
  Given the cloud operator completed the stack outputs step for the stack prefix "starkeep"
  When the cloud operator changes the stack prefix on step 1, continues, and cancels the question
  Then the wizard stays on step 1
  And the wizard still holds the prefix "starkeep", and the stack outputs step still holds its values and shows as done
```

```gherkin
@local
Scenario: [CLOUD-SETUP-140] A cloud operator who enters a stack prefix the stack would refuse sees it marked invalid and cannot go on
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the stack prefix's check on step 1 > marks a prefix the stack would refuse as invalid, and holds every way forward (CLOUD-SETUP-140)"
  Given the cloud operator opened step 1 of the cloud setup wizard for a new deployment
  When the cloud operator enters a stack prefix that holds a character other than a lowercase letter, a digit, or a hyphen, or that starts with a digit or a hyphen
  Then the Stack prefix field marks the value as invalid
  And "Download bootstrap template", "Stack is deployed — Continue", and the button that picks up an existing deployment stay disabled
```

### The cloud operator's email

```gherkin
@local
Scenario: [CLOUD-SETUP-012] A cloud operator cannot download a new deployment's template without a valid email
  # Intent: confirmed
  # Review: The migration could not match apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the admin email on step 1 requires a valid email before a new deployment's download, then carries it to sign-in" to one test; add the test line or correct the coverage.
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the first admin > bakes in the email the wizard asked for on a new deployment"
  # Note: Coverage before the migration: `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "the admin email on step 1 requires a valid email before a new deployment's download, then carries it to sign-in" (unit, local).
  Given the cloud operator opened step 1 of the cloud setup wizard on a computer with no cloud
  And the cloud operator entered a deployment name and chose a region
  When the cloud operator leaves "Email address for your new Starkeep account" empty or enters an address that is not an email
  Then "Download bootstrap template" stays disabled
  When the cloud operator enters a valid email address
  Then "Download bootstrap template" becomes enabled
  And the downloaded template names that address for the cloud operator's account
```

```gherkin
@local
Scenario: [CLOUD-SETUP-013] A cloud operator on a computer that already holds a deployment gets no email field and a template that names no account
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the admin email on step 1 > asks for no email when the config already holds a deployment, and bakes none in"
  Given the cloud operator's computer already holds the deployment's user pool in its configuration
  When the cloud operator opens step 1 of the cloud setup wizard
  Then step 1 shows no email field
  And a downloaded template names no account, so a stack update cannot replace the cloud operator's existing account
```

### Creating the stack

```gherkin
@local
Scenario: [CLOUD-SETUP-014] A cloud operator downloads the bootstrap template and sees the download marked done
  # Intent: confirmed
  # Review: The migration could not match apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the admin email on step 1 requires a valid email before a new deployment's download, then carries it to sign-in" to one test; add the test line or correct the coverage. The scenario was graded partial coverage, but the migration found no test it could cite.
  # Note: Coverage before the migration: `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "the admin email on step 1 requires a valid email before a new deployment's download, then carries it to sign-in" (unit, local) checks the generated template but not the file name or the check mark.
  Given the cloud operator filled in step 1 for a new deployment
  When the cloud operator clicks "Download bootstrap template"
  Then the browser saves "starkeep-bootstrap-template.yaml"
  And the step shows a check mark beside the file name
```

```gherkin
@local
Scenario: [CLOUD-SETUP-015] A cloud operator opens the CloudFormation create-stack page with the stack name filled in
  # Intent: confirmed
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "console URL helpers > builds the create-stack URL with an optional stack name"
  # Coverage: partial. `packages/aws-bootstrap/__tests__/bootstrap-template.test.ts` › "console URL helpers builds the create-stack URL with an optional stack name" (unit) checks the address only. No test clicks the button.
  Given the cloud operator chose the region "us-west-2" and kept the stack prefix "starkeep"
  When the cloud operator clicks "Open CloudFormation console ↗"
  Then a new browser tab opens the CloudFormation create-stack page in us-west-2
  And the page's stack name reads "starkeep-bootstrap"
```

```gherkin
@local
Scenario: [CLOUD-SETUP-016] A cloud operator reads console instructions that name the stack and the email to look for
  # Intent: confirmed
  Given the cloud operator opened step 1 of the cloud setup wizard
  When the cloud operator clicks "Show full instructions"
  Then the step lists the console steps from uploading the template to submitting the stack
  And the list names the stack name "<prefix>-bootstrap" to check
  And the list tells the cloud operator to look for an email titled "Your Starkeep account" that holds the temporary password
```

```gherkin
@local
Scenario: [CLOUD-SETUP-017] A cloud operator starting a new deployment is told that a second computer should join instead
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the join notice on step 1 > points a new deployment to the dashboard's join box"
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the join notice on step 1 > leaves the notice off for a config that already holds a deployment"
  Given the cloud operator's computer holds no deployment
  When the cloud operator opens step 1 of the cloud setup wizard
  Then the step says that a second deployment keeps separate data
  And the step points the cloud operator to "Join Existing Cloud" on the dashboard
```

```gherkin
@local
Scenario: [CLOUD-SETUP-018] A cloud operator who picks up an existing deployment skips the download and moves to the stack outputs
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "an operator with an existing deployment and no local config > signs in to the existing admin account instead of deploying again"
  # Note: The button reads "Sign in to existing admin account" today. CLOUD-SETUP-141 states what its label and note say.
  Given a deployment already exists in the AWS account
  And this computer's configuration holds no cloud
  When the cloud operator chooses a region, enters the deployment name, and clicks the button that picks up an existing deployment
  Then the wizard opens the stack outputs step without asking for an email
  And no template is downloaded
```

```gherkin
@local
Scenario: [CLOUD-SETUP-141] A cloud operator sees that picking up an existing deployment is for the computer that deployed it
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "an operator with an existing deployment and no local config > says the pick-up button serves the computer that deployed the cloud, and points another computer to join (CLOUD-SETUP-141)"
  Given this computer's configuration holds no cloud
  When the cloud operator opens step 1 of the cloud setup wizard
  Then the button that picks up an existing deployment says it serves the computer that deployed the cloud and lost its configuration
  And a note beside the button tells a local operator on another computer to join the cloud instead
```

## The bootstrap stack in AWS

```gherkin
@cloud
Scenario: [CLOUD-SETUP-019] A cloud operator who creates the stack with an email gets the cloud operator's account and a temporary password by email
  # Intent: confirmed
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the first admin > creates the account only when the stack is given an email"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the first admin > puts the account in both groups"
  # Coverage: partial. `packages/aws-bootstrap/__tests__/bootstrap-template.test.ts` › "the first admin creates the account only when the stack is given an email" and "the first admin puts the account in both groups" (unit) check the template only. The tier-3 suite creates its cloud operator's account through the API with the email left blank, so no automated test creates the cloud operator's account from a real stack.
  Given the cloud operator downloaded a template for a new deployment with the cloud operator's own email as the account's email
  When the cloud operator creates the bootstrap stack from the template
  Then the cloud operator receives a temporary password at that address
  And the cloud operator finds an account for that email in the stack's user pool, with cloud operator rights and in the data group
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-020] A cloud operator finds the deployment name and a separately placed password in the invitation email
  # Intent: confirmed
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the invitation email > is titled the way the wizard tells the operator to look for it"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the invitation email > names the deployment and the username"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the invitation email > puts the temporary password alone in its own paragraph"
  # Coverage: partial. `packages/aws-bootstrap/__tests__/bootstrap-template.test.ts` › "the invitation email is titled the way the wizard tells the operator to look for it", "the invitation email names the deployment and the username", and "the invitation email puts the temporary password alone in its own paragraph" (unit) check the template. No test receives a real email.
  Given the bootstrap stack for the deployment "Home Library" named the cloud operator's email
  When the cloud operator opens the invitation email
  Then the subject reads "Your Starkeep account"
  And the body names "Home Library" and the account's username
  And the temporary password sits alone in its own paragraph, so one tap selects exactly the password
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-021] A cloud operator who creates the stack with no account email finds no account in the user pool
  # Intent: confirmed
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the first admin > creates the account only when the stack is given an email"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the first admin > takes the email from a parameter that defaults to empty"
  # Coverage: partial. The tier-3 suite creates its stack with no email, but it asserts nothing about the empty pool.
  Given the cloud operator edited a template so its account email is empty
  When the cloud operator creates the bootstrap stack from the template
  Then the cloud operator finds no account in the stack's user pool
  And no invitation email arrives
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-022] A cloud operator who updates the bootstrap stack finds the cloud operator's account unchanged, with its cloud operator rights and its data group membership
  # Intent: confirmed
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the first admin > retains the account and both memberships when removed or replaced"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the first admin > pins the account's properties, since any change replaces it in every deployment"
  # Coverage: partial. `packages/aws-bootstrap/__tests__/bootstrap-template.test.ts` › "the first admin retains the account and both memberships when removed or replaced" and "the first admin pins the account's properties, since any change replaces it in every deployment" (unit) check the template. No test updates a real stack.
  # Note: CLOUD-SETUP-143 states what the cloud operator sees at the next sign-in.
  Given the cloud operator signed in after the bootstrap stack created the cloud operator's account
  When the cloud operator updates the stack with a template that names no account email, or that changes the account's resource
  Then the cloud operator finds the same account for the cloud operator's email in the stack's user pool
  And the account still has cloud operator rights and still belongs to the data group
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-143] A cloud operator signs in with the same password and keeps cloud operator rights after a bootstrap stack update
  # Intent: confirmed
  Given the cloud operator set a permanent password after the bootstrap stack created the account
  And the cloud operator then updated the bootstrap stack, with a template that names no account email, one that changes the account's resource, or "scripts/update-bootstrap.sh --apply"
  When the cloud operator signs in to admin-web with the same email and password
  Then the sign-in succeeds
  And admin-web shows the cloud operator its cloud sections, as before the update
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-023] A cloud operator finds every value the wizard and the installer need on the stack's Outputs tab
  # Intent: confirmed
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "stack outputs > exposes every output the wizard and installer consume"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > bootstrap stack: create if missing, verify outputs"
  # Coverage: partial. `e2e-aws/src/journey.test.ts` › "bootstrap stack: create if missing, verify outputs" (tier-3 AWS, cloud) passes but checks only the user pool ID.
  Given the cloud operator created the bootstrap stack
  When the cloud operator opens the stack's Outputs tab
  Then the tab lists IdentityPoolId, UserPoolClientId, and UserPoolId among the outputs
  And the tab lists the device client, the sign-in domain, the role ARNs, the permissions boundary ARNs, and the bucket names
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-024] A cloud operator deploys the bootstrap stack with the longest allowed stack prefix
  # Intent: confirmed
  # Review: The migration could not match packages/aws-bootstrap/__tests__/policies.test.ts › "managed-policy size (AWS 6144-char ceiling) … fits under 6144 at the longest allowed prefix"; packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "template size fits CloudFormation's inline cap, as the tier-3 suite sends it" to one test; add the test line or correct the coverage. The scenario was graded partial coverage, but the migration found no test it could cite.
  # Note: Coverage before the migration: `packages/aws-bootstrap/__tests__/policies.test.ts` › the five "managed-policy size (AWS 6144-char ceiling) … fits under 6144 at the longest allowed prefix" tests and `packages/aws-bootstrap/__tests__/bootstrap-template.test.ts` › "template size fits CloudFormation's inline cap, as the tier-3 suite sends it" (unit). No test creates a stack at that prefix length.
  Given the cloud operator chose a 16-character stack prefix
  When the cloud operator creates the bootstrap stack from the downloaded template
  Then the CloudFormation console shows the stack as CREATE_COMPLETE
```

### Whether an account's email address can change

AWS fixes, when it creates a cloud's sign-in pool, whether the email address of an account can change later. A new cloud allows the change. A cloud from before the setting keeps its addresses fixed, because AWS refuses to change an existing pool. The stack's EmailCanChange parameter says which kind a cloud is.

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-500] A cloud operator who sets up a new cloud gets a sign-in pool whose accounts can change their email address
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the admin email on step 1 > requires a valid email before a new deployment's download"
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the admin email on step 1 > lets addresses change in a new cloud under another prefix, and not when the prefix returns"
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the admin email on step 1 > lets addresses change in a new cloud in another region, and not when the region returns"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the email address setting (STA-474) > keeps addresses fixed unless the template is for a new cloud"
  # Test: packages/operator/__tests__/bootstrap.test.ts › "the bootstrap stack > creates the stack inline, with the admin's email, and returns it"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the sign-in pool matches the stack's email setting, and no client lets people change their own email address"
  # Coverage: partial. No test changes an account's address on a real cloud.
  Given the AWS account holds no cloud under the stack prefix the cloud operator chose
  When the cloud operator creates the bootstrap stack with <way>
  Then the AWS console shows the stack's EmailCanChange parameter as "yes"
  And AWS accepts a new email address for an account in the stack's user pool

  Examples:
    | way                                                          |
    | the template that step 1 of the cloud setup wizard downloads |
    | "starkeep setup --cloud"                                     |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-501] A cloud operator who updates a cloud from before the email setting keeps its sign-in pool and every account
  # Intent: confirmed
  # Test: packages/operator/__tests__/bootstrap-update.test.ts › "previewBootstrapUpdate > leaves a cloud from before the email address setting on the template's default, which is no"
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the admin email on step 1 > asks for no email when the config already holds a deployment, and bakes none in"
  # Test: e2e-aws/src/bootstrap-stack.unit.test.ts › "the email address setting of a test cloud (STA-474) > updates a test cloud from before the setting without touching its pool's setting"
  # Coverage: partial. No automated test updates a real stack from before the setting.
  # Note: CLOUD-SETUP-143 states what the cloud operator sees at the next sign-in.
  Given the cloud operator created the bootstrap stack before the template had the EmailCanChange parameter
  And the stack's user pool holds accounts
  When the cloud operator updates the stack with <way>
  Then the update succeeds
  And the list of changes that AWS shows before the update does not name the user pool
  And the AWS console shows the stack's EmailCanChange parameter as "no", or shows no such parameter when the update changed nothing else
  And the stack's user pool keeps its ID, and every account keeps its user ID, email address and password

  Examples:
    | way                                                                       |
    | "starkeep update --bootstrap"                                             |
    | "scripts/update-bootstrap.sh --apply"                                     |
    | a template downloaded again from step 1 of the wizard, in the AWS console |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-502] A cloud operator who updates a cloud whose accounts can change their email address keeps it that way
  # Intent: confirmed
  # Test: packages/operator/__tests__/bootstrap-update.test.ts › "previewBootstrapUpdate > repeats the email address setting a newer cloud holds"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the email address setting (STA-474) > repeats every value a stack holds in an update, and adds none that the stack lacks"
  # Test: e2e-aws/src/bootstrap-stack.unit.test.ts › "the email address setting of a test cloud (STA-474) > creates a test cloud as a new cloud, and a later update keeps the setting"
  # Coverage: partial. No automated test applies an update that changes the user pool of a real cloud.
  Given the AWS console shows the stack's EmailCanChange parameter as "yes"
  When the cloud operator updates the stack with <way>
  Then the update succeeds
  And the AWS console still shows EmailCanChange as "yes"
  And the stack's user pool keeps its ID, and every account keeps its user ID, email address and password

  Examples:
    | way                                                                                                                   |
    | "starkeep update --bootstrap"                                                                                         |
    | "scripts/update-bootstrap.sh --apply"                                                                                 |
    | a template downloaded again from step 1 of the wizard, in the AWS console, with the parameters left as AWS shows them |
```

## Step 2: Stack outputs

```gherkin
@local
Scenario: [CLOUD-SETUP-025] A cloud operator on the stack outputs step gets a link to the Outputs tab and enters four values
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "resuming onto the last step > asks for the four outputs sign-in uses"
  # Coverage: partial. No test checks the Outputs tab link.
  # Note: The sign-in step needs CognitoDomain, because the sign-in happens on the managed login page at that domain.
  Given the cloud operator completed step 1 with the region "us-west-2" and the stack prefix "starkeep"
  When the cloud operator opens the stack outputs step
  Then the step links "CloudFormation stack" to the starkeep-bootstrap stack's Outputs tab in us-west-2
  And the step asks for CognitoDomain, IdentityPoolId, UserPoolClientId, and UserPoolId, and no other value
```

```gherkin
@local
Scenario Outline: [CLOUD-SETUP-026] A cloud operator who enters a malformed stack output sees its expected format and cannot continue
  # Intent: confirmed
  Given the cloud operator opened the stack outputs step
  When the cloud operator enters "<value>" as <field> and leaves the field
  Then the field shows "<hint>"
  And Continue stays disabled

  Examples:
    | field            | value          | hint                                                  |
    | CognitoDomain    | not a host     | A host name, such as starkeep-123456789012.auth.us-east-1.amazoncognito.com |
    | IdentityPoolId   | us-west-2:abc  | Format: us-east-1:xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx |
    | UserPoolClientId | abc-123        | Must be an alphanumeric string                        |
    | UserPoolId       | uswest2abc     | Format: us-east-1_Xxxxxxxxx                           |
```

```gherkin
@local
Scenario: [CLOUD-SETUP-027] A cloud operator who changes the user pool after a deploy confirms first, then must sign in again and redeploy
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "changing the user pool after a deploy > asks first, then clears the deploy outputs and the session"
  # Test: apps/admin-web/__tests__/config.test.ts › "PATCH wizard-state persistence > a null value deletes the field (wizard back-navigation invalidation)"
  # Coverage: partial. `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "changing the user pool after a deploy asks first, then clears the deploy outputs and the session" (unit, local) checks that the wizard asks once, opens the sign-in form, and locks the deploy step, but not the question's text. `apps/admin-web/__tests__/config.test.ts` › "PATCH wizard-state persistence a null value deletes the field (wizard back-navigation invalidation)" (unit, local) checks that a cleared output leaves the saved configuration.
  Given the cloud operator deployed the cloud from this computer
  When the cloud operator enters a different UserPoolId on the stack outputs step and continues
  Then the wizard asks "Changing the Cognito configuration will clear deployment outputs and require re-signing in. Continue?"
  When the cloud operator confirms
  Then the wizard opens the sign-in step
  And the deploy step shows as not done
```

```gherkin
@local
Scenario: [CLOUD-SETUP-028] A cloud operator who cancels a user pool change keeps the deployment and stays signed in
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "changing the user pool after a deploy > changes nothing when the operator cancels"
  Given the cloud operator deployed the cloud from this computer
  When the cloud operator enters a different UserPoolId, continues, and cancels the question
  Then the wizard stays on the stack outputs step
  And the cloud operator stays signed in, and the deploy step still shows as done
```

```gherkin
@local
Scenario: [CLOUD-SETUP-029] A cloud operator who revisits the stack outputs without a change stays signed in
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the session across steps > skips sign-in after the operator revisits the stack outputs"
  Given the cloud operator is signed in on the wizard's deploy step
  When the cloud operator opens the stack outputs step and clicks Continue without changing a value
  Then the wizard opens the deploy step again without asking for a sign-in
```

```gherkin
@local
Scenario: [CLOUD-SETUP-030] A cloud operator who changes the app client or the identity pool must sign in again
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the session across steps > asks for sign-in again when the app client changes"
  # Coverage: partial. No test changes the identity pool alone.
  Given the cloud operator is signed in on the wizard's deploy step
  When the cloud operator changes the UserPoolClientId or the IdentityPoolId on the stack outputs step and continues
  Then the wizard opens the sign-in step and offers "Open the sign-in page"
```

## Step 3: Sign in

Refusing an account without cloud operator rights at this step belongs to [users-and-access.md](users-and-access.md) (ACCESS-194), which owns that refusal here and, in ACCESS-002, on admin-web's dashboard.

```gherkin
@cloud
Scenario: [CLOUD-SETUP-031] The cloud operator signs in on the sign-in page with the emailed temporary password and sets a permanent one
  # Intent: confirmed
  # Note: Coverage before the migration: The temporary password and the new-password page belong to the managed login page, which no test drives.
  # Note: The sign-in page is Cognito's managed login page in Starkeep's style. Its own checks, such as a new password that does not match its confirmation, belong to that page.
  Given the cloud operator received a temporary password in the invitation email
  And the cloud setup wizard's stack outputs step is done
  When the cloud operator opens the sign-in step
  Then the step says "Sign in with your Starkeep admin account. The sign-in page opens in this browser." and "Check your email for your temporary password."
  When the cloud operator clicks "Open the sign-in page" and signs in there with the email address and the temporary password
  Then the sign-in page asks for a new permanent password
  When the cloud operator sets one
  Then the browser returns to the wizard, which opens the deploy step
  And no page of admin-web ever asked for the password
```

```gherkin
@local
Scenario: [CLOUD-SETUP-035] A signed-in cloud operator sees the account's email and can switch accounts
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the session across steps > shows the signed-in admin on the sign-in step and lets the admin switch accounts"
  # Coverage: partial. `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "the session across steps shows the signed-in admin on the sign-in step and lets the admin switch accounts" (unit, local) checks the account's email and the sign-out, but not the sentences or the sign-in page opening.
  Given the cloud operator is signed in on the wizard
  When the cloud operator opens the sign-in step
  Then the step says "You are signed in as an admin of this Starkeep deployment" with the account's email
  And the step says "The starkeep command on this computer uses the same sign-in."
  When the cloud operator clicks "Sign in with a different account"
  Then the session ends for admin-web and for the starkeep command alike
  And the browser opens the sign-in page
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-036] A cloud operator who entered only the four stack outputs copies no other value from the console
  # Intent: confirmed
  # Review: The migration could not match apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "signing in on the wizard saves the outputs it looks up after the sign-in" to one test; add the test line or correct the coverage.
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the outputs the wizard looks up > holds a first deploy until the lookup succeeds, then deploys"
  # Test: apps/admin-web/__tests__/cognito-outputs.test.ts › "POST /api/cognito-outputs > answers the device client and the managed login host"
  # Test: apps/admin-web/__tests__/cognito-outputs.test.ts › "POST /api/cognito-outputs > pages through the pool's clients"
  # Coverage: partial. `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "signing in on the wizard saves the outputs it looks up after the sign-in" and "the outputs the wizard looks up holds a first deploy until the lookup succeeds, then deploys" (unit, local); Cognito is stubbed in every test.
  Given the cloud operator entered only the four stack outputs on step 2
  When the cloud operator signs in on the wizard with an account that has cloud operator rights
  Then the deploy step offers "Deploy Starkeep cloud" with no request to copy another value from the console
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-037] A cloud operator whose bootstrap stack predates the device client or the sign-in domain is told to update the stack
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > asks for the stack outputs when the configuration names no sign-in page (ACCESS-210)"
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "cloud bootstrap-update > for a caller that records the stack's outputs > saves an output that config.json lacks after applying, such as CognitoDomain"
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "cloud bootstrap-update > for a caller that records the stack's outputs > saves them when the stack already matches, as after an update by another command"
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > says nothing of a preview when --bootstrap applies the change"
  # Test: apps/admin-web/__tests__/cognito-outputs.test.ts › "POST /api/cognito-outputs > says to update the stack when the pool has no device client"
  # Coverage: partial. `packages/cli/__tests__/bootstrap-update.test.ts` › "saves an output that config.json lacks after applying, such as CognitoDomain" and "saves them when the stack already matches, as after an update by another command" (unit, CloudFormation is a stand-in); No test drives the sign-in step's message in the wizard, and no test signs in after the update.
  Given the bootstrap stack predates the managed sign-in domain, so the stack has no CognitoDomain output
  When the cloud operator opens the sign-in step, or runs "starkeep login --admin"
  Then the cloud operator is told that the admin sign-in needs the CognitoDomain output, and that a bootstrap stack from before the managed sign-in page must be updated first with "starkeep update --platform --bootstrap"
  And no sign-in starts
  When the cloud operator runs "starkeep update --platform --bootstrap" with the AWS account owner's credentials
  Then the output says "Recorded the bootstrap stack's new outputs in config.json."
  And the admin sign-in starts, in that update or in the next "starkeep login --admin"
  Given the stack has the sign-in domain but predates the device client
  When the cloud operator signs in and reaches the deploy step
  Then the deploy step says to update the bootstrap stack with a newly downloaded template and sign in again
  And "Deploy Starkeep cloud" stays disabled
  And the step offers "Look up again"
```

```gherkin
@local
Scenario: [CLOUD-SETUP-038] A cloud operator sees that the looked-up values could not be saved and can retry
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the outputs the wizard looks up > says so when saving the looked-up outputs fails, then retries"
  Given the stack has the device client and the sign-in domain
  And admin-web cannot save to this computer's configuration
  When the cloud operator signs in on the wizard with an account that has cloud operator rights
  Then the deploy step says the save failed
  And the step offers "Look up again", which looks the values up and saves them again
```

## Step 4: Deploy

The sign-in page's display of the deployment name after a deploy belongs to [users-and-access.md](users-and-access.md) (ACCESS-032).

```gherkin
@local
Scenario: [CLOUD-SETUP-039] A cloud operator cannot deploy until the wizard finishes looking up the device client and the sign-in domain
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the outputs the wizard looks up > shows a running lookup as a wait in place of the last error"
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the outputs the wizard looks up > holds a first deploy until the lookup succeeds, then deploys"
  Given the cloud operator signed in on the wizard with an account that has cloud operator rights
  And the lookup of the device client and the sign-in domain is still running
  When the cloud operator opens the deploy step
  Then the step shows "Looking up the stack's device client and sign-in domain…"
  And "Deploy Starkeep cloud" stays disabled until the lookup succeeds
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-040] A cloud operator who deploys watches the cloud data server pass, then the Drive pass, in the installer's log
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the deploy, end to end > runs both passes, restarts the daemon once, then offers Continue"
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the deploy, end to end > shows the installer's own log lines while it runs"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > installs cloud-data-server via the real CLI"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > installs Drive in the cloud (User-Data-Owner identity)"
  # Coverage: partial. `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "the deploy, end to end runs both passes, restarts the daemon once, then offers Continue" and "the deploy, end to end shows the installer's own log lines while it runs" (unit, local) stub the installer. `e2e-aws/src/journey.test.ts` › "installs cloud-data-server via the real CLI" and "installs Drive in the cloud (User-Data-Owner identity)" (tier-3 AWS, cloud) passes but run the real installers from the command line, not from the wizard.
  # Note: Drive's own behavior once installed belongs to drive.md.
  Given the cloud operator signed in on the wizard with an account that has cloud operator rights, and the lookup succeeded
  When the cloud operator clicks "Deploy Starkeep cloud"
  Then the log shows "── Deploying cloud-data-server ──" followed by the installer's own lines
  And after that pass succeeds, the log shows "── Deploying Starkeep Drive ──" followed by the Drive installer's lines
  And the cloud operator reaches the cloud at its new address once both passes finish
```

```gherkin
@local
Scenario: [CLOUD-SETUP-041] A cloud operator finds this computer syncing with the new cloud after a deploy, with no manual restart
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the deploy, end to end > runs both passes, restarts the daemon once, then offers Continue"
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the deploy, end to end > shows the installer's own log lines while it runs"
  # Test: apps/admin-web/__tests__/integration/daemon-orphan.test.ts › "workspace daemon that replaced itself (stale pid file, successor on the port) > a config-change restart still finds it running"
  # Coverage: partial. No test checks that files sync with the new cloud afterward.
  Given the local data server runs on this computer
  When the cloud operator deploys from the wizard and waits for both passes to finish
  Then the log shows "[Restarted local-data-server to apply new cloud config]" exactly once
  And the files on this computer sync with the new cloud without the cloud operator restarting anything
```

```gherkin
@local
Scenario: [CLOUD-SETUP-042] A cloud operator is warned when the local data server cannot restart, and the deploy still succeeds
  # Intent: confirmed
  Given the local data server on this computer cannot be restarted
  When the cloud operator deploys from the wizard and waits for both passes to finish
  Then the log shows "[Warning: could not restart local-data-server: …]" with the reason
  And the deploy step still offers "Continue →"
```

```gherkin
@local
Scenario: [CLOUD-SETUP-043] A cloud operator returns to the dashboard with Continue after a deploy
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "what Continue does > sends the operator to the dashboard"
  Given a deploy from the wizard succeeded
  When the cloud operator clicks "Continue →"
  Then admin-web opens the dashboard
```

```gherkin
@local
Scenario: [CLOUD-SETUP-044] A cloud operator whose deploy fails sees the error and can retry
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "a deploy that fails > offers a retry and navigates nowhere"
  # Coverage: partial. `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "a deploy that fails offers a retry and navigates nowhere" (unit, local) checks "Retry install" and that the wizard stays, but not the log's "Error:" line.
  Given the cloud operator is signed in on the deploy step
  And AWS refuses a step of a deploy pass for a reason other than an expired session
  When the cloud operator clicks "Deploy Starkeep cloud"
  Then the log ends with "Error:" and the reason
  And the step offers "Retry install"
  And the wizard stays on the deploy step
```

```gherkin
@local
Scenario: [CLOUD-SETUP-045] A cloud operator whose sign-in expires mid-deploy signs in again and keeps the progress
  # Intent: confirmed
  # Note: Coverage before the migration: No test runs a deploy whose sign-in expires.
  Given the cloud operator is signed in on the deploy step
  And the cloud operator's sign-in will expire before the deploy finishes
  When the cloud operator clicks "Deploy Starkeep cloud"
  Then the step says "Your admin sign-in expired or ended. Sign in again to retry the deploy — your progress so far is preserved."
  When the cloud operator clicks "Sign in again"
  Then the wizard opens the sign-in step
  And after the sign-in the deploy step offers the deploy again
```

```gherkin
@local
Scenario: [CLOUD-SETUP-046] A cloud operator who reloads mid-deploy follows the running deploy instead of starting another
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/install-stream.test.ts › "a run that outlives admin-web > is followed by a restarted admin-web, which starts no second installer"
  # Test: apps/admin-web/__tests__/install-stream.test.ts › "reattaching to a run in progress > does not spawn a second installer when a POST arrives mid-run"
  # Test: apps/admin-web/__tests__/install-stream-client.test.ts › "runInstallStream > reconnects with reattach after the stream drops, and finishes on the reconnected stream"
  # Coverage: partial. No test reloads the wizard mid-deploy.
  Given the cloud operator started a deploy from the wizard, and the deploy is still running
  When the cloud operator reloads the cloud setup page, or restarts admin-web
  Then the deploy step shows the running deploy's log from where it was
  And the log shows no second deploy starting
  And a deploy that reached its Drive pass still finishes that pass
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-047] A cloud operator sees the deployed cloud's summary with its reachability, its address, and Redeploy
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "resuming onto the last step > lands on the deploy step when the config and the session are both complete"
  # Coverage: partial. `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "resuming onto the last step lands on the deploy step when the config and the session are both complete" (unit, local) reaches the card's Redeploy button. No test checks the badge, the address, or the offline reason.
  # Note: The dashboard's own online badge belongs to cloud-runtime.md.
  Given the cloud operator deployed the cloud from this computer
  When the cloud operator opens the deploy step
  Then the step shows a "Starkeep cloud" card with an online or offline badge
  And the card shows the cloud's gateway address
  And an unreachable cloud shows "Could not reach the cloud data server:" with the reason
  And the card offers "Redeploy"
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-048] A cloud operator who redeploys updates the existing cloud in place
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the deploy, end to end > runs both passes, restarts the daemon once, then offers Continue"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > installs cloud-data-server via the real CLI"
  # Coverage: partial. `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "the deploy, end to end runs both passes, restarts the daemon once, then offers Continue" (unit, local) drives Redeploy with a stubbed installer. `e2e-aws/src/journey.test.ts` › "installs cloud-data-server via the real CLI" (tier-3 AWS, cloud) passes and checks that the live function runs the freshly built bundle, but runs the installer from the command line.
  Given the cloud operator deployed the cloud from this computer and pulled newer Starkeep code
  When the cloud operator clicks "Redeploy" on the deploy step
  Then the log shows the cloud data server pass and then the Drive pass
  And the cloud keeps its address, its data, and its accounts
  And the cloud runs the newer code
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-050] A cloud operator who deploys from a second computer keeps the deployment's name
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "a deploy from a second computer (CLOUD-SETUP-050) > keeps the deployment's name on the sign-in page, whatever name the second computer holds (CLOUD-SETUP-050)"
  # Coverage: partial. The test stands in for the deploy and checks only the name it writes to the sign-in page. No test checks the cloud's address, the single cloud in the AWS account, or the version the cloud runs after the deploy.
  Given the cloud was deployed from a first computer
  And a second computer reached the deploy step by picking up the existing deployment
  And the second computer holds the version of Starkeep the cloud runs, or a newer one
  When the cloud operator clicks "Deploy Starkeep cloud" on the second computer
  Then the cloud keeps its address, and the AWS account holds no second cloud
  And the cloud runs the second computer's version
  And the sign-in page keeps the deployment's existing name, whatever name the cloud operator typed on the second computer
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-142] A cloud operator who deploys an older version than the cloud runs confirms the rollback first
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "a deploy that would roll the cloud back > says the deploy would roll the cloud back to an older version, and asks before deploying (CLOUD-SETUP-142)"
  # Coverage: partial. The test stands in for the deploy route with the refusal the installer's guard gives today. No test checks that the deploy runs once the cloud operator confirms.
  Given the cloud runs a newer version of Starkeep than this computer holds
  When the cloud operator clicks "Deploy Starkeep cloud"
  Then the wizard says that the deploy would roll the cloud back to an older version, and asks the cloud operator to confirm
  And the deploy starts only after the cloud operator confirms
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-200] A cloud operator deploys a new cloud, in an account made with "aws signup" or any other, and the cloud starts without a cost report
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts › "the cost report switch (STA-148) > declares no report, no billing bucket and no bucket policy when the report is off and no bucket is kept"
  # Test: packages/admin-installer/__tests__/cost-report-switch.test.ts › "resolveCostReport > starts a new deployment with the report off and no bucket (CLOUD-SETUP-200)"
  # Test: packages/admin-installer/__tests__/cost-report-switch.test.ts › "the orphan cleaner's billing candidates > leaves the report and the billing bucket alone while the switch is off"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > starts a cold install without a cost report or billing bucket, and keeps a warm stack's switch (CLOUD-SETUP-200, CLOUD-SETUP-201)"
  # Coverage: partial. The unit tests assert the deploy program and the switch, with Pulumi and AWS stood in for. No test deploys into an account made with "aws signup" (the STA-149 live check), or asserts the sign-in page after a cold deploy.
  # Note: AWS's fixed policies for an account made with "aws signup" deny the legacy cost and usage report and Data Exports on both plans (STA-147, row D12). The account's project region is the one AWS assigned at sign-up. The STA-149 live check confirms the deploy there.
  # Note: The Costs section then asks Cost Explorer on a click (CLOUD-RUN-090). Where the account allows the report, the cloud operator may turn it on later (CLOUD-SETUP-202).
  Given the cloud operator holds credentials for <account>
  And the cloud operator chose <region> for the deployment
  When the cloud operator clicks "Deploy Starkeep cloud"
  Then the deploy finishes without an AWS refusal
  And the cloud serves its sign-in page at the deployment's address
  And the AWS console shows no cost and usage report and no billing bucket for the deployment

  Examples:
    | account                                                                  | region                       |
    | an AWS account made with "aws signup", on the Free plan or the Paid plan | the account's project region |
    | an AWS account made any other way                                        | a region                     |
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-262] The first cloud operator of a new deployment uses every cloud app
  # Intent: confirmed
  Given the bootstrap created the cloud operator's first account
  And the cloud operator installed Photos in the cloud
  When the cloud operator signs in to Photos in a browser
  Then Photos shows the cloud operator's own data
```

## Resuming the wizard

```gherkin
@local
Scenario: [CLOUD-SETUP-051] A cloud operator who reopens the wizard lands on the first step not yet done
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "resuming onto the last step > lands on the deploy step when the config and the session are both complete"
  # Test: apps/admin-web/__tests__/pages.test.tsx › "the cloud-setup page > starts at step 1 for a machine with no cloud configured"
  # Coverage: partial. No test resumes onto step 2 or step 3.
  Given the cloud operator finished some of the wizard's steps earlier
  When the cloud operator opens the cloud setup page again
  Then the wizard shows "Resuming session…" while it reads the saved state
  And the wizard opens the first step that is not done, with earlier steps marked done
```

```gherkin
@local
Scenario: [CLOUD-SETUP-052] A cloud operator whose stored sign-in has lapsed lands on the sign-in form
  # Intent: confirmed
  # Review: The migration could not match apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "a stored session that no longer refreshes lands on the sign-in form" to one test; add the test line or correct the coverage. The scenario was graded full coverage, but the migration found no test it could cite.
  # Note: Coverage before the migration: `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "a stored session that no longer refreshes lands on the sign-in form" (unit, local).
  Given the cloud operator signed in on the wizard earlier
  And the stored sign-in can no longer be refreshed
  When the cloud operator opens the cloud setup page
  Then the wizard opens the sign-in form
```

```gherkin
@local
Scenario: [CLOUD-SETUP-053] A cloud operator whose saved deployment name is missing or invalid lands on step 1
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the deployment name on step 1 > reopens step 1 for a stored name that fails validation"
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "the deployment name on step 1 > reopens step 1 for a deployment saved before the name existed"
  Given this computer's configuration holds no deployment name, or one that fails validation
  When the cloud operator opens the cloud setup page
  Then the wizard opens step 1 so the cloud operator can name the deployment
```

```gherkin
@local
Scenario: [CLOUD-SETUP-054] A cloud operator who reaches the deploy step without signing in is asked to sign in first
  # Intent: confirmed
  # Review: The migration could not match apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "a stored session that no longer refreshes sends the operator from the deploy step to the sign-in form" to one test; add the test line or correct the coverage. The scenario was graded partial coverage, but the migration found no test it could cite.
  # Note: Coverage before the migration: `apps/admin-web/__tests__/cloud-setup-navigation.test.tsx` › "a stored session that no longer refreshes sends the operator from the deploy step to the sign-in form" (unit, local) checks "Go to Sign In" and the sign-in form, but not the step's message.
  Given the cloud operator holds no live sign-in with cloud operator rights on the wizard
  When the cloud operator opens the deploy step
  Then the step says "You need to sign in before deploying. Please complete step 3 first."
  When the cloud operator clicks "Go to Sign In"
  Then the wizard opens the sign-in form
```

## Setting up the cloud from the terminal

`starkeep setup --cloud` does the wizard's work in one command. Only the bootstrap stack uses the terminal's own AWS credentials. Every later step runs as the cloud operator who signed in on the sign-in page. The command's conventions belong to [command-line.md](command-line.md), and the admin session it opens belongs to [users-and-access.md](users-and-access.md) (ACCESS-195).

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-146] A cloud operator deploys a new cloud and syncs this computer with it in one command
  # Intent: confirmed
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > runs every phase in order on a bare account"
  # Coverage: partial. The test checks the phases with stand-ins for AWS, and no test checks the output or runs the setup against AWS.
  # Note: The second sign-in, for sync, usually needs no password, because the sign-in page remembers the first one.
  Given the cloud operator's terminal holds AWS credentials for an account with no Starkeep deployment
  When the cloud operator runs 'starkeep setup --cloud --region us-east-2 --name "Home" --admin-email <email>' and answers yes
  Then the output names the account, the caller, and the region the bootstrap stack uses
  And the output says the stack is being created and that Cognito then emails <email> a temporary password
  When the cloud operator signs in on the sign-in page that opens, with the temporary password, and sets a permanent one
  Then the output says it installs the cloud data server, which "takes 10 to 20 minutes", and then Drive
  And the output says "Sign this computer in to sync, with the same account."
  And the output ends with "The cloud is set up, and this computer syncs with it."
  And admin-web's dashboard shows the deployed cloud, and the This Machine section shows the computer signed in
```

```gherkin
@local
Scenario: [CLOUD-SETUP-147] A cloud operator sees the AWS account and is asked before the bootstrap stack is created
  # Intent: confirmed
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > stops at the stack's creation without a terminal or --yes"
  # Coverage: partial. No test checks the question's words or a declined answer.
  # Note: "--yes" answers the question. A run with no terminal and no "--yes" stops with status 3 (CLI-024).
  Given the cloud operator's terminal holds AWS credentials
  When the cloud operator runs "starkeep setup --cloud" with a region, a name, and an email
  Then the output says "The bootstrap stack uses this terminal's AWS credentials:" with the account, the caller's ARN, and the region
  And the command asks "Create the stack starkeep-bootstrap in account <account>, <region>? [y/N]"
  When the cloud operator answers anything other than yes
  Then the output says "Setup stopped before creating the bootstrap stack."
  And the cloud operator finds no new stack in the AWS account
```

```gherkin
@local
Scenario: [CLOUD-SETUP-148] A cloud operator who uses the account's root user is warned to use a safer identity
  # Intent: confirmed
  # Test: packages/operator/__tests__/bootstrap.test.ts › "callerIdentity > names the account and the caller, and spots the root user"
  # Coverage: partial. No test checks the warning's words in the setup's output.
  Given the cloud operator's terminal holds the AWS account's root user credentials
  When the cloud operator runs "starkeep setup --cloud" with a region, a name, and an email
  Then the output warns "Warning: these are the account's root user credentials. An IAM user or SSO role is safer."
  And setup still asks before creating the stack
```

```gherkin
@local
Scenario: [CLOUD-SETUP-149] A cloud operator whose terminal credentials belong to another account than this computer's cloud is refused
  # Intent: confirmed
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > refuses credentials for another account than config.json names"
  Given this computer's configuration names one AWS account
  And the cloud operator's terminal holds credentials for another account
  When the cloud operator runs "starkeep setup --cloud --region us-east-2"
  Then the output says "config.json names account <account>, but these credentials belong to <other account>. Sign in to the right account, then run setup again."
  And the cloud operator finds nothing created in either account
```

```gherkin
@local
Scenario Outline: [CLOUD-SETUP-150] A cloud operator who leaves out a value a new cloud needs is told which flag gives it
  # Intent: confirmed
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > asks for the region, the name and the admin's email before touching AWS"
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > refuses a prefix the template would refuse"
  # Coverage: partial. No test checks the messages, the name's rule, or "--cloud" with "--join".
  Given this computer has no cloud setup
  When the cloud operator runs "starkeep setup --cloud <flags>"
  Then the output says "<message>"
  And the command exits with status 2, before any change in AWS

  Examples:
    | flags                                                    | message                                                                                                                   |
    | --name Home --admin-email <email>                        | Name the AWS region for the new cloud: --region, such as us-east-2.                                                      |
    | --region us-east-2 --admin-email <email>                 | Name the deployment: --name "Home". The sign-in page shows it.                                                            |
    | --region us-east-2 --name Home                           | Name the first admin's email: --admin-email. Cognito sends it a temporary password.                                       |
    | --region us-east-2 --name "Home!" --admin-email <email>  | --name takes 1 to 32 letters, digits, spaces, hyphens and underscores, with single spaces between words.                  |
    | --region us-east-2 --prefix Star_Keep                    | --prefix must start with a lowercase letter, hold only lowercase letters, digits and hyphens, and be at most <limit> long. |
    | --join https://d123.cloudfront.net                       | Choose --cloud or --join, not both.                                                                                       |
```

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-151] A cloud operator whose account already holds the bootstrap stack sets up on it without creating another
  # Intent: confirmed
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > uses an existing stack with the prefix instead of creating one"
  # Coverage: partial. No test checks the message.
  Given the AWS account holds a usable "starkeep-bootstrap" stack
  And this computer's configuration holds none of its outputs
  When the cloud operator runs "starkeep setup --cloud --region us-east-2 --name Home"
  Then the output says "The stack starkeep-bootstrap exists; setup uses its outputs. If it is out of date, run scripts/update-bootstrap.sh."
  And setup goes on to the sign-in and the installs
```

```gherkin
@local
Scenario: [CLOUD-SETUP-152] A cloud operator whose bootstrap stack is in a failed state is told to tear it down first
  # Intent: confirmed
  # Note: Coverage before the migration: No test runs the setup against a failed stack.
  Given the AWS account holds a "starkeep-bootstrap" stack that failed to create
  When the cloud operator runs "starkeep setup --cloud --region us-east-2"
  Then the output says "The stack starkeep-bootstrap exists but is ROLLBACK_COMPLETE. Preview its teardown with scripts/teardown-bootstrap.sh --dry-run --prefix starkeep --region us-east-2, tear it down, and run setup again."
  And setup changes nothing in AWS
```

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-153] A cloud operator who runs setup again after a failure resumes after the steps that finished
  # Intent: confirmed
  # Review: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > resumes at login-admin after it failed"
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > resumes at install-cloud-data-server after it failed"
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > resumes at install-drive after it failed"
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > resumes at login-sync after it failed"
  # Coverage: partial. No test checks the messages.
  # Note: A run whose admin session is still open skips the sign-in. A computer that already syncs says "This computer already syncs." A data server that started before the cloud existed restarts, even when the run installs nothing, such as after a terminal that closed once the Drive install had finished on its own.
  Given a "starkeep setup --cloud" run created the stack, signed the cloud operator in, and installed the cloud data server, and then the Drive install failed
  When the cloud operator runs "starkeep setup --cloud" again
  Then the output says "The bootstrap stack's outputs are recorded (starkeep, <region>)." and "The cloud data server is installed (<address>)."
  And the output says "Installing Drive…", with no second stack, sign-in, or cloud data server install
  And the run ends with "The cloud is set up, and this computer syncs with it."
```

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-154] A cloud operator whose terminal closes during the cloud data server install finds the install going on, and the next run follows it
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-run.test.ts › "runCloud with the lock free > says it followed a run that was already going (APP-LIFE-248)"
  # Coverage: partial. `packages/cli/__tests__/cloud-run.test.ts` › "says it followed a run that was already going (APP-LIFE-248)" (unit, local) covers the follow that the setup shares. No test follows the cloud data server install through the setup.
  Given a "starkeep setup --cloud" run is installing the cloud data server
  When the cloud operator closes the terminal and runs "starkeep setup --cloud" again before the install ends
  Then the new run shows the install's progress from its start, with no second install
  And the output says "Followed a cloud data server install run that was already going."
```

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-155] A cloud operator sets up the cloud with a custom domain
  # Intent: confirmed
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > saves --domain in the form the install compares against (CLOUD-SETUP-155)"
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > refuses a --domain that `starkeep cloud domain set` refuses, before any phase (CLOUD-SETUP-155)"
  # Coverage: partial. `packages/cli/__tests__/setup-cloud.test.ts` › "saves --domain in the form the install compares against (CLOUD-SETUP-155)" and "refuses a --domain that `starkeep cloud domain set` refuses, before any phase (CLOUD-SETUP-155)" (unit, local) check the last clause. No test reads the install's summary.
  # Note: A later run with "--domain" installs the cloud data server again with the new domain, and an empty "--domain" removes it. "starkeep cloud domain" covers every later step, as CLOUD-SETUP-179 to CLOUD-SETUP-187 state. The domain's own steps belong to "Custom domain".
  When the cloud operator runs "starkeep setup --cloud" with a region, a name, an email, and "--domain photos.example.com"
  Then the install's summary names "photos.example.com" after "customDomain"
  And the summary says which step the domain still awaits, such as the record to add, and to install again
  And a domain that "starkeep cloud domain set" would refuse stops the setup with the same message before anything is saved
```

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-156] A cloud operator installs apps in the new cloud as part of the setup
  # Intent: confirmed
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > runs every phase in order on a bare account"
  # Coverage: partial. `packages/cli/__tests__/setup-cloud.test.ts` › "runs every phase in order on a bare account" (unit, local) checks that the apps install after Drive. No test checks the consent questions or the apps' addresses.
  When the cloud operator runs "starkeep setup --cloud" with a region, a name, an email, and "--apps dice,notes"
  Then after Drive, the output shows the consent words for "dice" and asks "Approve and install? [y/N]", then the same for "notes"
  And each approved app answers at its address under "/apps/" in the new cloud
```

## Installing the cloud data server from the terminal

`starkeep setup --cloud` installs the cloud data server for a person, and admin-web's wizard runs the same install. The scenarios below run the installer package's script, which the end-to-end tests use too.

```gherkin
@cloud
Scenario: [CLOUD-SETUP-055] A cloud operator who runs the install command without a sign-in is told to sign in first, and the command asks for no password
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "the install command without a sign-in (CLOUD-SETUP-055) > tells the operator to sign in first, once, and asks for nothing (CLOUD-SETUP-055)"
  # Coverage: partial. No test runs the command again after "starkeep login --admin".
  # Note: Coverage before the migration: No test runs an installer script without a session.
  Given this computer's cloud setup is done through the stack outputs step
  And no admin session is open on this computer, from admin-web or from "starkeep login --admin"
  When the cloud operator runs "pnpm --filter @starkeep/admin-installer cli:install-cloud-data-server"
  Then the command says "Error: Sign in as the Starkeep admin first: run `starkeep login --admin`, or sign in in admin-web."
  And the command asks for no email or password, and changes nothing in AWS
  And after "starkeep login --admin" the same command runs as the signed-in cloud operator
```

```gherkin
@local
Scenario Outline: [CLOUD-SETUP-056] A cloud operator who runs the install command on an unfinished setup is refused and told the fix
  # Intent: confirmed
  # Note: Coverage before the migration: none.
  Given this computer's configuration <state>
  When the cloud operator runs the cloud data server install command
  Then the command exits with "Error: <message>"
  And the command asks for no password and changes nothing in AWS

  Examples:
    | state                          | message                                                                                                                                                                      |
    | does not exist                 | <config path> not found. Set up the cloud first: `starkeep setup --cloud`, or Cloud setup in admin-web.                                                                      |
    | holds no device client         | <config path> has no deviceUserPoolClientId. Run `starkeep setup --cloud`, or the Stack outputs step of admin-web's cloud setup. If the field stays missing, update the bootstrap stack first. |
    | holds no sign-in domain        | <config path> has no cognitoDomain. Run `starkeep setup --cloud`, or the Stack outputs step of admin-web's cloud setup. If the field stays missing, update the bootstrap stack first.          |
    | holds no valid deployment name | <config path> has no valid deploymentName. Name the deployment with `starkeep setup --cloud --name`, or on step 1 of admin-web's cloud setup.                                |
```

```gherkin
@local
Scenario: [CLOUD-SETUP-057] A cloud operator who runs a non-interactive install without credentials in the environment is refused
  # Intent: confirmed
  # Note: Coverage before the migration: The tier-3 suite passes credentials, so only the passing path runs.
  Given the shell holds no AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, or AWS_SESSION_TOKEN
  When the cloud operator runs the install command with "--non-interactive"
  Then the command exits with "--non-interactive requires AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN env vars"
  And the command asks for nothing
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-058] A cloud operator sees the cloud's address, file bucket, and database, and any custom-domain step left to do, when the install finishes
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > installs cloud-data-server via the real CLI"
  # Coverage: partial. `e2e-aws/src/journey.test.ts` › "installs cloud-data-server via the real CLI" (tier-3 AWS, cloud) checks that the configuration gains the gateway address and the database endpoint, and that the cloud answers its health check. No test reads the printed summary or a custom-domain hint.
  Given the cloud operator finished steps 1 to 3 of the cloud setup wizard on this computer
  When the cloud operator, signed in with an account that has cloud operator rights, runs the install command and waits for it to finish
  Then the command prints "Install complete." with the cloud's gateway address, its public address, its file bucket, and its database endpoint
  And a custom domain that still awaits a step prints the record to add and says to install again
  And the dashboard on this computer then shows the deployed cloud
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-240] A cloud operator finds a new cloud backed up daily, with each backup kept for 30 days
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp: backups (STA-309) > sets up daily backups kept 30 days on a new cloud, and names them in the summary (CLOUD-SETUP-240)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "ensureBackups > creates the vault, then the plan with daily backups kept 30 days, then its selection (CLOUD-SETUP-240)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the install set up daily backups, each kept 30 days (CLOUD-SETUP-240)"
  # Coverage: partial. No unit test waits a day for the first scheduled backup; the tier-3 journey checks the settings on real AWS.
  # Note: The same holds for a first deploy from the wizard's Deploy step and from "starkeep cloud setup".
  Given the AWS account holds no Starkeep cloud data server for this deployment
  When the cloud operator installs the cloud data server and waits for the install to finish
  Then the install's summary says "Backups: daily, kept 30 days."
  And "starkeep cloud backup" shows "Backups: daily, kept 30 days."
  And a day later "starkeep cloud backup list" shows one scheduled backup that expires 30 days after it was taken
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-059] A cloud operator whose install fails sees the error and a non-zero exit status
  # Intent: confirmed
  # Note: Coverage before the migration: The tier-3 harness and admin-web rely on the exit status, but no test makes an install fail.
  Given AWS refuses a step of the install
  When the cloud operator runs the install command
  Then the command prints the error
  And the command exits with a non-zero status, so a script or admin-web that runs it sees the failure
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-060] A cloud operator finds a real install's database protected and its file bucket versioned, and a test install's left unprotected
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts › "real installs (ephemeral=false) are hardened > protects the DSQL cluster from deletion"
  # Test: packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts › "real installs (ephemeral=false) are hardened > enables versioning on the files bucket"
  # Test: packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts › "ephemeral e2e installs (ephemeral=true) skip hardening > leaves the DSQL cluster unprotected so teardown can drop it"
  # Test: packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts › "isEphemeralInstall is fail-safe — a real install can't be marked ephemeral by accident > is true only when the explicit flag is present"
  # Coverage: partial. `packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts` › "real installs (ephemeral=false) are hardened protects the DSQL cluster from deletion", "enables versioning on the files bucket", "ephemeral e2e installs (ephemeral=true) skip hardening leaves the DSQL cluster unprotected so teardown can drop it", and "isEphemeralInstall is fail-safe — a real install can't be marked ephemeral by accident is true only when the explicit flag is present" (unit) check the install program. The tier-3 suite installs with `--ephemeral` only, so no real install is checked in AWS.
  Given the cloud operator finished steps 1 to 3 of the cloud setup wizard
  When the cloud operator installs the cloud data server without "--ephemeral"
  Then the cloud operator finds deletion protection turned on for the deployment's database
  And the cloud operator finds versioning turned on for the file bucket
  When the cloud operator installs a test deployment with "--ephemeral", as the cloud test suites do
  Then the cloud operator finds neither protection, so a teardown removes the database and the bucket
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-061] A cloud operator who installs again keeps the stored state passphrase and updates the deployment in place
  # Intent: confirmed
  # Note: Coverage before the migration: No single test run installs twice.
  # Note: CLOUD-SETUP-048 covers the same update through the wizard's Redeploy.
  Given the cloud operator installed the cloud data server earlier
  When the cloud operator runs the install command again
  Then the command prints "The passphrase exists; leaving it as it is." for the state passphrase
  And the cloud keeps its address, its data, and its accounts
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-062] A cloud operator who installs with an AWS profile set in the shell changes only the deployment's account, with the permissions of the cloud operator's sign-in
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/aws-env.test.ts › "withoutAwsVariables > removes every AWS_ variable and keeps the rest"
  # Test: packages/admin-installer/__tests__/aws-env.test.ts › "installerEnv > hands the child only the wizard's credentials and region"
  # Test: packages/admin-installer/__tests__/aws-env.test.ts › "useOnlyAwsCredentials > replaces this process's AWS environment"
  # Coverage: partial. No test runs an install with a profile set.
  # Note: An app's build step during an install finds no AWS variables in its own environment, but the same design notes (section "What removing the variables does") record that a build script can still read the installer's environment. That limit belongs to the app-credential question in users-and-access.md.
  Given the cloud operator's shell sets AWS_PROFILE or holds another AWS key pair
  When the cloud operator installs the cloud data server from the terminal or from the wizard
  Then the cloud operator finds the install's changes in the deployment's AWS account, made with the permissions of the cloud operator's sign-in
  And the cloud operator finds nothing changed in an account the shell's profile names
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-063] A cloud operator sees an install finish through AWS's delay before a fresh IAM grant takes effect
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > installs cloud-data-server via the real CLI"
  # Test: packages/admin-installer/__tests__/s3-retry.test.ts › "putAppKeepFile > retries the keep-file PutObject through the fresh-role InvalidAccessKeyId window"
  # Coverage: partial. `e2e-aws/src/journey.test.ts` › "installs cloud-data-server via the real CLI" (tier-3 AWS, cloud) finishes an install against fresh grants, but does not force a delay. `packages/admin-installer/__tests__/s3-retry.test.ts` › "putAppKeepFile retries the keep-file PutObject through the fresh-role InvalidAccessKeyId window" (unit) covers the same wait for an app's role only.
  Given AWS refuses the install's fresh temporary permissions for up to a few minutes after the install grants them
  When the cloud operator installs the cloud data server
  Then the command waits and retries instead of failing
  And the install finishes once the grant takes effect
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-064] A cloud operator whose bootstrap stack is out of date is told the update that applies it when an install is refused
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/bootstrap-hint.test.ts › "withBootstrapHint > names the update that applies the bootstrap stack when the boundary refused a call"
  # Test: packages/admin-installer/__tests__/bootstrap-hint.test.ts › "withBootstrapHint > leaves any other failure alone"
  # Coverage: partial. No test runs an install against an outdated stack.
  Given the bootstrap stack predates a permission that the current cloud data server needs
  When the cloud operator installs the cloud data server
  Then the install fails with a message that starts "This deployment's bootstrap predates"
  And the message names "starkeep update --platform --bootstrap" and keeps AWS's own refusal text
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-382] A cloud operator who installs a new cloud with apps on their own addresses finds no CloudFront key value store in the AWS account
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/no-key-value-store.test.ts › "no KeyValueStore (STA-409) > no source file uses the store's client, reads a store at the edge, or declares one"
  # Test: packages/admin-installer/__tests__/no-key-value-store.test.ts › "no KeyValueStore (STA-409) > no boundary or temp policy grants a store action, except the cloud data server's describe and delete"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > keeps the address map in the edge functions, which read no key value store (CLOUD-SETUP-382)"
  # Coverage: partial. The static checks show that no code path creates or calls a store, and the tier-3 custom-domain run checks that the deployed functions read none, both without a billed call. No test reads the account's list of stores, because that list call bills.
  # Note: A CloudFront key value store bills every API call and has no free tier (STA-409). Own addresses work without one.
  Given the AWS account holds no deployment with the prefix "sk1"
  When the cloud operator installs the cloud data server with the prefix "sk1" on the custom domain "cloud.example.com"
  And the cloud operator installs "dice" on its own address, moves it to the shared address and back, and uninstalls it
  Then "dice" answered on "dice.cloud.example.com" while it held its own address
  And the AWS console's list of CloudFront key value stores shows no store for "sk1" at any point
```

## Uninstalling the cloud data server

```gherkin
@cloud
Scenario: [CLOUD-SETUP-065] A cloud operator sees what the uninstall destroys, and keeps everything by typing anything but yes
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/uninstall-cloud-data-server.test.ts › "the uninstall warning (CLOUD-SETUP-065) > names the billing bucket where the account holds one"
  # Test: packages/admin-installer/__tests__/operations/uninstall-cloud-data-server.test.ts › "the uninstall warning (CLOUD-SETUP-065) > leaves the billing bucket out where the account holds none"
  # Coverage: partial. The tests assert the warning's words; no test drives the question or the "Aborted." path.
  # Note: `--non-interactive` skips the question.
  # Note: The warning names the billing bucket only where the account holds one: with the cost report on, or after turning it off kept the bucket (CLOUD-SETUP-204).
  Given the cloud operator installed the cloud data server
  When the cloud operator, signed in with an account that has cloud operator rights, runs the uninstall command
  Then the command shows "WARNING: This will permanently destroy the DSQL cluster, files bucket, billing bucket, Lambda, API Gateway, and the app IAM role."
  When the cloud operator types anything other than "yes"
  Then the command prints "Aborted." and removes nothing
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-066] A cloud operator who uninstalls removes Drive first, then the cloud data server, and this computer forgets the custom domain
  # Intent: confirmed
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/custom-domain.test.ts` › "deleteUnusedCertificates deletes every certificate after an uninstall, and none of another deployment's" (unit) covers only the certificate sweep.
  Given the cloud operator deployed the cloud with Drive
  When the cloud operator confirms the uninstall
  Then the AWS account no longer holds Drive's identity
  And the AWS account no longer holds the database, the file bucket, the cloud's address, or the cloud data server's role
  And the command prints "Uninstall complete."
  And this computer's configuration no longer names a custom domain or the old distribution
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-067] A cloud operator whose Drive uninstall fails is warned, and the cloud data server uninstall continues
  # Intent: confirmed
  Given AWS refuses the removal of Drive
  When the cloud operator confirms the uninstall
  Then the command warns "Starkeep Drive uninstall failed:" with the reason and says manual cleanup of the role may be needed
  And the command still removes the cloud data server
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-243] A cloud operator who uninstalls the cloud data server keeps the database's backups, and is told until when
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/uninstall-cloud-data-server.test.ts › "uninstallCloudDataServerOp: the database's backups (STA-309, CLOUD-SETUP-243) > warns that the backups are kept until they expire"
  # Test: packages/admin-installer/__tests__/operations/uninstall-cloud-data-server.test.ts › "uninstallCloudDataServerOp: the database's backups (STA-309, CLOUD-SETUP-243) > says how many backups it kept and when the last expires, and deletes none"
  # Coverage: partial. No test reinstalls after the uninstall, or watches for a backup failure about the removed database.
  Given the deployment holds 30 backups, and the newest expires on 2027-01-07
  When the cloud operator runs the uninstall command
  Then the warning also says "The database's backups are kept until they expire."
  When the cloud operator confirms the uninstall
  Then the output says "Kept 30 backups of the database. The last expires on 2027-01-07."
  And "starkeep cloud backup list" after a reinstall still shows the 30 backups
  And no backup failure is reported for the removed database
```

## Updating the platform from the terminal

`starkeep update --platform` brings this checkout, the cloud data server, and Drive up to the checkout's upstream, and restarts the data server and Drive on this computer (LDS-122). `--local` or `--cloud` limits the update to one place. `--bootstrap` adds the bootstrap stack, which the update applies with the terminal's AWS credentials after a question. `--all` covers the platform and every app, and never includes the bootstrap stack. Every cloud data server install records the commit it ran, and the next deploy compares the cloud's commits with the checkout's before it changes anything.

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-159] A cloud operator updates the platform in one command, the bootstrap stack and then the cloud data server
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > redeploys a cloud data server behind the checkout, and leaves a current Drive alone"
  # Coverage: partial. `packages/cli/__tests__/update-platform.test.ts` › "applyPlatform redeploys a cloud data server behind the checkout, and leaves a current Drive alone" (unit) stubs the bootstrap step and the cloud run. No test pulls and continues in a new process.
  Given this computer deployed the cloud, and the checkout's upstream holds new platform commits
  And the cloud operator's terminal holds AWS credentials for the deployment's account
  When the cloud operator runs "starkeep update --platform --bootstrap"
  Then the output says "Pulled <checkout>: <old commit> → <new commit>."
  And the command installs the new dependencies and continues on the new code
  And the command previews the bootstrap stack's update and asks "Apply this change set to <prefix>-bootstrap? [y/N]"
  And after the answer, the output says "Redeploying the cloud data server. This takes 10 to 20 minutes."
  And "starkeep cloud status" then shows the cloud data server as current
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-160] A cloud operator whose cloud data server and Drive already run the checkout's code is spared a redeploy
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > redeploys neither when both run this checkout's code"
  # Test: packages/operator/__tests__/deployment-state.test.ts › "comparePlatform > is current when the checkout's platform code matches the record"
  # Test: packages/operator/__tests__/deployment-state.test.ts › "comparePlatform > stays current after a commit outside the deployed packages"
  # Note: A change only in the CLI, the operator package, the test kit, the permission tests, or outside `packages/` leaves the cloud data server current.
  Given the cloud data server and Drive were last deployed from this checkout's code
  When the cloud operator runs "starkeep update --platform"
  Then the output says "Cloud data server: current, <commit> (<branch>)."
  And the command redeploys neither the cloud data server nor Drive
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-161] A cloud operator whose Drive alone differs from the checkout redeploys Drive alone
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > redeploys Drive alone when only its manifest changed"
  Given the cloud data server runs this checkout's code
  And the checkout's Drive manifest differs from the one the cloud's Drive was installed with
  When the cloud operator runs "starkeep update --platform"
  Then the output says "Redeploying Drive…"
  And the output shows no redeploy of the cloud data server
```

```gherkin
@local
Scenario: [CLOUD-SETUP-162] A cloud operator whose terminal holds no AWS credentials updates the platform without the bootstrap step and is told the command to run
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > goes on without the bootstrap step when the terminal has no AWS credentials, and says how to run it"
  Given the cloud operator's terminal holds no AWS credentials
  When the cloud operator runs "starkeep update --platform"
  Then the output says "Skipped the bootstrap stack:" with the reason
  And the output says to sign in to the deployment's AWS account in this terminal, then run "starkeep update --platform --bootstrap"
  And the update goes on to the cloud data server
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-171] A cloud operator who asks for the bootstrap update without AWS credentials stops before the cloud data server
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > stops before the cloud data server when --bootstrap meets a terminal without AWS credentials (CLOUD-SETUP-171)"
  # Note: Coverage before the migration: The bootstrap step is a stand-in.
  # Note: The cloud operator asked for the bootstrap update by name, so the update stops instead of going on without it.
  Given the cloud operator's terminal holds no AWS credentials
  When the cloud operator runs "starkeep update --platform --bootstrap"
  Then the output says the bootstrap stack needs the account's AWS credentials, with the reason
  And the cloud operator finds the cloud data server and Drive as they were
  And the command exits with status 1
```

```gherkin
@local @cloud
Scenario Outline: [CLOUD-SETUP-1046] A cloud operator who asks for the bootstrap update without AWS credentials or a cloud deployment is told before the checkout moves
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > with --bootstrap > stops before the pull without AWS credentials or a cloud deployment (CLOUD-SETUP-1046)"
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "the check of the AWS credentials before an update (STA-629) > refuses missing and expired credentials"
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "the check of the AWS credentials before an update (STA-629) > passes when AWS gives no answer about them"
  # Note: A call that AWS never answered proves nothing, so the update goes on, and the bootstrap step decides.
  Given <problem>
  And the platform checkout's upstream holds new commits
  When the cloud operator runs "starkeep update --platform --bootstrap"
  Then the output says "<message>"
  And the platform checkout stays at its commit, and no service restarts
  And the command exits with status 1

  Examples:
    | problem                                                    | message                                                                          |
    | the cloud operator's terminal holds no AWS credentials     | The bootstrap stack needs the account's AWS credentials: <reason>.               |
    | this computer has no cloud deployment                      | This computer has no cloud deployment, so there is no bootstrap stack to update. |
```

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-1047] A cloud operator's script without an admin sign-in stops before the checkout or the cloud changes
  # Intent: unclear
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > from a script without a terminal > stops with status 3 before the pull without an admin sign-in (CLOUD-SETUP-1047)"
  # Note: At a terminal, the update signs the cloud operator in when the cloud's part begins.
  Given no admin session is open on this computer, and the script runs with no terminal attached
  When the script runs "starkeep update --all --bootstrap --yes"
  Then the output says "The cloud's update needs an admin sign-in. Run `starkeep login --admin` first, or pass --local to update only this computer."
  And the platform checkout, the bootstrap stack, the cloud data server and every app stay as they were
  And the command exits with status 3
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-163] A cloud operator who declines the bootstrap update stops the platform update before the cloud data server
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > stops before the cloud data server when the bootstrap update is declined"
  Given the bootstrap stack differs from the checkout's template
  When the cloud operator runs "starkeep update --platform --bootstrap" and answers no to "Apply this change set to <prefix>-bootstrap?"
  Then the output says "The bootstrap update was declined, so the update stopped before the cloud data server."
  And the cloud operator finds the cloud data server and Drive as they were
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-169] A cloud operator whose bootstrap update would replace a resource stops the platform update and is told the command that applies it
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > names a command that exists when the bootstrap update would replace a resource"
  Given the checkout's template replaces or removes a resource of the live bootstrap stack
  When the cloud operator runs "starkeep update --platform --bootstrap"
  Then the output says "Error: the change set removes or replaces <count> resource(s). Nothing was applied."
  And the output names "starkeep cloud bootstrap-update --apply --allow-replacement", then running the update again
  And the cloud operator finds the bootstrap stack, the cloud data server and Drive as they were
  And the command exits with status 1
```

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-170] A cloud operator whose update leaves out --bootstrap sees a bootstrap stack change previewed and left alone, and the cloud redeploys and the apps wait for it
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > only previews the bootstrap change in an update of everything, and leaves the cloud redeploys for the owner (CLOUD-SETUP-170)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > goes on to the cloud in an update of everything when the bootstrap stack has no change"
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "cloud bootstrap-update > leaves out the --apply hint for a caller that names its own command"
  # Test: packages/cli/__tests__/update-continues.test.ts › "an update that continues in a new process > a bootstrap stack change left pending (CLOUD-SETUP-170) > holds back the apps, names the person's own update with --bootstrap, and exits 1"
  # Test: packages/cli/__tests__/update-continues.test.ts › "an update that continues in a new process > a bootstrap stack change left pending (CLOUD-SETUP-170) > exits 1 with the apps reported held under --json"
  # Test: packages/cli/__tests__/update-continues.test.ts › "an update that continues in a new process > a bootstrap stack change left pending (CLOUD-SETUP-170) > exits 1 from an update of the platform alone, and mentions no apps"
  # Test: packages/cli/__tests__/update-continues.test.ts › "an update that continues in a new process > a bootstrap stack change left pending (CLOUD-SETUP-170) > keeps the named apps and the place in the command it names"
  # Test: packages/cli/__tests__/update-continues.test.ts › "an update that continues in a new process > a bootstrap stack change left pending (CLOUD-SETUP-170) > goes on to the apps when the bootstrap stack has no change"
  # Coverage: partial. The bootstrap step is a stand-in, and no test runs the whole command.
  # Note: A change to the bootstrap stack can change IAM, so only an update that names "--bootstrap", after its question, applies one. "--yes" answers that question but never adds the bootstrap stack. "--all" leaves the bootstrap stack out for the same reason. The stack's change may grant what the new cloud data server needs, so the redeploys wait. A stack with no change lets the update go on to the cloud data server and Drive. The named command is the person's own update with "--bootstrap", so "starkeep update --platform" names "starkeep update --platform --bootstrap". An app's cloud redeploy may need what the change grants, such as the sign-in's callback address, and an app's local update waits for its cloud one. The update leaves undone some of what it was asked to do, so it exits with status 1, and "starkeep update --platform" does the same. "--local" previews no bootstrap change, so the apps update here.
  Given the bootstrap stack differs from the checkout's template
  When the cloud operator runs "starkeep update --all --yes"
  Then the output says "Checking the bootstrap stack for changes (preview only)…" before it names the stack
  And the output shows the change set's table, and the bootstrap stack stays as it was
  And the output says "Preview only: deleted the change set. Nothing was applied." and "The cloud data server and Drive updates were not applied. Update the bootstrap first with `starkeep update --all --bootstrap`."
  And the output names no other command for the bootstrap stack
  And the output says "The update leaves the apps alone until then."
  And the cloud data server and Drive keep running what they ran
  And no app updates, in the cloud or on this computer, and the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-172] A cloud operator updates the bootstrap stack alone
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "update --bootstrap > updates the bootstrap stack alone, and leaves the checkout and the cloud data server (CLOUD-SETUP-172)"
  # Note: Coverage before the migration: The bootstrap step is a stand-in.
  # Note: The bootstrap stack exists only in the cloud, so "--bootstrap" updates it without "--cloud".
  Given the bootstrap stack differs from this checkout's template
  When the cloud operator runs "starkeep update --bootstrap"
  Then the command previews the bootstrap stack's update and asks "Apply this change set to <prefix>-bootstrap? [y/N]"
  And after a yes, the bootstrap stack matches the checkout's template
  And the checkout, the cloud data server and Drive stay as they were
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-164] A cloud operator cannot redeploy a cloud data server that runs commits the checkout lacks, and nothing changes
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp's deployed record and backward-deploy guard > reports DEPLOY_BACKWARD before it builds when the cloud runs a commit the checkout lacks"
  # Test: packages/admin-installer/__tests__/operations/deploy-guard.test.ts › "compareWithDeployed > refuses a checkout that lacks a commit the cloud runs, and names it"
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > refuses a cloud data server that runs commits this checkout lacks before announcing the redeploy"
  # Coverage: partial. No test redeploys from admin-web's wizard, which shows the install's error message.
  # Note: The check compares patches, so a checkout whose branch holds the feature's commits under new ids, as a rebase-merge leaves them, passes. A rebase that resolved a conflict inside a commit changed that commit's patch, so the check counts the commit as missing, and the redeploy needs "--force". A cloud last deployed from uncommitted changes gets a warning that no check can compare them.
  Given the cloud data server was last deployed from a feature branch
  And this checkout is on a branch that lacks the feature branch's commits
  When the cloud operator redeploys the cloud data server, with "starkeep update --platform" or from admin-web's cloud setup
  Then the deploy stops with "The cloud data server runs <count> commit(s) that this checkout lacks:" and lists each commit's short id and subject
  And the message says "Deploying this checkout would remove them." and names "--force"
  And the cloud operator finds the cloud unchanged, still running the feature branch's code
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-165] A cloud operator who passes --force redeploys anyway and is warned that the cloud's commits go
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp's deployed record and backward-deploy guard > deploys anyway with allowBackward, says so, and records the new commit"
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > passes --force on as allowBackward"
  # Coverage: partial. No test runs "starkeep cloud status" afterward.
  Given the cloud data server runs commits this checkout lacks
  When the cloud operator runs "starkeep update --platform --force"
  Then the output says "Warning: the cloud runs changes this checkout lacks, and this deploy removes them (forced)."
  And "starkeep cloud status" then shows the cloud data server as current
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-166] A cloud operator whose cloud runs a commit no remote of the checkout holds is told to fetch it
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/deploy-guard.test.ts › "compareWithDeployed > fetches a commit it lacks once, then compares"
  # Test: packages/admin-installer/__tests__/operations/deploy-guard.test.ts › "compareWithDeployed > refuses a commit no remote holds, and names it"
  Given the cloud data server was last deployed from a commit this checkout's remotes do not hold
  When the cloud operator redeploys the cloud data server
  Then the deploy stops with "The cloud data server runs commit <commit>, which no remote of this checkout holds"
  And the message says to fetch the branch that holds it, or to deploy anyway with "--force"
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-167] A cloud operator finds each cloud data server deploy's commit recorded for the next deploy
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp's deployed record and backward-deploy guard > records the checkout's commit and platform fingerprint after a successful install"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp's deployed record and backward-deploy guard > writes no record when the install fails"
  # Coverage: partial. No test reads the record from a second computer.
  # Note: A deploy that succeeds but cannot write the record warns "Warning: could not record the deployed commit:" and still succeeds.
  Given the cloud operator redeployed the cloud data server from this checkout
  When another computer with the same checkout's code redeploys it
  Then that redeploy goes ahead without a refusal
  And "starkeep cloud status" on either computer names the commit and branch the last deploy ran
```

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-168] A cloud operator returns the platform to an older commit, here and in the cloud
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > after --to, leaves the bootstrap stack on its template, says so, and redeploys with the held commits (CLOUD-SETUP-168)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > after --to, applies the bootstrap stack's update too under --bootstrap"
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > after --to, redeploys without --force over commits the branch held, and still refuses others (CLOUD-SETUP-168, CLOUD-SETUP-164)"
  # Test: packages/cli/__tests__/update-continues.test.ts › "an update that continues in a new process > hands the commit before a --to move to the new process (CLOUD-SETUP-168)"
  # Test: packages/cli/__tests__/update-continues.test.ts › "an update that continues in a new process > counts that commit and the upstream as the checkout's own in the new process"
  # Test: packages/admin-installer/__tests__/operations/deploy-guard.test.ts › "compareWithDeployed > passes a move back along the branch when the held commits carry the cloud's patches (APP-LIFE-242, CLOUD-SETUP-168)"
  # Coverage: partial. The cloud runs and git are stand-ins, and no test moves the platform checkout and continues in a new process.
  # Note: The backward-deploy guard compares the cloud's commits with the checkout's commit before the move and with its upstream. A cloud data server that runs commits from elsewhere still needs "--force" (CLOUD-SETUP-164). With "--bootstrap", the update previews the older template's change set and asks before it applies it (CLOUD-SETUP-159).
  Given the last "starkeep update --platform" pulled the platform checkout from an older commit and redeployed the cloud data server and Drive
  When the cloud operator runs "starkeep update --platform --to <older commit>"
  Then the output says "Moved <checkout>: <newer commit> → <older commit>."
  And the command installs the dependencies and continues on the older code
  And the data server and Drive restart on this computer on the older code
  And the cloud data server and Drive redeploy at the older commit without "--force"
  And the output says the bootstrap stack keeps the newer template, and names "--bootstrap" to return it too
```

```gherkin
@local
Scenario: [CLOUD-SETUP-173] A cloud operator cannot return the platform with --to to a commit that predates --to, and nothing moves
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-fetch.test.ts › "--to > refuses a platform commit whose CLI predates --to, and moves nothing (CLOUD-SETUP-173)"
  # Note: After the checkout moves, the update continues on the checkout's own CLI. A CLI from before "--to" reads the options under the old scheme, where a plain platform update also applied the bootstrap stack.
  Given the named commit is older than the platform commit that introduced "--to"
  When the cloud operator runs "starkeep update --platform --to <commit>"
  Then the output says "<commit> predates `starkeep update --to`, so the update cannot continue on its code. Return by hand with `git reset --keep <commit>`, then run `pnpm install`."
  And the cloud operator finds the checkout, this computer's services, and the cloud as they were
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-201] A cloud operator updates a cloud whose earlier deploy set up a cost report, and the cloud keeps the report, its address, its data, and its accounts
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cost-report-switch.test.ts › "resolveCostReport > keeps the report on when the state holds it and the operator asks nothing (CLOUD-SETUP-201)"
  # Test: packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts › "the cost report switch (STA-148) > declares the report, the billing bucket and its policy with today's inputs when the report is on"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and the cost report switch (STA-148) > runs no check and passes no request when the input names none, so the install keeps the state's switch"
  # Test: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report > says whether the report is on and changes nothing (CLOUD-SETUP-201)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > starts a cold install without a cost report or billing bucket, and keeps a warm stack's switch (CLOUD-SETUP-200, CLOUD-SETUP-201)"
  # Coverage: partial. No unit test asserts that the update keeps the cloud's address, data and accounts.
  # Note: The owner's answer to F31 (2026-12-07): a deployment with a working report keeps the report on by default, so an update sheds nothing. The same holds for Redeploy in admin-web, for an install from the terminal, and for an update from a second computer that picked up the deployment. Turning the report off is CLOUD-SETUP-204.
  Given the cloud operator deployed the cloud with an earlier Starkeep version, whose deploy set up an AWS cost and usage report
  And the checkout's upstream holds newer platform commits
  When the cloud operator runs "starkeep update --platform"
  Then "starkeep cloud status" shows the cloud data server as current
  And the cloud keeps its address, its data, and its accounts
  And "starkeep cloud cost report" says the cost report is on
  And the dashboard's Costs section shows the report's table when it opens, with no "Show costs" button
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-241] A cloud operator whose cloud predates backups finds daily backups kept for 30 days after the next platform update, and is told once
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform: the database's backups (STA-309) > sets backups up after the cloud data server and Drive, and says so once (CLOUD-SETUP-241)"
  # Test: packages/admin-installer/__tests__/operations/backups.test.ts › "ensure-backups > sets up daily backups kept 30 days once, and says so (CLOUD-SETUP-241)"
  # Note: When backups need a part of the update that the run left out, such as the bootstrap stack, "starkeep cloud backup" names the command that sets them up (BACKUP-004).
  Given the cloud runs a commit from before database backups existed
  When the cloud operator runs "starkeep update --platform" and the update finishes
  Then the output says "Backups: daily, kept 30 days. Change with `starkeep cloud backup set`."
  And "starkeep cloud backup" shows "Backups: daily, kept 30 days."
  When the cloud operator runs "starkeep update --platform" again
  Then the output says nothing about backups
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-242] A cloud operator finds the backup settings as saved after a redeploy, a platform update, or a reinstall
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp: backups (STA-309) > keeps the saved settings on a redeploy, off included (CLOUD-SETUP-242)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "ensureBackups > leaves an existing plan untouched, and an existing plan without a selection off (CLOUD-SETUP-242)"
  Given the cloud operator ran "starkeep cloud backup set --frequency weekly --keep 90"
  When the cloud operator redeploys from admin-web, runs "starkeep update --platform", or uninstalls and installs the cloud data server again
  Then "starkeep cloud backup" shows "Backups: weekly, kept 90 days."
  When the cloud operator instead turned backups off before the redeploy, the update, or the reinstall
  Then "starkeep cloud backup" shows "Backups: off."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-250] A cloud operator's update backs up the cloud database before an upgrade that changes stored data
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > runs while the cloud is held, before the upgrade, and says when it was taken (CLOUD-SETUP-250)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the next update takes the hold over, backs up the cloud, copies every file and returns the cloud to service (CLOUD-SETUP-216, CLOUD-SETUP-222, CLOUD-SETUP-223, CLOUD-SETUP-239, CLOUD-SETUP-250)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when an earlier update stopped > is taken again when the kept one is from before the cloud was held"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when an earlier update stopped > is not taken again"
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "the backup that a resumed upgrade accepts > is none from before the cloud was held, after which members wrote"
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "the backup that a resumed upgrade accepts > is none of another cluster, another upgrade or another kind"
  # Coverage: partial. No test lists the backup after a real upgrade.
  # Note: The backup runs while the cloud answers no requests, so the backup holds the exact state before the upgrade. An update that resumes a stopped one takes a new backup unless one exists from the time the cloud has been held.
  Given the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  When the cloud operator runs "starkeep update --platform" and answers yes
  Then the output says "The cloud is upgrading." and then "Backing up the cloud database."
  And the output says "Backup taken at <time>, kept until <date>." before the upgrade changes any stored data
  And "starkeep cloud backup list" shows the backup with the kind "before upgrade <upgrade>"
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-251] A cloud operator whose pre-upgrade backup fails finds the cloud back in service with its data unchanged
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > returns the cloud to service after a failed backup (CLOUD-SETUP-251), and exits 1"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > an update whose backup AWS refuses returns the cloud to service and changes no stored data (CLOUD-SETUP-251)"
  Given the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  And the code that the cloud runs serves members without the upgrade
  And AWS refuses or fails the backup
  When the cloud operator runs "starkeep update --platform" and answers yes
  Then the output says "Backup failed: <reason>. The upgrade did not start."
  And the output says "The cloud is back in service."
  And the cloud's database still lacks the upgrade, and members' records read as before
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-233] A cloud operator whose pre-upgrade backup fails after the cloud took the new code finds the cloud held until the next update finishes
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > keeps a cloud from before the ledger held when the backup fails, because its new code needs the upgrade (CLOUD-SETUP-233)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > keeps a cloud whose code never reads the flag held when the backup fails, because its new code needs the upgrade (CLOUD-SETUP-233)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > keeps a cloud that an earlier update gave this checkout's code and no more held when the backup fails, because its new code needs the upgrade (CLOUD-SETUP-233)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when an earlier update stopped > keeps the cloud held when it fails, with scheduled backups on"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when an earlier update stopped > keeps the cloud held when it fails, with scheduled backups off"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when it fails and the cloud cannot serve without the upgrade > keeps the cloud held after Enter (CLOUD-SETUP-233)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when it fails and the cloud cannot serve without the upgrade > keeps the cloud held after n (CLOUD-SETUP-233)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when it fails and the cloud cannot serve without the upgrade > offers nothing while another backup runs, which a later update can follow (CLOUD-SETUP-233)"
  # Test: packages/cli/__tests__/cloud-database.test.ts › "the upgrade that the cloud's code needs > is the one its health names"
  # Test: packages/cli/__tests__/cloud-database.test.ts › "the upgrade that the cloud's code needs > is the baseline for release 1, whose health names a sync version alone"
  # Coverage: partial. The tests stand in for the cloud, with the cloud's own rule for members' requests; no test runs two updates against a real cloud from before release 1.
  # Note: The new code answers no member until the database holds the upgrade, so the update never says that such a cloud is back. The update takes the new code first on a cloud from before upgrades were recorded (CLOUD-SETUP-228). An update that resumes a stopped one also keeps the cloud held, because the stopped one may have moved the apps to the new layout. At a terminal, the update first asks whether to continue without a backup ([CLOUD-SETUP-235]), and this scenario holds after a no.
  Given the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  And the code that the cloud runs needs the upgrade, because this update or an earlier one that stopped deployed it
  And AWS refuses or fails the backup
  When the cloud operator runs "starkeep update --platform" and answers yes
  Then the output says "Backup failed: <reason>. The upgrade did not start."
  And the output says "The cloud stays upgrading. Run `starkeep update --platform` again."
  And the output never says "The cloud is back in service."
  And members' cloud apps answer no requests until a later update finishes
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-252] A cloud operator whose scheduled backups are off is asked whether to back up before an upgrade that changes stored data
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > asks when scheduled backups are off, and Enter decides (CLOUD-SETUP-252)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > asks when scheduled backups are off, and y decides (CLOUD-SETUP-252)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > asks when scheduled backups are off, and n decides (CLOUD-SETUP-252)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > takes the backup without asking under --yes when scheduled backups are off (CLOUD-SETUP-252)"
  # Coverage: partial. The tests stand in for the cloud; tier 3 covers a real upgrade.
  # Note: The owner's answer to F63 (2026-12-08): the update asks, with Yes as the default, because turning backups off and then declining are two deliberate choices that the update should not override.
  Given the cloud operator turned scheduled backups off
  And the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  When the cloud operator runs "starkeep update --platform"
  Then the update asks "Backups are off. Back up first? [Y/n]"
  When the cloud operator presses Enter
  Then "starkeep cloud backup list" shows the backup with the kind "before upgrade <upgrade>"
  And scheduled backups stay off
  When the cloud operator instead runs "starkeep update --platform --yes"
  Then the update takes the backup without asking
  When the cloud operator instead answers "n"
  Then the upgrade runs without a backup
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-229] A cloud operator whose pre-upgrade backup cannot start while another backup runs finds the cloud back in service, and is told to run the update again
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > returns the cloud to service after another backup that runs (CLOUD-SETUP-229), and exits 1"
  # Coverage: partial. The tests stand in for the cloud; tier 3 covers a real upgrade.
  # Note: STA-309 review 3 item C1. The update tells this refusal apart from a failed backup (CLOUD-SETUP-251), because the same update succeeds once the other backup ends.
  Given a backup on demand of the cloud database is running
  And the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  And the code that the cloud runs serves members without the upgrade
  When the cloud operator runs "starkeep update --platform" and answers yes
  Then the output says "Another backup is running. The upgrade did not start. Run the update again once it ends."
  And the output says "The cloud is back in service."
  And the cloud's database still lacks the upgrade
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-231] A cloud operator whose cloud never set up backups gets them before the upgrade's backup
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > sets backups up first on a cloud that never had them (CLOUD-SETUP-231)"
  # Coverage: partial. The tests stand in for the cloud; tier 3 covers a real upgrade.
  # Note: A cloud that last updated with an older bootstrap stack has no backup vault yet.
  Given the cloud's backups were never set up
  And the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  When the cloud operator runs "starkeep update --platform --bootstrap" and answers yes
  Then "starkeep cloud backup list" shows the backup with the kind "before upgrade <upgrade>"
  And the output says "The cloud is back in service."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-380] A cloud operator whose cloud predates the change of own addresses finds the old own-address store gone after the next platform update, and every app on its address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > the update of a cloud that holds the old own-address store (CLOUD-SETUP-380) > carries each open drain window from the old edge into the map, drops the store, and leaves every app's address (APP-LIFE-383)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > the update of a cloud that holds the old own-address store (CLOUD-SETUP-380) > stops before the deploy when the edge does not answer, and keeps the store in the config"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > the update of a cloud that holds the old own-address store (CLOUD-SETUP-380) > carries nothing and deploys when the edge predates the address route (review 2, finding 1)"
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "the address map and the host rules (STA-95, STA-409) > declares no KeyValueStore, and names the distribution whose functions carry the map"
  # Coverage: partial. The tests cover the carry, the config and a program without the store, with stand-ins for Pulumi and the edge. The F142 rehearsal on 2026-12-16 (run log, manual row on c962a513) updated a real cloud that held the store: Pulumi deleted the store, both functions lost the store association and every app kept its address. No test checks a member who opens an app during the update.
  # Note: The old store is the CloudFront key value store that own addresses used before STA-409, named after the deployment's prefix. The cloud operator sees it in the AWS console's list of CloudFront key value stores.
  Given the cloud answers on "cloud.example.com", and its AWS account holds the key value store "sk1-own-addresses"
  And "dice" answers on "dice.cloud.example.com", and "chess" answers on the shared address
  When the cloud operator updates the platform
  Then the AWS account no longer holds "sk1-own-addresses"
  And "dice" still answers on "dice.cloud.example.com", and "chess" on the shared address
  And a member who opens either app during or after the update reaches it on that address
```

### Upgrades of the cloud's database

The update upgrades the cloud's database before it redeploys the cloud data server, because the new code reads the new layout. An upgrade that only adds tables or columns runs while the cloud keeps answering. An upgrade that renames or moves stored data asks first, and the cloud answers every request except its health check with "upgrading" until the update ends. [data-upgrades.md](data-upgrades.md) owns what each upgrade leaves in the cloud's database, and [sync.md](sync.md) owns what members' devices do meanwhile (SYNC-086).

```gherkin
@cloud
Scenario: [CLOUD-SETUP-211] A cloud operator whose update brings a database upgrade sees it applied before the cloud data server redeploys, while the cloud keeps answering
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > runs an additive upgrade without a question and without holding the cloud (CLOUD-SETUP-211)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp: the cloud database's migrations (STA-295) > shows the migrations' lines as progress (CLOUD-SETUP-211)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp: the cloud database's migrations (STA-295) > announces the redeploy after the cloud database's line (CLOUD-SETUP-211)"
  # Coverage: partial. The tests cover the command's flow and the install's line order with stand-ins for the cloud; members' apps answering during the upgrade wait for tier 3.
  Given the checkout holds an upgrade that adds a table, and the cloud's database lacks it
  When the cloud operator runs "starkeep update --platform"
  Then the output says "Cloud database: upgraded <old upgrade> → <new upgrade>." before "Redeploying the cloud data server. This takes 10 to 20 minutes."
  And members' cloud apps keep answering during the upgrade
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-212] A cloud operator whose cloud database already holds every upgrade of the checkout is told so
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > says the cloud database is current when it holds every upgrade, and redeploys nothing (CLOUD-SETUP-212)"
  Given the cloud's database holds every upgrade the checkout holds
  When the cloud operator runs "starkeep update --platform"
  Then the output says "Cloud database: current, <newest upgrade>."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-213] A cloud operator is asked before an upgrade that renames or moves stored data
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > asks before an upgrade that changes stored data, holds the cloud through it, and serves again before Drive (CLOUD-SETUP-213, CLOUD-SETUP-214)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > asks at a terminal, and a no changes nothing and exits 1 (CLOUD-SETUP-215)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > runs a breaking upgrade in one install when the cloud's code already reads the flag (CLOUD-SETUP-213)"
  # Note: "--yes" answers the question.
  Given the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  When the cloud operator runs "starkeep update --platform"
  Then the output says "Upgrade <upgrade> changes stored data. The cloud answers no requests while it runs."
  And the command asks "Continue? [y/N]" before it changes anything
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-214] A cloud operator's update sets the cloud to upgrading for an upgrade that changes stored data, and returns it to service afterwards
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-platform-state.test.ts › "the maintenance flag > answers every route but health with 503 upgrading and Retry-After 30 (CLOUD-SETUP-214)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > asks before an upgrade that changes stored data, holds the cloud through it, and serves again before Drive (CLOUD-SETUP-213, CLOUD-SETUP-214)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the next update takes the hold over, backs up the cloud, copies every file and returns the cloud to service (CLOUD-SETUP-216, CLOUD-SETUP-222, CLOUD-SETUP-223, CLOUD-SETUP-239, CLOUD-SETUP-250)"
  Given the checkout holds an upgrade that renames or moves stored data
  When the cloud operator runs "starkeep update --platform" and answers yes
  Then the output says "The cloud is upgrading." before the upgrade starts
  And until the upgrade finishes, the cloud answers every request except its health check with HTTP 503 "upgrading"
  And the output then says "The cloud is back in service." once the cloud data server redeploys and a member's records read back, before the update redeploys Drive
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-215] A cloud operator who declines an upgrade that changes stored data finds the cloud as it was
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > asks at a terminal, and a no changes nothing and exits 1 (CLOUD-SETUP-215)"
  # Coverage: partial. The test runs the command against a stand-in cloud; the cloud answering members afterwards waits for tier 3.
  Given the checkout holds an upgrade that renames or moves stored data
  When the cloud operator runs "starkeep update --platform" and answers no to "Continue?"
  Then the output says "The upgrade was declined. Nothing was changed."
  And the cloud operator finds the cloud's database and the cloud data server as they were, and the cloud answering members
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-216] A cloud operator whose update stopped during an upgrade finds the cloud still upgrading, and the next update finishes it
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/dsql-migrations.test.ts › "a pending upgrade that changes stored data > finishes at the next run after a run that stopped partway, with every row once (CLOUD-SETUP-216)"
  # Test: packages/admin-installer/__tests__/integration/cloud-common-data.test.ts › "the cloud's move to the common data layout > finishes at the next run wherever the first one stopped (CLOUD-SETUP-216)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > finishes an upgrade an earlier update left, without asking (CLOUD-SETUP-216)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the move to the common data layout > keeps the cloud held when the copy stops, and the next update goes on (CLOUD-SETUP-216)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the move to the common data layout > runs the install again after one that stopped behind its migration, because an earlier install of the same update may have recorded this code (CLOUD-SETUP-216, CLOUD-SETUP-228)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the move to the common data layout > goes on with the second upgrade alone when the first one finished, without another backup (CLOUD-SETUP-216)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > an update that stops once it took the cloud out of service leaves the cloud upgrading (CLOUD-SETUP-216, CLOUD-SETUP-220)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the next update takes the hold over, backs up the cloud, copies every file and returns the cloud to service (CLOUD-SETUP-216, CLOUD-SETUP-222, CLOUD-SETUP-223, CLOUD-SETUP-239, CLOUD-SETUP-250)"
  # Test: e2e-aws/src/full-database.test.ts › "the move of the apps' tables on a database with no schema left, on a real AWS account > keeps the cloud upgrading when the update dies while tables move (CLOUD-SETUP-216)"
  # Test: e2e-aws/src/full-database.test.ts › "the move of the apps' tables on a database with no schema left, on a real AWS account > finishes the upgrade with the next update, which takes the hold over (CLOUD-SETUP-216, CLOUD-SETUP-239)"
  # Coverage: partial. The tests rerun the runner after a stopped migration and the command against a stand-in flag; the cloud suites stop a real upgrade once it holds the cloud and once while tables move, and count the rows afterwards. No test lists Drive's files after a resumed upgrade.
  # Note: Every upgrade step can run again safely, so the next update finishes from where the last one stopped.
  Given the cloud operator's terminal closed while "starkeep update --platform" ran an upgrade that changes stored data
  When the cloud operator runs "starkeep update --platform" again
  Then the output says "The cloud is still upgrading from an earlier update. Finishing upgrade <upgrade>."
  And the output then says "The cloud is back in service." before the update redeploys Drive
  And Drive in the cloud lists every file once
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-238] A cloud operator whose upgrade stops on an error reads that the cloud stays upgrading and which command to run
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the move to the common data layout > says that the cloud stays upgrading when the copy of the files stops (CLOUD-SETUP-238)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the move to the common data layout > says that the cloud stays upgrading when the refresh of the apps' roles stops (CLOUD-SETUP-238)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the move to the common data layout > says that the cloud stays upgrading when the redeploy stops (CLOUD-SETUP-238)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the move to the common data layout > says that the cloud stays upgrading when the second copy stops (CLOUD-SETUP-238)"
  # Coverage: partial. The tests stand in for the cloud.
  # Note: The next update finishes the upgrade ([CLOUD-SETUP-216]). A backup that fails has its own outcomes ([CLOUD-SETUP-251], [CLOUD-SETUP-233]).
  Given "starkeep update --platform" said "The cloud is upgrading."
  When AWS stops answering before the upgrade finishes
  Then the output names the error
  And the output says "The cloud stays upgrading. Run `starkeep update --platform` again."
  And the command exits with a status other than 0
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-239] A cloud operator's update never returns the cloud to service while an update on another computer upgrades it
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > updates from two computers at once > leaves the cloud held when its backup fails after the other update went on (CLOUD-SETUP-239)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > updates from two computers at once > leaves the cloud held at its end while the other update goes on (CLOUD-SETUP-239)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > updates from two computers at once > ends as usual when the other update finished the upgrade first (CLOUD-SETUP-239)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > updates from two computers at once > stops before any change when the other update took the cloud out of service first (CLOUD-SETUP-239)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > a first install that left the cloud on code which needs the upgrade > says one sentence when an update elsewhere took the cloud first (CLOUD-SETUP-239)"
  # Test: packages/admin-installer/__tests__/integration/dsql-migrations.test.ts › "the maintenance flag > belongs to one update at a time, whichever set it or took it over last (CLOUD-SETUP-239)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the next update takes the hold over, backs up the cloud, copies every file and returns the cloud to service (CLOUD-SETUP-216, CLOUD-SETUP-222, CLOUD-SETUP-223, CLOUD-SETUP-239, CLOUD-SETUP-250)"
  # Test: e2e-aws/src/full-database.test.ts › "the move of the apps' tables on a database with no schema left, on a real AWS account > finishes the upgrade with the next update, which takes the hold over (CLOUD-SETUP-216, CLOUD-SETUP-239)"
  # Coverage: partial. The tests run both updates against one stand-in cloud, and the hold's statements on PGlite; the cloud suites take the hold of a stopped update over, and no test runs two updates at once against a real cloud.
  # Note: An update cannot tell a stopped update from one that still runs on another computer, so it takes the hold over ([CLOUD-SETUP-216]). The first update then leaves the hold alone.
  Given a cloud operator's update took the cloud out of service and waits for its backup
  And a second update on another computer takes the upgrade over
  When the first update's backup fails
  Then the first update's output says "Another update holds the cloud, so the cloud stays upgrading until that update ends."
  And the first update exits with status 1
  And members' cloud apps answer no requests until the second update ends
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-270] A cloud operator whose connection drops while the update takes the cloud out of service reads whether members' cloud apps already wait
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the connection that drops while the update takes a serving cloud out of service > says that the cloud stays upgrading when the cloud is out of service, and the next update finishes (CLOUD-SETUP-270)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the connection that drops while the update takes a serving cloud out of service > names the error alone when the cloud still serves (CLOUD-SETUP-270)"
  # Coverage: partial. The tests stand in for the cloud.
  # Note: The update asks the cloud's database again. When the database gives no answer, the update prints the error alone.
  Given the cloud operator approved an upgrade that renames or moves stored data
  When the connection drops behind the change that takes the cloud out of service
  Then the output names the error
  And the output says "The cloud stays upgrading. Run `starkeep update --platform` again."
  When the connection instead drops before that change
  Then the output names the error and does not say that the cloud stays upgrading
  And members' cloud apps work as before
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-217] A cloud operator whose bootstrap stack is older than the checkout needs is stopped before the cloud's database and the cloud data server
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > stops before the cloud when the bootstrap stack is older than the checkout needs (CLOUD-SETUP-217)"
  # Test: packages/admin-installer/__tests__/bootstrap-version.test.ts › "the version this checkout needs > is the first one whose boundaries allow common-data/"
  # Note: Each bootstrap template carries a version number. The update reads the stack's number whether or not the terminal holds AWS credentials. A stack from before version numbers counts as version 0.
  Given the checkout's code needs bootstrap version 1, and the bootstrap stack is from before version numbers
  When the cloud operator runs "starkeep update --platform"
  Then the output says "The bootstrap stack is at version 0, and this checkout needs version 1. Run `starkeep update --platform --bootstrap`."
  And the cloud operator finds the cloud's database and the cloud data server as they were
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-232] A cloud operator whose bootstrap stack another admin updated is not asked to update it again
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > goes on when another admin updated the stack, whatever this computer recorded (CLOUD-SETUP-232)"
  # Test: packages/admin-installer/__tests__/bootstrap-version.test.ts › "the stack's version > comes from the parameter the stack owns"
  # Coverage: partial. The tests stand in for the cloud's parameter store.
  Given another admin updated the bootstrap stack from another computer to the version this checkout needs
  When the cloud operator runs "starkeep update --platform" on this computer
  Then the output does not ask for "starkeep update --platform --bootstrap"
  And the update goes on to the cloud's database
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-218] A cloud operator who redeploys from admin-web with an upgrade that changes stored data pending is sent to the command
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp: the cloud database's migrations (STA-295) > refuses a pending breaking migration with the update command, and records no outputs (CLOUD-SETUP-218)"
  # Test: packages/admin-installer/__tests__/integration/dsql-migrations.test.ts › "a pending upgrade that changes stored data > is refused before any change unless the caller allows it (CLOUD-SETUP-218)"
  # Test: apps/admin-web/__tests__/install-stream.test.ts › "the cloud-data-server pass > sends a redeploy with an upgrade that changes stored data pending to the command (CLOUD-SETUP-218)"
  # Coverage: partial. The tests cover the install operation, the runner and admin-web's stream with a stand-in run.
  # Note: Only the command asks first and keeps the cloud upgrading for the upgrade's duration.
  Given this computer's checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  When the cloud operator redeploys the cloud data server from admin-web's cloud setup
  Then admin-web says "This update changes stored data. Run `starkeep update --platform`."
  And the cloud operator finds the cloud's database and the cloud data server as they were
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-219] A cloud operator cannot return the cloud to code from before an upgrade that changed stored data
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-continues.test.ts › "a --to move of the platform past the cloud database's upgrades (STA-295) > refuses a commit from before an upgrade that changed stored data, and moves nothing (CLOUD-SETUP-219)"
  Given the cloud's database holds an upgrade that renamed or moved stored data
  When the cloud operator runs "starkeep update --platform --to <commit from before that upgrade>"
  Then the output says "The cloud database holds upgrade <upgrade>, which <commit> does not know. Pick a later commit."
  And the cloud operator finds the checkout, the cloud's database and the cloud data server as they were
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-581] A cloud operator who returns the cloud to code from before Starkeep recorded each field's change learns what older devices miss
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-continues.test.ts › "a --to move of the platform past the cloud database's upgrades (STA-295) > warns that older devices miss apps' changes after a move before upgrade 0006, and moves (CLOUD-SETUP-581)"
  # Coverage: partial. The test covers the warning and the move of the checkout. No test redeploys an older cloud.
  Given the cloud's database holds the upgrade that lets Starkeep record each field's change
  When the cloud operator runs "starkeep update --platform --to <commit from before that upgrade>"
  Then the output says "Devices with an older version get no changes to apps' own data until you update the cloud again. No data is lost."
  And the cloud runs the code of that commit
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-228] A cloud operator whose cloud skipped the release that first recorded upgrades reaches the newest upgrade in one update
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/dsql-migrations.test.ts › "a cluster from before the ledger > is stamped and upgraded in one run when the build holds a later upgrade (CLOUD-SETUP-228)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > redeploys a cloud whose database lacks an upgrade, though its code matches the checkout (CLOUD-SETUP-228)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > deploys a cloud from before the ledger first, then holds it through the upgrade that changes stored data (CLOUD-SETUP-228)"
  # Test: packages/admin-installer/__tests__/integration/dsql-migrations.test.ts › "a cluster from before the ledger > is stamped, and stops before the upgrade that changes stored data, when told to, then finishes in a second run (CLOUD-SETUP-228)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > leaves the addresses to the install after the upgrade, which finds the registry under its new name (CLOUD-SETUP-228)"
  # Coverage: partial. The tests run the runner with a test upgrade that changes stored data and the command against a stand-in ledger with the same upgrade; no test runs both installs against a real cloud from before release 1.
  # Note: The owner's question on F49 (2026-12-08): an operator who skipped releases updates once, not once per release missed. A release whose code needs a newer bootstrap stack takes "--bootstrap" in the same command (CLOUD-SETUP-217).
  Given a deployment installed before the cloud's database recorded upgrades
  And the checkout holds a later upgrade that renames or moves stored data
  When the cloud operator runs "starkeep update --platform" and answers yes
  Then the output says "Cloud database: recorded at 0001_baseline." and then "Cloud database: upgraded 0001_baseline → <newest upgrade>."
  And the output then says "The cloud is back in service." before the update redeploys Drive
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-230] A cloud operator whose first update stopped before the cloud's new code deployed finds the next update holding the cloud through an upgrade that changes stored data
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > deploys first again when an earlier first install stopped before its deploy, so the cloud is held (CLOUD-SETUP-230)"
  # Test: packages/cli/__tests__/cloud-database.test.ts › "whether the cloud's code reads the maintenance flag > says no for code from before the flag, whose health reports no sync version"
  # Coverage: partial. The tests run the command against a stand-in cloud and the health check against a stand-in answer; no test fails the deploy of a real cloud.
  # Note: The update deploys this checkout's code before such an upgrade whenever the cloud's code does not report a sync version, so a deploy that failed after the database was recorded is repeated.
  Given a deployment installed before the cloud's database recorded upgrades
  And the checkout holds a later upgrade that renames or moves stored data
  And the cloud operator's last update printed "Cloud database: recorded at 0001_baseline." and stopped before the cloud data server redeployed
  When the cloud operator runs "starkeep update --platform" again and answers yes
  Then members' cloud apps answer no requests while the upgrade runs
  And the output then says "The cloud is back in service." before the update redeploys Drive
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-260] A member keeps every cloud app after the cloud operator's update adds app choices
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the member keeps the session, the computer and the token from before the update (CLOUD-SETUP-260)"
  # Coverage: partial. The member uses Probe alone. The test needs a stack that has Probe installed before the update, and skips on any other.
  Given a member used Photos and Probe in the cloud before the update that adds app choices
  When the cloud operator runs "starkeep update --platform" and the member opens Photos and Probe again
  Then each app shows the member's own data, with no new sign-in
```

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-261] A cloud operator finds every existing account on all apps after the update that adds app choices
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-account-apps.test.ts › "the tables of each account's apps > come to an up-to-date cloud with no question, and limit no account"
  # Test: packages/operator/__tests__/user-apps.test.ts › "the account list > shows each stored choice, and every app for an account without one"
  # Coverage: partial. The tests cover the stored choices and the list that admin-web reads. No test opens the Cloud Users section after an update.
  Given the deployment has a cloud operator's account and two members' accounts from before the update that adds app choices
  When the cloud operator runs "starkeep update --platform" and opens the Cloud Users section
  Then every account's row shows "All apps"
```

### Moving to the common data layout

The update that moves a deployment to the common data layout copies every stored file in the cloud from `shared/` to `common-data/`, upgrades the cloud's database, and keeps the originals until the cloud operator runs `starkeep update --cleanup`. The bootstrap stack allows both prefixes until the cleanup, and drops `shared/` at the next bootstrap update after it.

```gherkin
@cloud
Scenario: [CLOUD-SETUP-220] A cloud operator sees what the move to the common data layout copies before it starts
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the move to the common data layout > says what it copies before its question, and a no changes nothing (CLOUD-SETUP-220)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > an update that stops once it took the cloud out of service leaves the cloud upgrading (CLOUD-SETUP-216, CLOUD-SETUP-220)"
  # Coverage: partial. The real upgrade runs with its answer given beforehand, so the question has a test with a stand-in cloud only.
  Given the cloud holds members' files under "shared/", none of them archived
  And the bootstrap stack allows both "shared/" and "common-data/"
  When the cloud operator runs "starkeep update --platform"
  Then the output says "The upgrade copies <count> files (<size>) from shared/ to common-data/ and keeps the originals. Devices stop syncing until they update."
  And the command asks "Continue? [y/N]" before it changes anything
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-221] A cloud operator whose cloud holds archived files is refused the move until they are restored
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the move to the common data layout > refuses archived files with their keys, before its question and any change (CLOUD-SETUP-221)"
  # Test: packages/admin-installer/__tests__/operations/old-layout.test.ts › "survey-old-layout > answers what shared/ holds, as the cloud data server's role, and leaves no grant"
  # Coverage: partial. The tests stand in for the cloud; tier 3 covers a real upgrade.
  Given some files under "shared/" sit in an archive storage class that needs a restore before a copy
  When the cloud operator runs "starkeep update --platform"
  Then the output says "<count> files under shared/ are archived. Restore them, then run the update again." and lists their keys
  And the cloud operator finds the cloud's files, the cloud's database and the cloud data server as they were, and the cloud answering members
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-222] A cloud operator finds every file copied to the common data layout, with the originals kept for the cleanup
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the move to the common data layout > copies the files and refreshes the roles in the window, copies once more after the deploy, and keeps the originals (CLOUD-SETUP-222)"
  # Test: packages/admin-installer/__tests__/operations/old-layout.test.ts › "move-objects > cancels the uploads in progress, copies the files, and says both (CLOUD-SETUP-223)"
  # Test: packages/admin-installer/__tests__/old-layout-objects.test.ts › "copyToCommonData > gives a restored archive file a copy that stays readable"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the next update takes the hold over, backs up the cloud, copies every file and returns the cloud to service (CLOUD-SETUP-216, CLOUD-SETUP-222, CLOUD-SETUP-223, CLOUD-SETUP-239, CLOUD-SETUP-250)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > every file has its copy beside the original, with its size, class and tags (CLOUD-SETUP-222, SYNC-089)"
  # Coverage: partial. No real upgrade copies a file that an archive class held.
  # Note: A file that the cloud operator restored from an archive class gets its copy in the class of a new upload, so the copy opens without another restore.
  Given the cloud operator answered yes to the move to the common data layout
  When the update ends
  Then the cloud operator finds each file under "common-data/" with its storage class, beside its original under "shared/"
  And the cloud's health reports "syncProtocolVersion" 2
  And the output says "Kept the originals under shared/. Once members' devices work, run `starkeep update --cleanup`."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-223] A cloud operator sees the move cancel uploads in progress, which devices send again
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/old-layout.test.ts › "move-objects > cancels the uploads in progress, copies the files, and says both (CLOUD-SETUP-223)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the next update takes the hold over, backs up the cloud, copies every file and returns the cloud to service (CLOUD-SETUP-216, CLOUD-SETUP-222, CLOUD-SETUP-223, CLOUD-SETUP-239, CLOUD-SETUP-250)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > every file has its copy beside the original, with its size, class and tags (CLOUD-SETUP-222, SYNC-089)"
  # Note: [SYNC-087](sync.md) states what the member sees.
  Given a member's phone was uploading a long video when the cloud operator answered yes to the move
  When the update sets the cloud to upgrading
  Then the output says "Cancelled <count> uploads in progress. Devices send them again after the upgrade."
  And the cloud operator finds no unfinished upload under "shared/" once the update ends
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-224] A cloud operator deletes the originals of the old layout with a separate, confirmed cleanup
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-cleanup.test.ts › "starkeep update --cleanup > says what it deletes, deletes after a yes, and names the bootstrap update (CLOUD-SETUP-224)"
  # Test: packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts › "the archive lifecycle rule (media plan item 18) > removes deleted files of the old layout after 30 days, and no other version (F52)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the cleanup deletes the originals, after a copy of a file that arrived since (CLOUD-SETUP-224, SYNC-089)"
  # Coverage: partial. The real cleanup runs with its answer given beforehand. A test stack keeps no deleted versions, so the recovery has no test.
  Given the update moved the cloud to the common data layout, and members' devices work
  When the cloud operator runs "starkeep update --cleanup" and answers yes to "Delete them? They can be recovered for 30 days. [y/N]"
  Then the output first says "The cleanup deletes <count> files (<size>) under shared/."
  And the cloud operator finds nothing under "shared/" in the cloud's bucket
  And the output ends with "Next: run `starkeep update --bootstrap` to remove shared/ from the permission boundaries."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-225] A cloud operator cannot run the cleanup before the move to the common data layout finished
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/old-layout.test.ts › "clean-up-old-layout > refuses while the upgrade has not run, and deletes nothing (CLOUD-SETUP-225)"
  # Test: packages/admin-installer/__tests__/operations/old-layout.test.ts › "clean-up-old-layout > refuses while the update has not finished, and deletes nothing (CLOUD-SETUP-225)"
  # Test: packages/cli/__tests__/cloud-cleanup.test.ts › "starkeep update --cleanup > refuses while the upgrade has not run (CLOUD-SETUP-225)"
  # Test: packages/cli/__tests__/cloud-cleanup.test.ts › "starkeep update --cleanup > refuses while an update has not finished (CLOUD-SETUP-225)"
  Given the cloud has not finished the move to the common data layout
  When the cloud operator runs "starkeep update --cleanup"
  Then the output says "Nothing to clean up yet: the cloud has not finished the move to the common data layout."
  And the cloud operator finds every file under "shared/" as it was
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-226] A cloud operator's bootstrap update keeps the old prefix allowed until the cleanup ran
  # Intent: confirmed
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "the old prefix in the permission boundaries (STA-295) > stays until the cleanup ran, and the update says so (CLOUD-SETUP-226)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > a bootstrap update before the cleanup keeps shared/ in the boundaries (CLOUD-SETUP-226)"
  Given the cloud moved to the common data layout, and the cloud operator has not run the cleanup
  When the cloud operator runs "starkeep update --bootstrap"
  Then the output says "The permission boundaries keep shared/ until `starkeep update --cleanup` runs."
  And the change set leaves "shared/" in the permission boundaries
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-234] A cloud operator whose bootstrap update cannot read the cloud's state learns that the old prefix stays allowed
  # Intent: confirmed
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "the old prefix in the permission boundaries (STA-295) > stays when the cloud's state cannot be read, and the update says so"
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "the old prefix in the permission boundaries (STA-295) > says nothing of an unread state once the stack dropped shared/"
  # Note: The bootstrap update uses the terminal's AWS credentials and reads the cloud's state with the admin's sign-in, which may have ended.
  Given the cloud operator ran "starkeep update --cleanup", and the admin's sign-in on this computer ended
  When the cloud operator runs "starkeep update --bootstrap"
  Then the output says "Could not read the cloud's state, so the permission boundaries keep shared/. Run `starkeep login --admin`, then run this update again."
  And the change set leaves "shared/" in the permission boundaries
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-235] A cloud operator whose held cloud cannot be backed up continues without a backup, and members get the cloud back
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when it fails and the cloud cannot serve without the upgrade > finishes the upgrade of a cloud from before the ledger after a yes (CLOUD-SETUP-235)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when it fails and the cloud cannot serve without the upgrade > finishes the upgrade of a cloud that an earlier update left held after a yes (CLOUD-SETUP-235)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when it fails and the cloud cannot serve without the upgrade > offers the same when the cloud's backups cannot be set up either (CLOUD-SETUP-235)"
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "the backup that a resumed upgrade accepts > is none when AWS refuses the list, so the update tries a backup and its failure says why"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when it fails and the cloud cannot serve without the upgrade > offers nothing when the return to service gets no answer, because the cloud may serve again (CLOUD-SETUP-235)"
  # Coverage: partial. The tests stand in for the cloud; no real upgrade runs without a backup.
  # Note: The update asks only when the cloud cannot return to service. When the cloud can, the update returns it and asks nothing ([CLOUD-SETUP-251]), even when the return gets no answer. A backup that waits for another one asks nothing either, because a later update can take it.
  Given the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  And the cloud answers no requests, because an earlier update stopped during that upgrade
  And AWS refuses or fails the backup
  When the cloud operator runs "starkeep update --platform" at a terminal
  Then the output says "Backup failed: <reason>."
  And the update asks "Continue without a backup? [y/N]"
  When the cloud operator answers "y"
  Then the output names the failed backup's log
  And the upgrade runs without a backup
  And the output says "The cloud is back in service."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-236] A cloud operator's update with "--yes" or without a terminal never continues without a backup that failed
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when it fails and the cloud cannot serve without the upgrade > never continues without it with --yes at a terminal, and says what to do (CLOUD-SETUP-236)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when it fails and the cloud cannot serve without the upgrade > never continues without it with --yes and no terminal, and says what to do (CLOUD-SETUP-236)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when it fails and the cloud cannot serve without the upgrade > never continues without it without a terminal, and says what to do (CLOUD-SETUP-236)"
  # Coverage: partial. The tests stand in for the cloud.
  Given the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  And the cloud answers no requests, because an earlier update stopped during that upgrade
  And AWS refuses or fails the backup
  When the cloud operator runs "starkeep update --platform --yes", or runs the update without a terminal
  Then the output says "Backup failed: <reason>. The upgrade did not start."
  And the output says "The cloud stays upgrading. Run `starkeep update --platform` again."
  And the output says "At a terminal and without --yes, the update offers to continue without a backup."
  And the cloud's database still lacks the upgrade
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-237] A cloud operator who declined to continue without a backup gets one from a later update, and the upgrade finishes
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the backup before it > when it fails and the cloud cannot serve without the upgrade > takes the backup in a later update after a no, and finishes (CLOUD-SETUP-237)"
  # Coverage: partial. The tests stand in for the cloud.
  Given a cloud operator's update could not back up the held cloud, and the cloud operator answered no to "Continue without a backup? [y/N]"
  And AWS takes backups of the cloud database again
  When the cloud operator runs "starkeep update --platform" again
  Then the output says "Backup taken at <time>, kept until <date>." before the upgrade changes any stored data
  And the update never asks "Continue without a backup?"
  And the output says "The cloud is back in service."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-227] A cloud operator's bootstrap update after the cleanup removes the old prefix from the permission boundaries
  # Intent: confirmed
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "the old prefix in the permission boundaries (STA-295) > goes once the cleanup ran (CLOUD-SETUP-227)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the bootstrap update after the cleanup removes shared/, and apps still open and save files (CLOUD-SETUP-227)"
  Given the cloud operator ran "starkeep update --cleanup"
  When the cloud operator runs "starkeep update --bootstrap" and answers yes to "Apply this change set to <prefix>-bootstrap?"
  Then the change set removes "shared/" from the permission boundaries
  And members' apps in the cloud still open their files
```

## Updating the bootstrap stack

The cloud operator runs `starkeep cloud bootstrap-update` from a terminal with AWS credentials for the deployment's account, outside admin-web. `scripts/update-bootstrap.sh` takes the same flags, rebuilds the template, and runs the command, so its output is the command's.

```gherkin
@cloud
Scenario: [CLOUD-SETUP-068] A cloud operator previews the bootstrap change set with the command, which applies nothing without --apply
  # Intent: confirmed
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "cloud bootstrap-update > previews the stack, the account, the region and the change table, and applies nothing without --apply"
  # Note: Coverage before the migration: `packages/cli/__tests__/bootstrap-update.test.ts` › "cloud bootstrap-update previews the stack, the account, the region and the change table, and applies nothing without --apply" (unit, CloudFormation stubbed).
  Given the cloud operator pulled a checkout whose bootstrap template differs from the live stack
  When the cloud operator runs "starkeep cloud bootstrap-update"
  Then the output shows the stack, the account, the region, and the deployment name
  And the output shows a table of the resources the update would add, modify, or remove
  And the output ends with "Preview only: deleted the change set. Nothing was applied." and "Rerun with --apply to apply this update."
  And the live stack is unchanged
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-069] A cloud operator whose stack already matches the checkout's template is told there is nothing to do
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > scripts/update-bootstrap.sh finds nothing to change on the stack just verified"
  Given the live bootstrap stack matches the template this checkout renders
  When the cloud operator runs "scripts/update-bootstrap.sh"
  Then the script prints "The stack already matches this template. Nothing to do."
  And the script exits successfully
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-070] A cloud operator cannot apply a change set that replaces or removes a resource without --allow-replacement
  # Intent: confirmed
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "cloud bootstrap-update > refuses a change set that replaces a resource, even with --apply, unless --allow-replacement"
  # Test: packages/operator/__tests__/bootstrap-update.test.ts › "previewBootstrapUpdate > counts a removal, a replacement and a conditional replacement as risky"
  # Note: Coverage before the migration: `packages/cli/__tests__/bootstrap-update.test.ts` › "cloud bootstrap-update refuses a change set that replaces a resource, even with --apply, unless --allow-replacement" (unit, CloudFormation stubbed).
  Given the checkout's template replaces or removes a resource of the live stack
  When the cloud operator runs "starkeep cloud bootstrap-update" without "--allow-replacement"
  Then the output says "Error: the change set removes or replaces <count> resource(s). Nothing was applied."
  And the output says to review the table and rerun with "--allow-replacement" if the change is intended
  And the live stack is unchanged, even when "--apply" was passed
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-071] A cloud operator confirms an --apply update unless passing --yes
  # Intent: confirmed
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "cloud bootstrap-update > asks before it applies, and any answer but y deletes the change set"
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "cloud bootstrap-update > applies after y, or with --yes, and says the stack reached UPDATE_COMPLETE"
  # Note: Coverage before the migration: `packages/cli/__tests__/bootstrap-update.test.ts` › "cloud bootstrap-update asks before it applies, and any answer but y deletes the change set" and "applies after y, or with --yes, and says the stack reached UPDATE_COMPLETE" (unit, CloudFormation stubbed).
  Given the preview shows a change that the command allows
  When the cloud operator runs "starkeep cloud bootstrap-update --apply"
  Then the command asks "Apply this change set to <prefix>-bootstrap? [y/N]"
  And any answer but "y" prints "Deleted the change set. Nothing was applied."
  And "y", or the flag "--yes", applies the update and ends with "The stack reached UPDATE_COMPLETE."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-072] A cloud operator whose shell credentials belong to another account than the configuration names is refused
  # Intent: confirmed
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "cloud bootstrap-update > refuses credentials for another account than config.json names, before any change set"
  # Note: Coverage before the migration: `packages/cli/__tests__/bootstrap-update.test.ts` › "cloud bootstrap-update refuses credentials for another account than config.json names, before any change set" (unit, STS stubbed).
  Given this computer's configuration names the deployment's account and stack prefix
  And the shell's AWS credentials belong to another account
  When the cloud operator runs "starkeep cloud bootstrap-update" for that stack prefix
  Then the output says the credentials belong to the other account and names the configured one
  And the output says to set AWS_PROFILE to a profile for the configured account
  And the command creates no change set
```

```gherkin
@local
Scenario: [CLOUD-SETUP-073] A cloud operator who supplies no stack prefix, region, or deployment name is told the flags to pass
  # Intent: confirmed
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "cloud bootstrap-update > names the flags to pass when config.json lacks a value"
  # Test: packages/cli/__tests__/bootstrap-update.test.ts › "cloud bootstrap-update > takes the stack prefix, the deployment name and the user pool's region from config.json"
  # Note: The flags default to the configuration, and the region defaults to the region in the configuration's user pool ID.
  Given this computer's configuration does not supply the stack prefix, the region, and the deployment name
  When the cloud operator runs "starkeep cloud bootstrap-update" without the missing flags
  Then the output says "Error: need a stack prefix, a region and a deployment name."
  And the output says to pass "--prefix", "--region" and "--deployment-name"
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-074] A cloud operator who applies a bootstrap update keeps every parameter value and the cloud operator's account
  # Intent: confirmed
  # Test: packages/operator/__tests__/bootstrap-update.test.ts › "previewBootstrapUpdate > keeps every existing parameter's previous value and sends the template without comments"
  # Coverage: partial. `packages/operator/__tests__/bootstrap-update.test.ts` › "previewBootstrapUpdate keeps every existing parameter's previous value and sends the template without comments" (unit) checks the parameters the change set sends. No test checks the account after an applied update.
  # Note: CLOUD-SETUP-143 states what the cloud operator sees at the next sign-in.
  Given the bootstrap stack was created with the cloud operator's email
  When the cloud operator applies an update with "starkeep cloud bootstrap-update --apply"
  Then the stack's parameters keep their previous values
  And the cloud operator finds the same account for the cloud operator's email in the stack's user pool, still with cloud operator rights and in the data group
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-075] A cloud operator who renames the deployment sees a user pool change in the preview
  # Intent: confirmed
  Given the bootstrap stack was created with the deployment name "Home Library"
  When the cloud operator runs "starkeep cloud bootstrap-update --deployment-name 'Family Library'"
  Then the preview lists a change to the UserPool resource
  When the cloud operator applies the update with "--apply"
  Then the cloud operator finds that the user pool's invitation email names "Family Library"
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-076] A cloud operator sees each changed property's old and new value with --verbose
  # Intent: confirmed
  # Test: packages/operator/__tests__/bootstrap-update.test.ts › "previewBootstrapUpdate > with verbose, shows each changed property's diff and the template diff"
  # Test: packages/operator/__tests__/bootstrap-update.test.ts › "verboseDetails > says a value CloudFormation resolves during the update has no before or after"
  # Coverage: partial. No test runs it against a live change set.
  Given the preview has changes
  When the cloud operator runs "starkeep cloud bootstrap-update --verbose"
  Then each changed resource lists its changed properties with a diff of the old and the new value
  And a value that CloudFormation resolves only during the update says so instead of showing a diff
  And the output ends with a diff of the deployed template against the new one
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-077] A cloud operator whose bootstrap update fails is told about the rollback and the command that lists the stack's events
  # Intent: confirmed
  # Test: packages/operator/__tests__/bootstrap-update.test.ts › "applyChangeSet > names the final status, the rollback and the events command when the update fails"
  # Coverage: partial. `packages/operator/__tests__/bootstrap-update.test.ts` › "applyChangeSet names the final status, the rollback and the events command when the update fails" (unit) checks the message. No test checks the exit status.
  Given the checkout's template holds a change that CloudFormation fails to apply
  When the cloud operator applies the update with "starkeep cloud bootstrap-update --apply"
  Then the output says the update ended in the stack's final status and that CloudFormation rolls a failed update back
  And the output shows the "aws cloudformation describe-stack-events" command for the stack and region
  And the command exits with status 1
```

```gherkin
@local
Scenario: [CLOUD-SETUP-078] A cloud operator whose template exceeds CloudFormation's inline size limit is refused before any change set
  # Intent: confirmed
  # Review: The migration could not match packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "template size fits CloudFormation's inline cap, as the tier-3 suite sends it" to one test; add the test line or correct the coverage. The scenario was graded partial coverage, but the migration found no test it could cite.
  # Note: Coverage before the migration: `packages/aws-bootstrap/__tests__/bootstrap-template.test.ts` › "template size fits CloudFormation's inline cap, as the tier-3 suite sends it" (unit) keeps today's template under the limit. No test checks the refusal.
  Given the template this checkout renders exceeds 51,200 bytes
  When the cloud operator runs "starkeep cloud bootstrap-update"
  Then the output says the template is over CloudFormation's 51,200-byte inline limit
  And the command creates no change set
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-157] A cloud operator who runs update-bootstrap.sh gets the command's preview from a freshly built template
  # Intent: confirmed
  Given the cloud operator edited the bootstrap template in this checkout without rebuilding it
  When the cloud operator runs "scripts/update-bootstrap.sh --prefix <prefix> --region <region>"
  Then the output says "Building @starkeep/aws-bootstrap..."
  And the preview shows the change the edit makes
  And every flag the cloud operator passed reaches "starkeep cloud bootstrap-update"
```

```gherkin
@local
Scenario: [CLOUD-SETUP-158] A cloud operator whose bootstrap template build is older than its source is told to rebuild, and no change set is made
  # Intent: confirmed
  Given the cloud operator edited the bootstrap template in this checkout without rebuilding it
  When the cloud operator runs "starkeep cloud bootstrap-update"
  Then the output says "The built @starkeep/aws-bootstrap is older than its source, so the preview would use an old template."
  And the output says to run "pnpm -F @starkeep/aws-bootstrap build"
  And the command creates no change set
```

## The cost report

The deployment's cost report is the AWS cost and usage report that the dashboard's Costs section and "starkeep cloud cost" read for free (CLOUD-RUN-005). A new deployment starts with the report off (CLOUD-SETUP-200), and a deployment that already holds the report keeps it (CLOUD-SETUP-201). "starkeep cloud cost report on" and "starkeep cloud cost report off" turn the report on and off from a terminal, and the "Cost report" switch in the dashboard's Costs section does the same in admin-web. Each change runs an update of the cloud data server.

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-202] A cloud operator turns the cost report on, and the Costs section reads the report from its first delivery
  # Intent: confirmed
  # Review: apps/admin-web/__tests__/install-stream.test.ts › "the cloud-data-server pass" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/__tests__/cost-report-switch.test.ts › "resolveCostReport > turns the report on when the operator asks, whatever the state holds (CLOUD-SETUP-202)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and the cost report switch (STA-148) > checks the account before the deploy guard and the build, then installs with the request"
  # Test: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report > turns the report on with an update that names the request (CLOUD-SETUP-202)"
  # Test: apps/admin-web/__tests__/cost-report-switch.test.tsx › "the Cost report switch > asks before turning the report on, and Turn on runs the install with on (CLOUD-SETUP-202)"
  # Test: apps/admin-web/__tests__/install-stream.test.ts › "the cloud-data-server pass > hands the cost report switch's on to the operation (CLOUD-SETUP-202, CLOUD-SETUP-204)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > turns the cost report on, off and on again, and keeps the bucket's files at each turn (CLOUD-SETUP-202, CLOUD-SETUP-204, CLOUD-SETUP-206)"
  # Coverage: partial. No test asserts the Costs section after AWS's first delivery, or that the update keeps the cloud's address, data and accounts. The admin-web row's unit test stubs the install, and the tier-3 extended run turns the report on through the installer CLI.
  # Note: The report costs nothing to read. AWS delivers it about once a day, so CLOUD-RUN-012 shows until the first delivery.
  # Note: Turning the report on again after CLOUD-SETUP-204 is CLOUD-SETUP-206.
  Given the cloud's cost report is off
  And the cloud runs in an AWS account that allows cost reports
  When the cloud operator <turns the report on>
  Then the update finishes, and the cloud keeps its address, its data, and its accounts
  And "starkeep cloud cost report" says the cost report is on
  And from AWS's first delivery on, the dashboard's Costs section shows the report's table when it opens, with no "Show costs" button

  Examples:
    | turns the report on                                                                     |
    | runs "starkeep cloud cost report on"                                                    |
    | turns the "Cost report" switch on in the dashboard's Costs section and clicks "Turn on" |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-203] A cloud operator cannot turn the cost report on in an AWS account that does not allow it, and nothing changes
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and the cost report switch (STA-148) > refuses to turn the report on in an account that does not allow it, before anything runs (CLOUD-SETUP-203)"
  # Test: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report > refuses to turn the report on in an account that does not allow it, runs no update and exits 1 (CLOUD-SETUP-203)"
  # Test: apps/admin-web/__tests__/cost-report-route.test.ts › "POST /api/costs/report > refuses turning the report on in an account that does not allow it, and allows off (CLOUD-SETUP-203)"
  # Test: apps/admin-web/__tests__/cost-report-switch.test.tsx › "the Cost report switch > says the account does not allow the report, returns to off, and opens no dialog (CLOUD-SETUP-203)"
  # Coverage: partial. The account's refusal is stood in for; the STA-149 live check confirms the real one.
  # Note: AWS's fixed policies for an account made with "aws signup" deny the report on both plans (STA-147, row D12). The check runs before any update, so no deploy fails halfway. The STA-149 live check confirms the refusal.
  Given the cloud runs in an AWS account made with "aws signup"
  And the cloud's cost report is off
  When the cloud operator <turns the report on>
  Then <the surface> says "This AWS account does not allow cost reports."
  And no update runs, and "starkeep cloud cost report" says the cost report is off
  And <the end>

  Examples:
    | turns the report on                                                | the surface | the end                                 |
    | runs "starkeep cloud cost report on"                               | the output  | the command exits with status 1         |
    | turns the "Cost report" switch on in the dashboard's Costs section | the section | the "Cost report" switch returns to off |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-204] A cloud operator turns the cost report off, and keeps the report files already written
  # Intent: confirmed
  # Review: apps/admin-web/__tests__/install-stream.test.ts › "the cloud-data-server pass" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/__tests__/cost-report-switch.test.ts › "resolveCostReport > turns the report off and keeps a bucket that holds report files (CLOUD-SETUP-204)"
  # Test: packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts › "the cost report switch (STA-148) > keeps the billing bucket and its policy, and drops the report, when the report is off and the bucket is kept"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and the cost report switch (STA-148) > turns the report off in an account that does not allow one"
  # Test: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report > turns the report off with an update that names the request (CLOUD-SETUP-204)"
  # Test: apps/admin-web/__tests__/cost-report-switch.test.tsx › "the Cost report switch > asks before turning the report off, and Turn off runs the install with off (CLOUD-SETUP-204)"
  # Test: apps/admin-web/__tests__/install-stream.test.ts › "the cloud-data-server pass > hands the cost report switch's off to the operation (CLOUD-SETUP-202, CLOUD-SETUP-204)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > turns the cost report on, off and on again, and keeps the bucket's files at each turn (CLOUD-SETUP-202, CLOUD-SETUP-204, CLOUD-SETUP-206)"
  # Coverage: partial. Only the tier-3 extended run reads the bucket's files after the update, through the installer CLI's `--cost-report off`. The admin-web row's unit test stubs the install.
  # Note: The owner's answer to F31 (2026-12-07), option 5 on this path only: the update deletes the report definition and leaves the billing bucket, its policy and its files in place. The deploy keeps the bucket and its policy as they are, so turning the report on again writes into the same bucket (CLOUD-SETUP-206). Uninstall and the teardown script remove the kept bucket with the rest of the deployment (CLOUD-SETUP-119).
  # Note: The Costs section then asks Cost Explorer, which needs the bootstrap stack's Cost Explorer read (CLOUD-RUN-092).
  # Note: The switch manages only the report definition that the deployment's own update created. A definition named "<prefix>-billing" that the update does not manage, such as one an earlier deployment with the same prefix left behind, stays after "report off", and the Costs section keeps reading the report; delete it in the AWS console. Accepted on review 1, problem 6 (STA-148).
  Given the cloud's cost report is on
  When the cloud operator <turns the report off>
  Then the update finishes, and the cloud keeps its address, its data, and its accounts
  And the AWS console lists no cost and usage report for the deployment, so AWS writes no further report files
  And the billing bucket keeps the report files already written
  And the dashboard's Costs section shows the "Show costs" button and the "AWS console" link in place of the table

  Examples:
    | turns the report off                                                                      |
    | runs "starkeep cloud cost report off"                                                     |
    | turns the "Cost report" switch off in the dashboard's Costs section and clicks "Turn off" |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-205] A cloud operator whose AWS account refuses only the creation of a cost report is told so, and the cloud keeps serving
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and the cost report switch (STA-148) > ends a refused report creation with the same sentence (CLOUD-SETUP-205)"
  # Test: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report > ends with the refusal when the update's report creation fails, and exits 1 (CLOUD-SETUP-205)"
  # Test: packages/admin-installer/__tests__/cost-report-switch.test.ts › "resolveCostReport > drops an empty bucket that a refused report creation left (CLOUD-SETUP-205)"
  # Test: packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts › "the cost report switch (STA-148) > declares no report, no billing bucket and no bucket policy when the report is off and no bucket is kept"
  # Test: apps/admin-web/__tests__/cost-report-switch.test.tsx › "the Cost report switch > says the account does not allow the report when the update's creation is refused, and stays off (CLOUD-SETUP-205)"
  # Coverage: partial. No test asserts that the cloud keeps serving after the refusal.
  # Note: Such an account passes the check of CLOUD-SETUP-203 but refuses the report itself, for example under an organization policy that denies only the creation.
  Given the cloud's cost report is off
  And the cloud runs in an AWS account that allows reading cost reports but refuses creating one
  When the cloud operator <turns the report on>
  Then <the surface> says "This AWS account does not allow cost reports."
  And "starkeep cloud cost report" says the cost report is off
  And the cloud keeps its address, its data, and its accounts
  When the cloud operator next runs "starkeep update --platform"
  Then the update finishes, and the AWS console shows no billing bucket for the deployment

  Examples:
    | turns the report on                                                                     | the surface |
    | runs "starkeep cloud cost report on"                                                    | the output  |
    | turns the "Cost report" switch on in the dashboard's Costs section and clicks "Turn on" | the section |
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-206] A cloud operator turns the cost report on again, and the report writes into the bucket that turning it off kept
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cost-report-switch.test.ts › "resolveCostReport > turns the report on when the operator asks, whatever the state holds (CLOUD-SETUP-202)"
  # Test: packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts › "the cost report switch (STA-148) > declares the report, the billing bucket and its policy with today's inputs when the report is on"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > turns the cost report on, off and on again, and keeps the bucket's files at each turn (CLOUD-SETUP-202, CLOUD-SETUP-204, CLOUD-SETUP-206)"
  # Coverage: partial. The tier-3 extended run turns the report on through the installer CLI's `--cost-report on`, not through "starkeep cloud cost report on", which only the unit tests run.
  # Note: Turning the report off is CLOUD-SETUP-204.
  Given the cloud operator turned the cost report off, and the billing bucket kept the report files already written
  When the cloud operator runs "starkeep cloud cost report on"
  Then the update finishes, and the cloud keeps its address, its data, and its accounts
  And "starkeep cloud cost report" says the cost report is on
  And the billing bucket still holds the report files written before the report went off
  And the AWS console shows one billing bucket for the deployment
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-207] A cloud operator whose bootstrap stack predates the cost report read is told the update that applies it, and the switch changes nothing
  # Intent: confirmed
  # Test: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report > names the bootstrap update on a bootstrap that predates the read, and exits 1"
  # Test: apps/admin-web/__tests__/cost-report-route.test.ts › "POST /api/costs/report > refuses either change on a bootstrap that predates the read, with the bootstrap hint"
  # Test: apps/admin-web/__tests__/cost-report-switch.test.tsx › "the Cost report switch > names the bootstrap update on a bootstrap that predates the read, with no dialog"
  # Coverage: partial. The bootstrap's refusal is stood in for, and no test reads "starkeep cloud cost report" after the refusal.
  # Note: The same hint appears in the Costs section when Cost Explorer refuses the read (CLOUD-RUN-092), and for installs in CLOUD-SETUP-064.
  Given the deployment's bootstrap stack predates the cost report read
  When the cloud operator <changes the switch>
  Then <the surface> says "This deployment's bootstrap predates cost reads; run starkeep update --platform --bootstrap as the AWS account owner."
  And no update runs, and the cost report keeps its state
  And <the end>

  Examples:
    | changes the switch                                                        | the surface | the end                                          |
    | runs "starkeep cloud cost report on" or "starkeep cloud cost report off"  | the output  | the command exits with status 1                  |
    | turns the "Cost report" switch on or off in the dashboard's Costs section | the section | the "Cost report" switch returns, with no dialog |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-208] A cloud operator whose cost report check fails is told so, and the switch changes nothing
  # Intent: confirmed
  # Review: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: apps/admin-web/__tests__/cost-report-switch.test.tsx › "the Cost report switch > says it could not check the report when the check fails, and returns the switch"
  # Test: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report > says it could not check the report when the check fails, runs no update and exits 1 (report on, CLOUD-SETUP-208)"
  # Test: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report > says it could not check the report when the check fails, runs no update and exits 1 (report off, CLOUD-SETUP-208)"
  # Note: The check reads the account's report definitions before any update, so a failed or timed-out read starts nothing (CLOUD-SETUP-203). The command's reason is AWS's error, or "AWS did not answer in time." when AWS does not answer.
  Given AWS does not answer the cost report check, or answers it with an error
  When the cloud operator <changes the switch>
  Then <the message>
  And no update runs
  And <the end>

  Examples:
    | changes the switch                                                        | the message                                                          | the end                                          |
    | runs "starkeep cloud cost report on" or "starkeep cloud cost report off"  | the output says "Could not check the cost report:" and AWS's reason  | the command exits with status 1                  |
    | turns the "Cost report" switch on or off in the dashboard's Costs section | the section says "Could not check the cost report."                  | the "Cost report" switch returns, with no dialog |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-209] A cloud operator cannot change the cost report while another cloud update runs, and the cost report keeps its state
  # Intent: confirmed
  # Review: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Review: apps/admin-web/__tests__/install-stream.test.ts › "the cloud-data-server pass" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report > refuses to turn the report on while another cloud data server update runs, runs no update and exits 1 (CLOUD-SETUP-209)"
  # Test: packages/cli/__tests__/cost-report.test.ts › "starkeep cloud cost report > refuses to turn the report off while another cloud data server update runs, runs no update and exits 1 (CLOUD-SETUP-209)"
  # Test: apps/admin-web/__tests__/install-stream.test.ts › "the cloud-data-server pass > refuses a cost report change to on with 409 while another cloud data server update runs, and starts nothing (CLOUD-SETUP-209)"
  # Test: apps/admin-web/__tests__/install-stream.test.ts › "the cloud-data-server pass > refuses a cost report change to off with 409 while another cloud data server update runs, and starts nothing (CLOUD-SETUP-209)"
  # Test: apps/admin-web/__tests__/install-stream.test.ts › "the cloud-data-server pass > refuses a cost report change when another update starts while the change signs in (CLOUD-SETUP-209)"
  # Test: packages/cli/__tests__/cloud-run.test.ts › "runCloud for a run that must not follow another > refuses another terminal's run of the same operation instead of following it"
  # Test: packages/cli/__tests__/cloud-run.test.ts › "runCloud for a run that must not follow another > refuses a run that admin-web started after the command's own check"
  # Test: apps/admin-web/__tests__/cost-report-switch.test.tsx › "the Cost report switch > says another cloud install is running when the install route refuses the change, and returns the switch (CLOUD-SETUP-209)"
  # Coverage: partial. The running update is stood in for, and no test reads "starkeep cloud cost report" after the refusal.
  # Note: Every update of the cloud data server counts: the setup wizard, Redeploy, the custom domain, "starkeep update --platform", "starkeep cloud domain", and a cost report change on the other surface. Such an update carries no cost report change, so following it would report a change that never happened. The cloud operator changes the switch again once the update ends.
  # Note: While another terminal's update holds the platform lock and still signs in, the command says "Another operation holds platform (pid …: …). Try again once it ends." instead, with the same outcome.
  Given another update of the cloud data server is running, such as "starkeep update --platform"
  And the cloud's cost report is off
  When the cloud operator <turns the report on>
  Then <the surface> says "Another cloud install is running (cloud data server install). Try again once it ends."
  And the running update goes on, and "starkeep cloud cost report" says the cost report is off once it ends
  And <the end>

  Examples:
    | turns the report on                                                                     | the surface | the end                                 |
    | runs "starkeep cloud cost report on"                                                    | the output  | the command exits with status 1         |
    | turns the "Cost report" switch on in the dashboard's Costs section and clicks "Turn on" | the section | the "Cost report" switch returns to off |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-210] A cloud operator whose computer's code may differ from the cloud's is told in the cost report dialog that the update also deploys that code
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cost-report-route.test.ts › "POST /api/costs/report > says whether the update also changes the code the cloud runs (F34, CLOUD-SETUP-210)"
  # Test: apps/admin-web/__tests__/cost-report-route.test.ts › "POST /api/costs/report > says the code may differ when the cloud's code cannot be read, and still answers the check"
  # Test: apps/admin-web/__tests__/cost-report-route.test.ts › "POST /api/costs/report > says the code may differ when the comparison does not answer within 20 seconds"
  # Test: apps/admin-web/__tests__/cost-report-switch.test.tsx › "the Cost report switch > says the update also deploys this computer's code when that code differs from the cloud's (F34, CLOUD-SETUP-210)"
  # Coverage: partial. The comparison of this computer's code with the cloud's is stood in for.
  # Note: The owner chose this answer to Q59 on 2026-12-08. "starkeep cloud cost report on" prints its own note in the same case, as "starkeep cloud domain" does (CLOUD-SETUP-185). The dialog leaves the sentence out when this computer runs the cloud's code. A failed read of the cloud's code counts as a comparison that does not answer.
  Given the cloud's cost report is off
  And the Starkeep code on this computer <compares with the cloud's>
  When the cloud operator turns the "Cost report" switch on in the dashboard's Costs section
  Then the dialog says "The cloud update takes 10 to 20 minutes." and "The update also deploys this computer's code."

  Examples:
    | compares with the cloud's                             |
    | differs from the cloud's                              |
    | cannot be compared with the cloud's within 20 seconds |
```

## Permission limits

These scenarios state the permission limits as the cloud operator meets them during setup. The rule that only an account with cloud operator rights gets AWS credentials from a sign-in belongs to [users-and-access.md](users-and-access.md) (ACCESS-003). Which data each app's and each user's session reaches belongs to [app-data.md](app-data.md), [common-data.md](common-data.md), and [users-and-access.md](users-and-access.md).

```gherkin
@cloud
Scenario: [CLOUD-SETUP-080] A cloud operator who uses the sign-in's AWS credentials outside an install cannot read members' data or change IAM
  # Intent: confirmed
  # Test: packages/aws-bootstrap/__tests__/policies.test.ts › "admin-app policy > can assume Manager but holds no IAM mutation power of its own"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "trust policies (who can assume which role) > ManagerRole is assumable only by AdminAppRole"
  # Coverage: partial. `packages/aws-bootstrap/__tests__/policies.test.ts` › "admin-app policy can assume Manager but holds no IAM mutation power of its own" (unit) checks the policy document. No test simulates a refused read of common-data files with the credentials of a sign-in with cloud operator rights.
  Given the cloud operator signed in to admin-web or to an install command with an account that has cloud operator rights
  When the cloud operator uses that sign-in's AWS credentials directly, outside an install
  Then reading a member's common-data files in the file bucket is refused
  And creating, changing, or deleting an IAM role or policy is refused
  And the cloud operator can still use the credentials to assume the Manager role for an install
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-081] A cloud operator with a current bootstrap stack never meets a permissions-boundary refusal during an install
  # Intent: confirmed
  # Review: The migration could not match packages/admin-installer/__tests__/temp-policy-symmetry.test.ts › "temp-install-cloud-data-server with a custom domain" to one test; add the test line or correct the coverage.
  # Test: packages/admin-installer/__tests__/temp-policy-symmetry.test.ts › "temp/runtime policies are subsumed by their boundaries > temp-install-ddl ⊆ install-ddl boundary"
  # Test: packages/admin-installer/__tests__/temp-policy-symmetry.test.ts › "temp/runtime policies are subsumed by their boundaries > temp-install-infra ⊆ install-infra boundary"
  # Test: packages/admin-installer/__tests__/temp-policy-symmetry.test.ts › "temp/runtime policies are subsumed by their boundaries > temp-uninstall-infra ⊆ install-infra boundary"
  # Test: packages/admin-installer/__tests__/temp-policy-symmetry.test.ts › "temp/runtime policies are subsumed by their boundaries > temp-install-cloud-data-server ⊆ foundational boundary"
  # Test: packages/admin-installer/__tests__/temp-policy-symmetry.test.ts › "temp/runtime policies are subsumed by their boundaries > per-app runtime policy ⊆ per-app boundary"
  # Test: packages/admin-installer/__tests__/early-cloud-migration.test.ts › "the cloud database's migrations before the deploy > connect as admin through the install-ddl role, under a policy attached first and detached after"
  # Test: packages/iam-permission-tests/test/expected-calls.test.ts › "modeled calls are within policy ∩ boundary > install-cloud-data-server"
  # Test: packages/iam-permission-tests/test/expected-calls.test.ts › "modeled calls are within policy ∩ boundary > install-cloud-data-server-custom-domain"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > installs cloud-data-server via the real CLI"
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/temp-policy-symmetry.test.ts` › "temp/runtime policies are subsumed by their boundaries temp-install-ddl ⊆ install-ddl boundary", "temp-install-infra ⊆ install-infra boundary", "temp-uninstall-infra ⊆ install-infra boundary", "temp-install-cloud-data-server ⊆ foundational boundary", "temp-install-cloud-data-server with a custom domain", and "per-app runtime policy ⊆ per-app boundary" (unit); `packages/admin-installer/__tests__/policy-subsumption.test.ts` (unit, 8 tests on the action comparison).
  # Note: The boundaries' contents per app and per user are not scenarios here. CLOUD-SETUP-064 covers the message an outdated bootstrap's refusal produces.
  Given the bootstrap stack matches the checkout's template
  When the cloud operator installs the cloud data server, with or without a custom domain, or installs or uninstalls an app
  Then no step of the install fails with a permissions-boundary refusal
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-082] A cloud operator who installs a custom domain finds that the install may change only that domain's records and validation records
  # Intent: confirmed
  # Review: packages/iam-permission-tests/test/custom-domain-records.test.ts › "install-cloud-data-server-custom-domain" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/iam-permission-tests/test/custom-domain-records.test.ts › "install-cloud-data-server-custom-domain > refuses the parent zone's apex"
  # Test: packages/iam-permission-tests/test/custom-domain-records.test.ts › "install-cloud-data-server-custom-domain > refuses a sibling"
  # Test: packages/iam-permission-tests/test/custom-domain-records.test.ts › "install-cloud-data-server-custom-domain > refuses a deeper name that is not a validation record"
  # Test: packages/iam-permission-tests/test/custom-domain-records.test.ts › "install-cloud-data-server-custom-domain > refuses a batch mixing the domain with another name"
  # Test: packages/iam-permission-tests/test/custom-domain-records.test.ts › "install-cloud-data-server, naming no domain > holds no record grant at all"
  # Test: packages/iam-permission-tests/test/expected-calls.test.ts › "modeled calls are within policy ∩ boundary > install-cloud-data-server-custom-domain"
  # Note: Coverage before the migration: `packages/iam-permission-tests/test/expected-calls.test.ts` › "modeled calls are within policy ∩ boundary install-cloud-data-server-custom-domain" (unit, policy simulation) allows the domain's own records.
  Given the account's Route53 zone "example.com" holds records the cloud operator owns
  When the cloud operator installs the cloud with the custom domain "photos.example.com"
  Then the cloud operator finds the records for "photos.example.com" and the validation records under it in the zone
  And AWS refuses the install any change to "example.com" itself, to a sibling name, or to a deeper name that is not a validation record
  And AWS refuses an install that names no custom domain any record change at all
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-083] A cloud operator's installs and uninstalls delete only certificates tagged with this deployment
  # Intent: confirmed
  # Test: packages/iam-permission-tests/test/temp-install-cloud-data-server.test.ts › "install-cloud-data-server-custom-domain: acm:DeleteCertificate > allows a certificate tagged with this deployment's prefix"
  # Test: packages/iam-permission-tests/test/temp-install-cloud-data-server.test.ts › "install-cloud-data-server-custom-domain: acm:DeleteCertificate > refuses a certificate tagged with another prefix"
  # Test: packages/iam-permission-tests/test/temp-install-cloud-data-server.test.ts › "install-cloud-data-server-custom-domain: acm:DeleteCertificate > refuses a certificate with no prefix tag"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "deleteUnusedCertificates > deletes every certificate after an uninstall, and none of another deployment's"
  Given the account holds certificates tagged with this deployment's stack prefix, with another deployment's prefix, and with no prefix
  When the cloud operator runs an install or uninstall of this deployment that cleans up certificates
  Then the cloud operator finds only the certificates tagged with this deployment's stack prefix deleted
  And the other certificates stay
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-084] A cloud operator can read certificates with the sign-in's AWS credentials only in us-east-1
  # Intent: confirmed
  # Review: packages/iam-permission-tests/test/admin-app-certificates.test.ts › "admin-app: ACM reads" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/iam-permission-tests/test/admin-app-certificates.test.ts › "admin-app: ACM reads > allows acm:DescribeCertificate in us-east-1"
  # Test: packages/iam-permission-tests/test/admin-app-certificates.test.ts › "admin-app: ACM reads > allows acm:ListCertificates in us-east-1"
  # Test: packages/iam-permission-tests/test/admin-app-certificates.test.ts › "admin-app: ACM reads > refuses acm:DescribeCertificate outside us-east-1"
  # Test: packages/iam-permission-tests/test/admin-app-certificates.test.ts › "admin-app: ACM reads > refuses acm:ListCertificates outside us-east-1"
  Given the cloud operator signed in to admin-web with an account that has cloud operator rights
  When the cloud operator reads certificates with that sign-in's AWS credentials, as the Custom Domain section's checks do
  Then the reads in us-east-1 succeed
  And the same reads in any other region are refused
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-085] A cloud operator signs in with cloud operator rights to run a maintenance script, and an IAM user's own keys cannot stand in
  # Intent: confirmed
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "trust policies (who can assume which role) > ManagerRole is assumable only by AdminAppRole"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "trust policies (who can assume which role) > AdminAppRole is assumable only via Cognito federation, gated on the identity pool"
  # Coverage: partial. `packages/aws-bootstrap/__tests__/bootstrap-template.test.ts` › "trust policies (who can assume which role) ManagerRole is assumable only by AdminAppRole" and "AdminAppRole is assumable only via Cognito federation, gated on the identity pool" (unit) check the trust policies. No test runs a maintenance script.
  # Note: `scripts/update-bootstrap.sh` and the teardown scripts are different: they use the shell's AWS CLI credentials, by design (`README.md` › "Upgrade Starkeep" and "Removing Starkeep Cloud").
  Given no one signed in as a cloud operator on this computer
  And the cloud operator's shell holds no credentials from a sign-in with cloud operator rights
  When the cloud operator runs one of the installer package's maintenance scripts
  Then the script says to sign in first with "starkeep login --admin", and asks for no password
  When the cloud operator passes an IAM user's own access keys instead
  Then the script's first step, assuming the Manager role, is refused
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-253] A cloud operator who uses the sign-in's AWS credentials can start and list backups, but cannot restore, delete, or copy one
  # Intent: confirmed
  # Test: packages/aws-bootstrap/__tests__/policies.test.ts › "backup grants (STA-309, CLOUD-SETUP-253) > no bootstrap policy allows a restore, a delete or a copy of a backup"
  # Test: packages/aws-bootstrap/__tests__/policies.test.ts › "backup grants (STA-309, CLOUD-SETUP-253) > starts backups only into the deployment's own vault"
  # Test: packages/aws-bootstrap/__tests__/policies.test.ts › "backup grants (STA-309, CLOUD-SETUP-253) > lets the backup role back up only clusters tagged with the deployment's prefix"
  # Test: packages/iam-permission-tests/test/admin-app-backups.test.ts › "backup role: the deployment's own cluster only > backs up a cluster tagged with the deployment's prefix"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the sign-in cannot restore, delete or copy a backup (CLOUD-SETUP-253)"
  # Coverage: partial. The unit tests read the policies and the IAM simulator; the tier-3 journey's refusals on real AWS are not cited here.
  Given the cloud operator signed in with an account that has cloud operator rights
  When the cloud operator uses that sign-in's AWS credentials directly
  Then starting a backup of the deployment's database and listing its backups succeed
  And restoring a backup, deleting a backup, and copying a backup are refused
  And starting a backup of any other resource in the account is refused
```

## Custom domain

The cloud operator gives the cloud a domain such as `photos.example.com` in admin-web's Custom Domain section. Each change runs the cloud data server install with the AWS credentials of the cloud operator's sign-in. A domain whose DNS zone lives in Route53 in the deployment's account goes live in one update. A domain hosted at another DNS provider takes two updates and two records that the cloud operator adds at the provider.

### Setting up a domain

```gherkin
@local
Scenario: [CLOUD-SETUP-086] A cloud operator sees the Custom Domain section only on the deploying computer while signed in with cloud operator rights
  # Intent: confirmed
  # Note: Coverage before the migration: The section's tests render the section on its own.
  Given the cloud operator deployed the cloud from this computer
  When the cloud operator signs in on the dashboard with an account that has cloud operator rights
  Then the dashboard shows a collapsed "Custom Domain" section
  When the cloud operator signs out, or opens the dashboard on a computer that joined the cloud by its address
  Then the dashboard shows no Custom Domain section
```

```gherkin
@local
Scenario Outline: [CLOUD-SETUP-087] A cloud operator cannot set up a domain name that the cloud could not answer on
  # Intent: confirmed
  # Review: packages/admin-installer/__tests__/custom-domain.test.ts › "validateCustomDomain" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "validateCustomDomain > refuses a wildcard"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "validateCustomDomain > refuses a single label"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "validateCustomDomain > refuses a CloudFront name"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "validateCustomDomain > refuses a label ending in a hyphen"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "validateCustomDomain > refuses a space"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "POST /zone > refuses an invalid name before it reads Route53"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "PUT > refuses a name the cloud could not answer on, and writes nothing"
  # Coverage: partial. No test checks the message in the section.
  Given the cloud operator opened the Custom Domain section
  When the cloud operator enters "<domain>" and clicks "Set up"
  Then the section shows "<message>"
  And no confirmation dialog opens, and nothing is saved

  Examples:
    | domain                 | message                                                                                  |
    | *.example.com          | Custom domain *.example.com has a wildcard; name one host, such as photos.example.com.  |
    | photos                 | Custom domain photos is not a valid host name.                                           |
    | d111.cloudfront.net    | Custom domain d111.cloudfront.net is a CloudFront name; name a domain you own.           |
    | photos-.example.com    | Custom domain photos-.example.com is not a valid host name.                              |
    | my photos.example.com  | Custom domain my photos.example.com is not a valid host name.                            |
```

```gherkin
@local
Scenario: [CLOUD-SETUP-088] A cloud operator who enters a domain in mixed case with a trailing dot finds it saved in lowercase without the dot
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "validateCustomDomain > lowercases and drops a trailing dot"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "PUT > writes the domain in the form the install compares against"
  Given the cloud operator opened the Custom Domain section
  When the cloud operator enters "Photos.Example.com." and approves the Set up dialog
  Then the Custom Domain section names the saved domain "photos.example.com"
```

```gherkin
@local
Scenario: [CLOUD-SETUP-089] A cloud operator who sets up a domain too long for the install's policy quota is told to choose a shorter one
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "PUT > refuses a domain whose grants would overflow the role's policy quota"
  # Coverage: partial. `apps/admin-web/__tests__/custom-domain-route.test.ts` › "PUT refuses a domain whose grants would overflow the role's policy quota" (unit, local) checks the refusal that names the earlier domain, and that nothing is saved. No test checks the "is too long" message for a domain that overflows alone, or the message in the section.
  Given the cloud operator opened the Custom Domain section
  When the cloud operator sets up a domain whose install permissions would not fit IAM's inline-policy quota
  Then the section says "<domain> is too long: the install's permissions for it would not fit IAM's inline-policy quota. Choose a shorter domain."
  And a domain that fits alone but not beside the domains the next install must still clean up names those domains in the message
  And nothing is saved
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-090] A cloud operator setting up a domain in the account's Route53 zone sees the records the update adds before approving it
  # Intent: confirmed
  # Review: The migration could not match apps/admin-web/__tests__/custom-domain-section.test.tsx › "Set up asks for the domain's zone with the operator's credentials" to one test; add the test line or correct the coverage.
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Set up > names a Route53 domain's records and saves nothing until the operator approves"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "POST /zone > names the account's zone for the domain, found with the operator's credentials"
  # Coverage: partial. `apps/admin-web/__tests__/custom-domain-section.test.tsx` › "Set up names a Route53 domain's records and saves nothing until the operator approves" and "Set up asks for the domain's zone with the operator's credentials" (unit, local); No test checks the dialog's sentence that the update changes no other record and stops on an existing record.
  # Note: CLOUD-SETUP-096 covers the stop on an existing record.
  Given the deployment's AWS account holds the public Route53 zone "example.com"
  When the cloud operator enters "photos.example.com" and clicks "Set up"
  Then the dialog "Set up photos.example.com" says the domain's DNS lives in that zone
  And the dialog names the A records that point the domain and "*.photos.example.com" at the cloud, the A record that leads "connect.photos.example.com" to the cloud's gateway, and the CNAME record that proves ownership
  And the dialog says the update changes no other record and stops if the domain or its wildcard name already has an A, AAAA, or CNAME record
  And nothing is saved until the cloud operator clicks "Set up" in the dialog, which saves the domain and runs the update
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-091] A cloud operator setting up a domain hosted elsewhere sees the steps at the DNS provider before approving them
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Set up > lists the steps for a domain hosted elsewhere, and saves nothing until approved"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "POST /zone > reports no zone for a domain hosted elsewhere"
  # Coverage: partial. `apps/admin-web/__tests__/custom-domain-section.test.tsx` › "Set up lists the steps for a domain hosted elsewhere, and saves nothing until approved" (unit, local) checks the first and last steps and that nothing is saved; No test checks the two middle steps or the sentence that the cloudfront.net address keeps working.
  Given the deployment's AWS account holds no Route53 zone for "photos.example.org"
  When the cloud operator enters "photos.example.org" and clicks "Set up"
  Then the dialog says the domain's DNS lives outside this AWS account
  And the dialog lists four steps: the first update requests a certificate and changes no DNS records, the section shows the records to add, "Check now" confirms that the certificate is issued and that the domain points at the cloud, and "Finish" runs a second update that attaches the domain
  And the dialog says the cloud's cloudfront.net address keeps working throughout
  And nothing is saved until the cloud operator approves
```

```gherkin
@local
Scenario: [CLOUD-SETUP-092] A cloud operator who cancels the Set up dialog saves nothing and runs no update
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Set up > Cancel saves nothing and runs no install"
  Given the cloud operator opened the Set up dialog for a domain
  When the cloud operator clicks "Cancel"
  Then the dialog closes
  And no domain is saved and no update runs
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-093] A cloud operator whose Route53 zone public DNS does not delegate to gets the steps for a domain hosted elsewhere
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "findHostedZone > refuses a zone that public DNS does not delegate to"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "findHostedZone > refuses a zone whose name does not resolve at all"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "findHostedZone > a name between the zone and the domain > refuses the zone when public DNS delegates that name to other servers"
  # Coverage: partial. No test drives the dialog with an undelegated zone.
  Given the deployment's AWS account holds a Route53 zone "example.com"
  And public DNS delegates "example.com", or a name between it and the domain, to other name servers
  When the cloud operator sets up "photos.example.com"
  Then the Set up dialog says the domain's DNS lives outside this AWS account and lists the steps at the DNS provider
  And after the update, the cloud operator finds no new record in the undelegated zone
```

```gherkin
@local
Scenario: [CLOUD-SETUP-094] A cloud operator follows a custom-domain update's output, even across a page reload
  # Intent: confirmed
  # Note: Coverage before the migration: `apps/admin-web/__tests__/custom-domain-section.test.tsx` checks only that an approved change starts the install.
  Given the cloud operator opened the dialog for a custom-domain change
  When the cloud operator approves the change
  Then the "Updating the cloud" dialog shows the install's log lines as they arrive, and Close stays disabled until the run ends
  When the cloud operator reloads the page while the update runs
  Then the dialog opens again and follows the same run to its end
```

### A domain in the account's Route53 zone

```gherkin
@cloud
Scenario: [CLOUD-SETUP-095] A cloud operator sees a domain in the account's Route53 zone become the cloud's address in one update
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "Route53 mode > requests the certificate in us-east-1, the only region CloudFront takes"
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "Route53 mode > writes the validation record ACM asks for, in the domain's zone"
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "Route53 mode > points A alias records for the domain and its wildcard name at the distribution, and writes no AAAA"
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "Route53 mode > makes the custom domain canonical and keeps exporting the cloudfront.net name"
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "planCustomDomain > takes Route53 mode for a zone in the account, canonical in the same run"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Route53 mode > shows no records to add"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > attaches the first name: certificate issued, one A alias, canonical"
  # Coverage: partial. `e2e-aws-custom-domain/src/custom-domain.test.ts` › "attaches the first name: certificate issued, one A alias, canonical" (tier-3 AWS, cloud) asserts each clause in real AWS, but nobody has run the suite to confirm it passes.
  # Note: The 2026-11-06 custom domain plan named A and AAAA alias records. The later developer-operator design notes (custom domain review fixes, 2026-11-06), section "Decisions", drop the AAAA record.
  Given the deployment's AWS account holds the Route53 zone for "photos.example.com"
  When the cloud operator approves "photos.example.com" in the Set up dialog and waits for the update to finish
  Then the zone holds A alias records for the domain and for "*.photos.example.com" pointing at the cloud, and the certificate's validation record
  And the certificate for the domain and its wildcard name is issued in us-east-1
  And the Cloud address line shows "https://photos.example.com"
  And the Custom Domain section says "The cloud answers on photos.example.com." and asks the cloud operator to add no record
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-096] A cloud operator cannot set up a domain that already holds a record the stack did not create, and gets no certificate for it
  # Intent: confirmed
  # Review: packages/admin-installer/__tests__/custom-domain.test.ts › "assertNoForeignRecords" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "assertNoForeignRecords > refuses an A record at the name, and names it"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "assertNoForeignRecords > refuses an AAAA record at the name, and names it"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "assertNoForeignRecords > refuses a CNAME at the name, and names it"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "assertNoForeignRecords > refuses an alias to another distribution at the name, and names it"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "assertNoForeignRecords > passes an alias to this deployment's own distribution, A or AAAA"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "assertNoForeignRecords > makes no ACM call, so a refusal requests no certificate"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > refuses a domain that already holds a record the stack did not write"
  # Coverage: partial. `e2e-aws-custom-domain/src/custom-domain.test.ts` › "refuses a domain that already holds a record the stack did not write" (tier-3 AWS, cloud) drives the install, but nobody has run the suite to confirm it passes.
  Given the zone already holds an A, AAAA, or CNAME record, or an alias to another distribution, at "photos.example.com" or "*.photos.example.com"
  When the cloud operator sets up the domain and waits for the update
  Then the update fails and names the existing record, such as "A photos.example.com (192.0.2.10)"
  And the account holds no new certificate for the domain
  And the existing record is unchanged
```

### A domain hosted elsewhere

```gherkin
@cloud
Scenario: [CLOUD-SETUP-097] A cloud operator setting up a domain hosted elsewhere gets the validation record and the CNAME to add after the first update
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "ensureExternalCertificate > requests a tagged certificate in us-east-1 and returns its validation record"
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "planCustomDomain > attaches nothing while the external certificate awaits validation"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "external mode, certificate pending > shows the validation record and the CNAME together"
  # Coverage: partial. `apps/admin-web/__tests__/custom-domain-section.test.tsx` › "external mode, certificate pending shows the validation record and the CNAME together" (unit, local) checks the three records, the wildcard CNAME among them. No test checks the section's instruction or the copy buttons.
  Given the DNS of "photos.example.org" lives at another provider
  When the cloud operator approves "photos.example.org" in the Set up dialog and waits for the first update to finish
  Then the section says to add the records at the DNS provider, then press "Check now"
  And the section shows the validation CNAME record, the CNAME from the domain to the cloud's cloudfront.net name, and the CNAME from "*.photos.example.org" to the same name, each with copy buttons
  And the cloud does not answer on the domain yet
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-098] A cloud operator checks whether the certificate is issued and whether the domain points at the cloud
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "POST /check > reads the certificate's status in us-east-1 with the operator's credentials"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "POST /check > finds a CNAME to the distribution"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "POST /check > says so when no install has acted on a domain"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "external mode, awaiting DNS > says the CNAME is missing and shows it"
  # Coverage: partial. No test checks the certificate sentences.
  Given the cloud operator sees the records for a domain hosted elsewhere in the Custom Domain section
  When the cloud operator clicks "Check now"
  Then the section says "The certificate is issued." or "The certificate is not issued yet (<status>)."
  And the section says "<domain> points at the cloud." or "<domain> does not point at the cloud yet. DNS changes can take a while to spread."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-099] A cloud operator can finish a domain hosted elsewhere only after both checks pass, and Finish attaches it in a second update
  # Intent: confirmed
  # Review: apps/admin-web/__tests__/custom-domain-section.test.tsx › "external mode, certificate pending" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "external mode, certificate pending > keeps Finish off while neither check passes"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "external mode, certificate pending > keeps Finish off while only the certificate is issued"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "external mode, certificate pending > keeps Finish off while only the CNAME resolves"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "external mode, certificate pending > turns Finish on when both pass, and Finish runs the install"
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "planCustomDomain > makes an issued external domain canonical once DNS points at the distribution"
  Given the cloud operator sees the records for a domain whose certificate awaits validation
  And the certificate is not issued yet, or the domain does not point at the cloud yet
  When the cloud operator clicks "Check now"
  Then "Finish" stays disabled
  When the cloud operator clicks "Check now" after the certificate is issued and the domain points at the cloud
  Then the section says to press "Finish", and "Finish" becomes enabled
  And clicking "Finish" runs the second update, which makes the domain the cloud's address
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-100] A cloud operator whose attached domain is not yet pointed at by DNS keeps the cloudfront.net address as the cloud's address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "planCustomDomain > attaches an issued certificate but stays off the domain until DNS points at it"
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "external mode before DNS points at the distribution > keeps the cloudfront.net name canonical, so links resolve"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "external mode, awaiting DNS > says the CNAME is missing and shows it"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "external mode, awaiting DNS > turns Finish on once the CNAME resolves"
  Given the certificate for a domain hosted elsewhere is issued
  And the domain's CNAME does not point at the cloud yet
  When the cloud operator runs a cloud update, which attaches the certificate
  Then the section says the cloud is ready to answer on the domain, but links keep the cloud's cloudfront.net address
  And the section shows the CNAME to add and offers "Check now" and "Finish"
  And links the cloud hands out keep the cloudfront.net address until a later update after the CNAME resolves
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-101] A cloud operator with a flattened DNS record sees the domain pointing at the cloud only when every address belongs to CloudFront
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "domainPointsAt > accepts a CNAME to the distribution, whatever its case and trailing dot"
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "domainPointsAt > accepts a flattened record whose addresses are all CloudFront edges"
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "domainPointsAt > refuses a flattened record with any address outside CloudFront"
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "domainPointsAt > refuses an address with no reverse name"
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "domainPointsAt > refuses a CNAME to a different distribution, though its edges are CloudFront's"
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "domainPointsAt > refuses a name that does not resolve"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "POST /check > accepts a flattened record whose addresses are CloudFront edges"
  Given the DNS provider serves the domain as a flattened record with addresses instead of a CNAME
  When the cloud operator clicks "Check now"
  Then the section says the domain points at the cloud only when every address has a CloudFront reverse name
  And the section says the domain does not point at the cloud yet for an address outside CloudFront, an address with no reverse name, a CNAME to another distribution, or a name that does not resolve
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-102] A cloud operator who reruns the update while the certificate awaits validation gets no second certificate
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "ensureExternalCertificate > makes no new request on a rerun while this deployment's certificate is pending"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "ensureExternalCertificate > reuses this deployment's certificate for the domain and reports it issued"
  # Note: A certificate whose validation timed out is replaced ("ensureExternalCertificate replaces a certificate whose validation timed out").
  Given a domain hosted elsewhere has a certificate that awaits validation
  When the cloud operator runs another update before the validation record appears
  Then the cloud operator finds one certificate for the domain in the account
  And the section shows the same validation record
```

```gherkin
@local
Scenario: [CLOUD-SETUP-103] A cloud operator sees an active external domain's CNAME and a warning that a reinstall changes the value
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Remove, for an attached external domain > asks to delete the domain's CNAME and its wildcard CNAME, and keep the validation record"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Remove > lists the provider's records for an external domain, and breaks no link before it is active"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Remove > names the Route53 records it deletes and the one it keeps, and removes only once approved"
  # Coverage: partial. `apps/admin-web/__tests__/custom-domain-section.test.tsx` › "Remove, for an attached external domain asks to delete the domain's CNAME and its wildcard CNAME, and keep the validation record" (unit, local) opens the section on an active external domain and finds "Remove". No test checks the section's sentences, the CNAME record, or "Check now".
  Given a domain hosted elsewhere is the cloud's address
  When the cloud operator opens the Custom Domain section
  Then the section says "The cloud answers on <domain>."
  And the section shows the CNAME records for "<domain>" and "*.<domain>", and says "A reinstall of the cloud changes the value."
  And the section offers "Check now" and "Remove"
```

### Using the domain

```gherkin
@cloud
Scenario: [CLOUD-SETUP-104] A member signs in, stays signed in, and signs out of an app on the shared address on both the custom domain and the cloudfront.net address
  # Intent: confirmed
  # Review: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > sessions on both hosts, in a real browser" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/__tests__/signed-out-redirect.test.ts › "the viewer's host > reaches the sign-in routes, which return before any app-surface check"
  # Test: packages/admin-installer/__tests__/signed-out-redirect.test.ts › "the viewer's host > reaches an app page and the reserved data plane"
  # Test: packages/admin-installer/__tests__/signed-out-redirect.test.ts › "the viewer's host > overwrites a value the viewer sent"
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "signingHosts > keeps an attached domain that is not canonical yet, so sign-in works on it"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > sessions on both hosts, in a real browser > signs in, refreshes and signs out on the custom domain"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > sessions on both hosts, in a real browser > signs in, refreshes and signs out on the cloudfront.net name"
  # Note: Sessions stay per host: a member who moves from one host to the other signs in once more. Generic cloud-app sign-in belongs to users-and-access.md. CLOUD-SETUP-144 states the refusal of a refresh from another site. ACCESS-246 in users-and-access.md covers an app on its own address, whose pages the cloudfront.net address forwards there.
  Given the member's deployment answers on the custom domain "photos.example.com" and on its cloudfront.net address
  And a cloud app answers on the shared address
  When the member opens the app on the custom domain, or on the cloudfront.net address
  Then the app's sign-in page opens on the same host
  And the sign-in finishes on the host where it began
  And the member stays signed in on that host after the session refreshes, and signs out there
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-144] A cloud operator finds that a page on another site cannot refresh a member's session on either host
  # Intent: confirmed
  # Note: Split from CLOUD-SETUP-104 in the point-of-view pass.
  Given the cloud answers on "photos.example.com" and on its cloudfront.net address
  And a member is signed in to a cloud app on one of the hosts
  When the cloud operator sends a session refresh for that host from a page on another site
  Then the cloud operator gets a refusal, and the member's session is not refreshed
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-105] An app developer sees OAuth discovery on each host name that host
  # Intent: confirmed
  # Review: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/oauth-metadata.test.ts › "protected resource metadata > names the resource on the viewer's host and the issuer"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "the sign-in that an app describes to a program > names connect.<domain> alone on the domain, and no address of AWS (ACCESS-867)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "the sign-in that an app describes to a program > names the gateway on the cloudfront.net address through every switch (ACCESS-866)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > serves discovery: a bare 401, then both metadata documents"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > serves OAuth discovery on the custom domain, naming that host"
  # Coverage: partial. `e2e-aws/src/journey.test.ts` › "serves discovery: a bare 401, then both metadata documents" (tier-3 AWS, cloud) on the cloudfront.net address only. `e2e-aws-custom-domain/src/custom-domain.test.ts` › "serves OAuth discovery on the custom domain, naming that host" (tier-3 AWS, cloud) covers the custom domain, but nobody has run the suite to confirm it passes.
  # Note: The rest of the delegation flow belongs to users-and-access.md.
  Given the app developer's app declares a delegated route, and the cloud answers on "photos.example.com"
  When the app developer calls the route with no token from an outside client, on either host
  Then the client gets a bare 401
  And the protected-resource metadata on that host names the route on that same host
  And the metadata on "photos.example.com" names "connect.photos.example.com" as the authorization server once that address serves the consent pages
  And the metadata on the cloudfront.net address names the gateway's own address
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-106] An app developer gets signed file links on the custom domain, and changed links are refused
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "signingHosts > lists the canonical custom domain first, then the cloudfront.net name"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > mints signed URLs on the custom host, and the edge enforces them"
  # Coverage: partial. `e2e-aws-custom-domain/src/custom-domain.test.ts` › "mints signed URLs on the custom host, and the edge enforces them" (tier-3 AWS, cloud) asserts each clause, but nobody has run the suite to confirm it passes.
  # Note: Signed links on the cloudfront.net address belong to common-data.md (SHARED-088, SHARED-100).
  Given the app developer's cloud app runs on a cloud that answers on "photos.example.com"
  When the app asks for a link to a member's file
  Then the link's host is "photos.example.com"
  And opening the link returns the file's bytes
  And a link with a changed signature is refused
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-107] A cloud operator sets up, changes, or removes a custom domain without breaking the cloudfront.net address of an app on the shared address
  # Intent: confirmed
  # Review: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > sessions on both hosts, in a real browser" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "Route53 mode > makes the custom domain canonical and keeps exporting the cloudfront.net name"
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "signingHosts > lists the cloudfront.net name once when no domain is attached"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > sessions on both hosts, in a real browser > signs in, refreshes and signs out on the cloudfront.net name"
  # Coverage: partial. `e2e-aws-custom-domain/src/custom-domain.test.ts` › "signs in, refreshes and signs out on the cloudfront.net name" (tier-3 AWS, cloud) covers one point in time, not the whole change.
  # Note: CLOUD-SETUP-145 states what a member sees. An app that moves to its own address with the change gets forwarded from the cloudfront.net address instead (APP-LIFE-295, ACCESS-246).
  Given links and sign-in sessions for an app that stays on the shared address exist on the cloud's cloudfront.net address
  When the cloud operator sets up, changes, or removes a custom domain
  Then sign-in and links on the cloudfront.net address keep working throughout, with no redirect
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-145] A member keeps using an app's links and sign-in on the cloudfront.net address while the custom domain changes, when the app stays on the shared address
  # Intent: confirmed
  # Note: Split from CLOUD-SETUP-107 in the point-of-view pass. ACCESS-246 in users-and-access.md covers an app on its own address, whose pages the cloudfront.net address forwards there. An app that moves to its own address with the change follows ACCESS-246 from then on (APP-LIFE-295).
  Given the member holds links and a sign-in for an app that stays on the shared address, on the cloud's cloudfront.net address
  And the cloud's custom domain gets set up, changed, or removed
  When the member opens one of those links, or signs in on the cloudfront.net address, before, during, or after the change
  Then the link opens and the sign-in works on the cloudfront.net address, with no redirect
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-175] A cloud operator whose Route53 domain went live before own addresses finds the wildcard name added at the next platform update
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "Route53 mode > requests the certificate in us-east-1, the only region CloudFront takes"
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "Route53 mode > points A alias records for the domain and its wildcard name at the distribution, and writes no AAAA"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > attaches the first name: certificate issued, one A alias, canonical"
  # Coverage: partial. The tier-3 suite checks the wildcard record and the certificate on a fresh attach. No test drives an update of a deployment that predates own addresses.
  Given "photos.example.com" became the cloud's address through the account's Route53 zone before apps could have own addresses
  When the cloud operator updates the platform
  Then the zone holds an A alias record for "*.photos.example.com" pointing at the cloud
  And the cloud's certificate covers "photos.example.com" and "*.photos.example.com"
  And members keep reaching the cloud on "photos.example.com" throughout the update
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-177] A cloud operator whose Route53 zone already holds a record at the wildcard name finds the update finished with apps on the shared address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "planCustomDomain > takes Route53 mode without the wildcard name while someone else's record holds it (CLOUD-SETUP-177)"
  # Test: packages/admin-installer/__tests__/custom-domain-config.test.ts › "customDomainInstallInput > names an active Route53 domain, whose update keeps someone else's wildcard record (CLOUD-SETUP-177)"
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "Route53 mode while someone else's record holds the wildcard name (CLOUD-SETUP-177) > keeps the domain live with its own A alias, and claims no wildcard alias"
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "Route53 mode while someone else's record holds the wildcard name (CLOUD-SETUP-177) > gives the edge no own-address domain, so every app stays on the shared address"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the effective address > names the record that keeps the wildcard name out (CLOUD-SETUP-177)"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Route53 mode while someone else's record holds the wildcard name (CLOUD-SETUP-177) > names the record and says apps use the shared address until it goes"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Route53 mode while someone else's record holds the wildcard name (CLOUD-SETUP-177) > offers Update cloud, which runs the install that picks up the record's removal"
  # Coverage: partial. No test runs the update against a real zone.
  # Note: A new domain setup still stops at such a record (CLOUD-SETUP-096).
  Given "photos.example.com" became the cloud's address through the account's Route53 zone before apps could have own addresses
  And the zone holds a record at "*.photos.example.com" that the cloud did not create
  When the cloud operator updates the platform
  Then the update finishes, and the record at "*.photos.example.com" is unchanged
  And members keep reaching the cloud on "photos.example.com", and every app answers on "photos.example.com/apps/<app id>/"
  And the Custom Domain section names the record and says apps use the shared address until it is removed
  When the cloud operator removes the record and presses "Update cloud" in the Custom Domain section
  Then apps whose address follows the default answer on their own addresses
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-176] A cloud operator with a domain hosted elsewhere finds apps on the shared address until the wildcard name points at the cloud
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "external mode, active, before the wildcard name points at the cloud (CLOUD-SETUP-176) > shows the wildcard CNAME and says apps get their own addresses once it points at the cloud"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "external mode, active, before the wildcard name points at the cloud (CLOUD-SETUP-176) > says the wildcard name points at the cloud once it does"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "POST /check > checks the wildcard name through a name under the domain that no app owns"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > refuses an external domain until the wildcard name points at the cloud (CLOUD-SETUP-176)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > installs on an external domain once the wildcard name points at the cloud"
  # Coverage: partial. No test follows a real external domain.
  # Note: The certificate's one validation record covers the domain and its wildcard name, so the cloud operator adds no second validation record.
  Given a domain hosted elsewhere, "photos.example.org", is the cloud's address
  And the DNS provider holds no record for "*.photos.example.org"
  When the cloud operator opens the Custom Domain section and clicks "Check now"
  Then the section shows the CNAME to add from "*.photos.example.org" to the cloud's cloudfront.net name, and says apps get their own addresses once it points at the cloud
  And every app answers on "photos.example.org/apps/<app id>/" meanwhile
  When the cloud operator adds the record and clicks "Check now" again
  Then the section says "*.photos.example.org points at the cloud."
  And apps whose address follows the default answer on their own addresses after the next update
```

### Changing and removing a domain

```gherkin
@cloud
Scenario: [CLOUD-SETUP-108] A cloud operator who changes to a second domain finds the first domain's records deleted
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain-plan.test.ts › "planCustomDomain with a certificate already on the distribution > swaps the held certificate out when a new domain attaches"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > changes to the second name and deletes the records of the first"
  # Note: CLOUD-SETUP-903 holds the first domain's certificate.
  Given "photos.example.com" is the cloud's address through the account's Route53 zone
  When the cloud operator sets up "pics.example.com" and waits for the update to finish
  Then "pics.example.com" is the cloud's address
  And the zone holds no record for "photos.example.com" or "*.photos.example.com"
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-903] A cloud operator who changes to a second domain finds the first domain's certificate deleted after a later platform update
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "deleteUnusedCertificates > deletes this deployment's certificates of both modes except those kept"
  # Test: packages/admin-installer/__tests__/install-earlier-certificates.test.ts › "the certificates of earlier domains in an install > go with the first install after AWS released them, on a cloud without a domain too"
  # Test: packages/admin-installer/__tests__/install-earlier-certificates.test.ts › "the certificates of earlier domains in an install > stay for the next install while the sign-in page's address holds them"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > deletes the first name's certificate with a later update, once AWS has released it (CLOUD-SETUP-903)"
  # Note: The sign-in page on "auth.photos.example.com" uses the certificate until the end of the update, and AWS releases the certificate some minutes later.
  Given "photos.example.com" is the cloud's address, and the sign-in page answers on "auth.photos.example.com"
  When the cloud operator sets up "pics.example.com" and waits for the update to finish
  Then "pics.example.com" is the cloud's address, and the account may still hold the certificate of "photos.example.com"
  When the cloud operator updates the platform again after AWS has released the certificate
  Then the account holds no certificate for "photos.example.com" or "*.photos.example.com"
```

```gherkin
@local
Scenario: [CLOUD-SETUP-109] A cloud operator removing an active domain is warned that links sent with the domain stop working
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Remove > names the Route53 records it deletes and the one it keeps, and removes only once approved"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Remove > lists the provider's records for an external domain, and breaks no link before it is active"
  # Coverage: partial. `apps/admin-web/__tests__/custom-domain-section.test.tsx` › "Remove names the Route53 records it deletes and the one it keeps, and removes only once approved" (unit, local) checks the broken-links warning and that nothing changes until "Remove"; "Remove lists the provider's records for an external domain, and breaks no link before it is active" (unit, local) checks that "Keep it" closes the dialog. No test checks the sentence that cloudfront.net links keep working.
  Given "photos.example.com" is the cloud's address
  When the cloud operator clicks "Remove"
  Then the dialog "Remove photos.example.com" says the cloud stops answering on the domain and every link sent with it stops working
  And the dialog says links on the cloudfront.net address keep working
  And nothing changes until the cloud operator clicks "Remove" in the dialog, while "Keep it" closes the dialog
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-110] A cloud operator who removes a Route53 domain finds its A records deleted, and the validation record and an unused certificate kept
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Remove > names the Route53 records it deletes and the one it keeps, and removes only once approved"
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "a kept certificate after a removal > drops the alias but keeps the certificate on the distribution"
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "a kept certificate after a removal > keeps the Route53-mode certificate and its validation record, so ACM keeps renewing it"
  # Test: packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts › "a kept certificate after a removal > writes no A record, and keeps the cloudfront.net name canonical"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > removes the domain and returns to the cloudfront.net name"
  # Coverage: partial. `e2e-aws-custom-domain/src/custom-domain.test.ts` › "removes the domain and returns to the cloudfront.net name" (tier-3 AWS, cloud) asserts the AWS side, but nobody has run the suite to confirm it passes.
  # Note: The 2026-11-06 design notes planned to delete the certificate on removal. The 2026-11-07 notes reversed that, because ACM holds a certificate for up to an hour after CloudFront releases it.
  Given "photos.example.com" is the cloud's address through the account's Route53 zone
  When the cloud operator removes the domain and waits for the update to finish
  Then the Remove dialog said the update deletes the A records for the domain and its wildcard name, keeps the validation record so the certificate keeps renewing, and keeps the certificate unused at no cost
  And the zone holds no A record for the domain or its wildcard name, and still holds its validation record
  And the cloud's address returns to its cloudfront.net name
```

```gherkin
@local
Scenario: [CLOUD-SETUP-111] A cloud operator removing an external domain is told which provider record to delete and which validation record to keep
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Remove, for an attached external domain > asks to delete the domain's CNAME and its wildcard CNAME, and keep the validation record"
  # Coverage: partial. `apps/admin-web/__tests__/custom-domain-section.test.tsx` › "Remove, for an attached external domain asks to delete the domain's CNAME and its wildcard CNAME, and keep the validation record" (unit, local) checks both records. No test checks the sentence that the update changes no DNS records.
  Given a domain hosted elsewhere is the cloud's address
  When the cloud operator clicks "Remove"
  Then the dialog says the update changes no DNS records
  And the dialog asks the cloud operator to delete the domain's CNAME and its wildcard CNAME at the DNS provider afterwards
  And the dialog asks the cloud operator to keep the validation record, so the certificate keeps renewing
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-112] A cloud operator who cancels a domain that never went live breaks no link, and its certificate is deleted
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "Remove > lists the provider's records for an external domain, and breaks no link before it is active"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "deleteUnusedCertificates > deletes this deployment's certificates of both modes except those kept"
  # Coverage: partial. No test deletes a real certificate.
  Given a domain hosted elsewhere awaits certificate validation
  When the cloud operator clicks "Cancel" and confirms "Remove"
  Then the dialog says links never used the domain, so no link stops working
  And the dialog lists the CNAME records to delete at the DNS provider if the cloud operator added them
  And after the update, the cloud operator finds the certificate requested for the domain deleted
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-113] A cloud operator who sets up a removed domain again reuses its kept certificate
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain-config.test.ts › "customDomainInstallInput > holds the kept certificate after a removal, and keeps its domain in play"
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "ensureExternalCertificate > reuses this deployment's certificate for the domain and reports it issued"
  # Coverage: partial. `packages/admin-installer/__tests__/custom-domain.test.ts` › "ensureExternalCertificate reuses this deployment's certificate for the domain and reports it issued" (unit) for a domain hosted elsewhere. No test sets a removed Route53 domain up again.
  Given the cloud operator removed "photos.example.com", and the cloud kept its certificate
  When the cloud operator sets up "photos.example.com" again
  Then the domain becomes the cloud's address again
  And the cloud operator finds no new certificate for the domain in the account, only the kept one
```

```gherkin
@local
Scenario: [CLOUD-SETUP-114] A cloud operator whose domain removal has not run yet sees the domain's state and Update cloud
  # Intent: confirmed
  # Review: apps/admin-web/__tests__/custom-domain-section.test.tsx › "a cleared domain whose removal has not run yet" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "a cleared domain whose removal has not run yet > describes a pending-validation domain truthfully"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "a cleared domain whose removal has not run yet > describes a awaiting-dns domain truthfully"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "a cleared domain whose removal has not run yet > describes a active domain truthfully"
  Given the cloud operator cleared the domain, and the update that removes it did not finish
  When the cloud operator opens the Custom Domain section
  Then the section says the cloud never served the domain, still accepts it with no link using it, or still answers on it, whichever applies
  And the section offers "Update cloud" to finish the removal
```

```gherkin
@local
Scenario: [CLOUD-SETUP-115] A cloud operator removes a saved domain that no update applied, without running an update
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "a saved domain no install has applied > offers Remove, which clears the domain without running the install"
  Given the cloud operator saved a domain, and no update has acted on it
  When the cloud operator opens the Custom Domain section
  Then the section says the cloud has not set up the domain yet and to press "Set up" to run the update
  When the cloud operator clicks "Remove"
  Then the domain is cleared and no update runs
```

```gherkin
@local
Scenario: [CLOUD-SETUP-116] A cloud operator cannot set up a different domain until a failed attempt at the first is cleaned up
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "PUT > after a failed attempt at another domain > refuses a new domain until the attempt is cleaned up"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "PUT > after a failed attempt at another domain > allows a retry of the same domain, and clearing it"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "POST /zone > refuses a new domain while a failed attempt waits, before it reads Route53"
  # Test: packages/admin-installer/__tests__/custom-domain-config.test.ts › "nextCustomDomainConfig > refuses to start on another domain while a failed attempt waits"
  # Coverage: partial. No test checks the message in the section.
  Given an update for "photos.example.com" failed and may have left records behind
  When the cloud operator sets up "pics.example.com"
  Then the section says "An install for photos.example.com failed and may have left records behind. Remove photos.example.com and update the cloud, then set another domain."
  And nothing is saved
  When the cloud operator sets up "photos.example.com" again, or removes it
  Then the change is accepted
```

### Finishing what the domain awaits

```gherkin
@cloud
Scenario: [CLOUD-SETUP-178] A cloud operator whose domain awaits only an update to give apps their own addresses gets "Update cloud" in the Custom Domain section
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "an active domain whose apps wait only on an update (CLOUD-SETUP-178) > offers Update cloud while someone else's record held the wildcard name, and runs the install"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "an active domain whose apps wait only on an update (CLOUD-SETUP-178) > offers no Update cloud for a Route53 domain that awaits nothing"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "an active domain whose apps wait only on an update (CLOUD-SETUP-178) > says the certificate for the wildcard name is issued, and offers Update cloud"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "an active domain whose apps wait only on an update (CLOUD-SETUP-178) > says the certificate for the wildcard name is not issued yet, and offers no update"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "POST /check > reads the state of the certificate that adds the wildcard name to a domain from before own addresses (CLOUD-SETUP-178)"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "checkCustomDomain > reports the best state among certificates that add the wildcard name to a domain from before own addresses (CLOUD-SETUP-178)"
  # Coverage: partial. No test runs the update against a real domain from before own addresses.
  Given "photos.example.com" is the cloud's address
  And either the account's Route53 zone held someone else's record at "*.photos.example.com" at the last update, or the domain is hosted elsewhere and its certificate for "*.photos.example.com" was not issued at the last update
  When the cloud operator opens the Custom Domain section and clicks "Check now" where the section offers it
  Then for a domain hosted elsewhere, the section says "The certificate for *.photos.example.com is issued." or "The certificate for *.photos.example.com is not issued yet (<status>)."
  And the section offers "Update cloud" once nothing but an update stands between the apps and their own addresses
  And "Update cloud" runs the update, after which apps whose address follows the default answer on their own addresses
```

### The sign-in page on the domain

A cloud with a custom domain serves its sign-in page at `auth.<domain>`. The AWS address of the sign-in page keeps working beside the new address, and takes over whenever the new address is not available.

```gherkin
@cloud
Scenario: [CLOUD-SETUP-843] A cloud operator who sets up a domain in the account's Route53 zone finds the sign-in page on "auth.<domain>"
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "setup in the account's own zone (CLOUD-SETUP-843) > brings the sign-in page to auth.<domain> in one run, and writes no record"
  # Test: packages/admin-installer/__tests__/operations/connect-address.test.ts › "the sign-in page's address (CLOUD-SETUP-843) > moves with the domain, and the update names it"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "the sign-in page's own address (STA-300) > is named before a setup, in both DNS modes (CLOUD-SETUP-843)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "the sign-in page's own address (STA-300) > is named in one sentence while the page answers there (CLOUD-SETUP-843)"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "the sign-in page's own address (STA-300) > says that the page answers on auth.<domain> (CLOUD-SETUP-843)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > brings the sign-in page to auth.<domain> in the same update, without a record of its own (CLOUD-SETUP-843)"
  # Note: AWS documents up to an hour before a new sign-in address answers. CLOUD-SETUP-844 states what members see until then. The wildcard record of the domain leads to the new address, so the update adds no record.
  Given the deployment's AWS account holds the public Route53 zone "example.com"
  When the cloud operator enters "photos.example.com" and clicks "Set up"
  Then the dialog names "auth.photos.example.com" as the new address of the sign-in page
  When the cloud operator approves, and the update and AWS have finished the new address
  Then the Custom Domain section says that the sign-in page answers on "auth.photos.example.com"
  And Sign in opens "https://auth.photos.example.com" from a cloud app, a phone, a computer, the terminal, and admin-web
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-844] A cloud operator finds sign-in working on the AWS address for as long as "auth.<domain>" does not answer with this cloud's sign-in page
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "obstacles keep the page on the AWS address (CLOUD-SETUP-844) > a page that does not answer within five minutes"
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "obstacles keep the page on the AWS address (CLOUD-SETUP-844) > a refusal that ends by itself costs only a wait"
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "obstacles keep the page on the AWS address (CLOUD-SETUP-844) > a certificate that does not cover the name"
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "obstacles keep the page on the AWS address (CLOUD-SETUP-844) > a bootstrap that predates the address, without a try of its rights"
  # Test: packages/admin-installer/__tests__/operations/connect-address.test.ts › "the sign-in page's address (CLOUD-SETUP-843) > does not fail the update, which says why the page stays (CLOUD-SETUP-844)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "customDomainNext > for the sign-in page's own address (STA-300) > applies an update for every other obstacle that an update can end (CLOUD-SETUP-844, CLOUD-SETUP-847)"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "the sign-in page's own address (STA-300) > names the obstacle, and offers the update that looks again (CLOUD-SETUP-844, CLOUD-SETUP-847)"
  # Note: The wildcard record "*.<domain>" makes every name under the domain answer before its own record exists, so an answer alone proves nothing. Only an answer from this cloud's sign-in page counts.
  Given the cloud operator set up "photos.example.com", and the domain is the cloud's address
  And <obstacle>
  When the update finishes
  Then members sign in on the AWS address as before
  And the update succeeds and says that the sign-in page still uses the AWS address, and why
  And the Custom Domain section names the next step
  When the obstacle is gone and the cloud operator runs that step
  Then the sign-in page answers on "auth.photos.example.com", and new sign-ins open it

  Examples:
    | obstacle                                                                    |
    | AWS has not finished the new sign-in address                                |
    | public DNS does not lead "auth.photos.example.com" to the new address yet   |
    | the cloud's own CloudFront address answers for "auth.photos.example.com"    |
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-902] A cloud operator whose new sign-in address AWS refuses finds the domain in use, and sign-in working on the AWS address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "obstacles keep the page on the AWS address (CLOUD-SETUP-844) > a refusal of AWS that lasts"
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "obstacles keep the page on the AWS address (CLOUD-SETUP-844) > a refusal that ends by itself costs only a wait"
  # Note: AWS refuses the address for some minutes when its view of the domain's record is old. The update waits up to five minutes before it counts the refusal.
  Given the cloud operator set up "photos.example.com", and the domain is the cloud's address
  And AWS refused to create the new sign-in address
  When the update finishes
  Then members sign in on the AWS address as before
  And the update succeeds and says that the sign-in page still uses the AWS address, and why
  When the cause is gone and the cloud operator updates the platform again
  Then the sign-in page answers on "auth.photos.example.com", and new sign-ins open it
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-845] A cloud operator whose DNS provider holds no wildcard record adds one record before the sign-in page moves to the domain
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "a domain at another DNS provider > shows one CNAME without a wildcard record, and switches once it exists (CLOUD-SETUP-845)"
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "a domain at another DNS provider > needs no record beside the wildcard record"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "the sign-in page's own address (STA-300) > shows the record for another provider, and offers the update once it exists (CLOUD-SETUP-845)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "customDomainNext > for the sign-in page's own address (STA-300) > applies an update once the record leads to the page (CLOUD-SETUP-845)"
  # Note: With the wildcard record of CLOUD-SETUP-097 in place, the sign-in page needs no record of its own. AWS names the target of the record only after the sign-in address exists, so the record cannot appear beside the first records.
  Given the DNS of "photos.example.org" lives at another provider, and the domain is the cloud's address
  And the provider holds no record for "*.photos.example.org"
  When the cloud operator opens the Custom Domain section
  Then the section shows the CNAME record for "auth.photos.example.org" with copy buttons
  And the section says that members sign in on the AWS address until the record is in place
  When the cloud operator adds the record at the provider, clicks "Check now" and then finishes the step
  Then the sign-in page answers on "auth.photos.example.org", and new sign-ins open it
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-846] A cloud operator whose domain went live before the sign-in page could use it finds the sign-in page on the domain after the next platform update
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "setup in the account's own zone (CLOUD-SETUP-843) > does the same for a domain from before the feature (CLOUD-SETUP-846)"
  # Note: A domain hosted elsewhere needs one more record first (CLOUD-SETUP-845).
  Given "photos.example.com" became the cloud's address through the account's Route53 zone before the sign-in page could use the domain
  When the cloud operator updates the platform, and AWS has finished the new address
  Then the sign-in page answers on "auth.photos.example.com", and new sign-ins open it
  And members could sign in throughout the update
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-847] A cloud operator whose "auth.<domain>" is already in use keeps that use, and the sign-in page stays on the AWS address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "a name that is in use (CLOUD-SETUP-847) > keeps a record that the cloud did not create"
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "a name that is in use (CLOUD-SETUP-847) > keeps an installed app with the id "auth""
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "the sign-in page's own address (STA-300) > names the obstacle, and offers the update that looks again (CLOUD-SETUP-844, CLOUD-SETUP-847)"
  # Note: "auth" is a reserved app id today (APP-LIFE-299), so only an app from before the reservation can hold the name.
  Given <use>
  When the cloud operator sets up "photos.example.com", or updates a cloud that already answers on the domain
  Then the update finishes, and "photos.example.com" is the cloud's address
  And <kept>
  And members sign in on the AWS address
  And the Custom Domain section names what holds "auth.photos.example.com" and says how to free the name
  When the cloud operator frees the name and presses "Update cloud"
  Then the sign-in page answers on "auth.photos.example.com" once AWS has finished the address

  Examples:
    | use                                                                                 | kept                                                |
    | the zone holds a record at "auth.photos.example.com" that the cloud did not create | the record is unchanged                             |
    | an installed app with the id "auth" answers on "auth.photos.example.com"           | the app still answers on "auth.photos.example.com" |
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-848] A cloud operator whose domain is too long for a sign-in address keeps the domain, and the sign-in page stays on the AWS address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "a domain that cannot carry the address (CLOUD-SETUP-848) > keeps the page on the AWS address"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "the sign-in page's own address (STA-300) > is not promised for a domain that cannot carry it (CLOUD-SETUP-848)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "customDomainNext > for the sign-in page's own address (STA-300) > offers no update that cannot help the domain (CLOUD-SETUP-848)"
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "a domain that cannot carry the address (CLOUD-SETUP-848) > withdraws the live address when a change brings such a domain"
  # Note: AWS documents 63 characters as the longest sign-in address.
  Given the cloud operator owns a domain of more than 58 characters
  When the cloud operator sets up the domain
  Then the domain becomes the cloud's address
  And members sign in on the AWS address
  And the Custom Domain section says that the sign-in page stays on the AWS address, because the sign-in address would be too long
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-901] A cloud operator whose domain has an international ending finds the sign-in page on "auth.<domain>", and an older app signs in there only after its update
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "setup in the account's own zone (CLOUD-SETUP-843) > does the same for a domain with an international ending (CLOUD-SETUP-901)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "the sign-in page's own address (STA-300) > is named before a setup for a domain with an international ending too (CLOUD-SETUP-901)"
  # Test: packages/protocol-primitives/__tests__/device-session-config.test.ts › "parseMobileAuthConfig > reads a sign-in page on a domain with an international ending (CLOUD-SETUP-901)"
  # Coverage: partial. No test runs a phone app or a computer with an older version.
  # Note: A version from before the sign-in page could use the domain refuses a sign-in address whose last label holds a digit or a hyphen. A computer whose own settings name the AWS address, such as the one that set up the cloud, signs in there.
  Given the cloud operator owns a domain under an international ending such as "xn--p1ai"
  And members are signed in on phones and computers, some with a version from before the sign-in page could use the domain
  When the cloud operator sets up the domain, and the update and AWS have finished the new address
  Then the sign-in page answers on "auth.<domain>", and new sign-ins open it
  And every phone and computer that is signed in stays signed in
  And a phone or a computer with an older version cannot sign in until its update
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-849] A cloud operator who removes the domain finds the sign-in page back on the AWS address, and nobody is signed out
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "a run that stops anywhere is finished by the next one > in a removal, which first sends sign-ins to the AWS address (CLOUD-SETUP-849)"
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "a removal and a change > wait until no broker names the address any more before they delete it"
  # Test: packages/admin-installer/__tests__/install-earlier-certificates.test.ts › "the certificates of earlier domains in an install > go with the first install after AWS released them, on a cloud without a domain too"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "the sign-in page's own address (STA-300) > goes back to the AWS address with a removal, which names a CNAME only when the operator was asked for one (CLOUD-SETUP-849)"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "the sign-in page's own address (STA-300) > says on Remove that the page returns to the AWS address (CLOUD-SETUP-849)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > returns the sign-in page to the AWS address, and leaves nothing of auth.<domain> (CLOUD-SETUP-849)"
  Given the sign-in page answers on "auth.photos.example.com", and the domain's DNS lives <place>
  When the cloud operator clicks "Remove"
  Then the dialog says that the sign-in page returns to the AWS address
  And the dialog names <record>
  When the cloud operator approves and the update finishes
  Then new sign-ins open the AWS address
  And members who were signed in to Photos, on a computer or on a phone stay signed in
  And <after>

  Examples:
    | place                         | record                                                                       | after                                                    |
    | in the account's Route53 zone | no record for "auth.photos.example.com"                                      | "auth.photos.example.com" no longer shows a sign-in page |
    | at another provider           | the CNAME of "auth.photos.example.com" to delete after the update, if any    | the section no longer asks for the record                |
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-850] A cloud operator who changes to a second domain finds sign-in working throughout, and the sign-in page on the second domain at the end
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "a run that stops anywhere is finished by the next one > in a change of the domain (CLOUD-SETUP-850)"
  # Test: packages/admin-installer/__tests__/operations/connect-address.test.ts › "the sign-in page's address (CLOUD-SETUP-843) > is withdrawn before the install when the domain %s (CLOUD-SETUP-850)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > moves the sign-in page from the first name over the AWS address to the second (CLOUD-SETUP-850)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > kept sign-ins open during the first setup, the change and the removal (CLOUD-SETUP-850)"
  # Note: AWS allows one own sign-in address per cloud, so the first address goes before the second one exists. The AWS address serves sign-ins in between.
  # Note: Known gap (STA-640): for about two minutes after a setup or a change, a sign-in from a consent page can end on an AWS error page. The original link works again afterwards. The live suite met the gap in one of eight setups and changes.
  Given the sign-in page answers on "auth.photos.example.com"
  When the cloud operator sets up "pics.example.com" and the update runs
  Then members can sign in at every moment of the change
  And the sign-in page answers on "auth.pics.example.com" once AWS has finished the address
  And "auth.photos.example.com" no longer shows a sign-in page
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-851] A cloud operator whose "auth.<domain>" stopped answering sees the cause and returns the sign-in page to the AWS address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "a domain at another DNS provider > returns the page to the AWS address when the record is gone, and keeps the address (CLOUD-SETUP-851)"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "checkCustomDomain > the sign-in page's own address (CLOUD-SETUP-851) > does not answer when the name is gone, or shows another page"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "the sign-in page's own address (STA-300) > says that a dead page does not answer, beside the record to restore (CLOUD-SETUP-851)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain and the sign-in page's own address (STA-300) > says that a dead page does not answer, and offers the way back (CLOUD-SETUP-851)"
  Given the sign-in page answers on "auth.photos.example.org", and somebody deletes the record that leads there at the DNS provider
  When the cloud operator clicks "Check now", or runs "starkeep cloud domain"
  Then the output says that "auth.photos.example.org" does not answer, and shows the record to restore
  And the output offers an update that returns the sign-in page to the AWS address
  When the cloud operator runs that update
  Then members sign in on the AWS address
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-852] A cloud operator who tears down a cloud whose sign-in page uses the domain finds no sign-in address, record or certificate left behind
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > deletes the sign-in page's own address before the pool, and never another cloud's (CLOUD-SETUP-852)"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > finishes on a rerun after AWS refused to delete the sign-in page's address (CLOUD-SETUP-852)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > tears the stack down with a domain attached and leaves nothing of it"
  # Note: The live suite runs this script only with `STARKEEP_AWS_TEARDOWN=all`.
  # Note: AWS refuses to delete a user pool that still has an own sign-in address, so the address goes first. The rule holds also when a run repeats after a failure.
  Given the sign-in page answers on "auth.photos.example.com"
  When the cloud operator runs "scripts/teardown-bootstrap.sh"
  Then the account holds no sign-in address, no record and no certificate for "auth.photos.example.com"
  And the account no longer holds the cloud's user pools
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-904] A cloud operator who uninstalls only the cloud data server finds no sign-in address, record or certificate of the domain left behind
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/connect-address.test.ts › "the uninstall (CLOUD-SETUP-871) > fails also with what is left of the sign-in page's address (CLOUD-SETUP-852)"
  # Test: packages/admin-installer/__tests__/uninstall-connect-address.test.ts › "uninstallCloudDataServer and the consent pages' address > tries again after the destroy, before the certificates that an address may hold"
  # Test: packages/admin-installer/__tests__/sign-in-address.test.ts › "a removal and a change > find the cloud's own address in an uninstall that knows no domain, and no other (CLOUD-SETUP-852)"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > the sign-in page's own address (STA-300, CLOUD-SETUP-852) > removes the parameter, the address and then the certificate, and touches no other cloud's"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > tears the stack down with a domain attached and leaves nothing of it"
  # Coverage: partial. The live suite runs the script alone. Unit tests cover the uninstall, and no live step runs it (STA-635).
  # Note: The bootstrap stack and its user pools stay. CLOUD-SETUP-852 holds the teardown of the whole cloud.
  Given the sign-in page answers on "auth.photos.example.com"
  When the cloud operator uninstalls the cloud data server, or runs "scripts/teardown-cloud-data-server.sh"
  Then the account holds no sign-in address, no record and no certificate for "auth.photos.example.com"
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-853] A cloud operator sees in the terminal which address the sign-in page uses and what a move to the domain awaits
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain and the sign-in page's own address (STA-300) > names the page's address on the domain, for a script too (CLOUD-SETUP-853)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain and the sign-in page's own address (STA-300) > names the AWS address, what the move awaits, and the next command (CLOUD-SETUP-845, CLOUD-SETUP-853)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > shows the attached domain and a passing check through the CLI (CLOUD-SETUP-179, CLOUD-SETUP-853)"
  # Note: The command's other facts belong to CLOUD-SETUP-179. With `--json`, the result holds the same facts.
  Given "photos.example.com" is the cloud's address
  When the cloud operator runs "starkeep cloud domain"
  Then the output names the address of the sign-in page
  And while the sign-in page uses the AWS address, the output says what the move to "auth.photos.example.com" awaits, and names the next command
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-854] A cloud operator of a cloud where people hold passkeys reads a warning before the sign-in address changes, and no update changes the address without approval
  # Intent: confirmed
  # Note: AWS ties a passkey to one sign-in address. Passwords keep working on every address. The scenario applies once people can add passkeys.
  Given members of the cloud hold passkeys
  When the cloud operator starts a domain setup, a domain change, a domain removal or a platform update that would change the sign-in address
  Then the cloud operator reads that passkeys stop working on the new address, how many people hold one, and that each person signs in with the password and adds a passkey again
  And the sign-in address stays as it is until the cloud operator approves the move
  And an update that nobody can answer finishes without the move and says so
```

### The consent pages on the domain

A cloud with a custom domain serves its consent and connections pages at `connect.<domain>`. The gateway's own address keeps serving them for the programs that people connected before.

```gherkin
@cloud
Scenario: [CLOUD-SETUP-861] A cloud operator with a custom domain finds the consent and connections pages on "connect.<domain>"
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/connect-address.test.ts › "setup in the account's own zone (CLOUD-SETUP-861) > brings the pages to connect.<domain> in one run"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "the consent pages' own address (STA-300) > says that the pages answer on connect.<domain> (CLOUD-SETUP-861)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain and the consent pages' own address (STA-300) > says that the pages answer on connect.<domain> (CLOUD-SETUP-861)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > serves the consent and connections pages on connect.<domain> after the same update (CLOUD-SETUP-861)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "two copies of the function during a switch > opens a page for every link, also with a late Parameter Store (CLOUD-SETUP-869)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > kept the consent pages open during the first setup, the change and the removal (CLOUD-SETUP-869)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > shows the attached domain and a passing check through the CLI (CLOUD-SETUP-179, CLOUD-SETUP-853)"
  # Note: The unit tests run the installer's phase against an AWS account in memory, and check the section and the terminal. The live suite sets up a real address.
  # Note: A domain from before this feature gets the address at the next platform update, as CLOUD-SETUP-175 states for the wildcard name.
  Given "photos.example.com" is the cloud's address through the account's Route53 zone
  When the update that adds "connect.photos.example.com" has finished, and the new address answers
  Then the Custom Domain section and "starkeep cloud domain" say that the consent pages answer on "connect.photos.example.com"
  And "https://connect.photos.example.com/connections" opens the connections page
  And members could open the pages through earlier links during the whole update
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-862] A cloud operator finds the consent pages working on the gateway's own address for as long as "connect.<domain>" cannot serve them
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/connect-address.test.ts › "obstacles keep the pages on the gateway (CLOUD-SETUP-862) > a certificate that AWS has not issued, after ten minutes"
  # Test: packages/admin-installer/__tests__/connect-address.test.ts › "obstacles keep the pages on the gateway (CLOUD-SETUP-862) > a name that still leads to CloudFront, after five minutes"
  # Test: packages/admin-installer/__tests__/connect-address.test.ts › "obstacles keep the pages on the gateway (CLOUD-SETUP-862) > a record that the cloud did not create"
  # Test: packages/admin-installer/__tests__/connect-address.test.ts › "obstacles keep the pages on the gateway (CLOUD-SETUP-862) > an installed app with the id "connect""
  # Test: packages/admin-installer/__tests__/connect-address.test.ts › "a domain at another DNS provider > shows the CNAME, and switches at the update after it exists"
  # Test: packages/admin-installer/__tests__/operations/connect-address.test.ts › "the install and the update > succeed with what is left and what to do, when the address cannot be finished"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "the consent pages' own address (STA-300) > names the obstacle, and offers the update that looks again (CLOUD-SETUP-862)"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "the consent pages' own address (STA-300) > shows the record for another provider, and offers the update once it exists (CLOUD-SETUP-862)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain and the consent pages' own address (STA-300) > refuses to apply before the record exists, and updates once it does (CLOUD-SETUP-862)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "the sign-in that an app describes to a program > names the gateway on the domain until connect.<domain> serves this domain (CLOUD-SETUP-862)"
  # Coverage: partial. The unit tests check the phase's message, that no link forwards, and that the section and the terminal show the message. No test meets an obstacle in AWS.
  # Note: An answer counts only when it comes from the gateway without passing CloudFront, because the wildcard record already leads every name under the domain to CloudFront.
  Given "photos.example.com" is the cloud's address
  And <obstacle>
  When the update finishes
  Then links to the consent and connections pages open them on the gateway's own address
  And an outside program can still be connected
  And the Custom Domain section names the obstacle and the next step

  Examples:
    | obstacle                                                                                 |
    | the certificate for "connect.photos.example.com" is not issued yet                       |
    | "connect.photos.example.com" still leads to the cloud's own CloudFront address           |
    | the domain's DNS lives at another provider, and its record for the name is missing       |
    | the zone holds a record at "connect.photos.example.com" that the cloud did not create    |
    | an installed app with the id "connect" answers on "connect.photos.example.com"           |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-863] A cloud operator who removes the domain finds the consent pages back on the gateway's own address, and reads first which programs lose their connection
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/connect-address.test.ts › "a run that stops anywhere is finished by the next one > in the removal, which stops the forward first (CLOUD-SETUP-863)"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "the consent pages' own address (STA-300) > names the record in %s and the programs to connect again on Remove (CLOUD-SETUP-863)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain and the consent pages' own address (STA-300) > names the record that a removal deletes, and the programs to connect again (CLOUD-SETUP-863)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "removeWords for the consent pages' own address (CLOUD-SETUP-863) > names the CNAME to delete at another provider once the operator was asked for it"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > returns the consent pages to the gateway's address, and leaves nothing of connect.<domain> (CLOUD-SETUP-863)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "two copies of the function during a switch > opens a page for every link, also with a late Parameter Store (CLOUD-SETUP-869)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > kept the consent pages open during the first setup, the change and the removal (CLOUD-SETUP-869)"
  # Coverage: partial. The unit tests check what the phase removes, in which order, and the words of the dialog. The live suite removes a Route53 domain. No test removes a domain at another provider.
  # Note: A program that a member connected on the domain reaches the app on the domain, which stops answering.
  Given the consent pages answer on "connect.photos.example.com", and the domain's DNS lives <place>
  When the cloud operator clicks "Remove"
  Then the dialog says that programs which members connected on the domain must be connected again
  When the cloud operator approves and the update finishes
  Then links to the consent and connections pages open them on the gateway's own address
  And members could open the pages through those links during the whole update
  And programs that members connected on the cloudfront.net address keep working
  And <record>

  Examples:
    | place                         | record                                                                                    |
    | in the account's Route53 zone | the zone holds no record for "connect.photos.example.com"                                 |
    | at another provider           | the dialog named the CNAME of "connect.photos.example.com" to delete after the update     |
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-869] A cloud operator who changes to a second domain finds the consent pages working throughout, and on the second domain at the end
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/connect-address.test.ts › "a run that stops anywhere is finished by the next one > in a change of the domain (CLOUD-SETUP-869)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "two copies of the function during a switch > opens a page for every link, also with a late Parameter Store (CLOUD-SETUP-869)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "connect.<domain> > still answers after the gateway stopped forwarding, until the parameter goes (CLOUD-SETUP-869)"
  # Test: packages/admin-installer/__tests__/operations/connect-address.test.ts › "the install and the update > clean up after each earlier domain until a run reports nothing left"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > moves the consent pages from the first name over the gateway to the second (CLOUD-SETUP-869)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > kept the consent pages open during the first setup, the change and the removal (CLOUD-SETUP-869)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > reads a changed parameter within the margin of the installer's wait (CLOUD-SETUP-869)"
  # Note: The installer's unit test follows a link after each step, for each earlier state that a copy of the cloud data server may still hold. The live suite opens the page throughout a real setup, change and removal.
  # Note: The gateway's own address serves the pages between the two domains.
  # Note: Known gap (STA-640): for about two minutes after a setup or a change, a sign-in from a consent page can end on an AWS error page. The original link works again afterwards. The live suite met the gap in one of eight setups and changes.
  Given the consent pages answer on "connect.photos.example.com" through the account's Route53 zone
  When the cloud operator changes the domain to "pics.example.com" and the update finishes
  Then links to the consent and connections pages open them on "connect.pics.example.com"
  And members could open the pages through those links during the whole update
  And the zone holds no record for "connect.photos.example.com"
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-870] A cloud operator whose "connect.<domain>" stopped answering sees the cause and returns the consent pages to the gateway's own address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/connect-address.test.ts › "a domain at another DNS provider > returns the pages to the gateway when the record is gone (CLOUD-SETUP-870)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain and the consent pages' own address (STA-300) > says that a dead address does not answer, shows the record to restore, and offers the update (CLOUD-SETUP-870)"
  # Test: apps/admin-web/__tests__/custom-domain-section.test.tsx › "the consent pages' own address (STA-300) > says that a dead address does not answer, beside the record to restore (CLOUD-SETUP-870)"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "checkCustomDomain > the consent pages' own address (CLOUD-SETUP-870) > does not answer when the name is gone or leads to another cloud"
  # Coverage: partial. The unit tests check each part alone. No test deletes a real record.
  # Note: Links to the pages lead to the dead address until the update. Outside programs that members connected on the cloudfront.net address keep working. A program that a member connected on the domain cannot renew its access while the address is dead. The program goes on after the record is back. After an update without the record, it asks for one new approval, and for another one after the update that brings the address back. A program that stores the cloud's sign-in description works again after an update without the record only once the member removes and adds the connection.
  Given the consent pages answered on "connect.photos.example.org", whose DNS lives at another provider
  And somebody deleted the record of "connect.photos.example.org"
  When the cloud operator runs "starkeep cloud domain"
  Then the output says that "connect.photos.example.org" does not answer, and shows the record to restore
  When the cloud operator updates the platform without restoring the record
  Then links to the consent and connections pages open them on the gateway's own address
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-871] A cloud operator who tears down a cloud whose consent pages use the domain finds no address, record or certificate of the pages left behind
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/connect-address.test.ts › "a removal > waits for ACM to release the certificate (CLOUD-SETUP-871)"
  # Test: packages/admin-installer/__tests__/connect-address.test.ts › "a removal > deletes the record also while public DNS names no server for the zone"
  # Test: packages/admin-installer/__tests__/uninstall-connect-address.test.ts › "uninstallCloudDataServer and the consent pages' address > keeps the role while something is left, and says what"
  # Test: packages/admin-installer/__tests__/operations/connect-address.test.ts › "the uninstall (CLOUD-SETUP-871) > removes the address of every domain that the config names, and forgets it"
  # Test: packages/admin-installer/__tests__/operations/connect-address.test.ts › "the uninstall (CLOUD-SETUP-871) > fails with what is left, and keeps the domains for the next uninstall"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > the consent pages' own address (STA-300, CLOUD-SETUP-871) > leaves nothing after %s"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > the consent pages' own address (STA-300, CLOUD-SETUP-871) > reports a failed %s, and a rerun leaves nothing"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > the consent pages' own address (STA-300, CLOUD-SETUP-871) > keeps the name when its record cannot be deleted, so that a rerun finds both"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > leaves nothing of the consent pages' own address, also after a stopped setup (CLOUD-SETUP-871)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > tears the stack down with a domain attached and leaves nothing of it"
  # Note: The unit tests cover the uninstall and both teardown scripts, also after a stopped setup. The live suite runs the teardown script that its setting names.
  # Note: The rule holds for the uninstall and for both teardown scripts, also when a run repeats after a failure.
  Given the consent pages answer on "connect.photos.example.com" through the account's Route53 zone
  When the cloud operator tears the cloud down
  Then the account holds no gateway address, no record and no certificate for "connect.photos.example.com"
```

### From the terminal

`starkeep cloud domain` and its subcommands do in a terminal what the Custom Domain section does in Admin. They print the same words before a change, and they refuse the same domains.

```gherkin
@cloud
Scenario: [CLOUD-SETUP-179] A cloud operator sees the custom domain's state, the records to add, and a live check in the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain (CLOUD-SETUP-179) > names the cloud's address and the setup command with no domain, and signs nobody in"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain (CLOUD-SETUP-179) > lists the records to add, the check, and the step a pending external domain awaits"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain (CLOUD-SETUP-179) > says apps get their own addresses on an active Route53 domain, and gives a script the same facts"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain (CLOUD-SETUP-179) > names the record that keeps apps on the shared address (CLOUD-SETUP-177)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain (CLOUD-SETUP-179) > refuses a word it does not know"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > shows the attached domain and a passing check through the CLI (CLOUD-SETUP-179, CLOUD-SETUP-853)"
  # Note: Coverage before the migration: `packages/cli/__tests__/cloud-domain.test.ts` › "starkeep cloud domain (CLOUD-SETUP-179)" (unit, local) checks each state, the records, the check and the next command; `e2e-aws-custom-domain/src/custom-domain.test.ts` › "shows the attached domain and a passing check through the CLI (CLOUD-SETUP-179, CLOUD-SETUP-853)" (tier-3 AWS, cloud) runs the command against a real Route53 domain.
  # Note: With no custom domain, the output names the cloud's cloudfront.net address and "starkeep cloud domain set <domain>". With `--json`, the result holds the same facts.
  Given the cloud operator signed in as the admin on the deploying computer
  When the cloud operator runs "starkeep cloud domain"
  Then the output names the domain, whether its DNS lives in the account's Route53 zone or elsewhere, and its state
  And for a domain hosted elsewhere, the output lists each record to add at the DNS provider, with its type, name, and value
  And the output says whether the certificate is issued, whether the domain and "*.<domain>" point at the cloud, and whether apps get their own addresses
  And the output names the command for the step the domain awaits, such as "starkeep cloud domain apply"
  And the command changes nothing and exits with status 0
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-180] A cloud operator sets up a domain from the terminal after seeing what the update will change
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain set (CLOUD-SETUP-180) > shows the Route53 records it adds, asks, and saves and updates only on yes"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain set (CLOUD-SETUP-180) > lists the terminal's steps for a domain hosted elsewhere, and exits 0 with the records once the first update is done (CLOUD-SETUP-181)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "setUpWords > names the records a Route53 setup adds, and what stops it (CLOUD-SETUP-090)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "setUpWords > lists the steps at the DNS provider, naming each surface's own controls (CLOUD-SETUP-091, CLOUD-SETUP-180)"
  # Coverage: partial. The tests stand in for the install, so no test checks that the update's output reaches the terminal.
  # Note: The terminal's steps for a domain hosted elsewhere name "starkeep cloud domain" for the records and the check, and "starkeep cloud domain apply" for the second update, where Admin's steps name its buttons.
  When the cloud operator runs "starkeep cloud domain set photos.example.com"
  Then the command prints the words of Admin's Set up dialog for the domain: the records the update adds to the account's Route53 zone, or the steps at the DNS provider for a domain hosted elsewhere
  And the command asks "Set up photos.example.com? [y/N]", and saves nothing and runs no update when the answer is no
  When the cloud operator answers yes
  Then the command saves the domain, runs the update, and prints its output
  And the command then prints the domain's state as "starkeep cloud domain" does
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-181] A cloud operator's script that sets up a domain hosted elsewhere learns that the domain awaits records at the DNS provider
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain set (CLOUD-SETUP-180) > lists the terminal's steps for a domain hosted elsewhere, and exits 0 with the records once the first update is done (CLOUD-SETUP-181)"
  # Note: Option 1, decided by the maintainer on 2026-12-02. The result's `nextCommand` names the next command for a script.
  Given the DNS of "photos.example.org" lives at another provider
  When the cloud operator runs "starkeep cloud domain set photos.example.org --yes --json" and the first update finishes
  Then the command prints the records to add at the DNS provider and names "starkeep cloud domain apply" as the next step
  And the command exits with status 0, and its result names the state "pending-validation"
```

```gherkin
@local
Scenario Outline: [CLOUD-SETUP-182] A cloud operator cannot set up from the terminal a domain that Admin would refuse
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain set refusals (CLOUD-SETUP-182) > refuses a name the cloud could not answer on with a bad-usage status"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain set refusals (CLOUD-SETUP-182) > refuses another domain while a failed attempt waits"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "customDomainSetRefusal (CLOUD-SETUP-182) > allows a domain that fits, with nothing in its way"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "customDomainSetRefusal (CLOUD-SETUP-182) > refuses a new domain while a failed attempt at another waits"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "customDomainSetRefusal (CLOUD-SETUP-182) > refuses a domain too long for the role's policy quota on its own"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "customDomainSetRefusal (CLOUD-SETUP-182) > names the domains the next install must still clean up when they push the grants over"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "customDomainSetRefusal (CLOUD-SETUP-182) > skips the quota without a stack prefix or a region"
  # Test: packages/cli/__tests__/setup-cloud.test.ts › "setup --cloud > refuses a --domain that `starkeep cloud domain set` refuses, before any phase (CLOUD-SETUP-155)"
  # Coverage: partial. `packages/cli/__tests__/cloud-domain.test.ts` › "starkeep cloud domain set refusals (CLOUD-SETUP-182)" (unit, local) drives the wildcard and failed-attempt rows; `packages/admin-installer/__tests__/custom-domain-check.test.ts` › "customDomainSetRefusal (CLOUD-SETUP-182)" (unit) checks the quota row's words; No test drives the quota row through the command.
  # Note: "starkeep setup --cloud --domain" refuses the same domains with the same messages.
  Given <situation>
  When the cloud operator runs "starkeep cloud domain set <domain>"
  Then the command prints "<message>"
  And nothing is saved, no update runs, and the command exits with status 2 for a name the cloud could not answer on, and 1 otherwise

  Examples:
    | situation                                                    | domain               | message                                                                                                                                              |
    | no domain is saved                                           | *.example.com        | Custom domain *.example.com has a wildcard; name one host, such as photos.example.com.                                                              |
    | an update for "photos.example.com" failed                    | pics.example.com     | An install for photos.example.com failed and may have left records behind. Remove photos.example.com and update the cloud, then set another domain. |
    | the domain's permissions would not fit IAM's policy quota    | <a long domain>      | <a long domain> is too long: the install's permissions for it would not fit IAM's inline-policy quota. Choose a shorter domain.                     |
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-183] A cloud operator finishes a domain from the terminal once the check passes, and is told what is missing before then
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain apply (CLOUD-SETUP-183) > refuses with the check while the certificate or the CNAME is not ready"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain apply (CLOUD-SETUP-183) > attaches the domain once both checks pass"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain apply (CLOUD-SETUP-183) > attaches the certificate for the wildcard name once it is issued (CLOUD-SETUP-178)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain apply (CLOUD-SETUP-183) > moves apps that await their own addresses (CLOUD-SETUP-176)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain apply (CLOUD-SETUP-183) > does not count a site-only app, which stays on the shared address (SITES-039)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain apply (CLOUD-SETUP-183) > prints the state without the check and exits 0 when the check after the update cannot read ACM (CLOUD-SETUP-188)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain apply (CLOUD-SETUP-183) > finishes a removal that did not run"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain apply (CLOUD-SETUP-183) > says nothing is left to apply, and exits 0"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "customDomainNext > names the setup with no domain, and finishing a removal that did not run"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "customDomainNext > applies a saved domain no update has acted on"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "customDomainNext > applies a pending domain only once the certificate is issued and the domain points at the cloud (CLOUD-SETUP-183)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "customDomainNext > applies a domain awaiting DNS once it points at the cloud"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "customDomainNext > applies once the certificate for the wildcard name is issued, or to request one (CLOUD-SETUP-178)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "customDomainNext > waits for someone else's wildcard record to go, and applies once it has or cannot be read (CLOUD-SETUP-177)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "customDomainNext > waits for the wildcard name of an external domain, then moves apps that await their own addresses (CLOUD-SETUP-176)"
  # Note: With a domain that awaits nothing, "apply" says that nothing is left to apply and exits with status 0. After a removal that did not finish, "apply" runs the update without a check. After the cloud operator removes someone else's record at the wildcard name, "apply" first checks that the record is gone, when the admin's sign-in can read the zone's records.
  Given a domain hosted elsewhere awaits certificate validation or DNS, or the cloud's certificate for its wildcard name awaits validation
  When the cloud operator runs "starkeep cloud domain apply" before the check passes
  Then the command prints the check, saying which of the certificate and the domain's CNAME is not ready
  And the command runs no update and exits with status 1
  When the cloud operator runs "starkeep cloud domain apply" after the check passes
  Then the command runs the update, prints its output, and then prints the domain's state
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-184] A cloud operator removes the domain from the terminal after seeing which records go and which links break
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain remove (CLOUD-SETUP-184) > shows the links that break and the records that go, and removes only on yes"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain remove (CLOUD-SETUP-184) > lists the provider records for an external domain"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain remove (CLOUD-SETUP-184) > clears a saved domain no update applied, without an update (CLOUD-SETUP-115)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "removeWords > warns that links on an active domain stop working (CLOUD-SETUP-109)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "removeWords > names the A records a Route53 removal deletes, and the validation record it keeps (CLOUD-SETUP-110)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "removeWords > names one A record while someone else's record holds the wildcard name (CLOUD-SETUP-177)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "removeWords > lists the provider records to delete and the validation record to keep for an external domain (CLOUD-SETUP-111)"
  # Test: packages/admin-installer/__tests__/custom-domain-text.test.ts › "removeWords > breaks no link and deletes the certificate for a domain that never went live (CLOUD-SETUP-112)"
  # Note: A saved domain that no update applied is cleared without an update, as CLOUD-SETUP-115 states, unless an earlier domain is still attached.
  Given "photos.example.com" is the cloud's address
  When the cloud operator runs "starkeep cloud domain remove"
  Then the command prints the words of Admin's Remove dialog: the links that stop working, the records the update deletes or the records to delete at the DNS provider, and the records and certificate that stay
  And the command asks "Remove photos.example.com? [y/N]", and changes nothing when the answer is no
  When the cloud operator answers yes
  Then the command clears the domain, runs the update, and prints the cloud's address afterwards
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-185] A cloud operator whose checkout differs from the cloud's cloud data server is told that the domain update deploys this checkout too
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain set (CLOUD-SETUP-180) > says the update deploys this checkout too, and refuses a cloud that runs commits the checkout lacks (CLOUD-SETUP-185)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain set (CLOUD-SETUP-180) > refuses a cloud that runs commits this checkout lacks, before anything is saved (CLOUD-SETUP-185)"
  # Note: Option 1, decided by the maintainer on 2026-12-02. Drive keeps its version until the next "starkeep update --platform".
  Given this checkout holds commits the cloud's cloud data server does not run
  When the cloud operator runs "starkeep cloud domain set", "apply", or "remove"
  Then the command's confirmation says the update also deploys this checkout's cloud data server, and names how the two differ
  And the update deploys this checkout's cloud data server along with the domain change
  And a cloud that runs commits this checkout lacks is refused before anything is saved, as "starkeep update --platform" refuses it
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-186] A cloud operator who sets up a domain that already holds a record the cloud did not create is refused before anything is saved
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain set (CLOUD-SETUP-180) > refuses a record in the zone that the cloud did not create, before anything is saved (CLOUD-SETUP-186)"
  # Test: apps/admin-web/__tests__/custom-domain-route.test.ts › "POST /zone > refuses a record in the zone that the cloud did not create, before anything is saved (CLOUD-SETUP-186)"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "setUpBlockers (CLOUD-SETUP-186) > names a record at the domain or its wildcard name that the cloud did not create"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "setUpBlockers (CLOUD-SETUP-186) > finds nothing in an empty zone"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "setUpBlockers (CLOUD-SETUP-186) > answers null when the admin's role cannot read the zone's records yet"
  # Test: packages/admin-installer/__tests__/custom-domain-check.test.ts › "setUpBlockers (CLOUD-SETUP-186) > throws any other failure"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > refuses through the CLI a domain that holds a record the stack did not write, before saving it (CLOUD-SETUP-186)"
  # Coverage: partial. No test checks the message in the section.
  # Note: Option 1, decided by the maintainer on 2026-12-02: the admin-app role reads the zone's records. Before the bootstrap update that grants the read, the commands skip the check and say so. The update itself still refuses such a record before it requests a certificate (CLOUD-SETUP-096).
  Given the account's Route53 zone holds a CNAME at "photos.example.com" or "*.photos.example.com" that the cloud did not create
  When the cloud operator runs "starkeep cloud domain set photos.example.com", or clicks "Set up" for it in the Custom Domain section
  Then the command, or the section, names the record and says to remove it first
  And nothing is saved, no update runs, and the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-187] A cloud operator sees the custom domain among what the cloud runs
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud status (CLOUD-SETUP-187) > names the domain and the step it awaits"
  # Coverage: partial. `packages/cli/__tests__/cloud-domain.test.ts` › "starkeep cloud status (CLOUD-SETUP-187) names the domain and the step it awaits" (unit, local) checks the line's words. No test runs `starkeep cloud status` with a domain.
  Given the cloud has a custom domain
  When the cloud operator runs "starkeep cloud status"
  Then the output has a "CUSTOM DOMAIN" line with the domain and its state, and names "starkeep cloud domain" when the domain awaits a step
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-188] A cloud operator whose domain update finished but whose check failed is told the update is done
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain set (CLOUD-SETUP-180) > prints the state without the check and exits 0 when the check after the update cannot read ACM (CLOUD-SETUP-188)"
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain apply (CLOUD-SETUP-183) > prints the state without the check and exits 0 when the check after the update cannot read ACM (CLOUD-SETUP-188)"
  # Note: Decided by the coordinator on 2026-12-03, from the owner's rule that a skipped check the operator did not ask for keeps exit status 0. With `--json`, the result's `check` is null and `checkError` holds the reason. Before an update, "apply" still exits with status 1 when the check fails, because the check decides whether the update runs.
  Given the cloud operator ran "starkeep cloud domain set photos.example.com" or "starkeep cloud domain apply", and the update finished
  When the check that follows the update cannot read the certificate
  Then the command prints the domain's state without the check, and warns "The update finished, but the check of photos.example.com failed (<reason>)."
  And the output names "starkeep cloud domain" to check the domain again
  And the command exits with status 0
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-189] A cloud operator whose domain update fails keeps the saved domain and is told to apply it
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-domain.test.ts › "starkeep cloud domain set (CLOUD-SETUP-180) > keeps the saved domain when the update fails, and `cloud domain` then names apply (CLOUD-SETUP-189)"
  # Note: No step rolls back. The next "apply" reruns the update from the saved domain. Until an update succeeds, "set" refuses another domain, as CLOUD-SETUP-182 states.
  Given the cloud operator ran "starkeep cloud domain set photos.example.com" and approved
  When the update fails
  Then the command prints the update's failure and exits with status 1
  And "photos.example.com" stays the saved domain
  When the cloud operator runs "starkeep cloud domain"
  Then the output says the domain is saved, but no update has acted on it yet
  And the output names "starkeep cloud domain apply" as the next step
```

## Tearing down

The cloud operator runs the teardown scripts from a terminal with the AWS CLI, signed in with administrator credentials for the deployment's account. `scripts/teardown-cloud-apps.sh` run on its own belongs to [app-lifecycle.md](app-lifecycle.md).

### Removing the cloud data server

```gherkin
@cloud
Scenario: [CLOUD-SETUP-117] A cloud operator who runs teardown-cloud-data-server.sh without --prefix or --region is asked in a terminal and refused unattended
  # Intent: confirmed
  # Note: Coverage before the migration: Every test of the script passes both flags.
  Given this computer's configuration describes a deployment
  When the cloud operator runs "scripts/teardown-cloud-data-server.sh" without "--prefix" in an interactive shell
  Then the script says no prefix was given, names the configuration's prefix for reference, and asks "Enter the stack prefix to tear down:"
  And the same happens for a missing "--region"
  When the cloud operator runs the script with "--yes", or from a shell with no terminal, and leaves a flag out
  Then the script exits with "Error: a stack prefix is required; pass --prefix <stack-prefix>." or the matching region error
  And nothing is deleted
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-118] A cloud operator sees the resources the teardown would remove before it asks, and a dry run deletes nothing
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > lists the resolved resources on --dry-run, including the apps, and deletes nothing"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > lists viewer-response functions among the resources on --dry-run, and deletes nothing (CLOUD-SETUP-118)"
  # Coverage: partial. `packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts` › "teardown-cloud-data-server.sh lists the resolved resources on --dry-run, including the apps, and deletes nothing" (unit, against a stubbed AWS CLI) checks the listed resources and that nothing is deleted. No test checks the "DRY RUN" line, runs without "--yes", or answers the question.
  Given the deployment holds cloud apps and the cloud data server
  When the cloud operator runs the teardown with "--dry-run"
  Then the script says "DRY RUN: nothing will be deleted."
  And the script lists the gateway, the functions, the log groups, the database, the distribution, the certificates, and the cloud apps it would remove
  And nothing is deleted
  When the cloud operator runs the teardown without "--dry-run" and without "--yes"
  Then the same list appears before the question "Continue? [y/N]", and any answer but "y" prints "Aborted."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-119] A cloud operator who tears down a cloud data server removes its cloud apps first, and leaves another deployment's resources untouched
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > deletes the target's resources and never changes the other deployment's"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > deletes every signing SecureString the install writes"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > deletes a billing bucket that turning the report off kept, with its files (CLOUD-SETUP-119)"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > skips the cost report without a failure where a control policy denies the report read (CLOUD-SETUP-119)"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > deletes the common data headers function, whose name would block the next install (CLOUD-SETUP-119)"
  # Coverage: partial. `packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts` › "teardown-cloud-data-server.sh deletes the target's resources and never changes the other deployment's" and "teardown-cloud-data-server.sh deletes every signing SecureString the install writes" (unit, against a stubbed AWS CLI) check that the target's resources are gone and the other deployment's are unchanged. No test checks that the cloud apps go first, or that the role goes.
  # Note: A database with no deployment tag stays when it is deletion-protected, and the script prints the command that tags it. The script deletes an untagged database without protection as a disposable test database.
  # Note: The billing bucket and the cost report go where the deployment holds them, including a bucket that turning the report off kept (CLOUD-SETUP-204); a deployment that never had the report has neither.
  Given the account holds the target deployment and another deployment
  When the cloud operator tears down the target's cloud data server
  Then the target's cloud apps are gone, and then its gateway, functions, log groups, jobs rule, database, file bucket, billing bucket, cost report, signing keys, and role
  And every resource of the other deployment is unchanged
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-120] A cloud operator keeps a deletion-protected database unless passing --force or answering y, and the teardown still succeeds
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > keeps a protected cluster without --force, and that is not a failure"
  # Coverage: partial. `packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts` › "teardown-cloud-data-server.sh keeps a protected cluster without --force, and that is not a failure" (unit, against a stubbed AWS CLI). No test answers the prompt or passes `--force` on a protected database.
  Given the deployment's database has deletion protection, as every real install leaves it
  When the cloud operator runs the teardown without "--force"
  Then the script asks "Cluster <id> has deletion protection enabled. Disable it and delete the cluster? [y/N]"
  And any answer but "y" warns that the cluster stays and says to rerun with "--force" or answer "y"
  And the teardown still succeeds
  When the cloud operator passes "--force" or answers "y"
  Then the cloud operator finds the protection turned off and the database deleted
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-121] A cloud operator who reruns a partial teardown sees missing resources reported as not found, and the teardown succeeds
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > treats resources that are already gone as deleted"
  # Coverage: partial. `packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts` › "teardown-cloud-data-server.sh treats resources that are already gone as deleted" (unit, against a stubbed AWS CLI) checks that the teardown succeeds, but not the "not found" lines.
  Given an earlier teardown removed part of the deployment
  When the cloud operator runs the teardown again
  Then the script reports each missing resource as not found and keeps going
  And the teardown succeeds
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-122] A cloud operator whose teardown meets a failed delete or lookup sees the rest deleted, every failure listed, and an error exit
  # Intent: confirmed
  # Review: The migration could not match packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh reports a failed lookup of the redirect function rather than skipping it" to one test; add the test line or correct the coverage.
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > reports a failed delete, still deletes the rest, and exits 1"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > fails when a lookup fails, rather than reporting nothing to delete"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > reports a failed delete of the delegation signing key"
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts` › "teardown-cloud-data-server.sh reports a failed delete, still deletes the rest, and exits 1", "teardown-cloud-data-server.sh fails when a lookup fails, rather than reporting nothing to delete", "teardown-cloud-data-server.sh reports a failed lookup of the redirect function rather than skipping it", and "teardown-cloud-data-server.sh reports a failed delete of the delegation signing key" (unit, against a stubbed AWS CLI).
  Given AWS refuses to delete one of the deployment's resources, or a lookup fails
  When the cloud operator runs the teardown
  Then the script still deletes every other resource
  And the script lists each failure at the end and exits with an error
  And a failed lookup counts as a failure, never as nothing to delete
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-123] A cloud operator sees the teardown retry throttled AWS calls and finish
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > retries a throttled cluster lookup and finishes"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > retries throttled CloudFront and S3 calls and finishes"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > retries a throttled call and finishes when the throttling stops"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > retries a throttled role listing and finishes"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > retries an S3 SlowDown while emptying a bucket and finishes"
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts` › "teardown-cloud-data-server.sh retries a throttled cluster lookup and finishes" and "teardown-cloud-data-server.sh retries throttled CloudFront and S3 calls and finishes" (unit, against a stubbed AWS CLI); `packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts` › "teardown-bootstrap.sh retries a throttled call and finishes when the throttling stops", "teardown-bootstrap.sh retries a throttled role listing and finishes", and "teardown-bootstrap.sh retries an S3 SlowDown while emptying a bucket and finishes" (unit, against a stubbed AWS CLI).
  Given AWS throttles some of the teardown's calls
  When the cloud operator runs the teardown
  Then the script prints that each throttled call is retried after a wait
  And the teardown finishes with no failure once the throttling stops
```

```gherkin
@local
Scenario: [CLOUD-SETUP-124] A cloud operator finds the cloud's outputs cleared from this computer's configuration only after tearing down the deployment it describes
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > strips every authorizer id the install writes into config.json"
  # Coverage: partial. `packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts` › "teardown-cloud-data-server.sh strips every authorizer id the install writes into config.json" (unit) compares the script's list of keys to clear with the keys the install writes, without running the script. No test runs the teardown and reads the configuration, checks the untouched case, or checks the dashboard.
  Given this computer's configuration describes the deployment being torn down
  When the cloud operator runs the cloud data server teardown for that deployment and waits for it to finish
  Then the configuration no longer holds the cloud's address, its database, its file bucket, or its authorizer IDs
  And the dashboard no longer shows the deployed cloud
  When the cloud operator tears down a deployment with another prefix or region than the configuration describes
  Then the teardown leaves the configuration untouched and says so in its list
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-244] A cloud operator who tears down the cloud data server keeps the database's backups, and sees them listed as kept
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > the database's backups (STA-309, CLOUD-SETUP-244) > keeps the backups and the schedule, and says how many it kept and until when"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > the database's backups (STA-309, CLOUD-SETUP-244) > lists the backups as kept on a dry run, and deletes nothing"
  # Coverage: partial. No test watches for a backup failure about the removed database.
  Given the deployment holds 30 backups, and the newest expires on 2027-01-07
  When the cloud operator runs "scripts/teardown-cloud-data-server.sh --dry-run"
  Then the list shows the 30 backups as kept, and nothing is deleted
  When the cloud operator runs the teardown and confirms
  Then the output says "Kept 30 backups of the database. The last expires on 2027-01-07."
  And the cloud operator finds the 30 backups still in the account
  And no backup failure is reported for the removed database
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-381] A cloud operator who removes a cloud data server that still holds the old own-address store finds the store gone
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > the old own-address store (STA-409, CLOUD-SETUP-381) > deletes the store that the functions still read, after the functions"
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > the old own-address store (STA-409, CLOUD-SETUP-381) > finds the store through the Pulumi state on a rerun after the functions went"
  # Test: packages/admin-installer/__tests__/operations/uninstall-cloud-data-server.test.ts › "uninstallCloudDataServerOp > uninstalls Drive, then the cloud data server, and clears the domain and edge fields"
  # Coverage: partial. The teardown script runs against a stubbed AWS CLI. The uninstall's `pulumi destroy` deletes the store from the stack's state, which only a live run shows.
  # Note: A cloud data server holds the store when its last update predates STA-409 (CLOUD-SETUP-380).
  Given the AWS account holds the key value store "sk1-own-addresses" of the cloud data server with the prefix "sk1"
  When the cloud operator <removes the cloud data server>
  Then the AWS account no longer holds "sk1-own-addresses"
  And the output lists no failure for the store

  Examples:
    | removes the cloud data server                                                      |
    | runs "scripts/teardown-cloud-data-server.sh --prefix sk1 --region us-east-2 --yes" |
    | confirms the cloud data server's uninstall                                         |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-422] A cloud operator who removes a deployment with change notices finds none of its notice resources left, and another deployment's notices keep working
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts › "teardown-cloud-data-server.sh > the notice authorizer (STA-353, CLOUD-SETUP-422) > sets the target's authorizer inactive and deletes it, by its exact name"
  # Test: packages/admin-installer/__tests__/cds-resource-names-vs-policy.test.ts › "cloud-data-server resource names sit inside the policies that govern them > teardown deletes the notice authorizer by the name the program gives it (CLOUD-SETUP-422)"
  # Coverage: partial. The tests cover the teardown script's example against a fake AWS account, with another deployment's authorizer left in place, and the extended tier-3 run checks after its teardown that no `<prefix>-push` authorizer is left. No test yet runs the uninstall alone against a real account, or checks that another deployment's devices keep receiving notices.
  # Note: A deployment's notice resources are the notice authorizer with its function, the ticket key, and the cloud data server's grant to send notices. The notice service's address belongs to the AWS account and region, not to one deployment, so it stays.
  Given the AWS account holds deployments "sk1" and "sk2" with change notices in us-east-2
  When the cloud operator <removal>
  Then the AWS account holds no notice resource of "sk1"
  And the devices of "sk2" keep receiving change notices

  Examples:
    | removal                                                                                          |
    | confirms the uninstall of "sk1"'s cloud data server                                              |
    | runs "scripts/teardown-cloud-data-server.sh --prefix sk1 --region us-east-2 --yes"               |
    | runs the cloud data server teardown and then "scripts/teardown-bootstrap.sh --prefix sk1 --region us-east-2 --yes" |
```

### Removing everything

```gherkin
@cloud
Scenario: [CLOUD-SETUP-125] A cloud operator must give teardown-bootstrap.sh --prefix and --region, which it never takes from the configuration
  # Intent: confirmed
  Given this computer's configuration describes a deployment
  When the cloud operator runs "scripts/teardown-bootstrap.sh" without "--prefix" or "--region"
  Then the script names the configuration's values only for reference and asks for the missing value in an interactive shell
  And an unattended run exits with the error naming the missing flag, and nothing is deleted
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-126] A cloud operator sees every layer's resources in a bootstrap teardown dry run, and nothing is deleted
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > lists every layer's resources on --dry-run and deletes nothing"
  # Coverage: partial. `packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts` › "teardown-bootstrap.sh lists every layer's resources on --dry-run and deletes nothing" (unit, against a stubbed AWS CLI) checks the pools, the certificates, the stored parameters, the present marks, the lower layers' resources, and that nothing is deleted. No test checks the line about the local configuration.
  # Note: The tier-3 suites print this list before every run's teardown (`e2e-aws/src/journey.ts`), but they assert nothing about it.
  Given the deployment holds cloud apps, the cloud data server, and the bootstrap layer
  When the cloud operator runs "scripts/teardown-bootstrap.sh --dry-run"
  Then the script lists the bootstrap stack, the state bucket, the stored passphrase, the certificates, the roles, the policies, and the Cognito pools, and marks each one present
  And the script lists the cloud data server's and the cloud apps' resources
  And the script says whether the local configuration would be cleared
  And nothing is deleted
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-190] A cloud operator previewing the teardown of a partly or wholly removed deployment sees which bootstrap resources are left
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > marks every bootstrap resource absent on --dry-run and says the layer holds nothing to delete"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > marks each bootstrap resource present or absent on --dry-run of a partial teardown"
  # Coverage: partial. Both tests run against a stubbed AWS CLI (unit). No test runs the dry run against AWS.
  # Note: The closing line covers the bootstrap layer only, because the cloud data server's and the cloud apps' dry runs list their resources without marks.
  Given an earlier teardown removed part or all of the deployment's bootstrap layer
  When the cloud operator runs "scripts/teardown-bootstrap.sh --dry-run"
  Then the script marks each bootstrap resource that is left present and each one that is gone absent
  And the script ends with "Nothing to delete in the bootstrap layer." only when every bootstrap resource is absent
  And nothing is deleted
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-191] A cloud operator whose bootstrap teardown dry run cannot read a resource sees it marked unknown, never absent
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > marks a bootstrap resource unknown, never absent, when its read or lookup fails on --dry-run"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > does not say the bootstrap layer holds nothing to delete when a lookup fails on --dry-run"
  # Coverage: partial. Both tests run against a stubbed AWS CLI (unit). No test runs the dry run against AWS.
  Given AWS refuses a read or a lookup of the bootstrap layer for a reason other than a missing resource, such as denied access, throttling or expired credentials
  When the cloud operator runs "scripts/teardown-bootstrap.sh --dry-run"
  Then the script marks each resource that the refused read or lookup covers unknown
  And the dry run ends incomplete and exits with an error
  And the script does not say "Nothing to delete in the bootstrap layer."
  And nothing is deleted
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-127] A cloud operator whose cloud data server teardown fails keeps the bootstrap layer
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > stops before the bootstrap layer when the cloud-data-server teardown fails"
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts` › "teardown-bootstrap.sh stops before the bootstrap layer when the cloud-data-server teardown fails" (unit, against a stubbed AWS CLI).
  Given AWS refuses part of the target's cloud data server teardown
  When the cloud operator runs "scripts/teardown-bootstrap.sh" for the target, which tears down the cloud data server first
  Then the script stops with an error
  And the bootstrap stack, the state bucket, the passphrase, and the Cognito pools are still there
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-128] A cloud operator who confirms the bootstrap teardown finds the bootstrap layer and the target's Cognito pools gone
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > deletes the target deployment and never changes the config's deployment"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > finds pools by prefix name and tag once the stack is gone"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > updates a user pool only to turn deletion protection off"
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts` › "teardown-bootstrap.sh deletes the target deployment and never changes the config's deployment", "teardown-bootstrap.sh finds pools by prefix name and tag once the stack is gone", and "teardown-bootstrap.sh updates a user pool only to turn deletion protection off" (unit, against a stubbed AWS CLI).
  Given the target deployment's bootstrap stack and its resources outside CloudFormation exist
  When the cloud operator confirms "scripts/teardown-bootstrap.sh"
  Then the account no longer holds the stack, the state bucket, the stored passphrase, the certificates, the IAM roles and policies, or the target's Cognito pools
  And a rerun after the stack is already gone still deletes the target's pools, and leaves a pool of the same name that carries another deployment's tag
  And the only change the script makes to a pool before deleting it turns its deletion protection off
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-129] A cloud operator cannot tear down a pool that another deployment's configuration names, and nothing is deleted
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > stops before deleting anything when a found pool is one the other deployment's config names"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > with STARKEEP_DIR set to the target's own config, as the e2e harness sets it > stops before deleting anything when a found pool is one the home config names"
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts` › "teardown-bootstrap.sh stops before deleting anything when a found pool is one the other deployment's config names" and "teardown-bootstrap.sh with STARKEEP_DIR set to the target's own config, as the e2e harness sets it stops before deleting anything when a found pool is one the home config names" (unit, against a stubbed AWS CLI).
  Given this computer's configuration, or the home configuration, describes another deployment
  And a pool that the target's teardown would delete is one that configuration names
  When the cloud operator runs "scripts/teardown-bootstrap.sh" for the target
  Then the script says "Error: Cognito pool <id> belongs to the deployment that <config> describes", adds "Nothing was deleted.", and exits with an error
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-130] A cloud operator sees the teardown fail when another deployment's pool vanishes during the run, and not for a pool already gone
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > fails when a config pool that existed at the start is gone at the end"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > does not blame the teardown for a config pool that was already gone"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > with STARKEEP_DIR set to the target's own config, as the e2e harness sets it > fails when a home-config pool that existed at the start is gone at the end"
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts` › "teardown-bootstrap.sh fails when a config pool that existed at the start is gone at the end", "teardown-bootstrap.sh does not blame the teardown for a config pool that was already gone", and "teardown-bootstrap.sh with STARKEEP_DIR set to the target's own config, as the e2e harness sets it fails when a home-config pool that existed at the start is gone at the end" (unit, against a stubbed AWS CLI).
  Given a configuration names another deployment's pool
  When the cloud operator runs "scripts/teardown-bootstrap.sh" while that pool exists at the start and is gone at the end
  Then the teardown fails and names the pool
  When the cloud operator runs it after that pool was already gone
  Then the teardown does not report it as a failure
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-131] A cloud operator is warned when another deployment lives in the target's region
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > warns when another deployment's config names a pool in the target's region"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > does not warn when no other deployment's pool is in the target's region"
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts` › "teardown-bootstrap.sh warns when another deployment's config names a pool in the target's region" and "teardown-bootstrap.sh does not warn when no other deployment's pool is in the target's region" (unit, against a stubbed AWS CLI).
  Given a configuration names a deployment whose user pool sits in the target's region
  When the cloud operator runs "scripts/teardown-bootstrap.sh"
  Then the list starts with "WARNING: <region> also holds the deployment that <config> describes" and asks the cloud operator to check that "--prefix" names the deployment to remove
  And the warning says test deployments belong in a region that no live deployment uses
  And the run continues
```

```gherkin
@local
Scenario: [CLOUD-SETUP-132] A cloud operator who tears down the deployment this computer describes finds the cloud configuration cleared and the app folder list kept
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > deletes the config's own deployment when the config describes the target"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > deletes the target deployment and never changes the config's deployment"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > with STARKEEP_DIR set to the target's own config, as the e2e harness sets it > deletes the target, clears the run's config and leaves the home config's pools"
  # Coverage: partial. `packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts` › "teardown-bootstrap.sh deletes the config's own deployment when the config describes the target", "teardown-bootstrap.sh deletes the target deployment and never changes the config's deployment", and "teardown-bootstrap.sh with STARKEEP_DIR set to the target's own config, as the e2e harness sets it deletes the target, clears the run's config and leaves the home config's pools" (unit, against a stubbed AWS CLI) check the "Cloud config cleared" line. No test reads the configuration afterward, so neither the kept app folders nor the untouched configuration of another deployment is checked.
  Given this computer's configuration names a stack prefix and a region
  When the cloud operator tears down the deployment with that prefix and region
  Then the script ends with "Cloud config cleared; local appParentDirs preserved."
  And admin-web still lists the apps from the same app folders
  When the cloud operator tears down a different deployment
  Then the configuration is unchanged
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-133] A cloud operator removes a protected database in the bootstrap teardown only with --force, and is never asked about it
  # Intent: confirmed
  # Note: Coverage before the migration: `packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts` runs no protected database through the bootstrap teardown.
  Given the deployment's database has deletion protection
  When the cloud operator runs "scripts/teardown-bootstrap.sh" without "--force"
  Then the script asks no question about the database
  And the cloud operator finds the database still in the account after the rest of the deployment is gone
  When the cloud operator passes "--force"
  Then the account no longer holds the database either
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-134] A cloud operator who tears down a deployment the account no longer holds sees the teardown succeed
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > succeeds against an account that holds nothing of the target"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > reports a pool it cannot delete and exits 1, but treats a missing pool as deleted"
  # Coverage: partial. `packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts` › "teardown-bootstrap.sh succeeds against an account that holds nothing of the target" and "teardown-bootstrap.sh reports a pool it cannot delete and exits 1, but treats a missing pool as deleted" (unit, against a stubbed AWS CLI). The first test checks only the exit status. The second checks the "not found" line for one pool only.
  Given the account holds no resource of the target deployment
  When the cloud operator runs "scripts/teardown-bootstrap.sh" for it
  Then every step reports nothing to delete
  And the teardown succeeds
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-135] A cloud operator who tears down a deployment with a custom domain finds no certificate left behind
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/custom-domain.test.ts › "deleteUnusedCertificates > deletes every certificate after an uninstall, and none of another deployment's"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > tears the stack down with a domain attached and leaves nothing of it"
  # Coverage: partial. `e2e-aws-custom-domain/src/custom-domain.test.ts` › "tears the stack down with a domain attached and leaves nothing of it" (tier-3 AWS, cloud) asserts both clauses, but nobody has run the suite to confirm it passes.
  Given a custom domain is the cloud's address, or a removed domain's certificate is kept
  When the cloud operator tears the deployment down
  Then the account holds no certificate tagged with the deployment
  And the zone holds no record of the domain that the install wrote
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-245] A cloud operator who tears down everything keeps the database's backups until they expire, and is told how to delete them sooner
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > the database's backups (STA-309) > removes the schedule, the backup role and its policy, and keeps the backups until they expire (CLOUD-SETUP-245)"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > the database's backups (STA-309) > lists the backups as kept on a dry run, and deletes nothing (CLOUD-SETUP-245)"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > the database's backups (STA-309) > keeps a backup that finishes during the run without the flag, and says so, instead of failing (CLOUD-SETUP-245)"
  # Note: The owner chose option 1 of F64 (2026-12-08): the teardown keeps the backups unless the cloud operator passes "--delete-backups".
  Given the deployment holds 30 backups, and the newest expires on 2027-01-07
  When the cloud operator runs "scripts/teardown-bootstrap.sh" without "--delete-backups" and confirms
  Then the teardown removes the backup schedule and the backup role with the rest of the bootstrap layer
  And the output says "Kept 30 backups of the database. The last expires on 2027-01-07."
  And the output names "scripts/teardown-bootstrap.sh --delete-backups --prefix <prefix> --region <region>" to delete them sooner
  And a dry run lists the 30 backups as kept and deletes nothing
  When instead the deployment held no backup, and a scheduled backup finishes during the teardown
  Then the output says "Kept 1 backup of the database." with that backup's expiry, and the teardown succeeds
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-246] A cloud operator who tears down everything with --delete-backups finds no backup left
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > the database's backups (STA-309) > deletes every backup and the vault with --delete-backups, and no other deployment's (CLOUD-SETUP-246)"
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > the database's backups (STA-309) > lists the backups as deleted on a dry run with --delete-backups, and deletes nothing (CLOUD-SETUP-246)"
  # Note: The owner chose option 1 of F64 (2026-12-08): the teardown keeps the backups unless the cloud operator passes "--delete-backups".
  Given the deployment holds 30 backups
  When the cloud operator runs "scripts/teardown-bootstrap.sh --delete-backups" and confirms
  Then the cloud operator finds no backup of the deployment's database and no backup vault in the account
  And a dry run with "--delete-backups" lists the 30 backups as deleted and deletes nothing
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-247] A cloud operator deletes kept backups by running the teardown again after the deployment is gone
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/teardown-bootstrap-script.test.ts › "teardown-bootstrap.sh > the database's backups (STA-309) > deletes kept backups on a rerun after the deployment is gone (CLOUD-SETUP-247)"
  # Note: The owner chose option 1 of F64 (2026-12-08): the teardown keeps the backups unless the cloud operator passes "--delete-backups".
  Given an earlier teardown removed the deployment and kept its backups
  When the cloud operator runs "scripts/teardown-bootstrap.sh --delete-backups" with the same prefix and region
  Then the cloud operator finds the kept backups and their vault deleted
  And the teardown succeeds
```

## Test deployments beside a live one

The cloud operator who runs the cloud test suites against the same AWS account as a live deployment meets these guards.

```gherkin
@cloud
Scenario: [CLOUD-SETUP-136] A cloud operator cannot start a cloud test suite without a region, and is told one that no live deployment uses
  # Intent: unclear
  # Test: e2e-aws/src/region.unit.test.ts › "testRegion > refuses an unset region and names the live region and a command that sets another"
  # Test: e2e-aws/src/region.unit.test.ts › "testRegion > suggests a region that no live deployment uses"
  # Test: e2e-aws/src/region.unit.test.ts › "testRegion > refuses an unset region when no live deployment is configured"
  # Test: e2e-aws/src/region.unit.test.ts › "liveDeployments > reads the region from the user pool ID of the home config and STARKEEP_DIR's config"
  # Test: e2e-aws/src/region.unit.test.ts › "liveDeployments > skips a missing config, a config with no cloud deployment and an unreadable one"
  # Coverage: partial. No test checks the message's "none was found" sentence.
  # Note: Maintainer design notes (live Cognito teardown postmortem, 2026-11-15) name the shared account and region as a root cause, but record no decision on this guard.
  Given STARKEEP_AWS_E2E_REGION is not set
  When the cloud operator starts a cloud test suite
  Then the suite stops with "STARKEEP_AWS_E2E_REGION is not set. The cloud suites have no default region for the test stack."
  And the message names each live deployment this computer's configurations describe, with its region, or says that none was found
  And the message gives the command that sets a region that no live deployment uses
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-137] A cloud operator who points a test suite at a live deployment's region gets a warning that names the deployment and the fix
  # Intent: unclear
  # Test: e2e-aws/src/region.unit.test.ts › "testRegion > returns the live region with a warning that names the deployment and the fix"
  # Test: e2e-aws/src/region.unit.test.ts › "testRegion > returns a region that no live deployment uses, with no warning"
  # Coverage: partial. `e2e-aws/src/region.unit.test.ts` › "testRegion returns the live region with a warning that names the deployment and the fix" and "testRegion returns a region that no live deployment uses, with no warning" (unit) check the named deployment, the suggested region, and the run going on. No test checks the warning's explanation of the risk or its advice to tear down the test stack.
  Given STARKEEP_AWS_E2E_REGION names the region of a live deployment
  When the cloud operator starts a cloud test suite
  Then the suite prints a warning that names the live deployment and explains that a teardown with the wrong prefix would reach it
  And the warning says to tear down the test stack and set another region in .env.local
  And the run continues
  When the cloud operator starts a cloud test suite in a region that holds no live deployment
  Then the suite prints no warning
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-138] A cloud operator can run the custom-domain suite only in a dedicated, delegated test zone, and a run writes no name outside its own
  # Intent: unclear
  # Review: e2e-aws-custom-domain/src/zone.unit.test.ts › "TestZoneWriter" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: e2e-aws-custom-domain/src/zone.unit.test.ts › "TestZoneWriter > refuses the test zone's apex before any request"
  # Test: e2e-aws-custom-domain/src/zone.unit.test.ts › "TestZoneWriter > refuses another name in the test zone before any request"
  # Test: e2e-aws-custom-domain/src/zone.unit.test.ts › "TestZoneWriter > refuses another run's name before any request"
  # Test: e2e-aws-custom-domain/src/zone.unit.test.ts › "TestZoneWriter > refuses a name outside the test zone before any request"
  # Test: e2e-aws-custom-domain/src/zone.unit.test.ts › "TestZoneWriter > refuses a parent zone's name that merely contains the prefix before any request"
  # Test: e2e-aws-custom-domain/src/zone.unit.test.ts › "foreignToSuite > accepts the apex NS and SOA records and any run's records"
  # Test: e2e-aws-custom-domain/src/zone.unit.test.ts › "foreignToSuite > names everything else, so a live zone is refused"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > refuses to start anywhere but a dedicated, delegated test zone"
  # Coverage: partial. `e2e-aws-custom-domain/src/custom-domain.test.ts` › "refuses to start anywhere but a dedicated, delegated test zone" (tier-3 AWS, cloud) checks the preconditions, but nobody has run the suite to confirm it passes.
  Given the cloud operator set STARKEEP_AWS_CUSTOM_DOMAIN_ZONE to a zone that does not exist, that public DNS does not delegate, or that holds records the suite did not write, or a live configuration uses the test prefix
  When the cloud operator starts the custom-domain suite
  Then the suite stops before it installs anything and names the reason
  And after any run, the cloud operator finds no record the run wrote at the zone's apex, at another name in the zone, at another run's name, or outside the zone
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-139] A cloud operator cannot create a test zone for a name delegated elsewhere, or delete one that still holds records
  # Intent: unclear
  Given the cloud operator wants a test zone for the custom-domain suite
  When the cloud operator runs "scripts/setup-e2e-dns-zone.sh example.com" for a name public DNS already delegates
  Then the script says public DNS already delegates the name to other name servers and suggests a new subdomain such as "e2e.example.com"
  And the script creates no zone
  When the cloud operator runs "scripts/setup-e2e-dns-zone.sh --delete e2e.example.com" while the zone holds records besides NS and SOA
  Then the script lists the records, says a test run may still be using the zone, and deletes nothing
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-248] A cloud operator whose cloud test suite tears down its deployment finds no backup of it left
  # Intent: confirmed
  Given a cloud test suite deployed a test deployment, which took at least one backup
  When the suite tears the test deployment down
  Then the cloud operator finds no backup and no backup vault of the test deployment in the account
  And every backup of another deployment in the account is still there
```

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-370] A cloud operator who points a cloud test suite at a stack that is not a disposable test stack sees the suite stop before it changes anything
  # Intent: confirmed
  # Test: e2e-aws/src/cloud-suite-refusal.unit.test.ts › "the refusal of a stack that is not disposable, in each cloud suite > a cloud suite pointed at a stack that is not disposable stops before it changes anything (CLOUD-SETUP-370)"
  # Test: e2e-aws/src/cloud-suite-refusal.unit.test.ts › "the refusal of a stack that is not disposable, in each cloud suite > a cloud suite pointed at a disposable test stack goes on to its first step (CLOUD-SETUP-370)"
  # Test: e2e-aws-custom-domain/src/custom-domain-refusal.unit.test.ts › "the custom-domain suite's refusal of a stack that is not disposable > the custom-domain suite stops before it changes anything on a stack that is not disposable, and goes on for a disposable one (CLOUD-SETUP-370)"
  # Note: A disposable test stack has a prefix that starts with `sktest`, and no Starkeep configuration on the computer names the prefix: the default `~/.starkeep/config.json`, and the configuration in the folder that `STARKEEP_DIR` names. The rule comes from the project's test profile (`skill-profiles/test-changes.md`), which counts every other stack as live. CLOUD-SETUP-138 keeps the custom-domain suite's own checks of the test zone. APP-DEV-371 states the same rule for an app's cloud run.
  Given STARKEEP_AWS_STACK_PREFIX names <target>
  When the cloud operator starts <suite> with STARKEEP_AWS_TESTS=1
  Then the suite stops with "This suite changes a disposable test stack alone. <reason>", with the configuration's full path in place of `~`
  And the cloud operator finds no change in the AWS account and no change to the prefix's run state
  And the suite tears nothing down, whatever STARKEEP_AWS_TEARDOWN says
  When the cloud operator starts the same suite with a prefix that starts with `sktest` and that no configuration on the computer names
  Then the suite goes on to its first step

  Examples:
    | target                                                         | suite                                                      | reason                                                                  |
    | `starkeep`, a prefix that does not start with `sktest`         | the tier-3 journey, `pnpm test:aws`                        | starkeep is no test stack: its prefix does not start with "sktest".     |
    | `sktestlive`, the prefix that `~/.starkeep/config.json` names  | the tier-3 journey, `pnpm test:aws`                        | sktestlive is the deployment that ~/.starkeep/config.json names.       |
    | `starkeep`, a prefix that does not start with `sktest`         | the vault rotation suite, `src/vault-rotation.test.ts`     | starkeep is no test stack: its prefix does not start with "sktest".     |
    | `starkeep`, a prefix that does not start with `sktest`         | the upgrade from release 1, `src/common-data-upgrade.test.ts` | starkeep is no test stack: its prefix does not start with "sktest".  |
    | `starkeep`, a prefix that does not start with `sktest`         | the upgrade of a full database, `src/full-database.test.ts` | starkeep is no test stack: its prefix does not start with "sktest".    |
    | `starkeep`, a prefix that does not start with `sktest`         | the custom-domain suite, `pnpm test:aws:custom-domain`     | starkeep is no test stack: its prefix does not start with "sktest".     |
```

## Preparing and ending a test deployment

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-372] A cloud operator whose cloud test run fails only where a step is marked as a known failure finds the stack torn down as the teardown setting says
  # Intent: confirmed
  # Test: e2e-aws/src/run-outcome.unit.test.ts › "the teardown decision of a cloud suite with a known failure > a run whose only failures are expected tears down as the teardown setting says (CLOUD-SETUP-372)"
  # Test: e2e-aws/src/run-outcome.unit.test.ts › "the teardown decision of a cloud suite with a known failure > every cloud suite that tears down judges its steps with trackRunOutcome (CLOUD-SETUP-372)"
  # Coverage: partial. The tests check which teardown script the suites' shared decision picks, and that each suite that tears down uses it; no unit test runs a teardown script or reads a suite's printed advice.
  # Note: A step marked as a known failure is an `it.fails` step in Vitest. A green run of 48 minutes once kept its stack up because the suite counted two such steps as failures, and the cleanup took ten minutes by hand. This scenario keeps that case as a regression check of the suites' own teardown decision.
  Given STARKEEP_AWS_TEARDOWN is <setting>
  And a cloud test suite holds a step that is marked as a known failure
  When <what the run shows>
  Then the cloud operator finds <outcome>

  Examples:
    | setting       | what the run shows                                                          | outcome                                                                                       |
    | unset         | every other step passes, and the marked step fails as its marker expects    | the whole test stack torn down, as `scripts/teardown-bootstrap.sh` does                         |
    | `apps`        | every other step passes, and the marked step fails as its marker expects    | the cloud data server and the apps torn down, and the bootstrap stack still up                  |
    | `none`        | every other step passes, and the marked step fails as its marker expects    | the stack and its apps still up                                                                |
    | unset         | every other step passes, and the marked step passes                         | the stack left up, and the output says that the run failed and how to tear the stack down by hand |
    | unset         | a step that carries no marker fails                                         | the stack left up, and the output says that the run failed and how to tear the stack down by hand |
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-373] A cloud operator puts a test stack on release 1 for the upgrade suite without running release 1's whole journey
  # Intent: confirmed
  # Test: e2e-aws/src/release-1-stack.unit.test.ts › "the preparation of a stack on release 1 > puts a disposable stack on release 1 with release 1's own code and says it is ready (CLOUD-SETUP-373)"
  # Coverage: partial. The unit test drives the preparation with fakes for release 1's code and for AWS. Only a cloud run shows release 1's code on a real stack, and the upgrade suite's first step passing after it.
  # Note: The upgrade suite (`e2e-aws/src/common-data-upgrade.test.ts`) needs a stack that release 1's own code set up. Release 1's whole journey takes about half an hour, and a late failure in it leaves unclear whether the stack can still serve the upgrade. The upgrade suite already continues a stopped run on the same stack, so the preparation adds no second way to continue.
  Given STARKEEP_AWS_RELEASE_1_DIR names an installed and built checkout of release 1
  And STARKEEP_AWS_STACK_PREFIX names a disposable test stack that holds no cloud yet, or one on release 1's layout
  When the cloud operator runs the preparation for the upgrade from release 1, as `e2e-aws/README.md` names it
  Then release 1's own code brings up the bootstrap stack, the test admin, the cloud data server and Drive, and runs no other step of release 1's journey
  And the preparation checks the conditions that the upgrade suite's first step checks, and says that the stack is ready for the upgrade suite
  And the stack stays up, whatever STARKEEP_AWS_TEARDOWN says
  When the cloud operator then runs the upgrade suite on the same prefix
  Then the suite's first step, "finds the stack on release 1's layout", passes
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-374] A cloud operator whose stack cannot serve the upgrade from release 1 learns which condition fails, and the preparation installs nothing over a newer cloud
  # Intent: confirmed
  # Review: Code reading (review 3, R12): when the saved configuration still names a gateway, the layout checks read the bootstrap stack through readBootstrapStack before release 1's bootstrap runs, so a bootstrap stack that failed to create stops the preparation with "is missing output UserPoolId" and no teardown preview.
  # Test: e2e-aws/src/release-1-stack.unit.test.ts › "the preparation of a stack on release 1 > installs nothing over a later cloud and names the failed condition (CLOUD-SETUP-374)"
  # Test: e2e-aws/src/release-1-stack.unit.test.ts › "the preparation of a stack on release 1 > names the condition that still fails after the installs, and leaves the stack up (CLOUD-SETUP-374)"
  # Test: e2e-aws/src/release-1-stack.unit.test.ts › "the preparation of a stack on release 1 > installs nothing over a later bootstrap stack whose saved configuration was lost (CLOUD-SETUP-374)"
  # Test: e2e-aws/src/release-1-stack.unit.test.ts › "the preparation of a stack on release 1 > hands a bootstrap stack whose create failed half way to release 1's bootstrap, which names its state and the teardown (CLOUD-SETUP-374)"
  # Coverage: partial. The unit tests drive the preparation with fakes for the cloud's answers. Only a cloud run on a stack that a later release upgraded shows the real reads.
  Given STARKEEP_AWS_RELEASE_1_DIR names an installed and built checkout of release 1
  And the disposable test stack holds a cloud that a later release has already upgraded
  When the cloud operator runs the preparation for the upgrade from release 1
  Then the preparation stops before it installs anything, and names the condition of release 1's layout that the stack fails
  And the output gives the command that previews the stack's teardown
  And the command exits with a failure status
  When the preparation's installs end, but the stack still fails a condition of release 1's layout
  Then the preparation names the failed condition and exits with a failure status, and leaves the stack up
  When the cloud operator runs the preparation on a disposable test stack whose bootstrap stack failed to create
  Then the preparation stops before it installs anything, names the bootstrap stack's failed state and gives the command that previews the stack's teardown
  And the command exits with a failure status
```
