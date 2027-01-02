/**
 * The units that Aurora DSQL names at the end of `EXPLAIN (ANALYZE, VERBOSE)`. A plan
 * without them counts as a failure, and never as free.
 */
export function unitsOfPlan(plan: string): number {
  const units = /Total: ([\d.]+) DPU/.exec(plan)?.[1];
  if (units === undefined) throw new Error(`The plan names no units:\n${plan}`);
  return Number(units);
}
