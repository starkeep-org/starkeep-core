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

/** The app's shared-record access, as its manifest declares it. */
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

export const DICE_MANIFEST = {
  id: "dice",
  name: "Dice",
  version: "0.1.0",
  tier: "community",
  infraRequirements: { appSpecificSyncable: DICE_DECLARATION, ...DICE_ACCESS },
};
