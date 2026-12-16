# STA-409 owner questions

## Needs an answer

## Proceeding on a recommendation

### F140. May the platform update bill a few KeyValueStore calls, once per existing deployment, to delete the old own-address store? — STA-409, Provisional

Problem: The cloud operator of a deployment that already holds the own-address store pays for a few KeyValueStore API calls when the platform update deletes the store, though the goal allows no billed call for own addresses.

Each deployment that ran STA-95's own addresses holds one store: the live deployment, the kept-up `sktest` stack, and every deployment another person updated since 2026-12-07. Deleting a store takes its own billed calls, such as a describe for the store's version tag and the delete itself. The count is a hypothesis of two to five calls, under $0.01, once per deployment; the planner confirms it. After that update, nothing calls the store's API again (requirement 2).

- Option 1: The update deletes the old store and bills its few calls once. The account then holds no store, and teardown has nothing left to delete.
- Option 2: The update drops the store from the deployment's Pulumi state without deleting it, and bills nothing. The store stays in the account with its entries and costs nothing while unused (assumption 5 of `requirements.md`). Teardown or a later cleanup still has to delete it, which bills the same calls then, and a deployment nobody tears down keeps an orphan store for good, against the project's rule that teardown leaves nothing behind.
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

Answer:

## Answered
