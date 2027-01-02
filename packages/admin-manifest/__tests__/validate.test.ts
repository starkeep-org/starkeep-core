import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { validateManifest } from "../src/validate.js";
import { isKnownType } from "@starkeep/protocol-primitives";
import { appManifestSchema, type AppManifest } from "../src/schema.js";

// Snapshot of starkeep-apps/photos/starkeep.manifest.json — the canonical
// real-world manifest. If the photos app changes its manifest, refresh this
// fixture; the suite asserts the platform contract, not photos' choices.
const photosRaw = JSON.parse(
  readFileSync(fileURLToPath(new URL("./fixtures/photos.manifest.json", import.meta.url)), "utf8"),
);

/** Minimal valid manifest an ordinary installable app could ship. */
function minimal(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "test-app",
    name: "Test App",
    version: "1.0.0",
    tier: "community",
    ...over,
  };
}

describe("photos fixture (full real manifest)", () => {
  it("validates and round-trips typed with defaults filled", () => {
    const result = validateManifest(photosRaw);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    const m = result.manifest as AppManifest;
    expect(m.id).toBe("photos");
    expect(m.targets).toEqual(["local", "cloud"]);
    // Defaults applied by the schema:
    expect(m.protocolMinVersion).toBe("1.0.0");
    expect(m.infraRequirements.fileAccessAll).toBe(false);
    expect(m.infraRequirements.brokerPower).toBe(false);
    expect(m.infraRequirements.appSpecificSyncable.files).toBe(true);
    expect(m.infraRequirements.appSpecificSyncable.tables).toHaveLength(1);
    expect(m.localRun?.cwd).toBe(".");
    // Handler defaults: runtime + auth on the api handler (auth unspecified → jwt)
    const api = m.infraRequirements.compute.handlers.find((h) => h.name === "api");
    expect(api?.runtime).toBe("nodejs24.x");
    expect(api?.auth).toBe("jwt");
    // The shell handler is what a browser navigates to, so it takes the
    // session authorizer rather than the JWT one (which reads a header a
    // navigation cannot send) or none at all (which was the exposure).
    const staticHandler = m.infraRequirements.compute.handlers.find((h) => h.name === "static");
    expect(staticHandler?.auth).toBe("session");
    expect(staticHandler?.publicPaths).toContain("/sign-in");
    expect(staticHandler?.publicPaths).toContain("/api/session/*");
    // Re-parsing the typed output is stable (round-trip)
    expect(appManifestSchema.parse(m)).toEqual(m);
  });

  it("derives implied categories from declared extensions", () => {
    const result = validateManifest(photosRaw);
    // Photos grants both raster images and the clips a camera roll mixes in
    // with them, so the manifest implies two categories, not one.
    expect(result.impliedCategories.sort()).toEqual(["image", "video"]);
  });

  it("warns that metadataWrite is redundant with readwrite (but stays valid)", () => {
    const result = validateManifest(photosRaw);
    expect(result.valid).toBe(true);
    expect(result.warnings.some((w) => w.includes("metadataWrite is redundant"))).toBe(true);
  });
});

describe("protocolMinVersion", () => {
  it("rejects a value that is not major.minor.patch", () => {
    const result = validateManifest(minimal({ protocolMinVersion: "1.1" }));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("protocolMinVersion"))).toBe(true);
  });
});

describe("unknown keys (#137)", () => {
  it("rejects a misspelled field and names the field it resembles", () => {
    const result = validateManifest(minimal({ localrun: { command: "pnpm", args: ["start"] } }));
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(['unknown key "localrun" (did you mean "localRun"?)']);
  });

  it("names the path of a stray key inside a nested object", () => {
    const result = validateManifest(
      minimal({
        infraRequirements: {
          fileAccess: [
            { types: ["image/jpeg"], acess: "read", access: "read", rationale: "Shows photos." },
          ],
        },
      }),
    );
    expect(result.errors).toEqual([
      'infraRequirements.fileAccess.0: unknown key "acess" (did you mean "access"?)',
    ]);
  });

  it("offers no suggestion for a key unlike any declared one", () => {
    const result = validateManifest(minimal({ color: "blue" }));
    expect(result.errors).toEqual(['unknown key "color"']);
  });

  // A manifest that fills every object schema, so a stray key can go into each.
  function everyObject(): Record<string, unknown> {
    return minimal({
      targets: ["local", "cloud"],
      requiredPermissions: [
        {
          subjectType: "app",
          resourceType: "type",
          resourceId: "image/jpeg",
          permissions: ["read"],
          rationale: "Shows photos.",
        },
      ],
      infraRequirements: {
        fileAccess: [{ types: ["image/jpeg"], access: "read", rationale: "Shows photos." }],
        compute: {
          enabled: true,
          handlers: [
            {
              name: "api",
              handler: "dist/api.handler",
              routes: [{ route: "GET /api/items", auth: "jwt" }],
            },
          ],
        },
        additionalResources: [{ kind: "custom", name: "thing", providerId: "p", config: {} }],
        appSpecificSyncable: {
          tables: [
            {
              name: "items",
              columns: [{ name: "id", type: "text", primaryKey: true }],
              indexes: [{ columns: ["id"] }],
            },
          ],
        },
        labelKeys: [{ key: "mood", description: "How the photo feels." }],
        publicSite: { bundleDir: "site" },
      },
      localRun: { command: "pnpm", args: ["start"] },
      installDependencies: { command: "pnpm", args: ["install"] },
      bundle: { command: "pnpm", args: ["bundle"] },
      mobile: {
        android: {
          package: "app.example.test",
          signingCertSha256: ["0".repeat(64)],
          callbackScheme: "testapp",
        },
      },
    });
  }

  it("accepts the manifest that fills every object schema", () => {
    expect(validateManifest(everyObject()).errors).toEqual([]);
  });

  it.each([
    "",
    "requiredPermissions.0",
    "infraRequirements",
    "infraRequirements.fileAccess.0",
    "infraRequirements.compute",
    "infraRequirements.compute.handlers.0",
    "infraRequirements.compute.handlers.0.routes.0",
    "infraRequirements.additionalResources.0",
    "infraRequirements.appSpecificSyncable",
    "infraRequirements.appSpecificSyncable.tables.0",
    "infraRequirements.appSpecificSyncable.tables.0.columns.0",
    "infraRequirements.appSpecificSyncable.tables.0.indexes.0",
    "infraRequirements.labelKeys.0",
    "infraRequirements.publicSite",
    "localRun",
    "installDependencies",
    "bundle",
    "mobile",
    "mobile.android",
  ])("rejects a stray key at %s", (path) => {
    const manifest = everyObject();
    let node: Record<string, unknown> = manifest;
    for (const segment of path ? path.split(".") : []) {
      node = node[segment] as Record<string, unknown>;
    }
    node.zzz = true;
    expect(validateManifest(manifest).errors).toEqual([
      path ? `${path}: unknown key "zzz"` : 'unknown key "zzz"',
    ]);
  });

  it("accepts description, which the Dashboard cards show", () => {
    const result = validateManifest(minimal({ description: "Rolls dice." }));
    expect(result.errors).toEqual([]);
    expect(result.manifest?.description).toBe("Rolls dice.");
  });
});

describe("id-bound privilege flags", () => {
  it("rejects fileAccessAll for any id except starkeep-drive", () => {
    const result = validateManifest(minimal({ infraRequirements: { fileAccessAll: true } }));
    expect(result.valid).toBe(false);
    expect(result.manifest).toBeNull();
    expect(result.errors.some((e) => e.includes("fileAccessAll"))).toBe(true);
  });

  it("accepts fileAccessAll for starkeep-drive", () => {
    const result = validateManifest(
      minimal({
        id: "starkeep-drive",
        tier: "official",
        infraRequirements: { fileAccessAll: true },
      }),
    );
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it("rejects brokerPower for any id except cloud-data-server", () => {
    const result = validateManifest(minimal({ infraRequirements: { brokerPower: true } }));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("brokerPower"))).toBe(true);
  });

  it("defaults publicSharing to false", () => {
    const result = validateManifest(minimal());
    expect((result.manifest as AppManifest).infraRequirements.publicSharing).toBe(false);
  });

  it("rejects publicSharing for an app with no cloud target", () => {
    const result = validateManifest(minimal({ infraRequirements: { publicSharing: true } }));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("publicSharing"))).toBe(true);
  });

  it("accepts publicSharing for a cloud app", () => {
    const result = validateManifest(
      minimal({ targets: ["local", "cloud"], infraRequirements: { publicSharing: true } }),
    );
    expect(result.errors).toEqual([]);
    expect((result.manifest as AppManifest).infraRequirements.publicSharing).toBe(true);
  });

  describe("publicLinkPage", () => {
    const withPage = (infra: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
      validateManifest(
        minimal({
          targets: ["cloud"],
          protocolMinVersion: "1.8.0",
          infraRequirements: {
            publicSharing: true,
            publicLinkPage: "assets/index.html",
            compute: {
              enabled: true,
              handlers: [
                {
                  name: "static",
                  handler: "index.handler",
                  routes: ["ANY /{proxy+}"],
                  auth: "session",
                  publicPaths: ["/sign-in", "/p/*"],
                  staticAssetPaths: ["/p/*"],
                  bundleAssetsDir: "assets",
                },
              ],
            },
            ...infra,
          },
          ...over,
        }),
      );

    it("is accepted beside public sharing and the app's own page", () => {
      const result = withPage();
      expect(result.errors).toEqual([]);
      expect(result.manifest!.infraRequirements.publicLinkPage).toBe("assets/index.html");
    });

    it.each([
      ["without public sharing", { publicSharing: false }, {}, "needs publicSharing"],
      ["without an answer of the app", { compute: { enabled: false } }, {}, '"/p/*"'],
      [
        "for an older platform",
        {},
        { protocolMinVersion: "1.7.0" },
        'needs protocolMinVersion "1.8.0" or later (got "1.7.0")',
      ],
      ["outside the bundle", { publicLinkPage: "../index.html" }, {}, "must be a relative file"],
    ])("is refused %s", (_case, infra, over, reason) => {
      expect(withPage(infra, over).errors.join("\n")).toContain(reason);
    });
  });

  it("accepts brokerPower for cloud-data-server", () => {
    const result = validateManifest(
      minimal({
        id: "cloud-data-server",
        tier: "official",
        infraRequirements: { brokerPower: true },
      }),
    );
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it("rejects the @starkeep/ id prefix for community apps", () => {
    const result = validateManifest(minimal({ id: "@starkeep/sneaky" }));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("@starkeep/"))).toBe(true);
  });

  it("refuses the @starkeep/ id prefix for official apps too, since it cannot be an address", () => {
    const result = validateManifest(minimal({ id: "@starkeep/blessed", tier: "official" }));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.startsWith('id: "@starkeep/blessed"'))).toBe(true);
  });
});

describe("the app id, which becomes the first label of the app's own address", () => {
  const idError = (id: string) =>
    validateManifest(minimal({ id })).errors.filter((e) => e.startsWith(`id: "${id}"`));

  it.each([
    ["Dice_Game", "a capital letter and an underscore"],
    ["d".repeat(64), "64 characters"],
    ["-dice", "a leading hyphen"],
    ["dice-", "a trailing hyphen"],
    ["dice.game", "a dot"],
  ])("refuses %s, with %s, naming the id", (id) => {
    const errors = idError(id);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("cannot be an app's address");
  });

  it.each(["www", "auth", "api", "apps", "connect"])(
    "refuses the reserved id %s, naming the id",
    (id) => {
      const errors = idError(id);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("is reserved");
    },
  );

  it.each(["dice", "d".repeat(63), "starkeep-drive", "a1", "9lives"])("accepts %s", (id) => {
    const result = validateManifest(minimal({ id }));
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });
});

describe("syncable table column rules", () => {
  /**
   * A table carrying `columns` plus a primary key, since every syncable table
   * must have one. Keeping the key out of the cases below leaves each of them
   * about the one rule it names.
   */
  function withTable(columns: unknown[]): Record<string, unknown> {
    return minimal({
      infraRequirements: {
        appSpecificSyncable: {
          tables: [
            {
              name: "notes",
              columns: [{ name: "id", type: "text", primaryKey: true }, ...columns],
            },
          ],
        },
      },
    });
  }

  it("rejects the reserved updated_at / deleted_at column names", () => {
    for (const name of ["updated_at", "deleted_at"]) {
      const result = validateManifest(withTable([{ name, type: "text" }]));
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("reserved"))).toBe(true);
    }
  });

  it("rejects the column that holds the HLC of each field, also in an index (APP-DATA-580)", () => {
    const name = "_starkeep_field_hlcs";
    const declared = validateManifest(withTable([{ name, type: "text" }]));
    expect(declared.valid).toBe(false);
    expect(declared.errors.join("\n")).toContain(name);
    expect(declared.errors.join("\n")).toContain("reserved by the sync runtime");

    const manifest = withTable([]) as {
      infraRequirements: { appSpecificSyncable: { tables: Record<string, unknown>[] } };
    };
    manifest.infraRequirements.appSpecificSyncable.tables[0]!.indexes = [{ columns: [name] }];
    expect(validateManifest(manifest).valid).toBe(false);
  });

  it("rejects the exists / not_exists column names the query grammar reserves", () => {
    for (const name of ["exists", "not_exists"]) {
      const result = validateManifest(withTable([{ name, type: "text" }]));
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("row-query grammar"))).toBe(true);
    }
  });

  it("rejects two columns with one name in one table", () => {
    const result = validateManifest(
      withTable([
        { name: "title", type: "text" },
        { name: "title", type: "integer" },
      ]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("two columns with one name"))).toBe(true);
  });

  it("rejects two tables with one name", () => {
    const table = { name: "notes", columns: [{ name: "id", type: "text", primaryKey: true }] };
    const result = validateManifest(
      minimal({ infraRequirements: { appSpecificSyncable: { tables: [table, table] } } }),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("share one name"))).toBe(true);
  });

  it("enforces snake_case column names", () => {
    for (const bad of ["camelCase", "9starts_with_digit", "has-dash", "has space"]) {
      const result = validateManifest(withTable([{ name: bad, type: "text" }]));
      expect(result.valid, `column name "${bad}" should be rejected`).toBe(false);
    }
    const ok = validateManifest(withTable([{ name: "_leading_underscore_ok", type: "text" }]));
    expect(ok.valid).toBe(true);
  });

  it("enforces the column type whitelist", () => {
    for (const bad of ["varchar", "json", "TEXT", "timestamptz", "datetime"]) {
      const result = validateManifest(withTable([{ name: "col", type: bad }]));
      expect(result.valid, `column type "${bad}" should be rejected`).toBe(false);
    }
    // The vocabulary is `LogicalColumnType`, shared with the per-category
    // metadata registry so the two planes cannot come to mean different things
    // by one word. `bigint` and `timestamp` joined the original five with it.
    for (const good of ["text", "integer", "bigint", "real", "blob", "boolean", "timestamp"]) {
      const result = validateManifest(withTable([{ name: "col", type: good }]));
      expect(result.valid, `column type "${good}" should be accepted`).toBe(true);
    }
  });

  it("rejects snake_case violations in table names and requires at least one column", () => {
    const badName = validateManifest(
      minimal({
        infraRequirements: {
          appSpecificSyncable: {
            tables: [
              {
                name: "BadName",
                columns: [{ name: "c", type: "text", primaryKey: true }],
              },
            ],
          },
        },
      }),
    );
    expect(badName.valid).toBe(false);
    const noColumns = validateManifest(
      minimal({
        infraRequirements: { appSpecificSyncable: { tables: [{ name: "empty", columns: [] }] } },
      }),
    );
    expect(noColumns.valid).toBe(false);
  });

  /**
   * The row-identity rule, enforced where it can be made unrepresentable.
   *
   * A syncable table with no primary key is accepted by every layer below this
   * one and works wrongly in all of them: the applier's UPSERT has no conflict
   * target, so replaying the same wire entry — which is what a repair round, a
   * re-ship after a lost response and a watermark reset all do — inserts the row
   * again; the duplicates make the two sides' bucket counts disagree
   * permanently, so `verify()` reports divergence and arms a repair, and the
   * repair duplicates them further. Deletes never leave the node at all, because
   * a tombstone cannot name a row that has no key.
   */
  it("requires a primary key on a syncable table", () => {
    const noPk = validateManifest(
      minimal({
        infraRequirements: {
          appSpecificSyncable: {
            tables: [{ name: "notes", columns: [{ name: "body", type: "text" }] }],
          },
        },
      }),
    );
    expect(noPk.valid).toBe(false);
    expect(noPk.errors.some((e) => e.includes("primaryKey"))).toBe(true);

    const explicitlyFalse = validateManifest(
      minimal({
        infraRequirements: {
          appSpecificSyncable: {
            tables: [
              {
                name: "notes",
                columns: [{ name: "body", type: "text", primaryKey: false }],
              },
            ],
          },
        },
      }),
    );
    expect(explicitlyFalse.valid).toBe(false);
  });

  it("accepts a composite primary key", () => {
    const result = validateManifest(
      minimal({
        infraRequirements: {
          appSpecificSyncable: {
            tables: [
              {
                name: "notes",
                columns: [
                  { name: "record_id", type: "text", primaryKey: true },
                  { name: "kind", type: "text", primaryKey: true },
                  { name: "body", type: "text" },
                ],
              },
            ],
          },
        },
      }),
    );
    expect(result.valid, result.errors.join("; ")).toBe(true);
  });
});

describe("file access types", () => {
  function withTypes(types: string[]): Record<string, unknown> {
    return minimal({
      infraRequirements: {
        fileAccess: [{ types, access: "read", rationale: "test" }],
      },
    });
  }

  it("rejects type ids that are not `<category>/<format>` shaped", () => {
    for (const bad of ["IMAGE/JPEG", "image", "image/", "/jpeg", "image jpeg"]) {
      const result = validateManifest(withTypes([bad]));
      expect(result.valid, `type "${bad}" should be rejected`).toBe(false);
    }
  });

  it("rejects type ids outside the platform registry (the `other` set is unreachable)", () => {
    const result = validateManifest(withTypes(["image/bogus"]));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("not in the platform type registry"))).toBe(true);
    expect(isKnownType("image/bogus")).toBe(false);
  });

  it("rejects the `other/other` catch-all even though it is a registered type", () => {
    // other/other is in the registry (isKnownType is true), so the registry
    // check alone would let it through — validation must reject it as the
    // Drive-only category, keeping `other` ungrantable to installable apps.
    expect(isKnownType("other/other")).toBe(true);
    const result = validateManifest(withTypes(["other/other"]));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('Drive-only "other" category'))).toBe(true);
  });

  it("rejects the library's settings type, which only the platform writes", () => {
    expect(isKnownType("starkeep/settings")).toBe(true);
    const result = validateManifest(withTypes(["starkeep/settings"]));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('Drive-only "starkeep" category'))).toBe(true);
  });

  it("requires at least one type per fileAccess entry", () => {
    const result = validateManifest(withTypes([]));
    expect(result.valid).toBe(false);
  });

  it("accepts duplicate types across entries (categories deduped)", () => {
    // Pin: duplicates are not an error today; impliedCategories is a set.
    const result = validateManifest(
      minimal({
        infraRequirements: {
          fileAccess: [
            { types: ["image/jpeg"], access: "read", rationale: "a" },
            { types: ["image/jpeg", "image/png"], access: "readwrite", rationale: "b" },
          ],
        },
      }),
    );
    expect(result.valid).toBe(true);
    expect(result.impliedCategories).toEqual(["image"]);
  });

  it("defaults to empty fileAccess with no implied categories", () => {
    const result = validateManifest(minimal());
    expect(result.valid).toBe(true);
    expect(result.manifest?.infraRequirements.fileAccess).toEqual([]);
    expect(result.impliedCategories).toEqual([]);
  });
});

describe("compute handlers", () => {
  it("rejects compute.enabled with zero handlers", () => {
    const result = validateManifest(
      minimal({ infraRequirements: { compute: { enabled: true, handlers: [] } } }),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("no handlers"))).toBe(true);
  });

  it("accepts arbitrary route strings (route parsing is an install-time concern)", () => {
    // Pin: the manifest schema does not validate "METHOD /path" shape; the
    // installer's gateway program is where unparseable routes must fail.
    const result = validateManifest(
      minimal({
        infraRequirements: {
          compute: {
            enabled: true,
            handlers: [{ name: "h", handler: "index.handler", routes: ["not a route"] }],
          },
        },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("enforces memory and timeout bounds", () => {
    const tooBig = validateManifest(
      minimal({
        infraRequirements: {
          compute: {
            enabled: true,
            handlers: [{ name: "h", handler: "index.handler", memoryMb: 20000 }],
          },
        },
      }),
    );
    expect(tooBig.valid).toBe(false);
  });
});

describe("targets and localRun", () => {
  it("defaults targets to [local]", () => {
    const result = validateManifest(minimal());
    expect(result.manifest?.targets).toEqual(["local"]);
  });

  it("rejects unknown targets", () => {
    const result = validateManifest(minimal({ targets: ["edge"] }));
    expect(result.valid).toBe(false);
  });

  it("localRun is optional and rejects an empty command", () => {
    expect(validateManifest(minimal()).manifest?.localRun).toBeUndefined();
    const bad = validateManifest(minimal({ localRun: { command: "" } }));
    expect(bad.valid).toBe(false);
  });

  it("schema-level failures report paths in error strings", () => {
    const result = validateManifest({ id: "", name: "x", version: "1", tier: "nope" });
    expect(result.valid).toBe(false);
    expect(result.manifest).toBeNull();
    expect(result.errors.some((e) => e.startsWith("id:"))).toBe(true);
    expect(result.errors.some((e) => e.startsWith("tier:"))).toBe(true);
  });
});

describe("labelKeys", () => {
  // A manifest that can hold labels needs at least one type grant — labelling
  // a record requires a read grant on its type.
  function withGrant(labelKeys: unknown): Record<string, unknown> {
    return minimal({
      infraRequirements: {
        fileAccess: [{ types: ["image/jpeg"], access: "read", rationale: "test" }],
        labelKeys,
      },
    });
  }

  it("defaults to an empty list", () => {
    expect(validateManifest(minimal()).manifest?.infraRequirements.labelKeys).toEqual([]);
  });

  it("accepts identifier-shaped keys with descriptions", () => {
    const result = validateManifest(
      withGrant([{ key: "ocr-available", description: "This app holds OCR text" }]),
    );
    expect(result.errors).toEqual([]);
    expect(result.manifest?.infraRequirements.labelKeys).toEqual([
      { key: "ocr-available", description: "This app holds OCR text" },
    ]);
  });

  it("rejects a key that is content rather than an identifier", () => {
    expect(validateManifest(withGrant([{ key: "Needs Review", description: "x" }])).valid).toBe(
      false,
    );
  });

  it("requires a description, so the cross-app registry is self-explaining", () => {
    expect(validateManifest(withGrant([{ key: "ocr", description: "" }])).valid).toBe(false);
  });

  it("caps distinct keys per app at 64 — the cap that makes keys schema", () => {
    const keys = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ key: `k${i}`, description: "d" }));
    expect(validateManifest(withGrant(keys(64))).valid).toBe(true);
    expect(validateManifest(withGrant(keys(65))).valid).toBe(false);
  });

  it("rejects a duplicate key rather than silently dropping the second", () => {
    // The registry PK is (app_id, key), so a dup means one description wins by
    // insert order — which is what a reader of the cross-app registry sees.
    const result = validateManifest(
      withGrant([
        { key: "dup", description: "first" },
        { key: "dup", description: "second" },
      ]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("duplicate key"))).toBe(true);
  });

  it("rejects keys declared by an app with no type grants at all", () => {
    // Every one of them would be unwritable: labelling needs a read grant on
    // the record's type. Better named at install than debugged as a 403.
    const result = validateManifest(
      minimal({ infraRequirements: { labelKeys: [{ key: "k", description: "d" }] } }),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("no fileAccess grants"))).toBe(true);
  });
});

describe("anonymous routes and publicPaths", () => {
  function withHandlers(handlers: Record<string, unknown>[]): Record<string, unknown> {
    return minimal({ infraRequirements: { compute: { enabled: true, handlers } } });
  }

  const staticHandler = (over: Record<string, unknown> = {}) => ({
    name: "static",
    handler: "index.handler",
    ...over,
  });

  const sessionShell = (over: Record<string, unknown> = {}) =>
    staticHandler({
      auth: "session",
      routes: ["GET /", "ANY /{proxy+}"],
      publicPaths: ["/", "/_immutable/*", "/sign-in", "/api/session/*"],
      ...over,
    });

  it('refuses auth "public" on a handler, naming what replaces it', () => {
    // Retired 2026-11-13 (item K): an app's own code may not answer a caller
    // the platform has not checked.
    const result = validateManifest(
      withHandlers([staticHandler({ auth: "public", routes: ["GET /", "ANY /{proxy+}"] })]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('compute.handlers.0.auth: auth "public" is retired');
    expect(result.errors[0]).toContain('auth "delegated"');
  });

  it('refuses auth "public" on a single route, as Exercise\'s POST /mcp declared it', () => {
    const result = validateManifest(
      withHandlers([sessionShell({ routes: ["GET /", { route: "POST /mcp", auth: "public" }] })]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('handlers.0.routes.1.auth: auth "public" is retired');
  });

  it("accepts a delegated route on one path", () => {
    const result = validateManifest(
      withHandlers([
        sessionShell({
          routes: ["GET /", "ANY /{proxy+}", { route: "POST /mcp", auth: "delegated" }],
        }),
      ]),
    );
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it("refuses a delegated catch-all, which would hand an outside token every path", () => {
    const result = validateManifest(
      withHandlers([
        sessionShell({
          routes: ["GET /", "ANY /{proxy+}", { route: "ANY /mcp/{proxy+}", auth: "delegated" }],
        }),
      ]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('"delegated" on a catch-all'))).toBe(true);
  });

  it("refuses publicPaths on a jwt handler, where nothing is anonymous", () => {
    const result = validateManifest(
      withHandlers([staticHandler({ routes: ["GET /", "ANY /{proxy+}"], publicPaths: ["/"] })]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('publicPaths needs auth "session"'))).toBe(true);
  });

  it("refuses a publicPath that is neither a platform page nor a static file", () => {
    // Without this an author could reopen an endpoint the app guards itself
    // through publicPaths, the way auth "public" did.
    const result = validateManifest(
      withHandlers([
        sessionShell({ publicPaths: ["/", "/_immutable/*", "/sign-in", "/api/session/*", "/mcp"] }),
      ]),
    );
    expect(result.valid).toBe(false);
    const error = result.errors.find((e) => e.includes('"/mcp" is neither a platform page'));
    expect(error).toContain('auth "delegated"');
  });

  it("accepts a static page the handler serves from disk, such as a public link viewer", () => {
    const result = validateManifest(
      withHandlers([
        sessionShell({
          publicPaths: ["/", "/_immutable/*", "/sign-in", "/api/session/*", "/p/*"],
          staticAssetPaths: ["/_immutable/*", "/p/*"],
          bundleAssetsDir: "assets",
        }),
      ]),
    );
    expect(result.errors).toEqual([]);
  });

  it("accepts an entry narrower than a platform wildcard", () => {
    const result = validateManifest(
      withHandlers([
        sessionShell({ publicPaths: ["/", "/_immutable/fonts/*", "/sign-in", "/api/session/*"] }),
      ]),
    );
    expect(result.errors).toEqual([]);
  });

  it('accepts auth "session" with the paths sign-in needs', () => {
    const result = validateManifest(
      withHandlers([
        staticHandler({
          auth: "session",
          routes: ["GET /", "ANY /{proxy+}"],
          publicPaths: ["/", "/_immutable/*", "/sign-in", "/api/session/*"],
        }),
      ]),
    );
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('refuses auth "session" with no publicPaths, because nobody could sign in', () => {
    // Not a security failure but a total one: the gate would refuse the very
    // page it redirects to.
    const result = validateManifest(
      withHandlers([staticHandler({ auth: "session", routes: ["GET /", "ANY /{proxy+}"] })]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("nobody can sign in"))).toBe(true);
  });

  it('refuses auth "session" without "/sign-in", where the edge sends signed-out visitors', () => {
    const result = validateManifest(
      withHandlers([
        staticHandler({
          auth: "session",
          routes: ["GET /", "ANY /{proxy+}"],
          publicPaths: ["/", "/_immutable/*", "/api/session/*"],
        }),
      ]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('needs "/sign-in" in "publicPaths"'))).toBe(true);
  });

  it('accepts "/sign-in" declared on another handler, since the path is one per app', () => {
    const result = validateManifest(
      withHandlers([
        staticHandler({
          auth: "session",
          routes: ["GET /", "ANY /{proxy+}"],
          publicPaths: ["/", "/sign-in"],
        }),
        staticHandler({
          name: "admin",
          auth: "session",
          routes: ["GET /admin/{proxy+}"],
          publicPaths: ["/admin/help"],
        }),
      ]),
    );
    expect(result.errors.some((e) => e.includes('needs "/sign-in"'))).toBe(false);
  });

  it('refuses "/sign-in/*", which reaches past the sign-in page into app code', () => {
    const result = validateManifest(
      withHandlers([
        staticHandler({
          auth: "session",
          routes: ["GET /", "ANY /{proxy+}"],
          publicPaths: ["/", "/sign-in/*"],
        }),
      ]),
    );
    expect(result.errors.some((e) => e.includes('needs "/sign-in"'))).toBe(false);
    expect(result.errors.some((e) => e.includes('"/sign-in/*" is neither a platform page'))).toBe(
      true,
    );
  });

  it("does not ask a session handler to justify its catch-all", () => {
    // Under "public" the catch-all is wider than the declaration, so the
    // manifest has to say what the opt-out was for. Under "session" the
    // catch-all is gated and the declaration is the reach, so there is nothing
    // to account for — asking anyway would be asking about a hole that is not
    // there.
    const result = validateManifest(
      withHandlers([
        staticHandler({
          auth: "session",
          routes: ["GET /", "ANY /{proxy+}"],
          publicPaths: ["/", "/sign-in"],
        }),
      ]),
    );
    expect(result.errors.some((e) => e.includes("is a catch-all with auth"))).toBe(false);
    expect(result.valid).toBe(true);
  });

  it("does not ask whether a session publicPath is served — the entry is what serves it", () => {
    // Under "public" a declared path had to already be routed somewhere, or
    // the declaration described a route that did not exist. Under "session"
    // the entry *becomes* a route, so asking would be circular: the answer is
    // yes by construction. Whether the app's own bundle serves that path is a
    // question the platform cannot answer either way.
    const result = validateManifest(
      withHandlers([
        staticHandler({ auth: "session", routes: ["GET /"], publicPaths: ["/", "/sign-in"] }),
      ]),
    );
    expect(result.errors).toEqual([]);
  });

  it("refuses a session publicPath that would silently override a gated route", () => {
    // The derived public route replaces a declared route on the same path, so
    // an explicit { auth: "jwt" } override sitting under a declared public
    // path would be quietly discarded — and the manifest would be saying two
    // opposite things about one path with no indication which one won.
    const result = validateManifest(
      withHandlers([
        staticHandler({
          auth: "session",
          routes: ["GET /", "ANY /{proxy+}", { route: "ANY /api/data/{proxy+}", auth: "jwt" }],
          publicPaths: ["/", "/api/data/*"],
        }),
      ]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("Declaring a path public and gating it"))).toBe(
      true,
    );
  });

  it("rejects a duplicate publicPaths entry", () => {
    const result = validateManifest(
      withHandlers([
        staticHandler({
          auth: "session",
          routes: ["GET /", "ANY /{proxy+}"],
          publicPaths: ["/", "/", "/sign-in"],
        }),
      ]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("duplicate entry"))).toBe(true);
  });

  it("rejects a relative publicPaths entry at the schema level", () => {
    const result = validateManifest(
      withHandlers([
        staticHandler({
          auth: "session",
          routes: ["GET /", "ANY /{proxy+}"],
          publicPaths: ["_immutable/*"],
        }),
      ]),
    );
    expect(result.valid).toBe(false);
  });

  describe("a wildcard entry is not a declaration", () => {
    // The gap this closes predates the framework migration. `publicPathSchema`
    // accepts "/*" — the pattern is /^\/[^\s]*$/ — and the anonymous-catch-all
    // check filters derived routes out before looking, deliberately, because
    // counting them would make it circular. A wildcard entry therefore went
    // unchecked and would un-gate the app's whole surface.

    it('refuses "/*" on a session handler, where it un-gates everything', () => {
      const result = validateManifest(
        withHandlers([
          staticHandler({
            auth: "session",
            routes: ["GET /", "ANY /{proxy+}"],
            publicPaths: ["/*"],
          }),
        ]),
      );
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("is a wildcard over the whole handler"))).toBe(
        true,
      );
    });

    it("names the routes it would un-gate", () => {
      const result = validateManifest(
        withHandlers([
          staticHandler({
            auth: "session",
            routes: [
              "GET /",
              "ANY /{proxy+}",
              { route: "ANY /api/local-data/{proxy+}", auth: "jwt" },
            ],
            publicPaths: ["/*"],
          }),
        ]),
      );
      const wildcard = result.errors.find((e) => e.includes("wildcard over the whole handler"))!;
      expect(wildcard).toContain("ANY /api/local-data/{proxy+}");
      expect(wildcard).toContain("data proxy");
    });

    it("refuses it on a jwt handler too, where publicPaths has no place at all", () => {
      const result = validateManifest(
        withHandlers([
          staticHandler({
            routes: ["GET /", "ANY /{proxy+}"],
            publicPaths: ["/*"],
          }),
        ]),
      );
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes('publicPaths needs auth "session"'))).toBe(true);
    });

    it("leaves a bounded wildcard alone, which is the ordinary declaration", () => {
      const result = validateManifest(
        withHandlers([
          staticHandler({
            auth: "session",
            routes: ["GET /", "ANY /{proxy+}"],
            publicPaths: ["/", "/_immutable/*", "/sign-in", "/api/session/*"],
          }),
        ]),
      );
      expect(result.errors).toEqual([]);
    });
  });
});

describe("staticAssetPaths", () => {
  function withHandlers(handlers: Record<string, unknown>[]): Record<string, unknown> {
    return minimal({ infraRequirements: { compute: { enabled: true, handlers } } });
  }

  const shell = (over: Record<string, unknown> = {}) => ({
    name: "static",
    handler: "index.handler",
    auth: "session",
    routes: ["GET /", "ANY /{proxy+}"],
    publicPaths: ["/", "/_immutable/*", "/sign-in", "/api/session/*"],
    ...over,
  });

  it("defaults to an empty list, so a manifest written before the field installs", () => {
    const result = validateManifest(withHandlers([shell()]));
    expect(result.errors).toEqual([]);
    const handler = result.manifest!.infraRequirements.compute.handlers[0]!;
    expect(handler.staticAssetPaths).toEqual([]);
  });

  it("accepts a declared subset of publicPaths", () => {
    const result = validateManifest(
      withHandlers([
        shell({
          publicPaths: [
            "/",
            "/_immutable/*",
            "/manifest.webmanifest",
            "/sign-in",
            "/api/session/*",
          ],
          staticAssetPaths: ["/_immutable/*", "/manifest.webmanifest"],
          bundleAssetsDir: "assets",
        }),
      ]),
    );
    expect(result.errors).toEqual([]);
  });

  it("refuses a path served from disk that publicPaths does not cover", () => {
    // The regression the two per-app grep tests were reaching for: the bundle
    // answers this ahead of the app's gate, so it is an anonymous route nobody
    // declared.
    const result = validateManifest(
      withHandlers([shell({ staticAssetPaths: ["/_immutable/*", "/private/dump.json"] })]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("/private/dump.json"))).toBe(true);
    expect(result.errors.some((e) => e.includes("before the app's own gate"))).toBe(true);
  });

  it("refuses a wildcard wider than the declaration beside it", () => {
    const result = validateManifest(
      withHandlers([
        shell({
          publicPaths: ["/", "/_immutable/fonts/*", "/sign-in", "/api/session/*"],
          staticAssetPaths: ["/_immutable/*"],
        }),
      ]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("/_immutable/*"))).toBe(true);
  });

  it("accepts a wildcard declaration wider than the disk allow-list", () => {
    const result = validateManifest(
      withHandlers([
        shell({
          publicPaths: ["/", "/_immutable/*", "/sign-in", "/api/session/*"],
          staticAssetPaths: ["/_immutable/fonts/*"],
          bundleAssetsDir: "assets",
        }),
      ]),
    );
    expect(result.errors).toEqual([]);
  });

  it("rejects a relative entry at the schema level", () => {
    const result = validateManifest(withHandlers([shell({ staticAssetPaths: ["_immutable/*"] })]));
    expect(result.valid).toBe(false);
  });
});

describe("bundleAssetsDir", () => {
  function withHandlers(handlers: Record<string, unknown>[]): Record<string, unknown> {
    return minimal({ infraRequirements: { compute: { enabled: true, handlers } } });
  }

  const shell = (over: Record<string, unknown> = {}) => ({
    name: "static",
    handler: "index.handler",
    auth: "session",
    routes: ["GET /", "ANY /{proxy+}"],
    publicPaths: ["/", "/_immutable/*", "/_static/*", "/sign-in", "/api/session/*"],
    ...over,
  });

  it("is required when staticAssetPaths reach a prefix the cloud serves from S3", () => {
    // CloudFront answers these prefixes from the app assets bucket, so a
    // handler that never names its build output would install and then 403.
    for (const entry of ["/_immutable/*", "/_static/*", "/_static/main.dart.js"]) {
      const result = validateManifest(withHandlers([shell({ staticAssetPaths: [entry] })]));
      expect(result.valid, entry).toBe(false);
      expect(result.errors.some((e) => e.includes('Declare "bundleAssetsDir"'))).toBe(true);
    }
  });

  it("is required for static paths the Lambda serves, so the installer can measure them", () => {
    // Without it the installer cannot find the files in dist.zip, and a file
    // past the Lambda response limit would fail only at request time.
    const result = validateManifest(
      withHandlers([
        shell({
          publicPaths: ["/", "/_static/*", "/favicon.ico", "/sign-in", "/api/session/*"],
          staticAssetPaths: ["/favicon.ico"],
        }),
      ]),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("too large for a Lambda response"))).toBe(true);
  });

  it("is optional for a handler that serves nothing from disk", () => {
    const result = validateManifest(withHandlers([shell({ staticAssetPaths: [] })]));
    expect(result.errors).toEqual([]);
  });

  it("accepts a nested relative directory", () => {
    const result = validateManifest(
      withHandlers([shell({ staticAssetPaths: ["/_static/*"], bundleAssetsDir: "web/build" })]),
    );
    expect(result.errors).toEqual([]);
    expect(result.manifest!.infraRequirements.compute.handlers[0]!.bundleAssetsDir).toBe(
      "web/build",
    );
  });

  it("refuses a directory that could leave the bundle", () => {
    for (const bundleAssetsDir of [
      "/assets",
      "../assets",
      "a/../../b",
      "a//b",
      "assets/",
      "a\\b",
      "",
    ]) {
      const result = validateManifest(
        withHandlers([shell({ staticAssetPaths: ["/_static/*"], bundleAssetsDir })]),
      );
      expect(result.valid, JSON.stringify(bundleAssetsDir)).toBe(false);
    }
  });
});

describe("mobile builds", () => {
  const ANDROID = {
    package: "app.starkeep.photos",
    signingCertSha256: ["a".repeat(64)],
    callbackScheme: "starkeep-photos",
  };

  it("accepts an Android identity on a cloud app", () => {
    const result = validateManifest(minimal({ targets: ["cloud"], mobile: { android: ANDROID } }));
    expect(result.errors).toEqual([]);
    expect(result.manifest?.mobile?.android).toEqual(ANDROID);
  });

  it("refuses a mobile build of an app with no cloud install", () => {
    const result = validateManifest(minimal({ targets: ["local"], mobile: { android: ANDROID } }));
    expect(result.errors.join("\n")).toMatch(/targets omits "cloud"/);
  });

  it("refuses a malformed package, digest or scheme", () => {
    for (const android of [
      { ...ANDROID, package: "photos" },
      { ...ANDROID, signingCertSha256: ["AB:CD"] },
      { ...ANDROID, signingCertSha256: ["A".repeat(64)] },
      { ...ANDROID, signingCertSha256: [] },
      { ...ANDROID, callbackScheme: "Starkeep Photos" },
    ]) {
      expect(validateManifest(minimal({ targets: ["cloud"], mobile: { android } })).valid).toBe(
        false,
      );
    }
  });

  it("refuses a web scheme as the callback", () => {
    const result = validateManifest(
      minimal({ targets: ["cloud"], mobile: { android: { ...ANDROID, callbackScheme: "https" } } }),
    );
    expect(result.errors.join("\n")).toMatch(/callbackScheme may not be "https"/);
  });
});

describe("infraRequirements.jobs", () => {
  const job = {
    name: "sync",
    handler: "api",
    mode: "readwrite",
    defaultTime: "06:30",
    description: "Pulls yesterday's workouts from the provider.",
  };
  function withJobs(jobs: unknown[], over: Record<string, unknown> = {}) {
    return minimal({
      protocolMinVersion: "1.1.0",
      targets: ["cloud"],
      infraRequirements: {
        compute: { enabled: true, handlers: [{ name: "api", handler: "index.handler" }] },
        jobs,
      },
      ...over,
    });
  }

  it("accepts a job on a cloud app with compute", () => {
    const result = validateManifest(withJobs([job]));
    expect(result.errors).toEqual([]);
    expect(result.manifest?.infraRequirements.jobs[0]).toEqual(job);
  });

  it("defaults defaultTime to null, which offers only manual runs", () => {
    const { defaultTime: _omit, ...rest } = job;
    const result = validateManifest(withJobs([rest]));
    expect(result.manifest?.infraRequirements.jobs[0]?.defaultTime).toBeNull();
  });

  it("defaults to no jobs", () => {
    expect(validateManifest(minimal()).manifest?.infraRequirements.jobs).toEqual([]);
  });

  it("refuses a malformed name, time or mode", () => {
    for (const bad of [
      { ...job, name: "Sync" },
      { ...job, name: "-sync" },
      { ...job, name: "s".repeat(33) },
      { ...job, defaultTime: "24:00" },
      { ...job, defaultTime: "6:30" },
      { ...job, mode: "write" },
      { ...job, description: "" },
      { ...job, description: "x".repeat(201) },
    ]) {
      expect(validateManifest(withJobs([bad])).valid).toBe(false);
    }
  });

  it("refuses more than eight jobs", () => {
    const jobs = Array.from({ length: 9 }, (_, i) => ({ ...job, name: `job-${i}` }));
    expect(validateManifest(withJobs(jobs)).valid).toBe(false);
  });

  it("refuses a duplicate name", () => {
    const result = validateManifest(withJobs([job, job]));
    expect(result.errors).toContain('infraRequirements.jobs: duplicate job "sync"');
  });

  it("refuses a handler the manifest does not declare", () => {
    const result = validateManifest(withJobs([{ ...job, handler: "worker" }]));
    expect(result.errors.some((e) => e.includes('"worker" is not a declared'))).toBe(true);
  });

  it("refuses jobs without compute", () => {
    const result = validateManifest(
      minimal({
        protocolMinVersion: "1.1.0",
        targets: ["cloud"],
        infraRequirements: {
          compute: { enabled: false, handlers: [{ name: "api", handler: "index.handler" }] },
          jobs: [job],
        },
      }),
    );
    expect(result.errors.some((e) => e.includes("compute.enabled is false"))).toBe(true);
  });

  it("refuses jobs on a local-only app", () => {
    const result = validateManifest(withJobs([job], { targets: ["local"] }));
    expect(result.errors.some((e) => e.includes("jobs run in the cloud only"))).toBe(true);
  });

  it("accepts a job whose handler's timeout leaves the dispatcher room to record the run", () => {
    const result = validateManifest(
      withJobs([job], {
        infraRequirements: {
          compute: {
            enabled: true,
            handlers: [{ name: "api", handler: "index.handler", timeoutSeconds: 840 }],
          },
          jobs: [job],
        },
      }),
    );
    expect(result.errors).toEqual([]);
  });

  it("refuses a job whose handler may outlast the dispatcher's own timeout", () => {
    const result = validateManifest(
      withJobs([job], {
        infraRequirements: {
          compute: {
            enabled: true,
            handlers: [{ name: "api", handler: "index.handler", timeoutSeconds: 841 }],
          },
          jobs: [job],
        },
      }),
    );
    expect(result.errors).toContain(
      'infraRequirements.jobs["sync"].handler: "api" has timeoutSeconds 841; a job\'s handler ' +
        "may take at most 840, so the dispatcher, which waits for the run, can record it",
    );
  });

  it("refuses jobs under a protocolMinVersion below 1.1.0", () => {
    const result = validateManifest(withJobs([job], { protocolMinVersion: "1.0.0" }));
    expect(result.errors.some((e) => e.includes('protocolMinVersion "1.1.0"'))).toBe(true);
  });
});

describe("public site", () => {
  function withAssetsDir(bundleDir: string, bundleAssetsDir: string) {
    return validateManifest(
      minimal({
        targets: ["cloud"],
        infraRequirements: {
          publicSite: { bundleDir },
          compute: {
            enabled: true,
            handlers: [
              {
                name: "static",
                handler: "index.handler",
                auth: "session",
                routes: ["GET /", "ANY /{proxy+}"],
                publicPaths: ["/", "/_static/*", "/sign-in", "/api/session/*"],
                staticAssetPaths: ["/_static/*"],
                bundleAssetsDir,
              },
            ],
          },
        },
      }),
    );
  }

  it("accepts a sandbox setting, and leaves it unset by default", () => {
    const site = (publicSite: Record<string, unknown>) =>
      validateManifest(minimal({ targets: ["cloud"], infraRequirements: { publicSite } }));
    expect(site({ bundleDir: "site" }).manifest?.infraRequirements.publicSite).toEqual({
      bundleDir: "site",
    });
    expect(
      site({ bundleDir: "site", sandbox: false }).manifest?.infraRequirements.publicSite,
    ).toEqual({ bundleDir: "site", sandbox: false });
    expect(site({ bundleDir: "site", sandbox: "off" }).errors).toHaveLength(1);
  });

  it("accepts a site on a cloud app, with no compute", () => {
    const result = validateManifest(
      minimal({ targets: ["cloud"], infraRequirements: { publicSite: { bundleDir: "site" } } }),
    );
    expect(result.errors).toEqual([]);
    expect(result.manifest?.infraRequirements.publicSite).toEqual({ bundleDir: "site" });
  });

  // SITES-016
  it("refuses a site on an app with no cloud install", () => {
    const result = validateManifest(
      minimal({ targets: ["local"], infraRequirements: { publicSite: { bundleDir: "site" } } }),
    );
    expect(result.errors).toEqual([
      'infraRequirements.publicSite is declared but targets omits "cloud" — a public site is ' +
        "published only from the cloud",
    ]);
  });

  // SITES-035
  it.each([
    ["dist", "dist"],
    ["dist/site", "dist"],
    ["dist", "dist/assets"],
  ])("refuses a site in %j beside a handler's assets in %j", (bundleDir, bundleAssetsDir) => {
    const result = withAssetsDir(bundleDir, bundleAssetsDir);
    expect(result.errors).toEqual([
      `infraRequirements.publicSite.bundleDir "${bundleDir}" overlaps ` +
        `infraRequirements.compute.handlers["static"].bundleAssetsDir "${bundleAssetsDir}" — ` +
        "a public site needs a folder of its own in dist.zip",
    ]);
  });

  it("accepts a site beside a handler's assets whose folder only starts with its name", () => {
    expect(withAssetsDir("dist", "dist-assets").errors).toEqual([]);
  });

  it.each(["/site", "../site", "site/../x", "site//x", "site\\x", ""])(
    "refuses the folder %j",
    (bundleDir) => {
      const result = validateManifest(
        minimal({ targets: ["cloud"], infraRequirements: { publicSite: { bundleDir } } }),
      );
      expect(result.errors.join("\n")).toMatch(/publicSite\.bundleDir|bundleDir/);
      expect(result.valid).toBe(false);
    },
  );
});

describe("the offline copy", () => {
  const table = {
    name: "scores",
    columns: [{ name: "id", type: "text", primaryKey: true, notNull: true }],
  };
  function withOffline(
    offline: unknown,
    tables: unknown[] = [table],
    over: Record<string, unknown> = {},
  ) {
    return minimal({
      protocolMinVersion: "1.2.0",
      infraRequirements: { appSpecificSyncable: { tables }, offline },
      ...over,
    });
  }

  it("accepts replica: true with a syncable table", () => {
    const result = validateManifest(withOffline({ replica: true }));
    expect(result.errors).toEqual([]);
    expect(result.manifest?.infraRequirements.offline).toEqual({ replica: true });
  });

  it("accepts replica: false without a table", () => {
    expect(validateManifest(withOffline({ replica: false }, [])).errors).toEqual([]);
  });

  it("refuses replica: true without a table, naming the flag", () => {
    const result = validateManifest(withOffline({ replica: true }, []));
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      'infraRequirements.offline.replica needs a table in appSpecificSyncable, or one in appSharedData with "offline": true.',
    );
  });

  it("refuses an unknown key under offline", () => {
    const result = validateManifest(withOffline({ replica: true, shell: true }));
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toMatch(/offline/);
  });

  it("refuses replica: true on an app that needs a protocol before 1.2.0", () => {
    const result = validateManifest(
      withOffline({ replica: true }, [table], { protocolMinVersion: "1.1.0" }),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('protocolMinVersion "1.2.0"'))).toBe(true);
  });
});

// APP-LIFE-605
describe("the list for views of a library", () => {
  const tables = [
    {
      name: "image_enriched",
      columns: [
        { name: "record_id", type: "text", primaryKey: true, notNull: true },
        { name: "caption", type: "text" },
        { name: "title", type: "text" },
      ],
    },
    {
      name: "albums",
      columns: [
        { name: "album_id", type: "text", primaryKey: true, notNull: true },
        { name: "title", type: "text" },
        { name: "deleted", type: "boolean", notNull: true },
        { name: "created_at_ms", type: "bigint" },
      ],
    },
    {
      name: "pairs",
      columns: [
        { name: "left_id", type: "text", primaryKey: true, notNull: true },
        { name: "right_id", type: "text", primaryKey: true, notNull: true },
      ],
    },
  ];
  const captions = {
    name: "image_enriched",
    columns: ["record_id", "caption"],
    recordColumn: "record_id",
  };
  const albums = { name: "albums", columns: ["album_id", "title"], onlyWhere: { deleted: false } };
  const list = {
    consent: { library: "photos", extras: "captions and albums" },
    labelKeys: ["album"],
    tables: [captions, albums],
  };
  function withViews(libraryViews: unknown, over: Record<string, unknown> = {}, infra = {}) {
    return minimal({
      protocolMinVersion: "1.3.0",
      targets: ["local", "cloud"],
      infraRequirements: {
        fileAccess: [{ types: ["image/jpeg"], access: "read", rationale: "Shows photos." }],
        appSpecificSyncable: { tables },
        labelKeys: [
          { key: "album", description: "An album holds the photo." },
          { key: "faces", description: "Who is on the photo." },
        ],
        libraryViews,
        ...infra,
      },
      ...over,
    });
  }
  const errorsOf = (raw: unknown) => {
    const result = validateManifest(raw);
    expect(result.valid).toBe(result.errors.length === 0);
    return result.errors;
  };

  it("accepts Photos' list", () => {
    expect(errorsOf(withViews(list))).toEqual([]);
    expect(validateManifest(withViews(list)).manifest?.infraRequirements.libraryViews).toEqual(
      list,
    );
  });

  it("accepts an app that shows its records alone, and an app without the entry", () => {
    expect(errorsOf(withViews({ consent: { library: "recipes" } }))).toEqual([]);
    expect(errorsOf(withViews(undefined))).toEqual([]);
  });

  it("refuses a list that is not sound, naming the field", () => {
    const table = (change: Record<string, unknown>) => ({
      ...list,
      tables: [{ ...captions, ...change }],
    });
    const rows: Array<[string, unknown, string]> = [
      ["an undeclared table", table({ name: "secrets" }), '"secrets" is not a table'],
      [
        "an undeclared column",
        table({ columns: ["record_id", "mood"] }),
        'the table does not declare "mood"',
      ],
      ["an undeclared label key", { ...list, labelKeys: ["mood"] }, '"mood" is not in'],
      [
        "a column that is not the key",
        table({ recordColumn: "caption" }),
        '"caption" is not the table\'s only key',
      ],
      [
        "one of two keys",
        {
          ...list,
          tables: [{ name: "pairs", columns: ["left_id", "right_id"], recordColumn: "left_id" }],
        },
        '"left_id" is not the table\'s only key',
      ],
      ["a list without its key", table({ columns: ["caption"] }), 'add "record_id"'],
      [
        "a condition on an undeclared column",
        table({ onlyWhere: { mood: "good" } }),
        'onlyWhere: the table does not declare "mood"',
      ],
      [
        "a condition of another type",
        { ...list, tables: [{ ...albums, onlyWhere: { deleted: "no" } }] },
        'onlyWhere: "no" is no value of "deleted"',
      ],
      [
        "a condition on the column that finds a record's row",
        table({ onlyWhere: { record_id: "none" } }),
        'onlyWhere: a request names the "record_id"',
      ],
      ["a table twice", { ...list, tables: [captions, captions] }, 'duplicate table "image_enr'],
      ["a key twice", { ...list, labelKeys: ["album", "album"] }, 'duplicate key "album"'],
      ["a column twice", table({ columns: ["record_id", "record_id"] }), "duplicate column"],
      ["no words for the tables", { ...list, consent: { library: "photos" } }, "consent.extras"],
      [
        "words for nothing",
        { consent: { library: "photos", extras: "albums" } },
        "consent.extras names more than the list opens",
      ],
      ["an unknown entry", { ...list, files: true }, 'unknown key "files"'],
    ];
    for (const [what, views, message] of rows) {
      expect(errorsOf(withViews(views)).join("\n"), what).toContain(message);
    }
  });

  it("refuses each column that the platform writes, also when the app declares it", () => {
    for (const column of ["user_id", "updated_at", "deleted_at", "node_id", "_starkeep_x"]) {
      const views = { ...list, tables: [{ ...captions, columns: ["record_id", column] }] };
      expect(errorsOf(withViews(views)).join("\n"), column).toContain(
        `only the platform writes "${column}"`,
      );
    }
    const declared = [
      { ...tables[0]!, columns: [...tables[0]!.columns, { name: "node_id", type: "text" }] },
    ];
    const views = { ...list, tables: [{ ...captions, columns: ["record_id", "node_id"] }] };
    const raw = withViews(views, {}, { appSpecificSyncable: { tables: declared } });
    expect(errorsOf(raw).join("\n")).toContain('only the platform writes "node_id"');
  });

  it("refuses an app that stays on the computer, or that an older platform would take", () => {
    expect(errorsOf(withViews(list, { targets: ["local"] })).join("\n")).toContain(
      'infraRequirements.libraryViews is declared but targets omits "cloud"',
    );
    expect(errorsOf(withViews(list, { protocolMinVersion: "1.2.0" })).join("\n")).toContain(
      'infraRequirements.libraryViews needs protocolMinVersion "1.3.0"',
    );
  });

  it("refuses an app that reads every file", () => {
    const raw = withViews(list, { id: "starkeep-drive" }, { fileAccessAll: true });
    expect(errorsOf(raw).join("\n")).toContain("cannot stand beside fileAccessAll");
  });

  it("refuses words that could mislead an operator, and takes ordinary ones", () => {
    const words = (library: string) => errorsOf(withViews({ consent: { library } })).length;
    for (const good of ["photos", "photos and videos", "Rezepte für Gäste", "maps, 3D", "x"]) {
      expect(words(good), good).toBe(0);
    }
    for (const bad of [
      "",
      " photos",
      "photos ",
      "photos. Nobody sees anything else",
      "photos\nTable albums: title",
      "photos\u202e",
      "ph\u043etos",
      "photos\u200b",
      "<b>photos</b>",
      "a".repeat(41),
    ]) {
      expect(words(bad), JSON.stringify(bad)).toBeGreaterThan(0);
    }
  });
});

describe("app shared data", () => {
  const results = {
    name: "results",
    changeBy: "author",
    columns: [
      { name: "id", type: "text", primaryKey: true, notNull: true },
      { name: "points", type: "integer", notNull: true },
    ],
  };
  const todos = {
    name: "todos",
    changeBy: "everyone",
    columns: [
      { name: "id", type: "text", primaryKey: true, notNull: true },
      { name: "title", type: "text", notNull: true },
      { name: "done", type: "boolean", notNull: true },
    ],
  };
  const drafts = {
    name: "drafts",
    columns: [
      { name: "id", type: "text", primaryKey: true, notNull: true },
      { name: "created_by", type: "text" },
    ],
  };
  function withShared(appSharedData: unknown, over: Record<string, unknown> = {}, infra = {}) {
    return minimal({
      protocolMinVersion: "1.4.0",
      targets: ["local", "cloud"],
      infraRequirements: {
        appSpecificSyncable: { tables: [drafts] },
        appSharedData,
        ...infra,
      },
      ...over,
    });
  }
  /** An app without tables of its own whose browsers keep a copy. */
  const withCopies = (tables: unknown[], protocolMinVersion = "1.11.0") =>
    withShared(
      { tables },
      { protocolMinVersion },
      { appSpecificSyncable: { tables: [] }, offline: { replica: true } },
    );
  const errorsOf = (raw: unknown) => {
    const result = validateManifest(raw);
    expect(result.valid).toBe(result.errors.length === 0);
    return result.errors;
  };

  it("accepts shared tables under both rules, beside personal tables", () => {
    const raw = withShared({ tables: [results, todos] });
    expect(errorsOf(raw)).toEqual([]);
    const shared = validateManifest(raw).manifest!.infraRequirements.appSharedData!;
    expect(shared.tables.map((t) => [t.name, t.changeBy])).toEqual([
      ["results", "author"],
      ["todos", "everyone"],
    ]);
    expect(shared.files).toBe(false);
  });

  it("leaves an app without the entry as it was", () => {
    const { manifest } = validateManifest(minimal({}));
    expect(manifest!.infraRequirements).not.toHaveProperty("appSharedData");
  });

  it("refuses shared tables that break a rule, naming the field or the table (APP-LIFE-639)", () => {
    const { changeBy: _rule, ...withoutRule } = results;
    const withColumn = (name: string) => ({
      ...results,
      columns: [...results.columns, { name, type: "text" }],
    });
    const at = "infraRequirements.appSharedData";
    const rows: Array<[string, unknown, string]> = [
      [
        "no rule",
        withShared({ tables: [withoutRule] }),
        `${at}.tables.0.changeBy: Say who may change an entry: "author" or "everyone".`,
      ],
      [
        "an unknown rule",
        withShared({ tables: [{ ...results, changeBy: "team" }] }),
        `${at}.tables.0.changeBy: This version of Starkeep does not know the rule "team". ` +
          `Choose "author" or "everyone".`,
      ],
      [
        "a personal table with the same name",
        withShared({ tables: [{ ...todos, name: "drafts" }] }),
        `${at}.tables["drafts"]: appSpecificSyncable has a table with the same name.`,
      ],
      [
        "a column that the platform writes",
        withShared({ tables: [withColumn("created_by")] }),
        `${at}.tables["results"]: rename the column "created_by". Starkeep keeps the author`,
      ],
      ...["user_id", "node_id"].map((column): [string, unknown, string] => [
        `a column ${column}, which the cloud adds itself`,
        withShared({ tables: [withColumn(column)] }),
        `${at}.tables["results"]: rename the column "${column}". The cloud has one of its own`,
      ]),
      [
        "a column whose values no answer can carry",
        withShared({ tables: [withColumn("__proto__")] }),
        `${at}.tables["results"]: rename the column "__proto__". No answer of the cloud can carry`,
      ],
      [
        "no cloud target",
        withShared({ tables: [results] }, { targets: ["local"] }),
        `${at} is declared but targets omits "cloud".`,
      ],
      [
        "a protocol version from before app shared data",
        withShared({ tables: [results] }, { protocolMinVersion: "1.3.0" }),
        `${at} needs protocolMinVersion "1.4.0" or later (got "1.3.0")`,
      ],
    ];
    for (const [what, raw, message] of rows) {
      const errors = errorsOf(raw);
      expect(errors, what).toHaveLength(1);
      expect(errors[0], what).toContain(message);
    }
  });

  it("accepts tables with groups beside tables of all users and files", () => {
    const raw = withShared(
      { tables: [results, { ...todos, in: "groups" }], files: "everyone" },
      { protocolMinVersion: "1.9.0" },
    );
    expect(errorsOf(raw)).toEqual([]);
    const { tables } = validateManifest(raw).manifest!.infraRequirements.appSharedData!;
    expect(tables.map((t) => [t.name, t.in])).toEqual([
      ["results", undefined],
      ["todos", "groups"],
    ]);
  });

  const tasks = {
    name: "tasks",
    in: "groups",
    changeBy: "everyone",
    numberedBy: "number",
    columns: [
      { name: "id", type: "text", primaryKey: true, notNull: true },
      { name: "number", type: "integer" },
    ],
  };
  const comments = {
    name: "comments",
    in: "groups",
    changeBy: "author",
    belongsTo: [{ table: "tasks", field: "task_id" }],
    columns: [
      { name: "id", type: "text", primaryKey: true, notNull: true },
      { name: "task_id", type: "text", notNull: true },
      { name: "points", type: "integer" },
    ],
  };
  const linkedNow = { protocolMinVersion: "1.12.0" };

  it("accepts entries that belong to another table, and numbered entries", () => {
    const relations = {
      name: "relations",
      in: "groups",
      changeBy: "everyone",
      belongsTo: [
        { table: "tasks", field: "from_task" },
        { table: "tasks", field: "to_task" },
      ],
      columns: [
        { name: "from_task", type: "text", primaryKey: true, notNull: true },
        { name: "to_task", type: "text", primaryKey: true, notNull: true },
      ],
    };
    const raw = withShared({ tables: [comments, tasks, relations] }, linkedNow);
    expect(errorsOf(raw)).toEqual([]);
    const { tables } = validateManifest(raw).manifest!.infraRequirements.appSharedData!;
    expect(tables.map((t) => [t.belongsTo?.length, t.numberedBy])).toEqual([
      [1, undefined],
      [undefined, "number"],
      [2, undefined],
    ]);
  });

  it("refuses a declaration about belonging entries or numbers that breaks a rule, naming the table (APP-LIFE-1292)", () => {
    const at = "infraRequirements.appSharedData.tables";
    const to = (table: string, field = "task_id") => ({ belongsTo: [{ table, field }] });
    const column = (over: object) => [tasks.columns[0], { ...tasks.columns[1], ...over }];
    const twoKeys = {
      ...tasks,
      columns: [...tasks.columns, { name: "list", type: "text", primaryKey: true, notNull: true }],
    };
    const rows: Array<[string, object[], string]> = [
      [
        "a table that the manifest lacks",
        [tasks, { ...comments, ...to("lists") }],
        `${at}["comments"]: belongsTo "lists": appSharedData has no such table`,
      ],
      [
        "a personal table",
        [tasks, { ...comments, ...to("drafts") }],
        `${at}["comments"]: belongsTo "drafts": appSharedData has no such table`,
      ],
      [
        "the table itself",
        [{ ...comments, ...to("comments") }],
        `${at}["comments"]: belongsTo "comments": an entry cannot belong to its own table`,
      ],
      [
        "a table of another kind",
        [{ ...tasks, in: undefined }, comments],
        `${at}["comments"]: belongsTo "tasks": one table holds entries of groups and the other entries of all users`,
      ],
      [
        "a table that belongs to a third one",
        [tasks, comments, { ...comments, name: "reactions", ...to("comments") }],
        `${at}["reactions"]: belongsTo "comments": this table belongs to another one`,
      ],
      [
        "a table whose key has several columns",
        [twoKeys, comments],
        `${at}["comments"]: belongsTo "tasks": its key has 2 columns`,
      ],
      [
        "a field that is missing",
        [tasks, { ...comments, ...to("tasks", "task") }],
        `${at}["comments"]: belongsTo "tasks": the table has no field "task"`,
      ],
      [
        "a field of another type than the key",
        [tasks, { ...comments, ...to("tasks", "points") }],
        `${at}["comments"]: belongsTo "tasks": the field "points" has the type integer, and the key "id" has the type text`,
      ],
      [
        "one field for two entries",
        [tasks, { ...comments, belongsTo: [...comments.belongsTo, ...comments.belongsTo] }],
        `${at}["comments"]: belongsTo "tasks": another line of belongsTo names the field "task_id" already`,
      ],
      [
        "a browser's copy without the other table",
        [tasks, { ...comments, offline: true }],
        `${at}["comments"]: belongsTo "tasks": browsers keep a copy of this table, so "tasks" needs "offline": true as well`,
      ],
      [
        "files in a table of all users",
        [{ ...tasks, in: undefined, holdsFiles: true }],
        `${at}["tasks"]: holdsFiles: only a table with "in": "groups" can hold files`,
      ],
      [
        "files of an app whose groups keep none",
        [{ ...tasks, holdsFiles: true }],
        `${at}["tasks"]: holdsFiles: appSharedData.files needs "groups"`,
      ],
      [
        "a number in no field",
        [{ ...tasks, numberedBy: "nr" }],
        `${at}["tasks"]: numberedBy "nr": the table has no such field`,
      ],
      [
        "a number that is no whole number",
        [{ ...tasks, columns: column({ type: "real" }) }],
        `${at}["tasks"]: numberedBy "number": the field needs the type integer`,
      ],
      [
        "a number in the key",
        [{ ...tasks, columns: column({ primaryKey: true, notNull: true }) }],
        `${at}["tasks"]: numberedBy "number": the field cannot be part of the key`,
      ],
      [
        "a number that is required",
        [{ ...tasks, columns: column({ notNull: true }) }],
        `${at}["tasks"]: numberedBy "number": leave out "notNull"`,
      ],
    ];
    for (const [what, tables, message] of rows) {
      const offline = tables.some((table) => "offline" in table) && { offline: { replica: true } };
      const errors = errorsOf(withShared({ tables }, linkedNow, { ...offline }));
      expect(errors, what).toHaveLength(1);
      expect(errors[0], what).toContain(message);
    }
    const holding = { ...tasks, numberedBy: undefined, holdsFiles: true };
    const keys = [
      [{ name: "id", type: "integer", primaryKey: true, notNull: true }],
      twoKeys.columns,
    ];
    for (const columns of keys) {
      const raw = { files: "groups", tables: [{ ...holding, columns }] };
      expect(errorsOf(withShared(raw, linkedNow))).toEqual([
        expect.stringContaining(
          `${at}["tasks"]: holdsFiles: the key needs to be one field of the type text`,
        ),
      ]);
    }
    const old = { protocolMinVersion: "1.11.0" };
    expect(errorsOf(withShared({ files: "groups", tables: [holding] }, old))[0]).toContain(
      `${at}["tasks"].holdsFiles needs protocolMinVersion "1.12.0"`,
    );
    expect(errorsOf(withShared({ tables: [tasks, comments] }, old))[0]).toContain(
      `${at}["tasks"].numberedBy needs protocolMinVersion "1.12.0" or later (got "1.11.0")`,
    );
    expect(
      errorsOf(withShared({ tables: [{ ...tasks, numberedBy: undefined }, comments] }, old))[0],
    ).toContain(`${at}["comments"].belongsTo needs protocolMinVersion "1.12.0"`);
    const none = withShared({ tables: [tasks, { ...comments, belongsTo: [] }] }, linkedNow);
    expect(errorsOf(none)).toHaveLength(1);
  });

  it("refuses a table with groups that breaks a rule, naming the table (APP-LIFE-639)", () => {
    const at = "infraRequirements.appSharedData.tables";
    const now = { protocolMinVersion: "1.9.0" };
    const rows: Array<[string, unknown, string]> = [
      ...["group", "everyone", "", true, null].map((value): [string, unknown, string] => [
        `entries that belong to ${JSON.stringify(value)}`,
        withShared({ tables: [{ ...todos, in: value }] }, now),
        `${at}.0.in: Set "in" to "groups"`,
      ]),
      [
        "a protocol version from before groups",
        withShared(
          { tables: [results, { ...todos, in: "groups" }] },
          { protocolMinVersion: "1.8.0" },
        ),
        `${at}["todos"].in needs protocolMinVersion "1.9.0" or later (got "1.8.0")`,
      ],
      [
        "a column with the name under which an entry carries its group",
        withShared(
          {
            tables: [
              // A table of all users may use the name.
              { ...results, columns: [...results.columns, { name: "group_id", type: "text" }] },
              {
                ...todos,
                in: "groups",
                columns: [...todos.columns, { name: "group_id", type: "text" }],
              },
            ],
          },
          now,
        ),
        `${at}["todos"]: rename the column "group_id"`,
      ],
    ];
    for (const [what, raw, message] of rows) {
      const errors = errorsOf(raw);
      expect(errors, what).toHaveLength(1);
      expect(errors[0], what).toContain(message);
    }
  });

  it('says in plain words that the rule "app" does not exist yet (APP-LIFE-639)', () => {
    expect(errorsOf(withShared({ tables: [{ ...results, changeBy: "app" }] }))).toEqual([
      'infraRequirements.appSharedData.tables.0.changeBy: The rule "app" is not available yet. ' +
        'Choose "author" or "everyone".',
    ]);
  });

  it("accepts shared files beside a shared table", () => {
    const raw = withShared(
      { tables: [results], files: "everyone" },
      { protocolMinVersion: "1.6.0" },
    );
    expect(errorsOf(raw)).toEqual([]);
    expect(validateManifest(raw).manifest!.infraRequirements.appSharedData!.files).toBe("everyone");
  });

  it.each([
    ["groups alone", "groups"],
    ["groups alone, in a list", ["groups"]],
    ["groups and all users", ["everyone", "groups"]],
    ["groups and all users, in the other order", ["groups", "everyone"]],
  ])("accepts files for %s beside a table with groups", (_what, files) => {
    const raw = withShared(
      { tables: [results, { ...todos, in: "groups" }], files },
      { protocolMinVersion: "1.10.0" },
    );
    expect(errorsOf(raw)).toEqual([]);
    expect(validateManifest(raw).manifest!.infraRequirements.appSharedData!.files).toEqual(files);
  });

  it("refuses shared files that break a rule, naming the field (APP-LIFE-782)", () => {
    const at = "infraRequirements.appSharedData";
    const now = { protocolMinVersion: "1.6.0" };
    const everyone = { tables: [results], files: "everyone" };
    const rows: Array<[string, unknown, string]> = [
      ...["author", "app", "", true, "group", [], ["everyone", "all"], ["groups", "groups"]].map(
        (files): [string, unknown, string] => [
          `the rule ${JSON.stringify(files)}`,
          withShared({ tables: [results], files }, now),
          `${at}.files: Set "files" to "everyone" for files of all users, to "groups" for files that ` +
            `belong to groups, or to ["everyone", "groups"] for both. Leave it out for no files.`,
        ],
      ),
      [
        "no shared table that could name a file",
        withShared({ files: "everyone" }, now),
        `${at}.files needs a table under ${at}.tables.`,
      ],
      [
        "no cloud target",
        withShared(everyone, { ...now, targets: ["local"] }),
        `${at} is declared but targets omits "cloud".`,
      ],
      [
        "a protocol version from before shared files",
        withShared(everyone, { protocolMinVersion: "1.5.0" }),
        `${at}.files needs protocolMinVersion "1.6.0" or later (got "1.5.0")`,
      ],
      ...["groups", ["everyone", "groups"]].flatMap((files): [string, unknown, string][] => [
        [
          "files in groups without a table with groups",
          withShared({ tables: [results], files }, { protocolMinVersion: "1.10.0" }),
          `${at}.files names "groups", so a table under ${at}.tables needs "in": "groups".`,
        ],
        [
          "files in groups without any table",
          withShared({ files }, { protocolMinVersion: "1.10.0" }),
          `${at}.files needs a table under ${at}.tables.`,
        ],
        [
          "a protocol version from before files in groups",
          withShared(
            { tables: [results, { ...todos, in: "groups" }], files },
            { protocolMinVersion: "1.9.0" },
          ),
          `${at}.files needs protocolMinVersion "1.10.0" or later (got "1.9.0")`,
        ],
      ]),
    ];
    for (const [what, raw, message] of rows) {
      const errors = errorsOf(raw);
      expect(errors, what).toHaveLength(1);
      expect(errors[0], what).toContain(message);
    }
  });

  it("takes the mark for copies in the browser from an app with an offline copy (APP-DEV-1258)", () => {
    const where = 'infraRequirements.appSharedData.tables["results"].offline';
    const tables = [todos, { ...results, offline: true }];
    expect(errorsOf(withCopies(tables))).toEqual([]);
    expect(errorsOf(withCopies([{ ...todos, in: "groups", offline: true }]))).toEqual([]);
    expect(errorsOf(withShared({ tables }, { protocolMinVersion: "1.11.0" }))).toEqual([
      `${where} needs infraRequirements.offline.replica. A browser keeps the table in the app's offline copy`,
    ]);
    expect(errorsOf(withCopies(tables, "1.10.0"))).toEqual([
      `${where} needs protocolMinVersion "1.11.0" or later (got "1.10.0"), so an older platform refuses the app by its version`,
    ]);
    expect(errorsOf(withCopies([todos]))).toEqual([
      'infraRequirements.offline.replica needs a table in appSpecificSyncable, or one in appSharedData with "offline": true.',
    ]);
    expect(errorsOf(withShared({ tables: [{ ...results, offline: false }] }))).toEqual([]);
    expect(errorsOf(withShared({ tables: [{ ...results, offline: "true" }] }))).toEqual([
      expect.stringContaining("appSharedData.tables.0.offline: Expected boolean"),
    ]);
  });

  it("holds a shared table to the rules of every table", () => {
    const rows: Array<[string, unknown, string]> = [
      ["no key", { ...results, columns: [results.columns[1]] }, '"primaryKey": true'],
      [
        "a column twice",
        { ...results, columns: [...results.columns, results.columns[1]] },
        "two columns with one name",
      ],
      [
        "an index on an undeclared column",
        { ...results, indexes: [{ columns: ["team"] }] },
        "An index may only name columns",
      ],
      ["a misspelled key", { ...results, index: [] }, 'did you mean "indexes"?'],
    ];
    for (const [what, table, message] of rows) {
      expect(errorsOf(withShared({ tables: [table] })).join("\n"), what).toContain(message);
    }
    expect(errorsOf(withShared({ tables: [results, results] })).join("\n")).toContain(
      "must not share one name",
    );
  });

  it("keeps table names that start with _starkeep_ for the platform", () => {
    const message = 'Table names that start with "_starkeep_" belong to Starkeep.';
    const name = "_starkeep_set_todos";
    expect(errorsOf(withShared({ tables: [{ ...todos, name }] })).join("\n")).toContain(message);
    const personal = { appSpecificSyncable: { tables: [{ ...drafts, name }] } };
    expect(errorsOf(withShared(undefined, {}, personal)).join("\n")).toContain(message);
  });
});
