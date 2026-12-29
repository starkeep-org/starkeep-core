/**
 * What an AWS account held in memory needs to refuse calls as AWS does: a
 * judge that reads the attached policy, and a limit on how often a call may
 * come. The tests of the cloud's own addresses share it.
 */
import { actionCovers } from "../../src/policy-subsumption";

type Context = Record<string, string | string[]>;
type Statement = {
  Action: string | string[];
  Resource: string | string[];
  Condition?: Record<string, Context>;
};
const listOf = (value: string | string[] | undefined) => [value ?? []].flat();

export function named(name: string, message = name): Error {
  return Object.assign(new Error(message), { name });
}

/** The context of a call on a resource with these tags. */
export const tagsOf = (tags: Record<string, string> | undefined): Context =>
  Object.fromEntries(Object.entries(tags ?? {}).map(([k, v]) => [`aws:ResourceTag/${k}`, v]));

export class StrictAws {
  /** The rights that the policy lacked, which only a test about refusals may meet. */
  lacking: string[] = [];
  /** Refuses a right that the policy grants, as AWS does before a policy takes effect. */
  refuses: (action: string) => boolean = () => false;
  /** The time of the last call of each limited kind in this run. */
  private last = new Map<string, number>();

  constructor(
    private readonly policy: () => string | undefined,
    private readonly now: () => number,
  ) {}

  reset(): void {
    this.lacking = [];
    this.refuses = () => false;
    this.nextRun();
  }

  /** Minutes lie between two updates, so no limit reaches from one to the next. */
  nextRun(): void {
    this.last.clear();
  }

  /** Refuse a call unless the attached policy grants the right. */
  need(action: string, resource: string, context: Context = {}): void {
    const statements = (JSON.parse(this.policy() ?? "{}").Statement ?? []) as Statement[];
    const granted = statements.some(
      (s) =>
        listOf(s.Action).includes(action) &&
        listOf(s.Resource).some((r) => actionCovers(r, resource)) &&
        Object.entries(s.Condition ?? {}).every(([operator, keys]) =>
          Object.entries(keys).every(([key, wanted]) => {
            const held = listOf(context[key]);
            if (held.length === 0) return operator.startsWith("ForAllValues:");
            return held.every((value) => listOf(wanted).includes(value));
          }),
        ),
    );
    if (!granted) this.lacking.push(`${action} on ${resource}`);
    if (granted && !this.refuses(action)) return;
    throw named(
      "AccessDeniedException",
      `User is not authorized to perform: ${action} on resource: ${resource}`,
    );
  }

  /** AWS takes one such call in this time, and a refused call counts too. */
  limit(call: string, everyMs: number): void {
    const last = this.last.get(call) ?? Number.NEGATIVE_INFINITY;
    this.last.set(call, this.now());
    if (this.now() - last < everyMs) throw named("TooManyRequestsException", "Too Many Requests");
  }
}
