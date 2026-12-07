# Investigate: project profile

This profile holds Starkeep's values for the `investigate` skill.

## Known pitfalls

- The account's Lambda concurrency cap of 10 throttles one cloud page load, which makes about 14 invocations. The throttles show up as 503s that look like app bugs. Check the `Throttles` metric of the app's Lambda first.
- A scoped pnpm link override leaves `tsc` on the npm types of core, because pnpm dedupes by package ID. Use a workspace-wide override, and rebuild the changed core packages before a typecheck.
- Live Bedrock invokes can return 502 "use case details not submitted", intermittently, because of the account's use-case form. Retry before suspecting the capability broker. A lasting failure needs the Anthropic use-case details form in the Bedrock console (Model access), then about 15 minutes.

## Design rules

- Every resource an install creates outside Pulumi state gets removed by each teardown path that covers the install, unless the removal has side effects, such as deleting Cognito clients or deployment settings. Ask the owner before adding a removal with side effects.
- `scripts/teardown-bootstrap.sh` changes in lockstep with the bootstrap resources.
