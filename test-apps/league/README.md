# League, the fixture app for app shared data

All users of League keep one list of results and one list of todos. The member
who added a result changes it, and an admin may also delete it. Every member
changes and deletes every todo, and attaches a file to a todo or removes it.

The page offers "Change" and "Delete" on every entry, also on another member's
result. The refusal therefore comes from Starkeep and not from a hidden button.

League runs in the cloud only, because app shared data lives there. Each browser
keeps a copy of both lists, so the page also opens and takes changes without a
connection. Files need a connection. Probe covers everything else that the
platform offers an app.

## Try it without a cloud

```sh
pnpm turbo run build --filter=@starkeep/league-app^...
pnpm --filter @starkeep/league-app dev
```

The command builds the page and prints one address each for Sam, Kim and Alex, who
is an admin. All three share the entries and files of a stand-in for the cloud from
`@starkeep/testkit`. They disappear when the command ends, and each browser then
still holds its copy.

To work without a connection, set the network to "Offline" in the browser's
developer tools and reload the page.

## How it runs

`page/` holds the page. It reads and changes the browser's copy through
`@starkeep/app-client/browser/shared-data`. `src/app.ts` holds the server's routes:
the data proxy, the files of todos, and the same calls for entries as an app without
a copy makes them. `src/static-handler.ts` answers from the session cookie in the
cloud, and `src/dev.ts` names a fixed person for each address. `pnpm bundle` writes
the zip file that a cloud install uploads.
