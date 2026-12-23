/**
 * What the tier-3 journey needs to know about the app it is driving.
 *
 * The journey asserts platform properties — an app installs, its bundle
 * deploys, its routes register, its shell serves, its session gates, its
 * records sync, its app-private table takes a row, its uninstall leaves common
 * data behind. None of those claims is about a particular application, but
 * making any of them requires *an* application, and the details differ: which
 * label keys the manifest declared, what the app-private table is called, which
 * route sits behind the JWT authorizer.
 *
 * This interface is that difference, and nothing more. It carries no
 * assertions: an app describes itself here, and the journey decides what to
 * conclude. Anything an app wants asserted about *itself* goes in `extraSteps`,
 * which runs in that app's own repository against the same live stack.
 */

import type { LdsApp } from "@starkeep/e2e";
import type { AdminSession } from "./installers.js";
import type { AdminCredentials, TestStackConfig } from "./run-state.js";

/** A label key the app declared, as the journey needs to exercise it. */
export interface JourneyLabelKeys {
  /** A valueless key. Exercises the presence half of the reverse label index. */
  readonly flag: string;
  /** A valued key. Exercises the exact-value seek half of the reverse index. */
  readonly valued: string;
}

/** The app-private table the journey writes one row into. */
export interface JourneyAppTable {
  readonly name: string;
  /** A row whose columns the manifest declared. Must include the record-id column. */
  row(recordId: string): Record<string, unknown>;
  /** A value the row write must make readable back out, proving the write landed. */
  readonly expectInBody: string;
}

/** A route of the app's own, behind the gateway's Cognito JWT authorizer. */
export interface JourneyJwtRoute {
  /** App-relative path, e.g. "/api/echo". */
  readonly path: string;
  readonly method?: string;
  body(recordId: string): unknown;
}

/**
 * The browser surface, when the app has one worth driving.
 *
 * Every field here is about locating things on a page, because that is the only
 * part of a browser journey an app cannot share. The sign-in form itself is the
 * platform's, so the journey drives it directly.
 *
 * A browser step that needs an app-client feature newer than the app's pinned
 * app-client skips with the reason; see `app-client-adoption.ts`.
 */
export interface JourneyBrowserSurface {
  /** Accessible name of the control that proves sign-in completed. */
  readonly signedInControl: string;
  /** Accessible name of the upload control. */
  readonly uploadControl?: string;
}

/**
 * The common-data file the journey creates as the app, and the metadata it writes on
 * that file.
 *
 * The broker authorizes a write by the category of the file's type, so the type
 * must sit in a category the manifest grants `readwrite` and `metadataWrite`.
 */
export interface JourneyCommonDataFile {
  /** A canonical Starkeep type id, e.g. "image/png". */
  readonly type: string;
  /** The HTTP content type the bytes upload with. */
  readonly contentType: string;
  readonly fileName: string;
  /**
   * Fresh bytes on every call. The cloud stays up between runs and dedupes
   * records by content hash, so constant bytes would ship only on the first run.
   */
  bytes(): Buffer;
  /** A metadata row valid for the type's category. */
  readonly metadata: Record<string, unknown>;
}

export interface JourneyApp {
  /** Manifest id. The journey installs, drives and uninstalls this app. */
  readonly appId: string;
  /** Absolute path to the app's source directory (holding `starkeep.manifest.json`). */
  readonly appDir: string;
  /**
   * The common-data file the app writes. Omitted, the app writes a small PNG, so
   * the app must hold `readwrite` and `metadataWrite` on `image`.
   *
   * The stand-in steps run only for a file in the `image` category, because
   * the platform takes stand-ins for images and video alone.
   */
  readonly commonDataFile?: JourneyCommonDataFile;
  /** Label keys the manifest declares, for the cross-app label step. */
  readonly labelKeys: JourneyLabelKeys;
  /** The app-private table the app-data step writes to. */
  readonly appTable: JourneyAppTable;
  /**
   * A second app-private table whose rows belong to `appTable`'s rows, for the
   * route sweep's joins and subqueries. Absent for an app that declares none,
   * and the sweep then skips those reads.
   */
  readonly appChildTable?: {
    readonly name: string;
    readonly keyColumn: string;
    /** A NOT NULL text column holding the parent row's key. */
    readonly parentColumn: string;
    readonly valueColumn: string;
  };
  /**
   * Whether the manifest asks to publish public links (`publicSharing`). The
   * route sweep creates and revokes a link only for an app that may.
   */
  readonly publicSharing?: boolean;
  /**
   * Whether the manifest declares a public site (`publicSite`) whose home page
   * links to `about/`, which shows an image by a relative link, as Probe's
   * does, a `NOTICES` file at its root, whose name has no extension, and a page at
   * `_static/page.html`. The
   * journey reads it signed out and checks that uninstall removes it.
   */
  readonly publicSite?: boolean;
  /**
   * A scheduled job the manifest declares, with a route that writes one row of
   * `appTable` per run and answers `{ message: "Wrote tick-<runId>" }`, as
   * Probe's `probe-tick` does. The route sweep checks the job routes, and the
   * journey turns the job on, runs it and turns it off.
   */
  readonly job?: string;
  /**
   * Whether the route sweep covers the credential vault. With `job`, the
   * journey also stores a secret the job rotates on each run, as Probe's
   * `probe-tick` does with `probe-secret`.
   */
  readonly vault?: boolean;
  /** The secret the job rotates, when it is not Probe's `probe-secret`. */
  readonly vaultSecret?: string;
  /** A JWT-gated route of the app's own, for the CloudFront Bearer step. */
  readonly jwtRoute: JourneyJwtRoute;
  /** Present when the app serves a browser UI the journey should drive. */
  readonly browser?: JourneyBrowserSurface;
  /**
   * Present when the app serves outside clients: an MCP route declared
   * `auth: "delegated"` with Probe's tool set (`list_records`, `add_label`,
   * `list_notes`, `add_note`, `delete_note`, `erase_file`). The journey then
   * creates delegation tokens on the consent page and drives the mode table
   * through the route (see delegation-steps.ts).
   */
  readonly outsideClient?: { readonly mcpPath: string };
  /**
   * Whether the journey takes the app away from a member's account and gives it
   * back (see entitlement-steps.ts). The app then needs `browser`,
   * `outsideClient`, `job` and `publicSharing`, and its page shows the cloud's
   * sentence and none of the member's files on an `APP_NOT_ALLOWED` or a
   * `NO_COMMON_DATA` answer, as Probe's does.
   */
  readonly accountApps?: boolean;
  /**
   * Refuse to start when the machine is in a state that would take the run down
   * later — a dev server already holding the app's directory, say. Runs before
   * the first AWS call, which is the only cheap moment to fail.
   */
  preflight?(): void | Promise<void>;
  /**
   * Steps that assert things about *this app* rather than about the platform.
   * An app with nothing to add omits this.
   *
   * Registered after every platform step that sets up state they might read,
   * and before uninstall takes the app plane down.
   *
   * That places an app's local derivation after the platform has already made
   * the app's cloud compute derive, so both produce the same bytes under the
   * same name on two different nodes. That case used to stop an app's sync
   * outright; content-addressed record ids removed it, and running the two
   * derivations into each other is how this suite keeps proving so.
   *
   * Called inside the journey's `describe`, so it may register `afterAll` and
   * friends as well as `it`. Anything a step starts — a dev server, a watcher —
   * must be stopped in such a hook rather than on the last step's success path:
   * a step that fails midway would otherwise leak the process into the next
   * run, and the next run would refuse to start.
   */
  extraSteps?(ctx: JourneyContext): void;
}

/**
 * The live journey state an app's own steps read.
 *
 * Every field is a getter rather than a value, because the steps are registered
 * before the journey runs and the state is filled in step by step. A captured
 * value would be `undefined` forever.
 */
export interface JourneyContext {
  /** This run's stack config, after the cloud-data-server install rewrote it. */
  config(): TestStackConfig;
  /** The admin session, for a Bearer token or an AWS credential. */
  session(): AdminSession;
  /**
   * The test admin's email and password, for a step that signs in through a
   * browser rather than through the token exchange.
   */
  adminCredentials(): AdminCredentials;
  /** The app under test, signed against the LOCAL data server. */
  localApp(): LdsApp;
  /** The app under test, signed against the cloud broker with an end-user token. */
  cloudApp(): LdsApp;
  /** Drive's all-access identity against the local data server — drives `/sync/now`. */
  drive(): LdsApp;
  /** Drive against the cloud broker. */
  cloudDrive(): LdsApp;
  /** The local data server's base URL. */
  ldsUrl(): string;
  /**
   * Everything the local data server has written to stdout/stderr this run.
   *
   * Exists because the sync supervisor swallows a per-engine exchange failure
   * into a logged `lastError` and still answers `/sync/now` with 200 and
   * `shipped: 0`. A step that waits for rows to arrive therefore cannot tell
   * "nothing to ship" from "every round threw" out of the HTTP response, and
   * fails as a bare timeout. Dump this when that wait runs out.
   */
  ldsLogs(): string;
  /** This run's STARKEEP_DIR, shared by the CLIs and the local data server. */
  dataDir(): string;
  /** Sign in through the app's own session route; returns the `Cookie` header. */
  signInToApp(appId: string): Promise<string>;
}
