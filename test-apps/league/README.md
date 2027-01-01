# League, the fixture app for app shared data

All users of League keep one list of results and one list of todos. The member
who added a result changes it, and an admin may also delete it. Every member
changes and deletes every todo, and attaches a file to a todo or removes it.

The page offers "Change" and "Delete" on every entry, also on another member's
result. The refusal therefore comes from Starkeep and not from a hidden button.

League runs in the cloud only, because app shared data lives there. Probe covers
everything else that the platform offers an app.

## Try it without a cloud

```sh
pnpm turbo run build --filter=@starkeep/league-app^...
pnpm --filter @starkeep/league-app dev
```

The command prints one address each for Sam, Kim and Alex, who is an admin. All
three share the entries and files of `createFakeSharedData` from `@starkeep/testkit`, a
stand-in for the cloud. The entries and files disappear when the command ends.

## How it runs

`src/app.ts` holds the routes and asks its caller who is signed in.
`src/static-handler.ts` answers from the session cookie in the cloud, and
`src/dev.ts` names a fixed person for each address. `assets/_static/league.js`
is the script of the page. `pnpm bundle` writes the zip file that a cloud
install uploads.
