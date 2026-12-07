/**
 * The part of an app's manifest the offline data client reads (STA-95). The
 * type is structural, so a page passes its bundled manifest object without
 * the manifest package and its validator.
 */
import type { AppSyncableDeclaration } from "@starkeep/storage-sqlite";

export interface OfflineManifest {
  id: string;
  name?: string;
  infraRequirements?: {
    /** The app's tables. */
    appSpecificSyncable?: AppSyncableDeclaration;
    /** Asks for an offline copy of the member's data in each browser. */
    offline?: { replica?: boolean };
  };
}

/**
 * The app's id and tables, for a manifest that asks for an offline copy. A
 * manifest that does not ask is refused before the client touches any storage
 * (APP-DEV-138); the cloud refuses such an app's browser key too (ACCESS-258).
 */
export function offlineApp(manifest: OfflineManifest): {
  appId: string;
  declaration: AppSyncableDeclaration;
} {
  const infra = manifest.infraRequirements;
  if (infra?.offline?.replica !== true) {
    throw new Error(`${manifest.id}'s manifest does not set infraRequirements.offline.replica.`);
  }
  if (!infra.appSpecificSyncable) {
    throw new Error(`${manifest.id}'s manifest declares no appSpecificSyncable tables.`);
  }
  return { appId: manifest.id, declaration: infra.appSpecificSyncable };
}

/** The manifest's subset that the browser remembers, with nothing the copy does not read. */
export function offlineManifest(manifest: OfflineManifest): OfflineManifest {
  return {
    id: manifest.id,
    ...(manifest.name !== undefined ? { name: manifest.name } : {}),
    infraRequirements: {
      ...(manifest.infraRequirements?.appSpecificSyncable
        ? { appSpecificSyncable: manifest.infraRequirements.appSpecificSyncable }
        : {}),
      offline: { replica: manifest.infraRequirements?.offline?.replica === true },
    },
  };
}
