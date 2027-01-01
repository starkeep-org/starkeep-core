/**
 * Runs a CloudFront Function's deployed source in Node, the way the
 * cloudfront-js-2.0 runtime would: the `cloudfront` module's `kvs()` returns a
 * store whose `get` rejects for a missing key, and the request carries cookies
 * in `request.cookies`, never in `headers.cookie`. Its `querystring` decodes as
 * that runtime does. It also finds the code that the runtime refuses or stops
 * although Node runs it.
 */
import ts from "typescript";

export interface CfValue {
  value: string;
  multiValue?: CfValue[];
}

export interface CfRequest {
  method: string;
  uri: string;
  headers: Record<string, CfValue>;
  cookies: Record<string, CfValue>;
  querystring: Record<string, CfValue>;
}

export interface CfResponse {
  statusCode: number;
  headers?: Record<string, CfValue>;
}

export type CfResult = CfRequest | CfResponse;

export type CfHandler = (event: { request: CfRequest }) => Promise<CfResult> | CfResult;

/** Evaluate `code` with a store holding `entries`, and return its handler. */
export function loadFunction(
  code: string,
  entries: Record<string, string> = {},
  kvsIds: string[] = [],
): CfHandler {
  const cf = {
    kvs(id: string) {
      kvsIds.push(id);
      return {
        async get(key: string) {
          if (!(key in entries)) throw new Error(`Key ${key} not found`);
          return entries[key];
        },
      };
    },
  };
  const body = code.replace(/^import cf from 'cloudfront';\n/, "");
  if (/^\s*import /m.test(body)) throw new Error("the function imports more than the store");
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function("cf", "require", `${body}; return handler;`)(cf, requireModule) as CfHandler;
}

function requireModule(name: string): unknown {
  if (name !== "querystring") throw new Error(`the function requires ${name}`);
  return { unescape: cloudFrontUnescape };
}

/**
 * `querystring.unescape` as cloudfront-js-2.0 answers it. It differs from
 * Node's: `+` becomes a space, and an incomplete UTF-8 letter becomes U+FFFD
 * together with the encoded character that breaks it off. A `+` behind an
 * incomplete letter leaves the letter open. `STEP_UP_SOURCE` in
 * `edge-functions.ts` names what the edge needs from the real one, and the cloud
 * test checks it (ACCESS-1170).
 */
export function cloudFrontUnescape(text: string): string {
  let out = "";
  let letter: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "+") {
      out += " ";
      continue;
    }
    const hex = /^%([0-9a-f]{2})/i.exec(text.slice(i, i + 3))?.[1];
    if (hex === undefined) {
      if (letter.length > 0) out += "\ufffd";
      letter = [];
      out += text[i];
      continue;
    }
    i += 2;
    letter.push(parseInt(hex, 16));
    const [first] = letter as [number];
    const length = first < 0x80 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
    const broken = first >= 0x80 && !beginsLetter(letter);
    if (!broken && letter.length < length) continue;
    out += broken ? "\ufffd" : Buffer.from(letter).toString("utf8");
    letter = [];
  }
  return letter.length > 0 && !text.endsWith("+") ? `${out}\ufffd` : out;
}

/** Whether these bytes begin a UTF-8 letter beyond ASCII, or are one. */
function beginsLetter([first, second, ...rest]: number[]): boolean {
  if (first! < 0xc2 || first! > 0xf4) return false;
  const low = first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80;
  const high = first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf;
  if (second !== undefined && (second < low || second > high)) return false;
  return rest.every((byte) => byte >= 0x80 && byte <= 0xbf);
}

/** A name that arrives more than once holds the first value and a `multiValue` list of them all. */
function cfValues(entries: Record<string, string | string[]> = {}): Record<string, CfValue> {
  const out: Record<string, CfValue> = {};
  for (const [k, v] of Object.entries(entries)) {
    out[k] = Array.isArray(v)
      ? { value: v[0]!, multiValue: v.map((value) => ({ value })) }
      : { value: v };
  }
  return out;
}

export function cfRequest(
  uri: string,
  opts: {
    host?: string;
    method?: string;
    dest?: string;
    mode?: string;
    site?: string;
    cookies?: Record<string, string | string[]>;
    query?: Record<string, string | string[]>;
    headers?: Record<string, string>;
  } = {},
): CfRequest {
  const headers: Record<string, CfValue> = {};
  if (opts.host) headers.host = { value: opts.host };
  if (opts.dest) headers["sec-fetch-dest"] = { value: opts.dest };
  if (opts.mode) headers["sec-fetch-mode"] = { value: opts.mode };
  if (opts.site) headers["sec-fetch-site"] = { value: opts.site };
  for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k] = { value: v };
  const cookies = cfValues(opts.cookies);
  const querystring = cfValues(opts.query);
  return { method: opts.method ?? "GET", uri, headers, cookies, querystring };
}

export function isResponse(result: CfResult): result is CfResponse {
  return "statusCode" in result;
}

/** The status a result answers with, or "origin" for a request passed on. */
export function outcome(result: CfResult): number | "origin" {
  return isResponse(result) ? result.statusCode : "origin";
}

/**
 * The `await` expressions that sit inside a call's arguments. CloudFront's
 * cloudfront-js-2.0 runtime refuses such a function at its first request with
 * "SyntaxError: await in arguments not supported", although Node runs it.
 */
export function awaitsInArguments(code: string): string[] {
  const file = ts.createSourceFile("fn.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found: string[] = [];
  const visit = (node: ts.Node, inArguments: boolean): void => {
    if (ts.isFunctionLike(node)) inArguments = false;
    if (ts.isAwaitExpression(node) && inArguments) found.push(node.getText(file));
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      visit(node.expression, inArguments);
      for (const arg of node.arguments ?? []) visit(arg, true);
      return;
    }
    ts.forEachChild(node, (child) => visit(child, inArguments));
  };
  visit(file, false);
  return found;
}

/**
 * The parts of `functionName` whose cost grows with each character or each
 * match: loops, callbacks, and every call except a scan (`test`), the runtime's
 * decoder, and `replaceAll` of one text by another. CloudFront can stop such
 * code for an ordinary long name, although Node runs it. An expression that
 * repeats a group or any character (`.*`) counts too, because CloudFront can stop
 * its scan of a long address. `STEP_UP_SOURCE` in `edge-functions.ts` names the
 * limits.
 */
export function costPerCharacter(code: string, functionName: string): string[] {
  const file = ts.createSourceFile("fn.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const rule = file.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) && s.name?.text === functionName,
  );
  if (!rule) throw new Error(`the code holds no function ${functionName}`);
  const cheap = (call: ts.CallExpression): boolean => {
    if (ts.isIdentifier(call.expression)) return call.expression.text === "require";
    if (!ts.isPropertyAccessExpression(call.expression)) return false;
    const method = call.expression.name.text;
    return (
      method === "test" ||
      method === "unescape" ||
      (method === "replaceAll" && call.arguments.every((a) => ts.isStringLiteral(a)))
    );
  };
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isIterationStatement(node, false) ||
      ts.isFunctionLike(node) ||
      ts.isNewExpression(node) ||
      ts.isTaggedTemplateExpression(node) ||
      (ts.isRegularExpressionLiteral(node) && /\)[*+{]|\.[*+{]/.test(node.text)) ||
      (ts.isCallExpression(node) && !cheap(node))
    ) {
      found.push(node.getText(file));
    }
    ts.forEachChild(node, visit);
  };
  visit(rule.body!);
  return found;
}
