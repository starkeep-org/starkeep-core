/**
 * `STARKEEP_AWS_TEARDOWN`, read once for every cloud suite and command.
 *
 * A passing run tears down as the setting says. A value that names no
 * setting, such as a typo, keeps the stack up and comes with a warning: a typo
 * must never delete more than the operator asked for, and a kept stack costs
 * only a teardown by hand.
 */
export type TeardownMode = "all" | "apps" | "none";

const MODES: readonly string[] = ["all", "apps", "none"];

/** The setting for `raw`, unset meaning `all`, and a warning for a value that names no setting. */
export function parseTeardownSetting(raw: string | undefined): {
  readonly mode: TeardownMode;
  readonly warning?: string;
} {
  if (raw === undefined || raw === "") return { mode: "all" };
  if (MODES.includes(raw)) return { mode: raw as TeardownMode };
  return {
    mode: "none",
    warning:
      `WARNING: STARKEEP_AWS_TEARDOWN=${raw} names no setting (all, apps or none), ` +
      "so a passing run keeps the stack up.",
  };
}
