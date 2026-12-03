import { AsyncLocalStorage } from 'node:async_hooks';
import type { TokenProvider } from './auth';
import { cancelError, networkError } from './errors';
import type { Logger } from './logger';

/**
 * HTTP retry policy, aligned with `@camunda8/orchestration-cluster-api` (`HttpRetryPolicy`):
 * `maxAttempts` counts the initial attempt, backoff is exponential with full jitter.
 */
export interface HttpRetryPolicy {
  /** Total attempts, including the first. Default `CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS` (3). */
  maxAttempts: number;
  /** Base delay for exponential backoff, in ms. Default `CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS` (100). */
  baseDelayMs: number;
  /** Upper bound for a single backoff delay, in ms. Default `CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS` (10_000). */
  maxDelayMs: number;
}

/**
 * Per-call options accepted as the optional last argument of every ConsoleClient method,
 * aligned with OCA's `OperationOptions`.
 */
export interface OperationOptions {
  /**
   * Override retry behaviour for this call: `false` disables retry entirely (single attempt);
   * a partial policy overrides individual fields of the global configuration.
   */
  retry?: false | Partial<HttpRetryPolicy>;
}

interface TransportOptions {
  fetch: typeof fetch;
  tokens: Pick<TokenProvider, 'getToken' | 'invalidate'>;
  retry: HttpRetryPolicy;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Value for the `User-Agent` header. */
  userAgent?: string;
  logger?: Logger;
}

const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);
const TRANSIENT = new Set([502, 503, 504]);

/**
 * The Console API endpoint whose writes are not idempotent even though PUT is: every accepted
 * PutExternalIdpCredential write restarts the cluster's pods to read the new secret, so a
 * transient retry after a lost response could start a second restart, or surface the 409 of
 * the first, still-running change and report a succeeded rotation as failed. Recognized by
 * URL so that calls through the low-level generated client (`consoleClient.client.put`),
 * which carry no facade context, get the same treatment as facade calls.
 */
const NON_IDEMPOTENT_PATH = /\/clusters\/[^/]+\/external-idps\/[^/]+\/credential\/?$/;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Parse a Retry-After header (seconds or HTTP date) into ms, or undefined. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return undefined;
}

/** The fetch the transport wraps. Per-call context rides on `transportContext`, not the init. */
export type OperationFetch = typeof fetch;

export interface TransportContext {
  retryPolicy: HttpRetryPolicy;
  operationId: string;
  /** Requests actually sent for this operation (excluding the 401 token-refresh resend). */
  attempts: number;
  /**
   * When true, transient statuses (502/503/504) and network errors are not retried even for a
   * method that is idempotent in the HTTP sense — the operation has a non-idempotent effect
   * (for example PutExternalIdpCredential restarts the cluster's pods on every accepted write),
   * so repeating it after a lost response can repeat the effect or report a succeeded change as
   * failed. 429 is still retried: the request was rate-limited before it was processed.
   */
  nonIdempotent?: boolean;
}

/**
 * Per-call transport context. The generated client builds a `Request` from its options, which
 * drops unknown properties, so the per-call retry policy and operationId cannot ride on the
 * request init; they are carried here instead. The facade runs each operation inside
 * `runWithContext`, so concurrent calls never see each other's policy.
 */
export const transportContext = new AsyncLocalStorage<TransportContext>();

/** Run `fn` with the given per-call transport context. */
export function runWithContext<R>(ctx: TransportContext, fn: () => R): R {
  return transportContext.run(ctx, fn);
}

/**
 * Wrap fetch with Console API transport behaviour:
 *
 * - sets `User-Agent` (when given) and adds `Authorization: Bearer <token>` to every request;
 * - on 401, drops the cached token and retries once with a fresh one;
 * - retries 429 for any method (the request was not processed), honouring Retry-After;
 * - retries 502/503/504 and network errors only for idempotent methods, so a POST that may
 *   have reached the server (for example createCluster) is never sent twice;
 * - treats the external-IdP credential endpoint as non-idempotent (it restarts the cluster's
 *   pods on every accepted write), recognized by URL so low-level calls are covered too;
 * - logs attempt metadata (never payloads, bodies or tokens) through the SDK logger.
 */
export function createConsoleFetch(options: TransportOptions): OperationFetch {
  const {
    fetch: fetchImpl,
    tokens,
    retry,
    sleep = defaultSleep,
    random = Math.random,
    userAgent,
    logger,
  } = options;

  // Exponential backoff with full jitter: uniform in [0, min(cap, base * 2^attempt)].
  const backoff = (policy: HttpRetryPolicy, attempt: number) => {
    const cap = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
    return Math.floor(random() * cap);
  };

  return async (input, init) => {
    const ctx = transportContext.getStore();
    const retryPolicy = ctx?.retryPolicy ?? retry;
    const operationId = ctx?.operationId ?? 'unknown';
    const original = new Request(input, init);
    const idempotent =
      IDEMPOTENT.has(original.method.toUpperCase()) &&
      !ctx?.nonIdempotent &&
      !NON_IDEMPOTENT_PATH.test(new URL(original.url).pathname);
    let refreshedAfter401 = false;
    let attempt = 0; // retries performed so far
    const maxAttempts = Math.max(1, retryPolicy.maxAttempts);

    for (;;) {
      const request = original.clone();
      if (userAgent) request.headers.set('user-agent', userAgent);
      request.headers.set('authorization', `Bearer ${await tokens.getToken()}`);

      // The 401 token-refresh resend does not advance `attempt`, so it is not counted.
      if (ctx) ctx.attempts = attempt + 1;
      let response: Response;
      try {
        response = await fetchImpl(request);
      } catch (error) {
        if (idempotent && attempt < maxAttempts - 1) {
          const delay = backoff(retryPolicy, attempt++);
          logger?.debug('http.retry.scheduled', {
            operationId,
            attempt,
            maxAttempts,
            delayMs: delay,
            reason: 'network-error',
          });
          await sleep(delay);
          continue;
        }
        if ((error as { name?: unknown })?.name === 'AbortError') throw cancelError(operationId);
        logger?.debug('http.network.failed', { operationId, attempt: attempt + 1, maxAttempts });
        throw networkError(operationId, error);
      }

      if (response.status === 401 && !refreshedAfter401) {
        refreshedAfter401 = true;
        tokens.invalidate();
        await discardBody(response);
        continue;
      }

      const retryable = response.status === 429 || (idempotent && TRANSIENT.has(response.status));
      if (retryable && attempt < maxAttempts - 1) {
        const delay = Math.min(
          parseRetryAfter(response.headers.get('retry-after')) ?? backoff(retryPolicy, attempt),
          retryPolicy.maxDelayMs
        );
        attempt++;
        logger?.debug('http.retry.scheduled', {
          operationId,
          attempt,
          maxAttempts,
          delayMs: delay,
          reason: `http-${response.status}`,
        });
        await discardBody(response);
        await sleep(delay);
        continue;
      }
      return sanitizeBody(response, operationId);
    }
  };
}

/**
 * Discard a response body we will not read (401 refresh, retry). Cancelling an already-errored
 * stream rejects with its raw reason, which can carry credentials: swallow it, never surface it.
 */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignored: the body is discarded either way
  }
}

/**
 * Re-wrap the response body so a failure while reading it (the stream errors or is aborted
 * after the headers arrived) rejects with a sanitized CancelSdkError / NetworkSdkError, whatever
 * the raw reason was (an Error, a string or an object). This is the shared boundary for the
 * facade and for low-level `client.client.*` calls, so the raw reason can never reach a caller,
 * a log or `HttpSdkError.body`.
 */
function sanitizeBody(response: Response, operationId: string): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(
          (error as { name?: unknown })?.name === 'AbortError'
            ? cancelError(operationId)
            : networkError(operationId, error)
        );
      }
    },
    async cancel(reason) {
      // Cancelling an errored stream rejects with its raw reason: never let it surface.
      try {
        await reader.cancel(reason);
      } catch {
        // ignored: the body is discarded either way
      }
    },
  });
  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  return withMetadata(wrapped, response.url, response.redirected);
}

/**
 * `new Response()` resets `url` and `redirected`; restore them from the original response, and
 * keep them on every `clone()` too (callers such as the generated client clone before reading).
 */
function withMetadata(response: Response, url: string, redirected: boolean): Response {
  const clone = response.clone.bind(response);
  Object.defineProperties(response, {
    url: { value: url },
    redirected: { value: redirected },
    clone: { value: () => withMetadata(clone(), url, redirected) },
  });
  return response;
}

/** Resolve the effective per-call policy: `false` disables retry, a partial policy merges. */
export function resolveRetryPolicy(
  global: HttpRetryPolicy,
  override: OperationOptions['retry']
): HttpRetryPolicy {
  if (override === false) return { ...global, maxAttempts: 1 };
  if (override === undefined) return global;
  const merged: HttpRetryPolicy = {
    maxAttempts: override.maxAttempts ?? global.maxAttempts,
    baseDelayMs: override.baseDelayMs ?? global.baseDelayMs,
    maxDelayMs: override.maxDelayMs ?? global.maxDelayMs,
  };
  const problems = retryPolicyProblems(merged);
  if (problems.length > 0) {
    throw new RangeError(`Invalid per-call retry policy: ${problems.join('; ')}`);
  }
  return merged;
}

/**
 * Check a retry policy: every field must be a non-negative safe integer and `maxAttempts` at
 * least 1, so no value (Infinity, NaN, fractions, negatives) can make the retry loop unbounded
 * or silently disable it. Returns one message per invalid field; empty when valid.
 */
export function retryPolicyProblems(policy: HttpRetryPolicy, prefix = ''): string[] {
  const problems: string[] = [];
  const check = (name: keyof HttpRetryPolicy, min: number) => {
    const v = policy[name];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) {
      problems.push(`${prefix}${name} must be an integer >= ${min}`);
    }
  };
  check('maxAttempts', 1);
  check('baseDelayMs', 0);
  check('maxDelayMs', 0);
  return problems;
}
