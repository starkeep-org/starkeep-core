import { compareHLC, type HLCTimestamp, type StarkeepId } from "@starkeep/protocol-primitives";
import {
  advanceBytesWatermark,
  clampToRows,
  scanFileRows,
  type FileRow,
  type FileRowSources,
} from "../../src/file-rows.js";
import type { Watermarks } from "../../src/types.js";

const MAX_ROWS = 1000;
const MAX_CHECKS = 256;
const CONCURRENCY = 16;

export interface WholePageWalk {
  readonly to: Watermarks;
  readonly pins: Record<string, { readonly key: string; readonly hlc: HLCTimestamp }>;
  /** The records whose files the mark passed. */
  readonly passed: StarkeepId[];
}

/**
 * The responder's walk over its files in its plain form: it reads one page of
 * rows and then checks the files of the page.
 *
 * `byte-walk.test.ts` compares the walk of `in-process-transport.ts` with it, so
 * the limits above equal the ones there.
 */
export async function wholePageWalk(
  sources: FileRowSources,
  stored: Watermarks,
  rowsWatermarks: Watermarks,
  isHeld: (key: string) => Promise<boolean>,
  declinesBlobs: (keys: readonly string[]) => Promise<ReadonlySet<string>>,
): Promise<WholePageWalk> {
  const from = clampToRows(stored, rowsWatermarks);
  const scan = await scanFileRows(sources, from, MAX_ROWS);
  const pins: WholePageWalk["pins"] = {};
  if (!scan.readable) return { to: from, pins, passed: [] };

  const byAuthor = new Map<string, { row: FileRow; satisfied: boolean }[]>();
  for (const row of scan.rows) {
    const run = byAuthor.get(row.hlc.nodeId) ?? [];
    run.push({ row, satisfied: !row.manifest });
    byAuthor.set(row.hlc.nodeId, run);
  }
  const share = Math.max(CONCURRENCY, Math.floor(MAX_CHECKS / Math.max(1, byAuthor.size)));
  for (const [author, run] of byAuthor) {
    run.sort((a, b) => compareHLC(a.row.hlc, b.row.hlc));
    for (const entry of run.filter((e) => e.row.manifest !== null).slice(0, share)) {
      const key = entry.row.manifest!.objectStorageKey;
      const held = await isHeld(key).catch(() => false);
      if (!held && !(await declinesBlobs([key])).has(key)) {
        pins[author] = { key, hlc: entry.row.hlc };
        break;
      }
      entry.satisfied = true;
    }
  }

  const walked = [...byAuthor.values()].flat();
  const to = advanceBytesWatermark(
    from,
    walked.map(({ row, satisfied }) => ({ hlc: row.hlc, satisfied })),
    scan.ceilings,
  );
  const passed = scan.rows.filter((row) => {
    const after = to[row.hlc.nodeId];
    return row.manifest !== null && after !== undefined && compareHLC(row.hlc, after) <= 0;
  });
  return { to, pins, passed: passed.flatMap((row) => (row.recordId ? [row.recordId] : [])) };
}
