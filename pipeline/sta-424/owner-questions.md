# STA-424 owner questions

## Needs an answer

## Proceeding on a recommendation

## Answered

### F181. Should Drive show an HTML or SVG file without its script, or save it as a download? — STA-424, Merge-safe

Problem: A member who presses the name of a web page or a drawing in Drive today gets the file opened on Drive's address, with its script running. The fix stops the script either way. The choice decides only what the member sees: the file's text or drawing in a tab, or a download.

Repository question: Q26 in `scenarios/questions.md`, which DRIVE-036 cites.

- Option 1: Drive saves an HTML or SVG file as a download under its own name, as DRIVE-036 states. The member opens the file from the downloads, outside Drive.
- Option 2: Drive opens the file in a tab without its script, as the cloud and the local data server do. A page shows its text and layout, and a drawing shows, but nothing in either reacts.
- Recommendation: Option 1, because a page without its script often looks broken, and a download lets the member open the file in a program that suits it. Option 2 would only match how the cloud shows the same file.
- Scope: Merge-safe. The fix's other steps hold under both answers, and step 6 of `fast-track.md` applies the answer as one small change.

```gherkin
@local
Scenario: [DRIVE-036] A member who opens an HTML or SVG file from Drive gets a download, so the file's script never runs inside Drive
  # Intent: unclear Q26
  Given the member's library holds "page.html" and "drawing.svg" on this computer
  When the member presses either name in Drive's Name column
  Then the browser saves the file under its own name instead of opening it
```

Answer: Option 1 (owner, chat, 2026-12-18, verbatim): "F181 Option 1".

### F180. Where may the fix for STA-424 be developed and reviewed, given that starkeep-core is public? — STA-424, Blocking

Problem: STA-424 fixes a session takeover that a reported security flaw opens on every cloud deployment. starkeep-core is public, so a pushed branch, its commits, its scenarios and its PR show the flaw before operators run the platform update. `SECURITY.md` asks reporters for private reports and reasonable time before disclosure.

- Option 1: Develop the fix in a GitHub private security advisory with its temporary private fork, merge it from there, publish the advisory after the release, and tell operators to update. Hosted CI does not run in the temporary fork, so the shipper runs the local CI checks and the tiers on this machine.
- Option 2: Push a public branch and PR with neutral wording ("Harden file responses"), release at once, and publish the advisory afterwards. The diff still shows the flaw to a careful reader.
- Option 3: Push a public branch and PR that describe the flaw plainly.
- Recommendation: Option 1, because it keeps the promise of `SECURITY.md` and costs only the hosted CI run, which the local CI checks replace.
- Scope: Blocking for the first push and the PR only. Requirements, scenarios, plan, code and local tests proceed on the local branch.

Answer: Option 2 (owner, chat, 2026-12-18, verbatim): "F180 Option 2, but delay opening the PR until it would be ready to merge CI passes locally. I will merge it right away. The security flaw cannot be freely exploited in practice."
