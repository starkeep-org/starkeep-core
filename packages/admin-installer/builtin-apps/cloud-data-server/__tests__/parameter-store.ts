import { GetParameterCommand, ParameterNotFound } from "@aws-sdk/client-ssm";
import type {
  GetParameterCommandInput,
  ServiceInputTypes,
  ServiceOutputTypes,
  SSMClientResolvedConfig,
} from "@aws-sdk/client-ssm";
import type { AwsStub } from "aws-sdk-client-mock";

type SsmMock = AwsStub<ServiceInputTypes, ServiceOutputTypes, SSMClientResolvedConfig>;

const WRITTEN = new Date("2027-01-01T00:00:00Z");

/**
 * What Parameter Store answers for a SecureString: the plain text only to a
 * caller that asks for the decryption, and the version and the date to both.
 */
export function secretAnswer(
  input: Pick<GetParameterCommandInput, "WithDecryption">,
  value: string,
  version = 1,
  modified: Date = WRITTEN,
) {
  return {
    Parameter: {
      Type: "SecureString" as const,
      Value: input.WithDecryption ? value : "AQICAHh-encrypted",
      Version: version,
      LastModifiedDate: modified,
    },
  };
}

/** Answers every read of the SecureString `name` with `value`. */
export function standInSecret(mock: SsmMock, name: string, value: object): void {
  mock
    .on(GetParameterCommand, { Name: name })
    .callsFake(async (input: GetParameterCommandInput) =>
      secretAnswer(input, JSON.stringify(value)),
    );
}

/** A Parameter Store that keeps SecureStrings and counts its reads by kind. */
export class FakeParameterStore {
  readonly #entries = new Map<string, { value: string; version: number; modified: Date }>();
  /** The names asked for, in order. A decryption is what AWS bills. */
  decryptions: string[] = [];
  checks: string[] = [];

  install(mock: SsmMock): void {
    mock.on(GetParameterCommand).callsFake(async (input: GetParameterCommandInput) => {
      (input.WithDecryption ? this.decryptions : this.checks).push(input.Name!);
      const entry = this.#entries.get(input.Name!);
      if (!entry) throw new ParameterNotFound({ message: "not found", $metadata: {} });
      return secretAnswer(input, entry.value, entry.version, entry.modified);
    });
  }

  /** Writes an entry: a new version of an existing one, or version 1 of a new one. */
  put(name: string, value: object, modified = new Date()): void {
    const version = (this.#entries.get(name)?.version ?? 0) + 1;
    this.#entries.set(name, { value: JSON.stringify(value), version, modified });
  }

  delete(name: string): void {
    this.#entries.delete(name);
  }

  forgetReads(): void {
    this.decryptions = [];
    this.checks = [];
  }
}
