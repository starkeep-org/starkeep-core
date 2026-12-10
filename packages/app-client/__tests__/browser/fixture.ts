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
