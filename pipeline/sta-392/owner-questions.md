# Owner questions

## Needs an answer

## Proceeding on a recommendation

### F102. Does `--yes` approve the move of an app off an own address it cannot use? — STA-392, Merge-safe

Problem: A cloud operator who runs `starkeep update --platform --yes` or `starkeep update photos --cloud --yes` from a script keeps Photos on an own address where members cannot sign in, although `--yes` approves every other question of the update.

Copied to `scenarios/questions.md` as Q111.

The update asks "Move photos to the shared address?" with No as the default (F101). The branch treats `--yes` like a missing terminal: the app stays, and the warning names the move command. Elsewhere in the CLI, `--yes` answers yes, as for the move of an app that keeps offline copies.

- Option 1: `--yes` leaves the app where it is, as the branch does. The move changes the address for every member, so it needs an answer at the terminal or the named command.
- Option 2: `--yes` moves the app, like every other question of the update. A script that passes `--yes` for the update's other questions also moves every such app.
- Recommendation: Option 1, because the owner's answer to F101 says that a move may be undesirable, and a `--yes` given for other questions should not decide it. The help text then says so.
- Scope: Merge-safe. Option 2 changes one condition in `packages/cli/src/own-address-offer.ts` and the note of APP-LIFE-344.

```gherkin
@cloud
Scenario: [APP-LIFE-344] A cloud operator who does not answer yes keeps an app on its own address, though its app client cannot sign members in there
  # Intent: unclear Q111
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform: an app on an own address its code cannot serve (STA-392) > leaves the app where it is when the operator presses Enter, or no terminal can answer (APP-LIFE-344)"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "an app on an own address its app client cannot serve (STA-392) > leaves the app where it is on Enter, and without a terminal (APP-LIFE-344)"
  # Result: passing since 2026-12-13 (integration, 063b120a)
  # Coverage: partial. The cloud runs are stand-ins, so no test opens the app's address.
  # Note: "--yes" and "--json" leave the app where it is too, since nobody answered the question.
  Given "photos" answers on "photos.cloud.example.com" and is built on @starkeep/app-client 0.12.0
  And this computer holds its folder at the commit the cloud runs
  When the cloud operator updates the platform, or updates "photos" in the cloud, and presses Enter at the question or runs the update without a terminal
  Then the output says "Not moved: photos." when the operator pressed Enter
  And "photos" keeps answering at "https://photos.cloud.example.com/apps/photos/"
  And the warning names "starkeep update photos --cloud --shared-address"
```

Answer:

## Answered

### F100. How should a platform update or an address move treat an app whose code this computer cannot check? — STA-392, Provisional

Problem: A cloud operator who updates the platform or sets up a custom domain may see an app move onto its own address, and members then cannot sign in to that app, as happened to cloud Photos on 2026-12-13.

Answer: (owner, 2026-12-13) "Agreed" — the recommendation stands.

An app signs members in on its own address only when its `@starkeep/app-client` is 0.16.0 or later. An install reads that version from the app's folder. A platform update, a domain setup and Admin's address menu move apps without the folder in hand, and today they move every app that follows the default (APP-LIFE-294, APP-LIFE-295).

- Option 1: Look up the app's folder on this computer. When the folder holds the commit the cloud runs, judge by its app client. Otherwise keep an app on the shared address where it is, and name the command that moves it (`starkeep update <app> --cloud`). Apps installed from this computer keep moving on their own; apps installed elsewhere move at their next update.
- Option 2: Move an app from the shared address onto an own address only during the app's own install or update. A domain setup then moves no app until each app updates; `starkeep update --all` still moves them in one run, and Admin's "Turn on own address" waits for the next update.
- Option 3: Add a manifest field that an app sets when it reads own-address cookies, and read it from the stored manifest in every path. Correctly built apps without the field, including other people's apps on 0.16.0 or later, move back to the shared address until their developers add it.
- Recommendation: Option 1, because it keeps today's automatic moves for the common case of one operator computer, and it never moves an app that it cannot check. Option 2 adds a step for every app after a domain setup; option 3 breaks working apps until their developers act.
- Scope: Provisional. Option 2 removes the folder lookup and changes APP-LIFE-343's outcome text; option 3 adds a manifest field and changes the four scenarios below.

The scenarios this question leaves unclear:

```gherkin
@cloud
Scenario: [APP-LIFE-343] A cloud operator whose platform update cannot check an app's code finds the app on the shared address, with the command that moves it
  # Intent: unclear F100
  # Result: no test yet
  Given the cloud answers on the custom domain "cloud.example.com"
  And "dice" answers on the shared address, and the cloud operator never chose its address
  And this computer holds no folder of "dice" at the commit the cloud runs
  When the cloud operator updates the platform from this computer
  Then the output says "dice stays on the shared address until `starkeep update dice --cloud` checks its code."
  And "dice" keeps answering at "https://cloud.example.com/apps/dice/"
```

```gherkin
@cloud
Scenario: [APP-LIFE-294] A cloud operator on a deployment with a custom domain finds apps installed earlier on their own addresses after the next platform update
  # Intent: unclear F100
  # (metadata lines as in scenarios/app-lifecycle.md)
  Given the cloud answers on "cloud.example.com"
  And "dice" was installed before own addresses existed, and the cloud operator never chose its address
  And this computer holds the folder of "dice" at the commit the cloud runs, built on @starkeep/app-client 0.16.0 or later
  When the cloud operator updates the platform
  Then "dice" answers on "dice.cloud.example.com"
  And members who open "dice" at "https://cloud.example.com/apps/dice/" land there
```

```gherkin
@cloud
Scenario: [APP-LIFE-295] A cloud operator who sets up or removes a custom domain finds that apps follow the new default unless the operator chose their address
  # Intent: unclear F100
  # (metadata lines as in scenarios/app-lifecycle.md)
  Given "dice" uses the deployment's default address, and the cloud operator chose an own address for "notes" and the shared address for "chess"
  And this computer holds the folders of "dice" and "notes" at the commits the cloud runs, built on @starkeep/app-client 0.16.0 or later
  When the cloud operator sets up a custom domain, or removes it, and the update finishes
  Then "dice" moves to the new default: its own address under the domain after a setup, the shared cloudfront.net address after a removal
  And "notes" keeps an own address, and "chess" keeps the shared address
```

Answer (owner, 2026-12-13): "Agreed." Option 1 stands.

### F101. Should the platform move an app that cannot sign members in on its own address back to the shared address? — STA-392, Provisional

Problem: Members cannot sign in to cloud Photos, because the 2026-12-13 update moved Photos onto its own address with an app client that predates own addresses.

Answer: (owner, 2026-12-13) "Moving might be undesirable for the user. It should warn in this case and ask the user whether moving back to the shared address is desired (default: no)"

The request forbids moving such an app onto its own address. Photos already answers there, and other deployments may hold apps in the same state. A move back costs members nothing they have today, since sign-in fails on the own address, and the cloud forwards bookmarks of the own address to the shared address (APP-LIFE-310).

- Option 1: The next platform update or app update moves such an app back to the shared address and names it, when this computer can check the app's code. The cloud operator's stored choice stays.
- Option 2: Leave the app on its own address and print a warning that names the fix. Members stay locked out until the operator acts.
- Recommendation: Option 1, because members regain sign-in without a step from the operator.
- Scope: Provisional. Option 2 drops one branch in the platform's sync and the install, and changes APP-LIFE-342's outcome.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario: [APP-LIFE-342] A cloud operator whose app cannot sign members in on its own address finds it back on the shared address after the next update
  # Intent: unclear F101
  # Result: no test yet
  Given "photos" answers on "photos.cloud.example.com", and the cloud operator never chose its address
  And "photos" is built on @starkeep/app-client 0.12.0, and this computer holds its folder at the commit the cloud runs
  When the cloud operator updates the platform, or updates "photos" in the cloud
  Then the output says "photos moved to the shared address: its @starkeep/app-client 0.12.0 cannot sign members in on an own address. Rebuild it on 0.16.0 or later."
  And a member who opens "https://photos.cloud.example.com/apps/photos/" lands on "https://cloud.example.com/apps/photos/" and can sign in there
```

Answer (owner, 2026-12-13): "Moving might be undesirable for the user. It should warn in this case and ask the user whether moving back to the shared address is desired (default: no)." The command warns and asks, with No as the default. Without a terminal to ask, the app stays on its own address, and the warning names the command that moves it back. APP-LIFE-342 changes to this behaviour.
