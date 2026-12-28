/**
 * Runs a CloudFront Function's deployed source in Node, the way the
 * cloudfront-js-2.0 runtime would: the `cloudfront` module's `kvs()` returns a
 * store whose `get` rejects for a missing key, and the request carries cookies
 * in `request.cookies`, never in `headers.cookie`. It also finds the awaits
 * that runtime refuses although Node accepts them.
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
  return new Function("cf", `${body}; return handler;`)(cf) as CfHandler;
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
