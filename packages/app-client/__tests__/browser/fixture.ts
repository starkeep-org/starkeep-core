import type { SyncableTableDeclaration as OfflineTable } from "@starkeep/storage-sqlite";

/** The app the browser tests' pages run as. */
export const DICE_DECLARATION = {
  tables: [
    {
      name: "scores",
      columns: [
        { name: "id", type: "text", primaryKey: true, notNull: true },
        { name: "points", type: "integer" },
      ],
    },
  ],
};

/** The app's common-record access, as its manifest declares it. */
export const DICE_ACCESS = {
  fileAccess: [
    {
      types: ["image/jpeg"],
      access: "readwrite" as const,
      metadataWrite: true,
      rationale: "Labels the photos a roll lands on",
    },
  ],
  labelKeys: [{ key: "faces", description: "Who is in the photo" }],
};

/** The access the install granted, as the session probe answers it. */
export const DICE_INSTALLED_ACCESS = {
  grants: [{ typeId: "image/jpeg", access: "readwrite" }],
  labelKeys: ["faces"],
};

export const DICE_MANIFEST = {
  id: "dice",
  name: "Dice",
  version: "0.1.0",
  tier: "community",
  protocolMinVersion: "1.2.0",
  infraRequirements: {
    appSpecificSyncable: DICE_DECLARATION,
    ...DICE_ACCESS,
    offline: { replica: true },
  },
};

const TASKS = [
  { name: "id", type: "text" as const, primaryKey: true, notNull: true },
  { name: "title", type: "text" as const },
  { name: "done", type: "boolean" as const },
];

const todo = (version: string, table: OfflineTable) => ({
  ...DICE_MANIFEST,
  id: "todo",
  name: "Todo",
  version,
  infraRequirements: {
    ...DICE_MANIFEST.infraRequirements,
    appSpecificSyncable: { tables: [table] },
  },
});

/** An app with two versions, whose newer one gives a task a due date. The cloud has the newer one. */
export const TODO = todo("0.1.0", { name: "tasks", columns: TASKS });
export const TODO_WITH_DUE_DATES = todo("0.2.0", {
  name: "tasks",
  columns: [...TASKS, { name: "due", type: "text" }],
  indexes: [{ columns: ["done", "due"] }],
});

const GAME = [
  { name: "id", type: "text" as const, primaryKey: true, notNull: true },
  { name: "title", type: "text" as const },
  { name: "place", type: "text" as const },
];
const shared = { in: "everyone" as const, changeBy: "everyone" as const, columns: GAME };

/**
 * An app whose users keep entries together and that has nothing else. `messages`
 * stays in the cloud, and the entries of `tasks` belong to groups.
 */
export const LEAGUE_MANIFEST = {
  id: "league",
  name: "League",
  version: "0.1.0",
  tier: "community",
  protocolMinVersion: "1.11.0",
  infraRequirements: {
    appSharedData: {
      tables: [
        { ...shared, name: "games", offline: true },
        { ...shared, name: "messages" },
        { ...shared, name: "tasks", in: "groups" as const, offline: true },
      ],
    },
    offline: { replica: true },
  },
};
