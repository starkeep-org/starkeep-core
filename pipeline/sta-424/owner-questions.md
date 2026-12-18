# STA-424 owner questions

## Needs an answer

### F180. Where may the fix for STA-424 be developed and reviewed, given that starkeep-core is public? — STA-424, Blocking

Problem: STA-424 fixes a session takeover that a reported security flaw opens on every cloud deployment. starkeep-core is public, so a pushed branch, its commits, its scenarios and its PR show the flaw before operators run the platform update. `SECURITY.md` asks reporters for private reports and reasonable time before disclosure.

- Option 1: Develop the fix in a GitHub private security advisory with its temporary private fork, merge it from there, publish the advisory after the release, and tell operators to update. Hosted CI does not run in the temporary fork, so the shipper runs the local CI checks and the tiers on this machine.
- Option 2: Push a public branch and PR with neutral wording ("Harden file responses"), release at once, and publish the advisory afterwards. The diff still shows the flaw to a careful reader.
- Option 3: Push a public branch and PR that describe the flaw plainly.
- Recommendation: Option 1, because it keeps the promise of `SECURITY.md` and costs only the hosted CI run, which the local CI checks replace.
- Scope: Blocking for the first push and the PR only. Requirements, scenarios, plan, code and local tests proceed on the local branch.

## Proceeding on a recommendation

## Answered
