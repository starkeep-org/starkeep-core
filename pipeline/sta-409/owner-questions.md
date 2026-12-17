# STA-409 owner questions

## Needs an answer

## Proceeding on a recommendation

## Answered

### F144. May the one-minute promise of requirement 5 rest on the edge location nearest the cloud operator? — STA-409, Provisional

Problem: A member far from the cloud operator may reach an edge location that still serves the old address map after the operator's install, move or update reports success, and no run has measured how long other locations take. Review 4 found the gap (`review-4.md`, section "For the user", finding 8).

Requirement 5 promises members the change within one minute of the command's success. The installer now waits until the edge location nearest the operator serves the new map's version, which tier 3 measured at 2 to 46 seconds from one location (`plan.md`, section "Assumptions", item 9). CloudFront offers no free way to ask every location what it serves.

- Option 1: Restate requirement 5: the command reports success once the edge the operator reaches serves the change, and other locations follow on CloudFront's own schedule, stated as a hypothesis with the measured delay. No code changes.
- Option 2: Add a fixed extra delay after the nearest edge serves the change, such as 60 seconds, before the command reports success. Every install, move and update takes that much longer, and the length stays a guess.
- Recommendation: Option 1, because the nearest-edge check already proves the publish took effect, a fixed delay adds a minute to every write without proving anything about other locations, and the old store gave no stronger promise.
- Scope: Provisional. Option 2 adds one constant and one wait to the writer before merge.

Answer: "F144 option 1" (owner, 2026-12-17, in chat to the coordinator)

### A140. May the registry gain a nullable column for each app's last move, filled once from the edge's answers during the upgrade? — STA-409, Provisional

Problem: A member whose app moved in the 30 days before the upgrade loses the drain window for the changes waiting on the old address (APP-LIFE-383), unless the move's time survives the old store's removal.

The old store holds each move's time, and the edge reads it there. The replacement needs a durable home for the time that the edge's code can be built from. The upgrade fills the column from the edge's own answer to `GET /apps/<appId>/_starkeep/address`, which costs no billed call. An additive ledger migration (`0004_own_address_moved_at`) adds the column.

- Option 1: A nullable `timestamptz` column on `platform.app_registry`, beside `own_address`, filled once from the edge.
- Option 2: One SSM standard parameter per moved app. No migration, but a second record beside the registry's address, which can disagree with it, and new deletions on every teardown path.
- Option 3: The move times live only in the published function code, and every writer reads them back from it. No migration, but a recreated function or a failed read loses every drain window without a trace.
- Recommendation: Option 1, because the registry already holds the address that the move belongs to, the migration is additive, and teardown already removes the database.
- Scope: Provisional. Option 2 or 3 would replace the column and the registry write in two modules, and drop the migration. The change waits for the answer, because the migration lands in every deployment's database.

Answer: "A140 option 1" (owner, 2026-12-16, in chat to the coordinator)

### A141. May admin-installer swap the KeyValueStore SDK client and the SigV4A signer for the CloudFront SDK client? — STA-409, Merge-safe

Problem: The installer must rewrite the edge functions' address map through the CloudFront API, and admin-installer has no CloudFront client today.

`@aws-sdk/client-cloudfront` belongs to the same AWS SDK v3 family as the installer's other clients, and the lockfile already holds it for the custom-domain test suite. The change removes `@aws-sdk/client-cloudfront-keyvaluestore` and `@aws-sdk/signature-v4a`.

- Option 1: Add `@aws-sdk/client-cloudfront`, and remove the two store packages.
- Option 2: Call the AWS CLI from the installer, which the installer does nowhere else and which needs the CLI on every operator's machine.
- Recommendation: Option 1, because the SDK client matches every other AWS call the installer makes, and the package count drops by one.
- Scope: Merge-safe. A different answer swaps one client inside one module.

Answer: "A141 Option 1" (owner, 2026-12-16, in chat to the coordinator)

### F140. May the platform update bill a few KeyValueStore calls, once per existing deployment, to delete the old own-address store? — STA-409, Provisional

Problem: The cloud operator of a deployment that already holds the own-address store pays for a few KeyValueStore API calls when the platform update deletes the store, though the goal allows no billed call for own addresses.

Each deployment that ran STA-95's own addresses holds one store: the live deployment, the kept-up `sktest` stack, and every deployment another person updated since 2026-12-07. Deleting a store takes its own billed calls, such as a describe for the store's version tag and the delete itself. The count is a hypothesis of two to five calls, under $0.01, once per deployment; the planner confirms it. After that update, nothing calls the store's API again (requirement 2).

- Option 1: The update deletes the old store and bills its few calls once. The account then holds no store, and teardown has nothing left to delete.
- Option 2: The update drops the store from the deployment's Pulumi state without deleting it, and bills nothing. The store stays in the account with its entries and costs nothing while unused (assumption 5 of `requirements.md`). Teardown or a later cleanup still has to delete it, which bills the same calls then, and a deployment nobody tears down keeps an orphan store for good, against the project's rule that teardown leaves nothing behind.
  The planner's count (step 3, `plan.md`, section "Upgrade of a deployment that holds the store"): 2 billed calls per deployment, $0.002. Pulumi's refresh describes the store once, and Pulumi's delete makes one call with the ETag from state and polls nothing afterwards. Each failed rerun between the refresh and the delete adds 1 call.

- Recommendation: Option 1, because option 2 only defers the same calls to teardown and leaves orphan stores in accounts that are never torn down, while option 1 ends every store's calls at a known moment.
- Scope: Provisional. Option 2 would replace the deletion step with a removal from state, one small step in the update, and drop the store from CLOUD-SETUP-380's outcome. The change waits for the answer before it merges, because the first live update spends the calls.

```gherkin
@cloud
Scenario: [CLOUD-SETUP-380] A cloud operator whose cloud predates the change of own addresses finds the old own-address store gone after the next platform update, and every app on its address
  # Intent: unclear F140
  # Result: no test yet
  # Note: The old store is the CloudFront key value store that own addresses used before STA-409, named after the deployment's prefix. The cloud operator sees it in the AWS console's list of CloudFront key value stores.
  Given the cloud answers on "cloud.example.com", and its AWS account holds the key value store "sk1-own-addresses"
  And "dice" answers on "dice.cloud.example.com", and "chess" answers on the shared address
  When the cloud operator updates the platform
  Then the AWS account no longer holds "sk1-own-addresses"
  And "dice" still answers on "dice.cloud.example.com", and "chess" on the shared address
  And a member who opens either app during or after the update reaches it on that address
```

Answer: "That is fine. A one time bill of a fraction of a cent is fine." (owner, 2026-12-16, in chat to the coordinator)

### F142. May the tester run one upgrade rehearsal that bills at most 20 KeyValueStore calls ($0.02), once? — STA-409, Provisional

Problem: The cloud operator's live deployment would be the first real run of the upgrade that removes the old store and carries each recent move's drain window, unless a test stack holds a store first, and creating one bills store calls.

No test stack holds a store today: the `sktest` stack was torn down on 2026-12-16, and only the live deployment keeps its store. Requirement 10 assumed a kept-up `sktest` stack with a store. The rehearsal installs the current main branch's cloud data server on `sktest95` with a custom domain, installs one app, moves it once, then updates the stack with the branch and tears it down. Its store calls: the store's creation and the creation waiter's describes (about 3), the app's address write (3: a key read, a describe and a put), the move (5), the update's describe and delete (2), and the retries the installer makes while IAM propagates a grant (up to about 7 more). That totals 13 to 20 calls, $0.013 to $0.02, once.

- Option 1: Run the rehearsal once, after the unit tests pass, and check CLOUD-SETUP-380 and APP-LIFE-383 on it.
- Option 2: Run no rehearsal. Unit tests with fakes cover the upgrade, and the live update is its first real run, with a 2-call removal and the drain-window carry untested against AWS.
- Recommendation: Option 1, because $0.02 once buys a real run of the only path that touches the live deployment's store and the members' waiting changes, while option 2 makes the live deployment the test.
- Scope: Provisional. The rest of the work proceeds. The rehearsal itself is an action the operator approves before the agent acts (section "Permission levels" of the `development-process` skill), so the tester runs it only after the answer, and the change does not merge before the answer. Option 2 drops one test run and nothing else.

Answer: "Also fine. Go ahead" (owner, 2026-12-16, in chat to the coordinator)

### F143. Should the update read the edge's deployed code to skip the carry on an edge without the address route? — STA-409, Provisional

Problem: The cloud operator of a deployment last updated from main between 3cb7de42 and 93b6e354 cannot finish the platform update while one web app's origin fails on every request, and a member of an app whose old edge failed one store read loses that app's drain window. Review 3 found both paths by code reading (`review-3.md`, section "For the user", finding 1).

The carry reads each app's drain window from the old edge before the deploy. An edge from before the address route passes the request to the app's origin. A 4xx or a 200 without the route's JSON carries no window, but a 5xx stops the update, so an app whose origin always fails stops every rerun. The old route also answers a failed store read with "no window".

- Option 1: Accept both paths. The stuck operator uninstalls the failing web app, or fixes its origin, and runs the update again; the refusal names the app. A failed store read at the edge is rare and loses one app's window of at most 30 days.
- Option 2: Read the deployed router's code with the free CloudFront `GetFunction` call before the carry, and skip the carry when the code has no address route. This closes the first path at no cost, adds one more change to the carry logic, and needs one more review round before step 7.
- Option 3: Read the store's entries with one billed `ListKeys` call per deployment instead of the edge. This closes both paths, but bills one more call per deployment, like F140.
- Recommendation: Option 1, because both paths need a rare cloud state, the first has a workaround the operator can apply, and the review loop ends here. Option 2 is the fallback if the owner wants no stuck path.
- Scope: Provisional. Option 2 changes one function of the carry and its tests before merge; nothing that option 1 ships stores data that option 2 would have to undo.

Answer: "F143 option 1" (owner, 2026-12-16, in chat to the coordinator)

### F141. May the web apps stop at the room the edge's 10 KB functions leave, with an install beyond that room refused? — STA-409, Provisional

Problem: A cloud operator with many web apps finds that a new web app cannot be installed once the edge's address map is full, although requirement 11 says every web app can take an own address.

The replacement keeps the address map inside the edge's two functions, and CloudFront caps a function at 10 KB with no increase. The router function's rules take about 6,880 bytes, which leaves about 3,300 bytes for the map. Every installed web app takes room, on its own address or on the shared one: its id's length plus 1 byte. A move in the last 30 days adds its id's length plus 14 bytes. The installer keeps room for a move of every web app, so a later move, a domain removal or a platform update never runs out of room. The room therefore holds at least 23 apps when every id has 63 characters, and about 110 apps with 8-character ids. A long custom domain takes room too, since the functions carry it. The room shrinks as the edge gains rules, and a test keeps at least 1 KB for the map. The live deployment runs a handful of apps today.

- Option 1: The cap stands. An install that the room cannot hold stops before it changes anything and says why, whether the operator asked for an own address (`--own-address`), the shared address or neither. A platform update whose web apps do not fit under its domain stops before the deploy. Every move between addresses fits.
- Option 2: The cap stands, and the room counts only each app's current entry. A move that does not fit stops, and a domain removal or a platform update can then fail after it deployed. Up to twice as many apps fit.
- Option 3: No cap, through Lambda@Edge or a function network call that reads the map. Both bill every request with no free tier, against the owner's cost rule.
- Recommendation: Option 1, because the operator learns the limit at the one step that adds an app, and no later step fails halfway, while option 2 can leave a deploy with a map it cannot publish, and option 3 adds a paid service. Leaving an app on the shared address saves no room, since a shared entry costs the same as an own one.
- Scope: Provisional. Option 2 would drop the reserve for moves and add the move checks back, a small change. The change waits for the answer before it merges, because the cap is visible behaviour.

```gherkin
@cloud
Scenario: [APP-LIFE-385] A cloud operator whose cloud's edge holds no room for another web app cannot install one
  # Intent: confirmed
  # Result: no test yet
  # Note: The edge keeps the address map inside its functions, which CloudFront caps at 10 KB (STA-409). Every web app takes room on either address, and keeps room for a move, so a later move or platform update never runs out. The room holds at least 23 apps when every id has 63 characters, and about 110 with 8-character ids.
  Given the cloud answers on "cloud.example.com", and its edge holds no room for another web app
  When the cloud operator installs "dice", with or without choosing an address
  Then the install stops before it changes anything
  And the install says "dice was not installed, and nothing changed. The cloud's edge has no room for more web apps. This limit was anticipated. Contact the maintainer, or file an issue at https://github.com/starkeep-org/starkeep-core/issues, and the maintainers will resolve it. As a quick workaround, uninstall a web app."
  And every installed app keeps its address, and can still move between its own and the shared address
```

Answer: "F141 Option 1 is fine. The error message should say that this problem was anticipated, and to contact the maintainer or file an issue on github and we'll resolve it." Added later the same day: "yes, mention uninstalling a web app as a quick workaround." (owner, 2026-12-16, in chat to the coordinator)
