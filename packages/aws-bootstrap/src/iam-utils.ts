/**
 * Shared IAM types and CloudFormation YAML rendering utilities.
 * Used by the bootstrap template generator and policy builders.
 */

export type CfnValue = string | { Sub: string } | { GetAtt: string } | { Ref: string };

export interface IamStatement {
  Sid: string;
  Effect: "Allow" | "Deny";
  Action: string | string[];
  Resource: CfnValue | CfnValue[];
  Condition?: Record<string, Record<string, CfnValue | CfnValue[]>>;
}

export function renderStatementsYaml(statements: IamStatement[], indentSpaces: number): string {
  const indent = " ".repeat(indentSpaces);
  const lines: string[] = [];

  for (const s of statements) {
    lines.push(`${indent}- Sid: ${s.Sid}`);
    lines.push(`${indent}  Effect: ${s.Effect}`);
    lines.push(...renderActionOrResource("Action", s.Action, indent + "  "));
    lines.push(...renderActionOrResource("Resource", s.Resource, indent + "  "));
    if (s.Condition) {
      lines.push(`${indent}  Condition:`);
      for (const [op, kvs] of Object.entries(s.Condition)) {
        lines.push(`${indent}    ${quoteKey(op)}:`);
        for (const [k, v] of Object.entries(kvs)) {
          if (Array.isArray(v)) {
            lines.push(`${indent}      ${quoteKey(k)}:`);
            for (const item of v) {
              lines.push(`${indent}        - ${renderCfnScalar(item)}`);
            }
          } else {
            lines.push(`${indent}      ${quoteKey(k)}: ${renderCfnScalar(v)}`);
          }
        }
      }
    }
  }

  return lines.join("\n");
}

function renderActionOrResource(
  key: "Action" | "Resource",
  value: string | CfnValue | (string | CfnValue)[],
  indent: string,
): string[] {
  if (Array.isArray(value)) {
    if (value.length === 1) {
      return [`${indent}${key}: ${renderCfnScalar(value[0]!)}`];
    }
    const lines = [`${indent}${key}:`];
    for (const item of value) {
      lines.push(`${indent}  - ${renderCfnScalar(item)}`);
    }
    return lines;
  }
  return [`${indent}${key}: ${renderCfnScalar(value)}`];
}

function renderCfnScalar(v: CfnValue): string {
  if (typeof v === "string") return quoteScalar(v);
  if ("Sub" in v) return `!Sub '${escapeSingleQuoted(v.Sub)}'`;
  if ("GetAtt" in v) return `!GetAtt ${v.GetAtt}`;
  if ("Ref" in v) return `!Ref ${v.Ref}`;
  throw new Error(`Unsupported CfnValue: ${JSON.stringify(v)}`);
}

function quoteScalar(s: string): string {
  return `'${escapeSingleQuoted(s)}'`;
}

/**
 * Words YAML reads as something other than a string. The IAM condition
 * operator `Null` is one: written bare, YAML parses the key as null and
 * CloudFormation rejects the statement as malformed.
 */
const YAML_RESERVED = /^(null|true|false|yes|no|on|off|y|n|~)$/i;

function quoteKey(k: string): string {
  if (/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(k) && !YAML_RESERVED.test(k)) return k;
  return `'${escapeSingleQuoted(k)}'`;
}

function escapeSingleQuoted(s: string): string {
  return s.replace(/'/g, "''");
}

/**
 * A policy document as one line of JSON, which YAML reads as a flow mapping.
 * It takes about two thirds of the block form's bytes, for policies added to
 * a template that is near CloudFormation's inline cap. Each statement drops
 * its `Sid`, which the policy builders and their tests keep. Only statements
 * whose values are plain strings fit: a CloudFormation intrinsic would render
 * as an object.
 */
export function renderPolicyDocumentJson(statements: IamStatement[]): string {
  for (const s of statements) {
    const values = [s.Resource, ...Object.values(s.Condition ?? {}).flatMap(Object.values)].flat();
    if (values.some((v) => typeof v !== "string")) {
      throw new Error(`Statement ${s.Sid} holds a CloudFormation intrinsic; render it as YAML.`);
    }
  }
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: statements.map(({ Sid: _sid, ...rest }) => rest),
  });
}
