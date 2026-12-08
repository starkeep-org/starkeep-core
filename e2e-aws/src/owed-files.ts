/**
 * The desktop's count of files the cloud is still owed, as `POST /sync/verify`
 * reports it for one channel. The count covers the whole library, and a warm
 * stack can hold files an earlier run lost for good, which stay owed on every
 * later run (STA-321). A step therefore judges only the change from its own
 * start, which covers exactly the files the step wrote.
 */
export interface OwedFiles {
  readonly count: number;
  /** True when the count stopped at its cap, so the count is a floor. */
  readonly capped: boolean;
}

/** How many more files are owed now than at the step's start. */
export function filesOwedSince(start: OwedFiles, now: OwedFiles): number {
  if (start.capped || now.capped) {
    throw new Error(
      `the desktop's owed-file count reached its cap (${start.count} at the start, ${now.count} now), ` +
        "so the change says nothing about the step's own files",
    );
  }
  return now.count - start.count;
}
