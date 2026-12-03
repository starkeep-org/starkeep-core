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

The release adds a permission to the bootstrap stack. Run both commands below with AWS credentials for the deployment's account in your terminal. Without them, `starkeep update --all` skips the bootstrap check and redeploys the cloud on the old bootstrap stack. Run:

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

If the zone already holds a record at `*.cloud.example.com` that the cloud did not create, the update leaves the record alone and every app stays on the shared address. Admin's Custom Domain section names the record. To give apps their own addresses, remove the record, then press "Update cloud" in that section, or run the cloud data server install again:

```sh
starkeep setup --cloud --domain cloud.example.com
```

### 4. A domain hosted at another DNS provider

The cloud needs a second update, and one new record at your DNS provider.

1. Add a CNAME record from `*.cloud.example.com` to the cloud's cloudfront.net name. Admin's Custom Domain section shows the record. The existing validation record covers the new certificate too, so you add no second validation record.
2. The platform update in step 2 requests the new certificate. ACM issues it within minutes, because the validation record is already in place. Until then, the cloud keeps its old certificate.
3. A few minutes later, run the cloud data server install again. `starkeep update` skips the install when the cloud already runs this release, so use:

   ```sh
   starkeep setup --cloud --domain cloud.example.com
   ```

   The install attaches the new certificate and moves every app whose address you never chose to its own address. If the install's output says the certificate awaits validation, the cloud keeps the old certificate; wait a few minutes and run the install again.

Until the CNAME record points at the cloud, every app stays on the shared address.

## Choosing an app's address

An app follows the deployment's default unless you choose its address. To keep an app on the shared address, run:

```sh
starkeep update <app> --cloud --shared-address
```

`--own-address` gives the app its own address again. Admin's cloud app menu offers "Turn on own address" and "Turn off own address". A move redeploys nothing.
