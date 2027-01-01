/**
 * The encrypted entries of Parameter Store, as one copy of the function keeps
 * them.
 *
 * AWS bills each decryption. A read without one returns the encrypted text
 * with the entry's version and date, and costs nothing. So a secret is
 * decrypted at its first use and after a change, and every other look asks for
 * the version and the date alone.
 */
import { GetParameterCommand, ParameterNotFound } from "@aws-sdk/client-ssm";
import type { Parameter, SSMClient } from "@aws-sdk/client-ssm";

interface KeptEntry {
  /** Names the stored value, or null when the answer lacked the version or the date. */
  stamp: string | null;
  /** When the cloud last asked for the entry. */
  askedAt: number;
  /** The parsed secret, once a caller needed it. */
  secret?: unknown;
}

/**
 * How long parallel callers join a running read. AWS freezes the function
 * between two requests, so a read that an ended request left behind can answer
 * much later, with what the store held then.
 */
const JOIN_MS = 1_000;

/**
 * The version and the date together. An entry that was deleted and written
 * again starts at version 1, so the version alone does not tell a new secret.
 */
function stampOf({ Version, LastModifiedDate }: Parameter): string | null {
  if (Version === undefined || LastModifiedDate === undefined) return null;
  return `${Version}@${LastModifiedDate.getTime()}`;
}

export class StoredSecrets {
  readonly #entries = new Map<string, KeptEntry>();
  readonly #running = new Map<string, { since: number; secret: Promise<unknown> }>();

  constructor(
    private readonly ssm: () => SSMClient,
    /** How long the cloud goes on with an entry without asking again. */
    private readonly lifetimeMs: number,
  ) {}

  /**
   * The secret of `name` as `parse` reads it. A null from `parse`, for an entry
   * that holds none, is never kept. Every caller of one name passes the same
   * `parse`. A missing entry throws AWS's `ParameterNotFound`.
   */
  async read<T>(name: string, parse: (raw: string | undefined) => T): Promise<T> {
    const kept = this.#fresh(name);
    if (kept?.secret !== undefined) return kept.secret as T;
    const running = this.#running.get(name);
    if (running && Date.now() - running.since < JOIN_MS) return (await running.secret) as T;
    const secret = this.#load(name, parse);
    this.#running.set(name, { since: Date.now(), secret });
    try {
      return await secret;
    } finally {
      if (this.#running.get(name)?.secret === secret) this.#running.delete(name);
    }
  }

  /**
   * As `read`, but asks the store now, however recent the last look is. It
   * decrypts only a changed secret. A missing entry ends the kept secret, and
   * every other failure leaves it in place.
   */
  readAgain<T>(name: string, parse: (raw: string | undefined) => T): Promise<T> {
    return this.#load(name, parse);
  }

  /** Whether the store holds an entry `name`, whatever its content. Decrypts nothing. */
  async exists(name: string): Promise<boolean> {
    if (this.#fresh(name)) return true;
    try {
      await this.#look(name);
      return true;
    } catch (err) {
      if (err instanceof ParameterNotFound) return false;
      throw err;
    }
  }

  #fresh(name: string): KeptEntry | undefined {
    const kept = this.#entries.get(name);
    return kept && Date.now() - kept.askedAt < this.lifetimeMs ? kept : undefined;
  }

  async #load<T>(name: string, parse: (raw: string | undefined) => T): Promise<T> {
    if (this.#entries.get(name)?.secret !== undefined) {
      const { secret } = await this.#look(name);
      if (secret !== undefined) return secret as T;
    }
    const askedAt = Date.now();
    const parameter = await this.#get(name, true);
    const secret = parse(parameter.Value);
    if (secret === null) this.#entries.delete(name);
    else this.#entries.set(name, { stamp: stampOf(parameter), askedAt, secret });
    return secret;
  }

  /** Asks without decrypting. The secret stays while its stamp does. */
  async #look(name: string): Promise<KeptEntry> {
    const askedAt = Date.now();
    const stamp = stampOf(await this.#get(name, false));
    const kept = this.#entries.get(name);
    const entry =
      kept && stamp !== null && kept.stamp === stamp ? { ...kept, askedAt } : { stamp, askedAt };
    this.#entries.set(name, entry);
    return entry;
  }

  async #get(name: string, decrypt: boolean): Promise<Parameter> {
    try {
      const answer = await this.ssm().send(
        new GetParameterCommand({ Name: name, WithDecryption: decrypt }),
      );
      return answer.Parameter ?? {};
    } catch (err) {
      if (err instanceof ParameterNotFound) this.#entries.delete(name);
      throw err;
    }
  }
}
