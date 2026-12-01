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

export const DICE_MANIFEST = {
  id: "dice",
  name: "Dice",
  version: "0.1.0",
  tier: "community",
  infraRequirements: { appSpecificSyncable: DICE_DECLARATION, fileAccess: [] },
};
