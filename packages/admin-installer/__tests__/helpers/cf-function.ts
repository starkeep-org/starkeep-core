/**
 * Runs a CloudFront Function's deployed source in Node, the way the
 * cloudfront-js-2.0 runtime would: the `cloudfront` module's `kvs()` returns a
 * store whose `get` rejects for a missing key, and the request carries cookies
 * in `request.cookies`, never in `headers.cookie`.
 */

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

/** The part of `event.context` that a standard distribution's function reads. */
export interface CfContext {
  distributionDomainName: string;
  distributionId: string;
}

export type CfHandler = (event: {
  request: CfRequest;
  context?: CfContext;
}) => Promise<CfResult> | CfResult;

/** The event context of the distribution named `domainName`. */
export function cfContext(domainName: string): CfContext {
  return { distributionDomainName: domainName, distributionId: `E${domainName.split(".")[0]!.toUpperCase()}` };
}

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

export function cfRequest(
  uri: string,
  opts: {
    host?: string;
    method?: string;
    dest?: string;
    mode?: string;
    site?: string;
    cookies?: Record<string, string>;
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
  const cookies: Record<string, CfValue> = {};
  for (const [k, v] of Object.entries(opts.cookies ?? {})) cookies[k] = { value: v };
  const querystring: Record<string, CfValue> = {};
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    querystring[k] = Array.isArray(v)
      ? { value: v[0]!, multiValue: v.map((value) => ({ value })) }
      : { value: v };
  }
  return { method: opts.method ?? "GET", uri, headers, cookies, querystring };
}

export function isResponse(result: CfResult): result is CfResponse {
  return "statusCode" in result;
}

/** The status a result answers with, or "origin" for a request passed on. */
export function outcome(result: CfResult): number | "origin" {
  return isResponse(result) ? result.statusCode : "origin";
}
