/**
 * Error model, aligned with `@camunda8/orchestration-cluster-api` (`src/runtime/errors.ts`
 * there): one discriminated union, one `isSdkError` guard, the same `name` values, so a single
 * `catch` block can handle errors from both packages.
 *
 * Safety contract (Console-specific): errors never carry request payload values, response
 * bodies (beyond the documented `HttpSdkError.body` field) or tokens, because Console
 * responses can contain connector secret values.
 */

/** RFC 9457 / RFC 7807 Problem Details fields are passed through when the server sends them. */
export interface HttpSdkError extends Error {
  /** HTTP status code. */
  status: number;
  /** The Console API operationId that failed. */
  operationId?: string;
  /** Retry bookkeeping: which attempt failed, out of how many were allowed. */
  retries?: { attempt: number; max: number };
  /** Parsed response body. Console returns non-RFC error bodies, so it is kept on this field — it is never interpolated into `message`. */
  body?: unknown;
  cause?: unknown;
  type?: string;
  title?: string;
  detail?: string;
  instance?: string;
  name: 'HttpSdkError';
}

export interface ValidationSdkError extends Error {
  /** Whether the request payload (before sending) or the response payload failed validation. */
  side: 'request' | 'response';
  /** The Console API operationId. */
  operationId: string;
  /** Schema violations: code, path and message only, never the offending value. */
  issues?: unknown;
  name: 'ValidationSdkError';
}

export interface AuthSdkError extends Error {
  status?: number;
  /** Never set: the underlying error is not attached (it can carry credentials). */
  cause?: unknown;
  name: 'AuthSdkError';
}

export interface NetworkSdkError extends Error {
  /** Allow-listed error code of the underlying failure, e.g. `ECONNREFUSED` or `TimeoutError`. */
  code?: string;
  /** Never set: the underlying error is not attached (it can carry request details). */
  cause?: unknown;
  name: 'NetworkSdkError';
}

export interface CancelSdkError extends Error {
  operationId?: string;
  name: 'CancelSdkError';
}

export type SdkError =
  | HttpSdkError
  | ValidationSdkError
  | AuthSdkError
  | NetworkSdkError
  | CancelSdkError;

const SDK_ERROR_NAMES = [
  'HttpSdkError',
  'ValidationSdkError',
  'AuthSdkError',
  'NetworkSdkError',
  'CancelSdkError',
];

/** Type guard for every error the SDK throws from its HTTP, auth, network and validation layers. */
export function isSdkError(e: unknown): e is SdkError {
  return (
    !!e &&
    typeof e === 'object' &&
    'name' in e &&
    SDK_ERROR_NAMES.includes((e as { name: unknown }).name as string)
  );
}

/** Build an HttpSdkError. The message carries method, URL, status and operationId — never the body. */
export function httpError(params: {
  status: number;
  method?: string;
  url?: string;
  operationId: string;
  body?: unknown;
  retries?: { attempt: number; max: number };
}): HttpSdkError {
  const { status, method, url, operationId, body, retries } = params;
  // RFC 9457 pass-through when the body is Problem Details; `body` itself is only read for
  // these five string fields, never stringified into the message.
  const pd =
    body && typeof body === 'object'
      ? (body as { type?: unknown; title?: unknown; detail?: unknown; instance?: unknown })
      : undefined;
  const title = typeof pd?.title === 'string' ? pd.title : undefined;
  const detail = typeof pd?.detail === 'string' ? pd.detail : undefined;
  const err = new Error(
    // `title` is server-controlled response content: it stays on `err.title`, never the message.
    `${method ?? 'Request'} ${safeUrl(url)} failed with HTTP ${status} (${operationId})`
  ) as HttpSdkError;
  err.name = 'HttpSdkError';
  err.status = status;
  err.operationId = operationId;
  if (retries) err.retries = retries;
  if (body !== undefined) err.body = body;
  if (typeof pd?.type === 'string') err.type = pd.type;
  if (title) err.title = title;
  if (detail) err.detail = detail;
  if (typeof pd?.instance === 'string') err.instance = pd.instance;
  return err;
}

/** One schema violation: where it is and what was expected. Never contains the offending value. */
export interface ValidationIssue {
  code: string;
  path: (string | number)[];
  message: string;
}

/**
 * Build a ValidationSdkError. `issues` carry only code, path and message, never values,
 * because responses can contain connector secret values.
 */
export function validationError(params: {
  side: 'request' | 'response';
  operationId: string;
  issues: ValidationIssue[];
  status?: number;
}): ValidationSdkError {
  const { side, operationId, issues, status } = params;
  const summary = issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ');
  const more = issues.length > 5 ? ` (+${issues.length - 5} more)` : '';
  const err = new Error(
    `${operationId}: ${side} does not match the Console API spec: ${summary}${more}` +
      (side === 'response'
        ? " (set CAMUNDA_SDK_VALIDATION to 'req:strict,res:none' or laxer to accept it)"
        : '')
  ) as ValidationSdkError;
  err.name = 'ValidationSdkError';
  err.side = side;
  err.operationId = operationId;
  err.issues = issues;
  if (status !== undefined) (err as { status?: number }).status = status;
  return err;
}

/**
 * Build a NetworkSdkError for a request that failed without a response after retries were
 * exhausted (or not allowed). The underlying error is NOT attached and its message is not
 * interpolated: fetch errors can carry request details. Only an allow-listed error code
 * (for example `ECONNREFUSED`, or `TimeoutError`) is kept, as `code`.
 */
export function networkError(operationId: string, cause: unknown): NetworkSdkError {
  const code = errorCode(cause);
  const err = new Error(
    `${operationId}: network request failed${code ? ` (${code})` : ''}`
  ) as NetworkSdkError;
  err.name = 'NetworkSdkError';
  if (code) err.code = code;
  return err;
}

/**
 * Build a NetworkSdkError for a response body that could not be parsed (for example a 2xx body
 * that is not valid JSON). The parser's own error quotes the body text, so it is never attached.
 */
export function parseError(operationId: string): NetworkSdkError {
  const err = new Error(`${operationId}: the response body could not be parsed`) as NetworkSdkError;
  err.name = 'NetworkSdkError';
  return err;
}

/**
 * Build a CancelSdkError for an aborted request, so the platform's AbortError (and its
 * `cause` / `reason`) is never passed to the caller.
 */
export function cancelError(operationId: string): CancelSdkError {
  const err = new Error(`${operationId}: the request was aborted`) as CancelSdkError;
  err.name = 'CancelSdkError';
  err.operationId = operationId;
  return err;
}

/** The finite set of transport error codes surfaced as `code`; anything else is dropped. */
const SAFE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EPIPE',
  'EPROTO',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_DESTROYED',
  'UND_ERR_ABORTED',
]);

/** An allow-listed error code (`ECONNRESET`, `UND_ERR_CONNECT_TIMEOUT`, `TimeoutError`...). */
function errorCode(e: unknown): string | undefined {
  for (let cur = e, depth = 0; cur && typeof cur === 'object' && depth < 3; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && SAFE_CODES.has(code)) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  const name = (e as { name?: unknown } | undefined)?.name;
  return name === 'TimeoutError' ? name : undefined;
}

/** A URL for messages: no userinfo, query or fragment. Unparseable input becomes a placeholder. */
export function safeUrl(url: string | undefined): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '[invalid URL]';
  }
}

/**
 * Build an AuthSdkError from allow-listed fields only: a message the caller composes from
 * fixed text and {@link safeUrl}, and the status. No `cause` is attached: the token endpoint's
 * response body can echo back client input, and network errors can carry request details.
 */
export function authError(message: string, params: { status?: number } = {}) {
  const err = new Error(message) as AuthSdkError;
  err.name = 'AuthSdkError';
  if (params.status !== undefined) err.status = params.status;
  return err;
}

/** True for a zod validation error. */
export function isSchemaError(e: unknown): e is { issues: Array<Record<string, unknown>> } {
  return (
    typeof e === 'object' &&
    e !== null &&
    Array.isArray((e as { issues?: unknown }).issues) &&
    (e as { name?: unknown }).name === 'ZodError'
  );
}

/** Reduce zod issues to code, path and message, dropping any input values. */
export function toValidationIssues(e: {
  issues: Array<Record<string, unknown>>;
}): ValidationIssue[] {
  return e.issues.map((i) => ({
    code: String(i.code),
    path: Array.isArray(i.path)
      ? (i.path as unknown[]).map((p) => (typeof p === 'number' ? p : String(p)))
      : [],
    message: String(i.message),
  }));
}
