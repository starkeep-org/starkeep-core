/**
 * The consent words for the permissions only a cloud install creates: the
 * public website, background jobs, the offline copy and views of a member's
 * library. A local install shows none of them; a cloud install shows
 * each, and the offline copy's lines name the shared address's exposure.
 */
import { describe, expect, it } from "vitest";
import type { SharedFilesField } from "@starkeep/protocol-primitives";
import {
  cloudOnlyPermissions,
  consentDiffers,
  consentLines,
  libraryViewsConsent,
  offlineConsent,
  OFFLINE_COPY_CONSENT,
  SHARED_ADDRESS_COPY_CONSENT,
  SHARED_ADDRESS_ENTRIES_CONSENT,
  SHARED_ADDRESS_MOVE_CONSENT,
  sharedAddressMoveConsent,
  type ConsentManifest,
} from "../src/consent-text";

const offline: ConsentManifest = {
  id: "tally",
  name: "Tally",
  infraRequirements: {
    fileAccess: [{ types: ["image/png"], access: "read" }],
    offline: { replica: true },
  },
};

const everything: ConsentManifest = {
  id: "tally",
  name: "Tally",
  infraRequirements: {
    fileAccess: [{ types: ["image/png"], access: "read" }],
    publicSite: { bundleDir: "site" },
    jobs: [{ name: "digest", mode: "read", description: "Sends a digest." }],
    offline: { replica: true },
  },
};

const noInstall = { kind: "skip" } as const;

const photos: ConsentManifest = {
  id: "photos",
  name: "Photos",
  infraRequirements: {
    fileAccess: [{ types: ["image/png"], access: "read" }],
    libraryViews: {
      consent: { library: "photos", extras: "captions and albums" },
      labelKeys: ["album"],
      tables: [
        { name: "image_enriched", columns: ["record_id", "caption"], recordColumn: "record_id" },
        {
          name: "albums",
          columns: ["album_id", "title", "cover_record_id"],
          onlyWhere: { deleted: false },
        },
      ],
    },
  },
};
type Views = NonNullable<NonNullable<ConsentManifest["infraRequirements"]>["libraryViews"]>;
/** Photos with another list for views, or with none. */
function photosWith(change: ((views: Views) => Views) | null): ConsentManifest {
  const { libraryViews, ...rest } = photos.infraRequirements!;
  return {
    ...photos,
    infraRequirements:
      change === null ? rest : { ...rest, libraryViews: change(structuredClone(libraryViews!)) },
  };
}

describe("offlineConsent (APP-LIFE-297)", () => {
  it("says the copy's sentence on an own address, and adds the exposure on the shared one", () => {
    expect(offlineConsent(offline, "own")).toEqual([OFFLINE_COPY_CONSENT]);
    expect(offlineConsent(offline, "shared")).toEqual([
      OFFLINE_COPY_CONSENT,
      SHARED_ADDRESS_COPY_CONSENT,
    ]);
    expect(OFFLINE_COPY_CONSENT).toBe(
      "Keeps a copy of your data for this app in each browser you use it in, so it works offline.",
    );
    expect(SHARED_ADDRESS_COPY_CONSENT).toBe(
      "Other apps on the shared address can read this copy.",
    );
    // The move question stands alone, so it names the copies itself (APP-LIFE-312).
    expect(SHARED_ADDRESS_MOVE_CONSENT).toBe(
      "Other apps on the shared address can read members' offline copies.",
    );
  });

  it("names each table of all users that browsers keep, and who else can read it (APP-LIFE-1254)", () => {
    const appSharedData = {
      tables: [
        { name: "games", changeBy: "everyone" as const, offline: true },
        { name: "results", changeBy: "author" as const, offline: true },
        { name: "messages", changeBy: "everyone" as const },
      ],
    };
    const league = {
      id: "league",
      infraRequirements: { offline: { replica: true }, appSharedData },
    };
    const copies = "Each user's browser keeps a copy of games, results, so the app works offline.";
    expect(offlineConsent(league, "own")).toEqual([copies]);
    expect(offlineConsent(league, "shared")).toEqual([copies, SHARED_ADDRESS_ENTRIES_CONSENT]);
    expect(SHARED_ADDRESS_ENTRIES_CONSENT).toBe(
      "Other apps on the shared address can read this copy, with the entries that other people added.",
    );
    const both = {
      ...league,
      infraRequirements: { ...league.infraRequirements, appSpecificSyncable: { tables: [{}] } },
    };
    expect(offlineConsent(both, "own")).toEqual([OFFLINE_COPY_CONSENT, copies]);
    expect(sharedAddressMoveConsent(offline, league)).toBe(
      "Other apps on the shared address can read members' offline copies, with the entries that other people added.",
    );
    expect(sharedAddressMoveConsent(offline)).toBe(SHARED_ADDRESS_MOVE_CONSENT);

    const unmarked = structuredClone(league);
    unmarked.infraRequirements.appSharedData.tables[1]!.offline = false;
    expect(consentDiffers(unmarked, league)).toBe(true);
    expect(consentDiffers(league, structuredClone(league))).toBe(false);
  });

  it("names the tables of groups in the same way, also before a move (APP-LIFE-1255)", () => {
    const tasks = { name: "tasks", changeBy: "everyone" as const, in: "groups" as const };
    const todo = (offline?: boolean) => ({
      id: "todo",
      infraRequirements: {
        offline: { replica: true },
        appSpecificSyncable: { tables: [{}] },
        appSharedData: { tables: [{ ...tasks, offline }] },
      },
    });
    expect(offlineConsent(todo(true), "shared")).toEqual([
      OFFLINE_COPY_CONSENT,
      "Each user's browser keeps a copy of tasks, so the app works offline.",
      SHARED_ADDRESS_ENTRIES_CONSENT,
    ]);
    expect(offlineConsent(todo(), "shared")).toEqual([
      OFFLINE_COPY_CONSENT,
      SHARED_ADDRESS_COPY_CONSENT,
    ]);
    expect(sharedAddressMoveConsent(todo(true))).toContain("the entries that other people added");
    expect(sharedAddressMoveConsent(todo())).toBe(SHARED_ADDRESS_MOVE_CONSENT);
  });

  it("leaves out the exposure when no address is in view", () => {
    expect(offlineConsent(offline, undefined)).toEqual([OFFLINE_COPY_CONSENT]);
  });

  it("says nothing for an app without the copy, or with replica false", () => {
    expect(offlineConsent({ id: "dice", infraRequirements: {} }, "shared")).toEqual([]);
    expect(
      offlineConsent({ id: "dice", infraRequirements: { offline: { replica: false } } }, "shared"),
    ).toEqual([]);
  });
});

describe("cloudOnlyPermissions (APP-LIFE-311, APP-LIFE-097)", () => {
  it("names each permission only a cloud install creates", () => {
    expect(cloudOnlyPermissions(everything)).toEqual([
      "public-website",
      "background-jobs",
      "offline-copy",
    ]);
    expect(cloudOnlyPermissions(offline)).toEqual(["offline-copy"]);
  });

  it("names none for an app that asks only for files and public links", () => {
    expect(
      cloudOnlyPermissions({
        id: "dice",
        infraRequirements: {
          fileAccess: [{ types: ["image/png"], access: "read" }],
          publicSharing: true,
          jobs: [],
          offline: { replica: false },
        },
      }),
    ).toEqual([]);
  });
});

describe("consentLines", () => {
  // APP-LIFE-019, SITES-023
  it("leaves every cloud-only line out of a local install", () => {
    const text = consentLines(everything, noInstall, { target: "local" }).join("\n");
    expect(text).toContain("Tally asks for access to these files.");
    expect(text).not.toContain("Public website");
    expect(text).not.toContain("Background jobs");
    expect(text).not.toContain("Offline copy");
    expect(text).not.toContain(OFFLINE_COPY_CONSENT);
  });

  // APP-LIFE-297
  it("prints the offline lines under Offline copy: for a cloud install", () => {
    const shared = consentLines(offline, noInstall, { target: "cloud", address: "shared" });
    expect(shared.slice(-4)).toEqual([
      "",
      "Offline copy:",
      `  - ${OFFLINE_COPY_CONSENT}`,
      `  - ${SHARED_ADDRESS_COPY_CONSENT}`,
    ]);
    const own = consentLines(offline, noInstall, { target: "cloud", address: "own" });
    expect(own.slice(-3)).toEqual(["", "Offline copy:", `  - ${OFFLINE_COPY_CONSENT}`]);
  });

  it("shows the public website and the jobs for a cloud install", () => {
    const text = consentLines(everything, noInstall, { target: "cloud", address: "own" }).join(
      "\n",
    );
    expect(text).toContain("Public website: When installed in the cloud, Tally publishes");
    expect(text).toContain("Background jobs:\n  - digest: Sends a digest.");
  });
});

describe("consentDiffers on the offline copy (APP-LIFE-090)", () => {
  const without: ConsentManifest = { ...offline, infraRequirements: { fileAccess: [] } };
  const withCopy: ConsentManifest = {
    ...without,
    infraRequirements: { offline: { replica: true } },
  };

  it("asks again when an update adds or removes the copy", () => {
    expect(consentDiffers(without, withCopy)).toBe(true);
    expect(consentDiffers(withCopy, without)).toBe(true);
  });

  it("asks nothing when the copy stays, or replica false stands for no copy", () => {
    expect(consentDiffers(withCopy, { ...withCopy })).toBe(false);
    expect(
      consentDiffers(without, { ...without, infraRequirements: { offline: { replica: false } } }),
    ).toBe(false);
  });
});

// APP-LIFE-604
describe("the consent to views of a library", () => {
  it("says the approved sentence, then the files and each table, column and label", () => {
    expect(libraryViewsConsent(photos)).toEqual([
      "People whom you let view your photos also see captions and albums.",
      "Files: images",
      "Table image_enriched: record_id, caption",
      "Table albums: album_id, title, cover_record_id (only where deleted is false)",
      "Label: album",
    ]);
  });

  it("names a column that the author's words leave out", () => {
    const more = photosWith((v) => ({
      ...v,
      tables: [{ name: "image_enriched", columns: ["record_id", "caption", "diary"] }],
    }));
    expect(libraryViewsConsent(more)).toContain("Table image_enriched: record_id, caption, diary");
  });

  it("names every kind of file once, also one that the author's words leave out", () => {
    const reads = (types: string[][]): ConsentManifest => ({
      ...photos,
      infraRequirements: {
        fileAccess: types.map((t) => ({ types: t, access: "read" as const })),
        libraryViews: { consent: { library: "album covers" } },
      },
    });
    const covers = [["image/png", "video/mp4"], ["image/jpeg"], ["document/pdf"]];
    expect(libraryViewsConsent(reads(covers))).toEqual([
      "You can let another person view your album covers.",
      "Files: images, videos, documents",
    ]);
    // An app that reads no file opens none.
    expect(libraryViewsConsent(reads([]))).toHaveLength(1);
  });

  it("speaks of the library and its files alone when the list opens nothing else", () => {
    const alone = photosWith(() => ({ consent: { library: "recipes" } }));
    expect(libraryViewsConsent(alone)).toEqual([
      "You can let another person view your recipes.",
      "Files: images",
    ]);
    expect(libraryViewsConsent(photosWith(null))).toEqual([]);
  });

  it("shows for a cloud install and not for a local one", () => {
    const cloud = consentLines(photos, noInstall, { target: "cloud", address: "own" });
    expect(cloud.slice(-7)).toEqual([
      "",
      "Library views:",
      ...libraryViewsConsent(photos).map((line) => `  - ${line}`),
    ]);
    const local = consentLines(photos, noInstall, { target: "local" }).join("\n");
    expect(local).toContain("Photos asks for access to these files.");
    expect(local).not.toContain("Library views");
    expect(local).not.toContain("captions and albums");
  });

  // ACCESS-607
  it("says that existing viewers see what an update adds", () => {
    const line =
      "People who already view another person's photos in Photos will also see what this version adds.";
    const says = (from: ConsentManifest | null | "unknown", to: ConsentManifest) =>
      libraryViewsConsent(
        to,
        from === null || from === "unknown" ? from : { manifest: from, hasViews: false },
      ).at(-1) === line;
    const more: Record<string, ConsentManifest> = {
      "a table": photosWith((v) => ({
        ...v,
        tables: [...v.tables!, { name: "notes", columns: ["id"] }],
      })),
      "a column": photosWith((v) => ({
        ...v,
        tables: v.tables!.map((t) => ({ ...t, columns: [...t.columns, "extra"] })),
      })),
      "a label key": photosWith((v) => ({ ...v, labelKeys: ["album", "faces"] })),
      "rows that a condition kept out": photosWith((v) => ({
        ...v,
        tables: v.tables!.map(({ onlyWhere: _, ...t }) => t),
      })),
      "every row of a table that asked for one record": photosWith((v) => ({
        ...v,
        tables: v.tables!.map(({ recordColumn: _, ...t }) => t),
      })),
      "a file type": {
        ...photos,
        infraRequirements: {
          ...photos.infraRequirements,
          fileAccess: [
            ...photos.infraRequirements!.fileAccess!,
            { types: ["document/pdf"], access: "read" },
          ],
        },
      },
    };
    for (const [addition, next] of Object.entries(more)) {
      expect(says(photos, next), addition).toBe(true);
      expect(says(next, photos), `without ${addition}`).toBe(false);
      expect(consentDiffers(photos, next), addition).toBe(true);
    }
    // Nothing new, a first install and an app that had no views stay silent.
    expect(says(photos, photos)).toBe(false);
    expect(says(null, photos)).toBe(false);
    expect(says(photosWith(null), photos)).toBe(false);
    // A cloud that gives no answer may hold views.
    expect(says("unknown", photos)).toBe(true);
    const where = { target: "cloud", deployed: { manifest: photos } } as const;
    expect(consentLines(more["a label key"]!, noInstall, where)).toContain(`  - ${line}`);
  });

  // ACCESS-645
  it("says so too when views remain from before a version without a list", () => {
    const line =
      "People who already view another person's photos in Photos will also see what this version adds.";
    const without = photosWith(null);
    // A row without a manifest comes from an install before the views.
    for (const manifest of [without, null]) {
      expect(libraryViewsConsent(photos, { manifest, hasViews: true })).toContain(line);
      expect(libraryViewsConsent(photos, { manifest, hasViews: false })).not.toContain(line);
      expect(libraryViewsConsent(photos, { manifest })).not.toContain(line);
    }
    // The version without a list opens nothing, and the same list adds nothing.
    expect(libraryViewsConsent(without, { manifest: photos, hasViews: true })).toEqual([]);
    expect(libraryViewsConsent(photos, { manifest: photos, hasViews: true })).not.toContain(line);
  });

  // APP-LIFE-311
  it("counts as a permission that only a cloud install creates", () => {
    expect(cloudOnlyPermissions(photos)).toEqual(["library-views"]);
    expect(cloudOnlyPermissions(photosWith(null))).toEqual([]);
  });
});

// APP-LIFE-090, APP-LIFE-604
describe("consentDiffers on views of a library", () => {
  it("asks again for any change of the list or of its words", () => {
    const changes: Record<string, ConsentManifest> = {
      "no list": photosWith(null),
      "another table": photosWith((v) => ({
        ...v,
        tables: [...v.tables!, { name: "notes", columns: ["id"] }],
      })),
      "another column": photosWith((v) => ({
        ...v,
        tables: v.tables!.map((t) => ({ ...t, columns: [...t.columns, "extra"] })),
      })),
      "another label key": photosWith((v) => ({ ...v, labelKeys: ["album", "faces"] })),
      "no condition": photosWith((v) => ({
        ...v,
        tables: v.tables!.map(({ onlyWhere: _, ...t }) => t),
      })),
      "another condition": photosWith((v) => ({
        ...v,
        tables: v.tables!.map((t) => ({ ...t, onlyWhere: { deleted: true } })),
      })),
      "a table that lists every row": photosWith((v) => ({
        ...v,
        tables: v.tables!.map(({ recordColumn: _, ...t }) => t),
      })),
      "other words": photosWith((v) => ({ ...v, consent: { ...v.consent, extras: "albums" } })),
    };
    for (const [change, next] of Object.entries(changes)) {
      expect(consentDiffers(photos, next), change).toBe(true);
      expect(consentDiffers(next, photos), change).toBe(true);
    }
  });

  it("asks nothing when only an order changed", () => {
    const reordered = photosWith((v) => ({
      ...v,
      tables: [...v.tables!].reverse().map((t) => ({ ...t, columns: [...t.columns].reverse() })),
    }));
    expect(consentDiffers(photos, reordered)).toBe(false);
  });
});

describe("the consent to app shared data", () => {
  type Table = {
    name: string;
    changeBy: "author" | "everyone";
    in?: "groups";
    belongsTo?: { table: string; field: string }[];
    numberedBy?: string;
    holdsFiles?: boolean;
  };
  const RESULTS: Table = { name: "results", changeBy: "author" };
  const TODOS: Table = { name: "todos", changeBy: "everyone" };
  const league = (...tables: Table[]): ConsentManifest => ({
    id: "league",
    name: "League",
    infraRequirements: { appSharedData: { tables } },
  });
  const withFiles = (files: SharedFilesField = "everyone") => ({
    ...league(TODOS),
    infraRequirements: { appSharedData: { tables: [TODOS], files } },
  });
  const skip = { kind: "skip" } as const;

  it("names each table, who changes it, and who counts as a user (APP-LIFE-638)", () => {
    const printed = consentLines(league(RESULTS, TODOS), skip, { target: "cloud" });
    expect(printed.slice(1)).toEqual([
      "",
      "Shared by all users:",
      "  - All users of League read together: results, todos.",
      "  - results: only the person who added an entry can change it. An admin can delete it.",
      "  - todos: every user can change and delete every entry.",
      '  - Accounts with "All apps" are users of League too.',
    ]);
  });

  it("tells the tables with groups from those of all users (APP-LIFE-962)", () => {
    const LABELS = { name: "labels", changeBy: "everyone" } as const;
    const TASKS = { name: "tasks", changeBy: "everyone", in: "groups" } as const;
    const COMMENTS = { name: "comments", changeBy: "author", in: "groups" } as const;
    const inGroups = [
      "",
      "Shared in groups:",
      "  - Groups keep the entries of: tasks, comments. Any user of League can create a group, and this person chooses who reads and who changes its entries.",
      "  - tasks: everyone who can write in a group can change and delete its entries.",
      "  - comments: only the person who added an entry can change it. The owner of the group can delete it.",
    ];
    const users = '  - Accounts with "All apps" are users of League too.';
    const linesOf = (...tables: Table[]) =>
      consentLines(league(...tables), skip, { target: "cloud" }).slice(1);
    expect(linesOf(LABELS, TASKS, COMMENTS)).toEqual([
      "",
      "Shared by all users:",
      "  - All users of League read together: labels.",
      "  - labels: every user can change and delete every entry.",
      users,
      ...inGroups,
    ]);
    expect(linesOf(TASKS, COMMENTS)).toEqual([...inGroups, users]);
    // An update that opens a table to other people asks again.
    const { in: _groups, ...ofAll } = TASKS;
    expect(consentDiffers(league(LABELS), league(LABELS, TASKS))).toBe(true);
    expect(consentDiffers(league(TASKS), league(ofAll))).toBe(true);
    expect(consentDiffers(league(TASKS), league(TASKS))).toBe(false);
  });

  it("names the files that all users keep together, and who decides about them (APP-LIFE-780)", () => {
    const line =
      "  - All users of League keep files together. League decides who can open, add and remove a file.";
    const printed = consentLines(withFiles(), skip, { target: "cloud" });
    expect(printed).toContain(line);
    expect(printed.filter((l) => l !== line)).toEqual(
      consentLines(league(TODOS), skip, { target: "cloud" }),
    );
    expect(consentLines(withFiles(), skip, { target: "local" })).toHaveLength(1);
  });

  it("asks again for an update that adds or drops shared files (APP-LIFE-781)", () => {
    expect(consentDiffers(league(TODOS), withFiles())).toBe(true);
    expect(consentDiffers(withFiles(), league(TODOS))).toBe(true);
    expect(consentDiffers(withFiles(), withFiles())).toBe(false);
    // An installed version without the entry and one with "files: false" ask for the same.
    expect(consentDiffers(league(TODOS), withFiles(false))).toBe(false);
    // Another answer to the question who opens the files asks again, too.
    const answers: SharedFilesField[] = [false, "everyone", "groups", ["everyone", "groups"]];
    for (const before of answers) {
      for (const after of answers) {
        expect(consentDiffers(withFiles(before), withFiles(after))).toBe(before !== after);
      }
    }
    expect(consentDiffers(withFiles("groups"), withFiles(["groups"]))).toBe(false);
    expect(
      consentDiffers(withFiles(["groups", "everyone"]), withFiles(["everyone", "groups"])),
    ).toBe(false);
  });

  it("says who opens the files of groups, alone and beside files of all users (APP-LIFE-1191)", () => {
    const TASKS = { name: "tasks", changeBy: "everyone", in: "groups" } as const;
    const linesOf = (files: SharedFilesField) =>
      consentLines(
        { ...league(TASKS), infraRequirements: { appSharedData: { tables: [TASKS], files } } },
        skip,
        { target: "cloud" },
      ).slice(1);
    const inGroups = [
      "",
      "Shared in groups:",
      "  - Groups keep the entries of: tasks. Any user of League can create a group, and this person chooses who reads and who changes its entries.",
      "  - tasks: everyone who can write in a group can change and delete its entries.",
      "  - Groups keep files. Everyone in a group can open its files, and everyone who can write in the group can add and remove them.",
    ];
    const users = '  - Accounts with "All apps" are users of League too.';
    expect(linesOf("groups")).toEqual([...inGroups, users]);
    expect(linesOf(["everyone", "groups"])).toEqual([
      "",
      "Shared by all users:",
      "  - All users of League keep files together. League decides who can open, add and remove a file.",
      users,
      ...inGroups,
    ]);
    expect(linesOf("everyone").join()).not.toContain("Groups keep files");
  });

  it("names the tables whose entries go when somebody deletes another one (APP-LIFE-1291)", () => {
    const toTask = [{ table: "tasks", field: "task_id" }];
    const TASKS: Table = { name: "tasks", changeBy: "everyone", in: "groups" };
    const COMMENTS: Table = { name: "comments", changeBy: "author", in: "groups" };
    const NOTES: Table = { name: "notes", changeBy: "everyone", in: "groups" };
    const linked = league(
      TASKS,
      { ...COMMENTS, belongsTo: toTask },
      { ...NOTES, belongsTo: toTask },
      RESULTS,
      { ...TODOS, belongsTo: [{ table: "results", field: "result" }] },
    );
    const printed = consentLines(linked, skip, { target: "cloud" });
    const line =
      "  - Deleting an entry of tasks also deletes what belongs to it in comments and notes, whoever added it.";
    expect(printed.indexOf(line)).toBeGreaterThan(printed.indexOf("Shared in groups:"));
    expect(printed).toContain(
      "  - Deleting an entry of results also deletes what belongs to it in todos, whoever added it.",
    );
    expect(printed.join("\n")).not.toMatch(/erase|for good|permanently/);

    const plain = league(TASKS, COMMENTS, NOTES, RESULTS, TODOS);
    expect(consentLines(plain, skip, { target: "cloud" }).join()).not.toContain("belongs to it");
    expect(consentDiffers(plain, linked)).toBe(true);
    expect(consentDiffers(linked, plain)).toBe(true);
    expect(consentDiffers(linked, linked)).toBe(false);
    const byOther = { ...COMMENTS, belongsTo: [{ table: "tasks", field: "other_task" }] };
    expect(
      consentDiffers(league(TASKS, { ...COMMENTS, belongsTo: toTask }), league(TASKS, byOther)),
    ).toBe(true);
    const holding = league(TASKS, { ...COMMENTS, belongsTo: toTask, holdsFiles: true });
    expect(consentLines(holding, skip, { target: "cloud" })).toContain(
      "  - Deleting an entry of tasks also deletes what belongs to it in comments, with its files, whoever added it.",
    );
    const without = league(TASKS, { ...COMMENTS, belongsTo: toTask });
    expect([consentDiffers(without, holding), consentDiffers(holding, without)]).toEqual([
      true,
      true,
    ]);
    // Numbers change nobody's access.
    expect(consentDiffers(league(TASKS), league({ ...TASKS, numberedBy: "number" }))).toBe(false);
  });

  it("says nothing on this computer, and nothing for an app without shared tables", () => {
    const local = consentLines(league(RESULTS), skip, { target: "local" });
    expect(local).toHaveLength(1);
    const none = consentLines(league(), skip, { target: "cloud" });
    expect(none).toHaveLength(1);
  });

  it("counts as a permission that only a cloud install creates (APP-LIFE-311)", () => {
    expect(cloudOnlyPermissions(league(TODOS))).toEqual(["app-shared-data"]);
    expect(cloudOnlyPermissions(league())).toEqual([]);
  });

  it("asks again for another table or another rule, and not for another order (APP-LIFE-641)", () => {
    const now = league(RESULTS, TODOS);
    const strict = league(RESULTS, { ...TODOS, changeBy: "author" });
    for (const next of [league(), league(RESULTS), strict]) {
      expect(consentDiffers(now, next)).toBe(true);
      expect(consentDiffers(next, now)).toBe(true);
    }
    expect(consentDiffers(now, league(TODOS, RESULTS))).toBe(false);
  });
});
