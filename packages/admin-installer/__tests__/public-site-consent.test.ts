/**
 * The words both install dialogs show for an app's public site.
 * `consent-cli-parity.test.tsx` in admin-web holds the dialog to them.
 */
import { describe, it, expect } from "vitest";
import { publicSiteConsent } from "../src/consent-text";

describe("publicSiteConsent", () => {
  // SITES-007, SITES-023
  it("names the site's address and that anyone may read it without signing in", () => {
    expect(
      publicSiteConsent({
        id: "blog",
        name: "Blog",
        infraRequirements: { publicSite: { bundleDir: "site" } },
      }),
    ).toBe(
      "When installed in the cloud, Blog publishes a website at /sites/blog/ that anyone on the internet can read without signing in.",
    );
  });

  // SITES-030
  it("says that a site without its sandbox can reach the person's other apps", () => {
    const words = (sandbox?: boolean) =>
      publicSiteConsent({
        id: "blog",
        name: "Blog",
        infraRequirements: { publicSite: { bundleDir: "site", sandbox } },
      });
    expect(words(false)).toBe(
      "When installed in the cloud, Blog publishes a website at /sites/blog/ that anyone on the internet can read without signing in. " +
        "The website turns off its sandbox, so its scripts can act as you in your other cloud apps when you open it while signed in.",
    );
    expect(words(true)).not.toContain("sandbox");
    expect(words()).not.toContain("sandbox");
  });

  it("says nothing for an app without a site", () => {
    expect(publicSiteConsent({ id: "blog", infraRequirements: {} })).toBeNull();
  });
});
