/** This computer's copies of the shared entries of its apps, for the sync (STA-463). */
import { EVERYONE_SET_ID, NO_COMMON_DATA, type HLCClock } from "@starkeep/protocol-primitives";
import type { RawDatabase } from "@starkeep/storage-adapter";
import {
  buildSharedRequest,
  endCopiesWithoutCommonData,
  takeSharedAnswer,
  takeSharedRefusal,
  type SentSharedRequest,
  type SharedCopyOwner,
} from "@starkeep/storage-sqlite";
import type { SharedEntriesPart } from "@starkeep/sync-engine";

export interface SharedEntriesOptions {
  readonly db: RawDatabase;
  /** The signed-in person whose library this computer holds, or null. */
  readonly personId: () => string | null;
  /** A clock for shared entries alone, because their times come from other people. */
  readonly clock: HLCClock;
  /** An app has something new to show. */
  readonly onChange: (appId: string) => void;
}

interface Sent {
  readonly owner: SharedCopyOwner;
  readonly request: SentSharedRequest;
}

export function createSharedEntriesOf(options: SharedEntriesOptions) {
  const { db, personId, clock, onChange } = options;
  return (appId: string): SharedEntriesPart<Sent> => {
    const ownerNow = (): SharedCopyOwner | null => {
      const person = personId();
      return person === null ? null : { appId, setId: EVERYONE_SET_ID, personId: person };
    };
    /** The entries whose changes the cloud has put off in this sync. */
    let tried = new Set<string>();
    return {
      request(first) {
        if (first) tried = new Set();
        const owner = ownerNow();
        const built = owner && buildSharedRequest(db, owner, { tried });
        return built && { request: built.request, sent: { owner, request: built.sent } };
      },
      take({ owner, request }, answer) {
        // The person signed out while the answer was under way, and the copy is closed.
        if (personId() !== owner.personId) return { moved: false, more: false };
        const outcome = takeSharedAnswer(db, owner, request, answer, clock);
        if (outcome.changed) onChange(appId);
        return outcome;
      },
      refused(code) {
        if (code === NO_COMMON_DATA) {
          // The account lost the copies of every app, whichever one asked.
          endCopiesWithoutCommonData(db).forEach(onChange);
          return;
        }
        const owner = ownerNow();
        if (owner && takeSharedRefusal(db, owner)) onChange(appId);
      },
    };
  };
}
