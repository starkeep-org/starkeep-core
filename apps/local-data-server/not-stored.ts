/**
 * The answer of `GET /admin/sync/not-stored`: each change of the cloud that
 * this computer could not store, with the names and versions that a person needs
 * to recognise it and to report it.
 */
import type { UnstoredChange } from "../../packages/sync-engine/src/types.js";
import { PROTOCOL_VERSION, type StarkeepId } from "@starkeep/protocol-primitives";

export interface NotStoredChannel {
  readonly appId: string;
  /** The app's name and version, or null for a channel without an installed app. */
  readonly app: { readonly name: string; readonly version: string } | null;
  readonly changes: ReadonlyArray<
    UnstoredChange & {
      /** For a label: the name of its file, or null when the file is not here. */
      readonly labelledFile?: string | null;
    }
  >;
}

export interface NotStoredAnswer {
  readonly protocolVersion: string;
  /** The channels with such a change. */
  readonly channels: readonly NotStoredChannel[];
}

export async function notStoredAnswer(
  channels: ReadonlyArray<{ appId: string; changes: readonly UnstoredChange[] }>,
  library: {
    app(appId: string): { name: string; version: string } | null;
    fileName(recordId: StarkeepId): Promise<string | null>;
  },
): Promise<NotStoredAnswer> {
  return {
    protocolVersion: PROTOCOL_VERSION,
    channels: await Promise.all(
      channels
        .filter(({ changes }) => changes.length > 0)
        .map(async ({ appId, changes }) => ({
          appId,
          app: library.app(appId),
          changes: await Promise.all(
            changes.map(async (entry) =>
              entry.change.kind === "label"
                ? { ...entry, labelledFile: await library.fileName(entry.change.recordId) }
                : entry,
            ),
          ),
        })),
    ),
  };
}
