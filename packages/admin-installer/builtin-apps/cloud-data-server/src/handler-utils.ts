// Shared types and response helpers for Lambda handlers.

export interface APIGatewayEvent {
  rawPath: string;
  requestContext: {
    http: { method: string };
    /**
     * The host name the request arrived on: the execute-api hostname, behind
     * CloudFront too, or `connect.<domain>`.
     */
    domainName?: string;
    authorizer?: {
      jwt?: { claims?: Record<string, string> };
    };
  };
  headers?: Record<string, string>;
  /** HTTP API payload v2 carries the request's cookies here, not in `headers`. */
  cookies?: string[];
  body?: string;
  isBase64Encoded?: boolean;
  queryStringParameters?: Record<string, string>;
  /** The query as the caller wrote it, without the question mark. */
  rawQueryString?: string;
}

/**
 * What the function answers an HTTP request with, in HTTP API payload v2.
 * `headers` is optional because some answers carry only a status and a body.
 */
export interface APIGatewayResponse {
  statusCode: number;
  headers?: Record<string, string>;
  /** HTTP API payload v2 sends each entry as its own `Set-Cookie`. */
  cookies?: string[];
  body: string;
  /** Set for a body that is no text. The gateway then sends the bytes. */
  isBase64Encoded?: boolean;
}

// Minimal subset of the Lambda invocation context we rely on. The full type
// lives in aws-lambda but we don't take a dependency just for one field.
export interface LambdaContext {
  invokedFunctionArn: string;
}

export function ok(body: unknown, status = 200): APIGatewayResponse {
  return {
    statusCode: status,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** An error answer. `code` is for a caller that acts on the reason. */
export function clientErr(message: string, status: number, code?: string): APIGatewayResponse {
  return {
    statusCode: status,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ error: message, ...(code === undefined ? {} : { code }) }),
  };
}
