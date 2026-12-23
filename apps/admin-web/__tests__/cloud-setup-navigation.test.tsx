/**
 * @vitest-environment jsdom
 *
 * Where the cloud-setup wizard sends the operator when the deploy finishes.
 *
 * The wizard's last act is a navigation to the dashboard, and it is the one
 * piece of programmatic navigation in the app — everything else is a `<Link>`.
 * Nothing else would notice if the call were dropped: the operator would finish
 * a ten-minute deploy and be left staring at the wizard.
 *
 * The navigation is asserted by *arriving* rather than by spying on a router.
 * The wizard is mounted inside the app's real route table, so a working
 * redirect renders the dashboard and a broken one does not — which is the thing
 * the operator experiences, and which survives the router being replaced again.
 *
 * Getting there means driving the whole last step, so this file also covers the
 * two-pass deploy: the cloud-data-server pass, the Drive pass, and the single
 * daemon restart afterwards.
 */
import type { BootstrapVersion } from "@starkeep/aws-bootstrap";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { App } from "../src/App";
import { CloudSetupWizard } from "../src/components/CloudSetupWizard";
import { assertNotBackward } from "@starkeep/admin-installer/operations/deploy-guard";

/**
 * The admin session as admin-web's server reports it. The server holds the
 * session in a file and ignores one from another pool or client, so the stub
 * answers signed in only while the config still names the pool and client
 * the session came from.
 */
const admin = { signedIn: true, email: "operator@example.com" };
const SESSION_POOL = { userPoolId: "us-east-2_abc123", userPoolClientId: "client" };
let currentConfig: Record<string, unknown> | null = null;

function adminSessionAnswer(): Response {
  const matches =
    currentConfig?.userPoolId === SESSION_POOL.userPoolId &&
    currentConfig?.userPoolClientId === SESSION_POOL.userPoolClientId;
  const signedIn = admin.signedIn && matches;
  return Response.json({
    signedIn,
    email: signedIn ? admin.email : null,
    sub: signedIn ? "sub-admin" : null,
    expiresAt: null,
    browserSignIn: { available: true },
  });
}

// The template generator is real; the spy records what step 1 asked it for.
type TemplateInput = {
  stackPrefix?: string;
  deploymentName: string;
  adminEmail?: string;
  emailCanChange?: boolean;
  version: BootstrapVersion;
};
const generatedFor: TemplateInput[] = [];
vi.mock("@starkeep/aws-bootstrap", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@starkeep/aws-bootstrap")>();
  return {
    ...actual,
    generateBootstrapTemplate: (input: TemplateInput) => {
      generatedFor.push(input);
      return actual.generateBootstrapTemplate(input);
    },
  };
});

const DEPLOYED_CONFIG = {
  stackPrefix: "sktest",
  stage: "sktest",
  deploymentName: "Test Library",
  userPoolId: "us-east-2_abc123",
  userPoolClientId: "client",
  deviceUserPoolClientId: "deviceclient",
  cognitoDomain: "sktest-123456789012.auth.us-east-2.amazoncognito.com",
  identityPoolId: "us-east-2:12345678-1234-1234-1234-123456789012",
  s3Bucket: "sktest-files",
  auroraEndpoint: "abc.dsql.us-east-2.on.aws",
  apiGatewayUrl: "https://gw.execute-api.us-east-2.amazonaws.com",
};

/** A config that holds the four outputs step 2 asks for, and nothing deployed yet. */
const SIGN_IN_ONLY_CONFIG = {
  stackPrefix: DEPLOYED_CONFIG.stackPrefix,
  stage: DEPLOYED_CONFIG.stage,
  deploymentName: DEPLOYED_CONFIG.deploymentName,
  userPoolId: DEPLOYED_CONFIG.userPoolId,
  userPoolClientId: DEPLOYED_CONFIG.userPoolClientId,
  identityPoolId: DEPLOYED_CONFIG.identityPoolId,
  cognitoDomain: DEPLOYED_CONFIG.cognitoDomain,
};

/** What the pool answers for the two outputs the wizard looks up after sign-in. */
const LOOKED_UP = {
  deviceUserPoolClientId: DEPLOYED_CONFIG.deviceUserPoolClientId,
  cognitoDomain: DEPLOYED_CONFIG.cognitoDomain,
};

/** One SSE pass, as the route serves it: some log lines, then a terminal event. */
function sseResponse(event: string, data: unknown, logLines: string[] = []): Response {
  const frames = [
    ...logLines.map((line) => `data: ${JSON.stringify(line)}\n\n`),
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
  ].join("");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

const DEPLOY_OUTPUTS = {
  bucketName: "sktest-files",
  auroraHostname: "abc.dsql.us-east-2.on.aws",
  apiGatewayUrl: "https://gw.execute-api.us-east-2.amazonaws.com",
  publicBaseUrl: "https://d111.cloudfront.net",
};

let calls: string[];

function stubFetch(over: Partial<Record<string, () => Response>> = {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    for (const [match, make] of Object.entries(over)) {
      if (url.includes(match)) return make!();
    }
    if (url.includes("/api/admin-session/sign-out")) {
      admin.signedIn = false;
      return Response.json({ revoked: true });
    }
    if (url.includes("/api/admin-session")) return adminSessionAnswer();
    if (url.includes("/api/config")) {
      currentConfig = DEPLOYED_CONFIG;
      return Response.json({ config: DEPLOYED_CONFIG });
    }
    if (url.includes("/api/runtime-config")) {
      return Response.json({
        localDataServerUrl: "http://127.0.0.1:9820",
        driveUrl: "http://localhost:9830",
      });
    }
    if (url.includes("/api/cloud-data-server/install")) {
      return sseResponse("done", DEPLOY_OUTPUTS, ["Creating DSQL cluster…"]);
    }
    if (url.includes("/api/drive/install")) return sseResponse("done", {}, ["Creating role…"]);
    if (url.includes("/api/exec/daemon")) return Response.json({ restarted: true });
    if (url.includes("/api/cognito-outputs")) return Response.json(LOOKED_UP);
    // The cloud and the local data server, neither reachable from a test.
    throw new TypeError("fetch failed");
  });
}

/**
 * A config that starts as `initial` and keeps whatever the wizard saves into
 * it, so a step that saves sees its own values on the next read. Returns the
 * saved patches, in order.
 */
function statefulConfig(
  initial: Record<string, unknown> | null,
  over: Partial<Record<string, () => Response>> = {},
): Array<Record<string, unknown>> {
  let saved = initial;
  currentConfig = saved;
  const patches: Array<Record<string, unknown>> = [];
  const base = stubFetch({
    "/api/config": () => {
      currentConfig = saved;
      return Response.json({ config: saved });
    },
    ...over,
  });
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH" && String(input).includes("/api/config")) {
      const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
      patches.push(patch);
      saved = { ...saved, ...patch };
      currentConfig = saved;
      return Promise.resolve(Response.json({ config: saved }));
    }
    return base(input);
  });
  return patches;
}

/** Radix's Select reaches for pointer capture and scrolling, which jsdom lacks. */
function supportRadixSelect(): void {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = () => {};
}

beforeEach(() => {
  calls = [];
  localStorage.clear();
  admin.signedIn = true;
  currentConfig = DEPLOYED_CONFIG;
  vi.stubGlobal("fetch", stubFetch());
});

/** The sign-in step's way to the managed login page, for a signed-out admin. */
function signInLink(): HTMLAnchorElement {
  return screen.getByRole("link", { name: "Open the sign-in page" }) as HTMLAnchorElement;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/**
 * Mount the app at /cloud-setup and wait for the wizard to resume onto the
 * deploy step. The whole route table is mounted, so the redirect at the end has
 * somewhere real to go.
 */
async function renderAtDeployStep() {
  render(
    <MemoryRouter initialEntries={["/cloud-setup"]}>
      <App />
    </MemoryRouter>,
  );
  expect(
    await screen.findByRole("heading", { name: "Deploy Starkeep cloud" }, { timeout: 5_000 }),
  ).toBeTruthy();
}

/**
 * The wizard alone, with an `onComplete` handler — the embedded shape, where the
 * host decides what "done" means instead of the wizard navigating.
 */
async function renderEmbedded(onComplete: () => void) {
  render(
    <MemoryRouter initialEntries={["/cloud-setup"]}>
      <CloudSetupWizard onComplete={onComplete} />
    </MemoryRouter>,
  );
  expect(
    await screen.findByRole("heading", { name: "Deploy Starkeep cloud" }, { timeout: 5_000 }),
  ).toBeTruthy();
}

describe("resuming onto the last step", () => {
  it("lands on the deploy step when the config and the session are both complete", async () => {
    await renderAtDeployStep();
    // Steps 1–4 all leave evidence behind; the wizard reads it rather than
    // making the operator walk them again.
    expect(screen.queryByRole("heading", { name: "Bootstrap Stack" })).toBeNull();
  });

  it("asks for the four outputs sign-in uses", async () => {
    const user = userEvent.setup();
    await renderAtDeployStep();
    await user.click(screen.getByRole("button", { name: "Stack outputs" }));

    expect(await screen.findByLabelText("UserPoolId")).toBeTruthy();
    expect(screen.getByLabelText("UserPoolClientId")).toBeTruthy();
    expect(screen.getByLabelText("IdentityPoolId")).toBeTruthy();
    // The admin signs in on the managed login page, which lives on this domain.
    expect(screen.getByLabelText("CognitoDomain")).toBeTruthy();
    expect(screen.queryByLabelText("DeviceUserPoolClientId")).toBeNull();
  });
});

/**
 * Step 2 asks for the four outputs sign-in uses. The wizard reads the device
 * client from the pool after every sign-in, so a config without it fills
 * itself in instead of reopening step 2.
 */
describe("the outputs the wizard looks up", () => {
  it("fills in missing outputs once the session resumes, and lands on the deploy step", async () => {
    const { deviceUserPoolClientId: _d, ...older } = DEPLOYED_CONFIG;
    const patches = statefulConfig(older);
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("heading", { name: "Deploy Starkeep cloud" }, { timeout: 5_000 }),
    ).toBeTruthy();
    expect(patches).toEqual([LOOKED_UP]);
    expect(screen.queryByText(/Looking up/)).toBeNull();
    expect((screen.getByRole("button", { name: /Redeploy/ }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("saves nothing when the config already holds what the pool answers", async () => {
    const patches = statefulConfig(DEPLOYED_CONFIG);
    await renderAtDeployStep();
    expect(calls.filter((u) => u.includes("/api/cognito-outputs"))).toHaveLength(1);
    expect(patches).toEqual([]);
  });

  it("blocks the deploy and says why when the lookup fails, then retries", async () => {
    const { deviceUserPoolClientId: _d, ...older } = DEPLOYED_CONFIG;
    let fail = true;
    let saved: Record<string, unknown> = older;
    const base = stubFetch({
      "/api/config": () => Response.json({ config: saved }),
      "/api/cognito-outputs": () =>
        fail
          ? Response.json(
              { error: "The user pool has no app client named sktest-devices." },
              { status: 404 },
            )
          : Response.json(LOOKED_UP),
    });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH" && String(input).includes("/api/config")) {
        saved = { ...saved, ...(JSON.parse(String(init.body)) as Record<string, unknown>) };
        return Promise.resolve(Response.json({ config: saved }));
      }
      return base(input);
    });
    const user = userEvent.setup();
    await renderAtDeployStep();

    expect(screen.getByText(/no app client named sktest-devices/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /Redeploy/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    fail = false;
    await user.click(screen.getByRole("button", { name: "Look up again" }));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: /Redeploy/ }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(screen.queryByText(/no app client/)).toBeNull();
  });

  it("says so when saving the looked-up outputs fails, then retries", async () => {
    let saveFails = true;
    let saved: Record<string, unknown> = SIGN_IN_ONLY_CONFIG;
    const base = stubFetch({ "/api/config": () => Response.json({ config: saved }) });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH" && String(input).includes("/api/config")) {
        if (saveFails) return Promise.resolve(new Response("disk full", { status: 500 }));
        saved = { ...saved, ...(JSON.parse(String(init.body)) as Record<string, unknown>) };
        return Promise.resolve(Response.json({ config: saved }));
      }
      return base(input);
    });
    const user = userEvent.setup();
    await renderAtDeployStep();
    const deploy = () =>
      screen.getByRole("button", { name: "Deploy Starkeep cloud" }) as HTMLButtonElement;

    expect(screen.getByText(/Saving the looked-up outputs .* failed/)).toBeTruthy();
    expect(deploy().disabled).toBe(true);

    saveFails = false;
    await user.click(screen.getByRole("button", { name: "Look up again" }));
    await waitFor(() => expect(deploy().disabled).toBe(false));
    expect(screen.queryByText(/Saving the looked-up outputs/)).toBeNull();
  });

  it("shows a running lookup as a wait in place of the last error", async () => {
    let lookups = 0;
    let answer: (res: Response) => void = () => {};
    const patches = statefulConfig(SIGN_IN_ONLY_CONFIG);
    const stateful = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/cognito-outputs")) {
        lookups += 1;
        if (lookups === 1) {
          return Promise.resolve(
            Response.json({ error: "TooManyRequestsException" }, { status: 500 }),
          );
        }
        return new Promise<Response>((resolve) => (answer = resolve));
      }
      return stateful(input, init);
    });
    const user = userEvent.setup();
    await renderAtDeployStep();
    const deploy = () =>
      screen.getByRole("button", { name: "Deploy Starkeep cloud" }) as HTMLButtonElement;
    expect(screen.getByText("TooManyRequestsException")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Look up again" }));

    expect(await screen.findByText(/Looking up the stack's device client/)).toBeTruthy();
    expect(screen.queryByText("TooManyRequestsException")).toBeNull();
    expect(screen.queryByRole("button", { name: "Look up again" })).toBeNull();
    expect(deploy().disabled).toBe(true);

    answer(Response.json(LOOKED_UP));
    await waitFor(() => expect(deploy().disabled).toBe(false));
    expect(screen.queryByText(/Looking up/)).toBeNull();
    expect(patches).toEqual([LOOKED_UP]);
  });

  it("clears the looked-up outputs when the user pool changes", async () => {
    const patches = statefulConfig({
      ...DEPLOYED_CONFIG,
      s3Bucket: undefined,
      auroraEndpoint: undefined,
      apiGatewayUrl: undefined,
    });
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );
    await user.click(
      await screen.findByRole("button", { name: "Stack outputs" }, { timeout: 5_000 }),
    );
    const userPoolId = await screen.findByLabelText("UserPoolId");
    await user.clear(userPoolId);
    await user.type(userPoolId, "us-east-2_other1");
    await user.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("heading", { name: "Sign In" })).toBeTruthy();
    expect(patches.at(-1)).toMatchObject({
      userPoolId: "us-east-2_other1",
      deviceUserPoolClientId: null,
    });
  });

  it("holds a first deploy until the lookup succeeds, then deploys", async () => {
    let fail = true;
    statefulConfig(SIGN_IN_ONLY_CONFIG, {
      "/api/cognito-outputs": () =>
        fail
          ? Response.json({ error: "The user pool has no managed login domain." }, { status: 404 })
          : Response.json(LOOKED_UP),
    });
    const user = userEvent.setup();
    await renderAtDeployStep();
    const deploy = () =>
      screen.getByRole("button", { name: "Deploy Starkeep cloud" }) as HTMLButtonElement;

    expect(screen.getByText(/no managed login domain/)).toBeTruthy();
    expect(deploy().disabled).toBe(true);

    fail = false;
    await user.click(screen.getByRole("button", { name: "Look up again" }));
    await waitFor(() => expect(deploy().disabled).toBe(false));
    await user.click(deploy());

    expect(
      await screen.findByRole("button", { name: /Continue/ }, { timeout: 5_000 }),
    ).toBeTruthy();
    expect(calls.filter((u) => u.includes("/api/cloud-data-server/install"))).toHaveLength(1);
  });
});

describe("the deploy, end to end", () => {
  it("runs both passes, restarts the daemon once, then offers Continue", async () => {
    const user = userEvent.setup();
    await renderAtDeployStep();

    await user.click(screen.getByRole("button", { name: /Redeploy/ }));

    const cont = await screen.findByRole("button", { name: /Continue/ }, { timeout: 5_000 });
    expect(cont).toBeTruthy();

    const installs = calls.filter((u) => u.includes("/install"));
    expect(installs.filter((u) => u.includes("cloud-data-server"))).toHaveLength(1);
    expect(installs.filter((u) => u.includes("drive"))).toHaveLength(1);
    expect(installs.indexOf(installs.find((u) => u.includes("cloud-data-server"))!)).toBe(0);
    // One restart, after the whole deploy — not one per pass, which raced the
    // next pass's credential refresh and booted the daemon against a
    // half-provisioned cloud.
    expect(calls.filter((u) => u.includes("/api/exec/daemon"))).toHaveLength(1);
  });

  it("shows the installer's own log lines while it runs", async () => {
    const user = userEvent.setup();
    await renderAtDeployStep();
    await user.click(screen.getByRole("button", { name: /Redeploy/ }));
    // One `<pre>` holding the joined log, which is why these are substring
    // matches rather than whole-element ones.
    expect(await screen.findByText(/── Deploying cloud-data-server ──/)).toBeTruthy();
    expect(await screen.findByText(/Creating DSQL cluster…/)).toBeTruthy();
    expect(await screen.findByText(/── Deploying Starkeep Drive ──/)).toBeTruthy();
    expect(await screen.findByText(/Creating role…/)).toBeTruthy();
    expect(
      await screen.findByText(/\[Restarted local-data-server to apply new cloud config\]/),
    ).toBeTruthy();
  });
});

describe("what Continue does", () => {
  it("sends the operator to the dashboard", async () => {
    const user = userEvent.setup();
    await renderAtDeployStep();
    await user.click(screen.getByRole("button", { name: /Redeploy/ }));
    await user.click(await screen.findByRole("button", { name: /Continue/ }, { timeout: 5_000 }));
    expect(await screen.findByRole("heading", { name: "Local" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Cloud Setup" })).toBeNull();
  });

  it("defers to an onComplete prop when the wizard is embedded", async () => {
    const onComplete = vi.fn();
    const user = userEvent.setup();
    await renderEmbedded(onComplete);
    await user.click(screen.getByRole("button", { name: /Redeploy/ }));
    await user.click(await screen.findByRole("button", { name: /Continue/ }, { timeout: 5_000 }));
    await waitFor(() => expect(onComplete).toHaveBeenCalled());
  });
});

describe("a deploy that fails", () => {
  it("offers a retry and navigates nowhere", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        "/api/cloud-data-server/install": () =>
          sseResponse("error", { message: "resource already exists" }),
      }),
    );
    const user = userEvent.setup();
    await renderAtDeployStep();
    await user.click(screen.getByRole("button", { name: /Redeploy/ }));

    expect(await screen.findByRole("button", { name: /Retry install/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Continue/ })).toBeNull();
    // Still on the wizard: a failed deploy navigates nowhere.
    expect(screen.getByRole("heading", { name: "Cloud Setup" })).toBeTruthy();
    // The Drive pass must not have run against a cloud that is not there.
    expect(calls.filter((u) => u.includes("/api/drive/install"))).toHaveLength(0);
  });

  it("sends the operator back to sign-in when the session was the problem", async () => {
    // The installer reports EXPIRED_TOKEN, and the remedy is to sign in again —
    // not to retry with the same rejected credentials.
    vi.stubGlobal(
      "fetch",
      stubFetch({
        "/api/cloud-data-server/install": () =>
          sseResponse("error", { message: "session expired", code: "EXPIRED_TOKEN" }),
      }),
    );
    const user = userEvent.setup();
    await renderAtDeployStep();
    await user.click(screen.getByRole("button", { name: /Redeploy/ }));

    await user.click(await screen.findByRole("button", { name: /Sign in again/ }));
    expect(await screen.findByRole("heading", { name: "Sign In" })).toBeTruthy();
    // The way to the sign-in page, not the signed-in view, which carries the same heading.
    expect(signInLink()).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Cloud Setup" })).toBeTruthy();
  });
});

/**
 * A computer that holds an older Starkeep than the cloud runs. The deploy
 * route answers as the installer's backward-deploy guard does today
 * (`deploy-guard.ts`): it refuses, because the cloud runs commits this
 * checkout lacks.
 */
describe("a deploy that would roll the cloud back", () => {
  // STA-170: the wizard shows the deploy guard's refusal as an error, with no way to confirm.
  it.fails(
    "says the deploy would roll the cloud back to an older version, and asks before deploying (CLOUD-SETUP-142)",
    async () => {
      let refusal = "";
      try {
        assertNotBackward(
          {
            kind: "backward",
            recorded: "c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00",
            dirty: false,
            missing: [
              { commit: "c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00", subject: "Add backups" },
            ],
          },
          "The cloud data server",
          "`starkeep update --platform --force`",
        );
      } catch (err) {
        refusal = (err as Error).message;
      }
      expect(refusal).not.toBe("");
      statefulConfig(
        { ...SIGN_IN_ONLY_CONFIG, ...LOOKED_UP },
        {
          "/api/cloud-data-server/install": () =>
            sseResponse("error", { message: refusal, code: "DEPLOY_BACKWARD" }),
        },
      );
      // The operator declines, wherever the wizard asks.
      const confirm = vi.fn(() => false);
      vi.stubGlobal("confirm", confirm);
      const user = userEvent.setup();
      await renderAtDeployStep();

      await user.click(screen.getByRole("button", { name: "Deploy Starkeep cloud" }));

      await waitFor(() =>
        expect(document.body.textContent).toMatch(
          /\b(?:older version|roll(?:s|ing)? (?:the cloud |it )?back)\b/i,
        ),
      );
      const asks =
        confirm.mock.calls.length > 0 ||
        screen.queryByRole("button", {
          name: /\b(?:confirm|roll back|deploy anyway|deploy older)\b/i,
        }) !== null;
      expect(asks).toBe(true);
      // Nothing went on to deploy without the operator's yes.
      expect(calls.filter((u) => u.includes("/api/drive/install"))).toHaveLength(0);
    },
  );
});

/**
 * A live session proves an admin exists, so the wizard never sends that admin
 * through sign-in again just for revisiting an earlier step. The session ends
 * only when the Cognito IDs it belongs to change, or when the admin chooses to
 * switch accounts.
 */
describe("the session across steps", () => {
  it("skips sign-in after the operator revisits the stack outputs", async () => {
    const user = userEvent.setup();
    await renderAtDeployStep();

    await user.click(screen.getByRole("button", { name: "Stack outputs" }));
    await user.click(await screen.findByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("heading", { name: "Deploy Starkeep cloud" })).toBeTruthy();
  });

  it("asks for sign-in again when the app client changes", async () => {
    statefulConfig(DEPLOYED_CONFIG);
    const user = userEvent.setup();
    await renderAtDeployStep();

    await user.click(screen.getByRole("button", { name: "Stack outputs" }));
    const clientId = await screen.findByLabelText("UserPoolClientId");
    await user.clear(clientId);
    await user.type(clientId, "otherclient");
    await user.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("heading", { name: "Sign In" })).toBeTruthy();
    // The session belongs to the old client, so the server reports none.
    expect(await screen.findByRole("link", { name: "Open the sign-in page" })).toBeTruthy();
  });

  it("shows the signed-in admin on the sign-in step and lets the admin switch accounts", async () => {
    const user = userEvent.setup();
    await renderAtDeployStep();

    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("operator@example.com")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Sign in with a different account" }));
    // The session ends for admin-web and the CLI alike, then the page opens.
    await waitFor(() =>
      expect(calls.some((u) => u.includes("/api/admin-session/sign-out"))).toBe(true),
    );
  });
});

/**
 * Step 1 asks for the first admin's email only for a new deployment, and the
 * downloaded template carries it as the `AdminEmail` default. A re-download for
 * an existing stack carries no email, because a different email reaching a
 * stack update would replace the first admin.
 */
describe("the admin email on step 1", () => {
  beforeEach(() => {
    generatedFor.length = 0;
    // The download goes through an object URL, which jsdom does not implement.
    URL.createObjectURL = vi.fn(() => "blob:template");
    URL.revokeObjectURL = vi.fn();
    supportRadixSelect();
  });

  it("requires a valid email before a new deployment's download", async () => {
    statefulConfig(null);
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole("combobox", {}, { timeout: 5_000 }));
    await user.click(await screen.findByRole("option", { name: /us-east-1/ }));
    const download = screen.getByRole("button", { name: "Download bootstrap template" });
    expect((download as HTMLButtonElement).disabled).toBe(true);
    await user.type(screen.getByLabelText("Deployment name"), "Test Library");

    const email = screen.getByLabelText("Email address for your new Starkeep account");
    await user.type(email, "operator");
    expect((download as HTMLButtonElement).disabled).toBe(true);
    await user.type(email, "@example.com");
    expect((download as HTMLButtonElement).disabled).toBe(false);

    await user.click(download);
    expect(generatedFor.at(-1)).toEqual({
      stackPrefix: "starkeep",
      deploymentName: "Test Library",
      adminEmail: "operator@example.com",
      emailCanChange: true,
      version: 2,
    });

    await user.click(screen.getByRole("button", { name: "Stack is deployed — Continue" }));
    await user.type(await screen.findByLabelText("IdentityPoolId"), DEPLOYED_CONFIG.identityPoolId);
    await user.type(screen.getByLabelText("UserPoolClientId"), DEPLOYED_CONFIG.userPoolClientId);
    await user.type(screen.getByLabelText("UserPoolId"), DEPLOYED_CONFIG.userPoolId);
    await user.type(screen.getByLabelText("CognitoDomain"), DEPLOYED_CONFIG.cognitoDomain);
    await user.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("heading", { name: "Sign In" })).toBeTruthy();
  });

  it("asks for no email when the config already holds a deployment, and bakes none in", async () => {
    const user = userEvent.setup();
    await renderAtDeployStep();

    await user.click(screen.getByRole("button", { name: "Bootstrap stack" }));
    expect(screen.queryByLabelText("Email address for your new Starkeep account")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Download bootstrap template" }));
    expect(generatedFor.at(-1)).toEqual({
      stackPrefix: "sktest",
      deploymentName: "Test Library",
      adminEmail: undefined,
      // The stack keeps the setting it was created with (STA-474).
      emailCanChange: false,
      // The stack may still serve files under `shared/` (STA-295, R44).
      version: 1,
    });
  });

  it("lets addresses change in a new cloud under another prefix, and not when the prefix returns", async () => {
    const user = userEvent.setup();
    await renderAtDeployStep();
    await user.click(screen.getByRole("button", { name: "Bootstrap stack" }));
    const prefix = screen.getByLabelText("Stack prefix");
    const download = screen.getByRole("button", { name: "Download bootstrap template" });

    await user.type(prefix, "2");
    await user.click(download);
    expect(generatedFor.at(-1)).toMatchObject({ stackPrefix: "sktest2", emailCanChange: true });

    await user.type(prefix, "{Backspace}");
    await user.click(download);
    expect(generatedFor.at(-1)).toMatchObject({ stackPrefix: "sktest", emailCanChange: false });
  });

  it("lets addresses change in a new cloud in another region, and not when the region returns", async () => {
    const user = userEvent.setup();
    await renderAtDeployStep();
    await user.click(screen.getByRole("button", { name: "Bootstrap stack" }));
    const download = screen.getByRole("button", { name: "Download bootstrap template" });

    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: /us-west-2/ }));
    await user.click(download);
    expect(generatedFor.at(-1)).toMatchObject({ stackPrefix: "sktest", emailCanChange: true });

    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: /us-east-2/ }));
    await user.click(download);
    expect(generatedFor.at(-1)).toMatchObject({ stackPrefix: "sktest", emailCanChange: false });
  });

  it("keeps the version that the config records for an existing stack", async () => {
    statefulConfig({ ...DEPLOYED_CONFIG, bootstrapVersion: "2" });
    const user = userEvent.setup();
    await renderAtDeployStep();
    await user.click(screen.getByRole("button", { name: "Bootstrap stack" }));
    await user.click(screen.getByRole("button", { name: "Download bootstrap template" }));
    expect(generatedFor.at(-1)).toMatchObject({ version: 2 });
  });
});

/**
 * A second computer joins the owner's cloud rather than deploying another, so
 * a new deployment's first step points back to the dashboard's join box.
 */
describe("the join notice on step 1", () => {
  it("points a new deployment to the dashboard's join box", async () => {
    statefulConfig(null);
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );
    expect(
      await screen.findByText(/Already deployed Starkeep Cloud from another computer\?/),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "dashboard" }).getAttribute("href")).toBe("/");
  });

  it("leaves the notice off for a config that already holds a deployment", async () => {
    const user = userEvent.setup();
    await renderAtDeployStep();
    await user.click(screen.getByRole("button", { name: "Bootstrap stack" }));
    expect(await screen.findByLabelText("Deployment name")).toBeTruthy();
    expect(screen.queryByText(/Already deployed Starkeep Cloud from another computer/)).toBeNull();
  });
});

/**
 * A new stack prefix on step 1 names a different bootstrap stack, so the
 * outputs saved for the old one no longer apply. The wizard asks first, then
 * clears them, and keeps the deployment name, which the new stack carries too.
 */
describe("changing the stack prefix on step 1", () => {
  async function changePrefix(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await renderAtDeployStep();
    await user.click(screen.getByRole("button", { name: "Bootstrap stack" }));
    const prefix = await screen.findByLabelText("Stack prefix");
    await user.clear(prefix);
    await user.type(prefix, "skother");
    await user.click(screen.getByRole("button", { name: "Stack is deployed — Continue" }));
  }

  it("asks first, then saves the new prefix and the name and clears the outputs", async () => {
    const patches = statefulConfig(DEPLOYED_CONFIG);
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const user = userEvent.setup();

    await changePrefix(user);

    expect(await screen.findByLabelText("UserPoolId")).toBeTruthy();
    expect(confirm).toHaveBeenCalledOnce();
    expect(patches.at(-1)).toMatchObject({
      stackPrefix: "skother",
      stage: "skother",
      deploymentName: DEPLOYED_CONFIG.deploymentName,
      userPoolId: null,
      cognitoDomain: null,
      s3Bucket: null,
      auroraEndpoint: null,
      apiGatewayUrl: null,
    });
  });

  it("saves nothing when the operator cancels", async () => {
    const patches = statefulConfig(DEPLOYED_CONFIG);
    vi.stubGlobal(
      "confirm",
      vi.fn(() => false),
    );
    const user = userEvent.setup();

    await changePrefix(user);

    expect(patches).toEqual([]);
    expect(screen.getByLabelText("Stack prefix")).toBeTruthy();
  });
});

/**
 * Step 1's button that picks up an existing deployment. Its label is still
 * open (CLOUD-SETUP-141), so the lookup takes any button that names an
 * existing deployment or the computer that deployed it, other than the
 * button for a stack deployed just now.
 */
function pickUpButton(): HTMLButtonElement {
  const found = screen
    .getAllByRole("button")
    .find(
      (b) =>
        b.textContent !== "Stack is deployed — Continue" &&
        /\b(existing|deployed (it|the cloud|this)|lost)\b/i.test(b.textContent ?? ""),
    );
  if (!found) throw new Error("Step 1 shows no button that picks up an existing deployment.");
  return found as HTMLButtonElement;
}

/** The text a screen reader reads for `el`: its own text and the text it is described by. */
function readAloud(el: HTMLElement): string {
  const described = (el.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? "");
  return [el.textContent ?? "", el.getAttribute("aria-label") ?? "", ...described].join(" ");
}

/** Mount the wizard on a computer with no cloud, at step 1 with a region, a name and an email. */
async function renderNewDeploymentStep1(user: ReturnType<typeof userEvent.setup>) {
  statefulConfig(null);
  render(
    <MemoryRouter initialEntries={["/cloud-setup"]}>
      <App />
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole("combobox", {}, { timeout: 5_000 }));
  await user.click(await screen.findByRole("option", { name: /us-east-1/ }));
  await user.type(screen.getByLabelText("Deployment name"), "Test Library");
  await user.type(
    screen.getByLabelText("Email address for your new Starkeep account"),
    "operator@example.com",
  );
}

/**
 * The bootstrap stack refuses a prefix outside `^[a-z][a-z0-9-]*$`, so step 1
 * must refuse it first, before the operator downloads a template the stack
 * will reject.
 */
describe("the stack prefix's check on step 1", () => {
  beforeEach(() => {
    supportRadixSelect();
  });

  // STA-167: the wizard checks only that the prefix is not blank.
  it.fails(
    "marks a prefix the stack would refuse as invalid, and holds every way forward (CLOUD-SETUP-140)",
    async () => {
      const user = userEvent.setup();
      await renderNewDeploymentStep1(user);
      const prefix = screen.getByLabelText("Stack prefix") as HTMLInputElement;
      const ways = () => [
        screen.getByRole("button", { name: "Download bootstrap template" }) as HTMLButtonElement,
        screen.getByRole("button", { name: "Stack is deployed — Continue" }) as HTMLButtonElement,
        pickUpButton(),
      ];
      // The default prefix is valid, so every way forward starts enabled.
      expect(ways().map((b) => b.disabled)).toEqual([false, false, false]);

      for (const invalid of ["my_cloud", "my.cloud", "1cloud", "-cloud"]) {
        await user.clear(prefix);
        await user.type(prefix, invalid);
        await user.tab();
        expect(prefix.value).toBe(invalid);
        expect(prefix.getAttribute("aria-invalid"), invalid).toBe("true");
        expect(
          ways().map((b) => b.disabled),
          invalid,
        ).toEqual([true, true, true]);
      }
    },
  );
});

/**
 * Step 1 requires a deployment name, which the template's invitation email
 * and the sign-in page show. A config without one reopens step 1.
 */
describe("the deployment name on step 1", () => {
  beforeEach(() => {
    generatedFor.length = 0;
    supportRadixSelect();
  });

  it("holds both ways forward until the name is filled in, and collapses extra spaces", async () => {
    const patches = statefulConfig(null);
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole("combobox", {}, { timeout: 5_000 }));
    await user.click(await screen.findByRole("option", { name: /us-east-1/ }));
    const signIn = screen.getByRole("button", { name: "Sign in to existing admin account" });
    expect((signIn as HTMLButtonElement).disabled).toBe(true);

    const name = screen.getByLabelText("Deployment name") as HTMLInputElement;
    await user.type(name, "   ");
    expect((signIn as HTMLButtonElement).disabled).toBe(true);
    await user.clear(name);
    await user.type(name, " Koller   Family ");
    expect(name.maxLength).toBe(32);
    await user.click(signIn);

    expect(await screen.findByRole("heading", { name: "Stack Outputs" })).toBeTruthy();
    expect(patches.at(-1)).toMatchObject({ deploymentName: "Koller Family" });
  });

  it("holds the download until the name uses only the allowed characters", async () => {
    statefulConfig(null);
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole("combobox", {}, { timeout: 5_000 }));
    await user.click(await screen.findByRole("option", { name: /us-east-1/ }));
    await user.type(
      screen.getByLabelText("Email address for your new Starkeep account"),
      "operator@example.com",
    );
    const download = screen.getByRole("button", { name: "Download bootstrap template" });
    const signIn = screen.getByRole("button", { name: "Sign in to existing admin account" });
    const name = screen.getByLabelText("Deployment name") as HTMLInputElement;

    for (const invalid of ["Tom & Jerry", "Lab {####}", "Café"]) {
      await user.clear(name);
      await user.type(name, invalid.replace(/[{]/g, "{{"));
      expect(name.value).toBe(invalid);
      expect((download as HTMLButtonElement).disabled).toBe(true);
      expect((signIn as HTMLButtonElement).disabled).toBe(true);
    }

    await user.clear(name);
    await user.type(name, "Koller_Family-2");
    expect((download as HTMLButtonElement).disabled).toBe(false);
    await user.click(download);
    expect(generatedFor.at(-1)).toMatchObject({ deploymentName: "Koller_Family-2" });
  });

  it("reopens step 1 for a stored name that fails validation", async () => {
    statefulConfig({ ...DEPLOYED_CONFIG, deploymentName: "Tom & Jerry" });
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("heading", { name: "Bootstrap Stack" }, { timeout: 5_000 }),
    ).toBeTruthy();
  });

  it("reopens step 1 for a deployment saved before the name existed", async () => {
    const { deploymentName: _n, ...older } = DEPLOYED_CONFIG;
    statefulConfig(older);
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("heading", { name: "Bootstrap Stack" }, { timeout: 5_000 }),
    ).toBeTruthy();
    expect((screen.getByLabelText("Deployment name") as HTMLInputElement).value).toBe("");
  });
});

describe("an operator with an existing deployment and no local config", () => {
  it("signs in to the existing admin account instead of deploying again", async () => {
    supportRadixSelect();
    generatedFor.length = 0;
    const patches = statefulConfig(null);
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("heading", { name: "Bootstrap Stack" }, { timeout: 5_000 }),
    ).toBeTruthy();
    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: /us-east-1/ }));
    // No email needed: the account already exists.
    await user.type(screen.getByLabelText("Deployment name"), "Test Library");
    await user.click(screen.getByRole("button", { name: "Sign in to existing admin account" }));

    expect(await screen.findByRole("heading", { name: "Stack Outputs" })).toBeTruthy();
    expect(patches).toEqual([
      { stackPrefix: "starkeep", stage: "starkeep", deploymentName: "Test Library" },
    ]);
    expect(generatedFor).toEqual([]);
  });

  // STA-168: the button reads "Sign in to existing admin account" and carries no note.
  it.fails(
    "says the pick-up button serves the computer that deployed the cloud, and points another computer to join (CLOUD-SETUP-141)",
    async () => {
      statefulConfig(null);
      render(
        <MemoryRouter initialEntries={["/cloud-setup"]}>
          <App />
        </MemoryRouter>,
      );
      expect(
        await screen.findByRole("heading", { name: "Bootstrap Stack" }, { timeout: 5_000 }),
      ).toBeTruthy();

      const button = pickUpButton();
      expect(readAloud(button)).toMatch(/\bdeployed\b/i);
      expect(readAloud(button)).toMatch(/\blost\b/i);
      // The note sits beside the button: in the button's own group, or as its description.
      const beside = `${button.parentElement?.textContent ?? ""} ${readAloud(button)}`;
      expect(beside).toMatch(/\banother computer\b/i);
      expect(beside).toMatch(/\bjoin\b/i);
    },
  );
});

/**
 * The first-setup path: the admin signs in on the managed login page, which
 * also has the person replace the emailed temporary password, and returns to
 * the wizard. The server keeps the session; the wizard reads it and moves on.
 */
describe("signing in on the wizard", () => {
  beforeEach(() => {
    admin.signedIn = false;
  });

  it("sends the admin to the managed login page, to return to the wizard", async () => {
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("heading", { name: "Sign In" }, { timeout: 5_000 }),
    ).toBeTruthy();
    expect(signInLink().getAttribute("href")).toBe(
      "/auth/start?client=admin&returnTo=%2Fcloud-setup",
    );
    // No page here takes a password.
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it("saves the outputs it looks up once the admin is back from the sign-in page", async () => {
    const patches = statefulConfig(SIGN_IN_ONLY_CONFIG);
    admin.signedIn = true;
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("heading", { name: "Deploy Starkeep cloud" }, { timeout: 5_000 }),
    ).toBeTruthy();
    expect(patches).toEqual([LOOKED_UP]);
    expect(
      (screen.getByRole("button", { name: "Deploy Starkeep cloud" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("completes the sign-in when the lookup fails, and says why on the deploy step", async () => {
    const patches = statefulConfig(SIGN_IN_ONLY_CONFIG, {
      "/api/cognito-outputs": () =>
        Response.json({ error: "AccessDeniedException" }, { status: 500 }),
    });
    admin.signedIn = true;
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("heading", { name: "Deploy Starkeep cloud" }, { timeout: 5_000 }),
    ).toBeTruthy();
    expect(patches).toEqual([]);
    expect(screen.getByText("AccessDeniedException")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Deploy Starkeep cloud" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("shows why a sign-in did not finish, such as an account outside starkeep-admins", async () => {
    const reason = "This account has no admin rights on this cloud. Ask an admin to make you one.";
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );
    window.history.replaceState(null, "", `/cloud-setup?signInError=${encodeURIComponent(reason)}`);
    cleanup();
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    expect(await screen.findByText(new RegExp(reason))).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Deploy Starkeep cloud" })).toBeNull();
    // The notice is read once, so a reload does not show it again.
    expect(window.location.search).toBe("");
  });
});

/**
 * An admin whose session ended looks, to the wizard, like no admin at all. The
 * wizard must offer the sign-in page, not the signed-in view and not a step
 * that needs credentials.
 */
describe("a session that ended", () => {
  beforeEach(() => {
    admin.signedIn = false;
  });

  it("lands on the sign-in step", async () => {
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("heading", { name: "Sign In" }, { timeout: 5_000 }),
    ).toBeTruthy();
    expect(signInLink()).toBeTruthy();
    expect(screen.queryByText(/signed in as an admin/)).toBeNull();
  });

  it("sends the operator from the deploy step to the sign-in step", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/cloud-setup"]}>
        <App />
      </MemoryRouter>,
    );

    await screen.findByRole("heading", { name: "Sign In" }, { timeout: 5_000 });
    // The deployment exists, so the step list still opens the deploy step.
    await user.click(screen.getByRole("button", { name: "Deploy" }));
    await user.click(await screen.findByRole("button", { name: "Go to Sign In" }));

    expect(await screen.findByRole("heading", { name: "Sign In" })).toBeTruthy();
    expect(signInLink()).toBeTruthy();
  });
});

/**
 * A different user pool means a different deployment. The wizard asks before
 * it clears the deploy outputs, and it ends the session, which belongs to the
 * old pool.
 */
describe("changing the user pool after a deploy", () => {
  async function changeUserPool(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await renderAtDeployStep();
    await user.click(screen.getByRole("button", { name: "Stack outputs" }));
    const userPoolId = await screen.findByLabelText("UserPoolId");
    await user.clear(userPoolId);
    await user.type(userPoolId, "us-east-2_other1");
    await user.click(screen.getByRole("button", { name: "Continue" }));
  }

  it("asks first, then clears the deploy outputs and the session", async () => {
    const patches = statefulConfig(DEPLOYED_CONFIG);
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const user = userEvent.setup();

    await changeUserPool(user);

    expect(await screen.findByRole("heading", { name: "Sign In" })).toBeTruthy();
    expect(await screen.findByRole("link", { name: "Open the sign-in page" })).toBeTruthy();
    expect(confirm).toHaveBeenCalledOnce();
    expect(patches.at(-1)).toMatchObject({
      userPoolId: "us-east-2_other1",
      s3Bucket: null,
      auroraEndpoint: null,
      apiGatewayUrl: null,
    });
    // The deploy step is no longer complete, so the step list locks it and shows
    // its number in place of the check mark.
    expect((screen.getByRole("button", { name: /Deploy$/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("changes nothing when the operator cancels", async () => {
    const patches = statefulConfig(DEPLOYED_CONFIG);
    vi.stubGlobal(
      "confirm",
      vi.fn(() => false),
    );
    const user = userEvent.setup();

    await changeUserPool(user);

    expect(patches).toEqual([]);
    expect(screen.getByRole("heading", { name: "Stack Outputs" })).toBeTruthy();
  });
});
