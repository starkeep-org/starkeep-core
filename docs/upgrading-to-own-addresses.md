# Upgrading a cloud to own app addresses

This release gives each cloud app on a custom domain its own address. For example, Photos moves from `cloud.example.com/apps/photos/` to `photos.cloud.example.com/apps/photos/`. An app on its own address keeps its browser data apart from every other app's. A deployment without a custom domain keeps every app on the shared address, and its upgrade needs only the first two steps.

## What changes for members

- Each member signs in once more in each browser, for each app that moves to its own address.
- Settings an app keeps in the browser, such as a view or a sort order, stay on the old address. The app starts with its defaults on the new address.
- Bookmarks and links to the old address keep working. The cloud forwards them to the app's own address, on the custom domain and on the cloudfront.net address alike.
- A signed file link opens only on the cloud's main address.

Tell members before the upgrade, so the extra sign-in does not surprise them.

## Steps

### 1. Update the bootstrap stack

The release adds permissions to the bootstrap stack. Run both commands below with AWS credentials for the deployment's account in your terminal. Without them, `starkeep update --all` skips the bootstrap check and redeploys the cloud on the old bootstrap stack. Run:

```sh
starkeep update --all
```

The command stops before the cloud redeploys and says that a bootstrap update is pending. Then run:

```sh
starkeep update --all --bootstrap
```

### 2. Let the platform update finish

`starkeep update --all --bootstrap` applies the bootstrap update, then redeploys the cloud data server and the apps. A deployment with no custom domain is done after this step.

### 3. A domain in the account's Route53 zone

The platform update requests a new certificate that covers the domain and every name under it, such as `*.cloud.example.com`. The update waits for the certificate, which usually takes a few minutes. The update then writes an A alias record for `*.cloud.example.com` and moves every app whose address you never chose to its own address.

If the zone already holds a record at `*.cloud.example.com` that the cloud did not create, the update leaves the record alone and every app stays on the shared address. `starkeep cloud domain` and Admin's Custom Domain section name the record. To give apps their own addresses, remove the record, then run:

```sh
starkeep cloud domain apply
```

Admin's Custom Domain section offers "Update cloud" for the same step.

If the zone holds a record at one app's name, such as `dice.cloud.example.com`, that app stays on the shared address and the update fails with a message that names the app and the record. The other apps move. Remove the record, then run `starkeep cloud domain apply` again.

### 4. A domain hosted at another DNS provider

The cloud needs a second update, and one new record at your DNS provider.

1. Add a CNAME record from `*.cloud.example.com` to the cloud's cloudfront.net name. `starkeep cloud domain` and Admin's Custom Domain section show the record. The existing validation record covers the new certificate too, so you add no second validation record.
2. The platform update in step 2 requests the new certificate. ACM issues it within minutes, because the validation record is already in place. Until then, the cloud keeps its old certificate. `starkeep cloud domain` shows the certificate's state, and so does Admin's "Check now".
3. Once the certificate is issued, run:

   ```sh
   starkeep cloud domain apply
   ```

   The command updates the cloud, which attaches the new certificate and moves every app whose address you never chose to its own address. Until the certificate is issued, the command says what it waits for and changes nothing. Admin's Custom Domain section offers "Update cloud" for the same step.

Until the CNAME record points at the cloud, every app stays on the shared address. Once it does, `starkeep cloud domain apply` moves the apps.

## Choosing an app's address

An app follows the deployment's default unless you choose its address. To keep an app on the shared address, run:

```sh
starkeep update <app> --cloud --shared-address
```

`--own-address` gives the app its own address again, and `--default-address` returns it to the default. Admin's cloud app menu offers "Turn on own address" and "Turn off own address". A move redeploys nothing. The command finishes once the cloud's edge nearest you serves the new address, usually within seconds. After 2 minutes it stops with a message, and the change still arrives. Members near other edge locations get the change on CloudFront's own schedule, which no test has measured.

The edge keeps the list of web apps and their addresses in two CloudFront functions, which CloudFront limits to 10 KB each. Every web app takes room in the list, on its own address or on the shared one, and the installer keeps room for each app to move. The list fits at least 23 apps, even with the longest ids, and about 110 with 8-character ids. When it has no room, the install of another web app stops before it changes anything. The message says that this limit was anticipated, and asks you to contact the maintainer or file an issue at https://github.com/starkeep-org/starkeep-core/issues so the maintainers can resolve it. As a quick workaround, uninstall a web app.

## Apps on an older app client

An app signs members in on its own address only when it is built on `@starkeep/app-client` 0.16.0 or later. The platform reads the version from the app's folder on the computer that runs the update.

- An install or update keeps an app on an older app client on the shared address, and says why. A request for its own address fails.
- A platform update or an address move checks only apps whose folder on this computer holds the commit the cloud runs, without uncommitted changes. Any other app stays on the shared address until `starkeep update <app> --cloud` checks its code.
- An app that already answers on its own address with an older app client stays there. The update warns, and at a terminal asks whether to move the app to the shared address. The answer defaults to no.

## A cloud that already has own addresses

Clouds that took the first release of own addresses kept the list of own addresses in a CloudFront key value store, `<prefix>-own-addresses`. Every call to a key value store's API costs money. The current release keeps the list in the edge's functions instead and removes the store.

1. Run `starkeep update --all`, then `starkeep update --all --bootstrap` when the command says that a bootstrap update is pending. The bootstrap update lets app installs write the new list.
2. The platform update reads each app's address from the cloud's database, and the time of each move from the last 30 days from the edge itself. It then deploys the edge with the list in its functions and deletes the store. The deletion makes two calls to the store's API, once per cloud.
3. If the update stops because an app's address answered with a server error, fix the app or uninstall it, then run the update again.

Every app keeps its address, and a member who moved an app's waiting changes within 30 days of its move can still move them. Until the platform update runs, installing a web app or moving an app between addresses stops with "This cloud predates the current own addresses. Update the platform first: starkeep update --all."
