/**
 * The operation catalogue: HTTP routing of every `ConsoleClient` operation, and a request
 * builder that splits a flattened method input into path, query and body exactly as the client
 * does. Published as `@camunda8/console-api/operations` so tools (e.g. c8ctl) can generate a
 * surface for every operation without a copy of the spec.
 *
 * ```ts
 * import { buildOperationRequest, operations } from '@camunda8/console-api/operations';
 *
 * operations.getCluster.path; // '/clusters/{clusterUuid}'
 * buildOperationRequest('getCluster', { clusterUuid: 'c1' }, 'https://api.cloud.camunda.io');
 * // { method: 'GET', url: 'https://api.cloud.camunda.io/clusters/c1', body: undefined }
 * ```
 *
 * @module
 */

import { operationRouting } from './gen/catalogue.gen';
import { defaultPathSerializer } from './gen/core/utils.gen';
import { assertSafePathParams } from './pathSafety';

/**
 * HTTP metadata for every SDK operation, keyed by `ConsoleClient` method name. `path` is
 * relative to the API base URL (`CAMUNDA_CONSOLE_BASE_URL`, e.g. `https://api.cloud.camunda.io`).
 */
export const operations = operationRouting;

/** An operation key: the `ConsoleClient` method name of the operation. */
export type OperationId = keyof typeof operations;

/** HTTP metadata of one operation. */
export interface OperationMeta {
  /** The operationId in the OpenAPI spec. */
  readonly operationId: string;
  /** Upper-case HTTP method. */
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Path template relative to the base URL, e.g. `/clusters/{clusterUuid}`. */
  readonly path: string;
  /** Names of the `{placeholders}` in `path`, in order of appearance. */
  readonly pathParams: readonly string[];
  /** Names of the operation's query parameters; every other non-path input field is body. */
  readonly queryParams: readonly string[];
  /** Content types accepted for the request body; empty when the operation takes no body. */
  readonly requestBodyContentTypes: readonly string[];
  /** HTTP status of a successful response. */
  readonly successStatus: number;
}

// Compile-time check that every entry conforms to OperationMeta.
operations satisfies Record<OperationId, OperationMeta>;

/** The path parameters `buildOperationPath` needs for operation `Op`. */
export type PathParamsOf<Op extends OperationId> = {
  readonly [K in (typeof operations)[Op]['pathParams'][number]]: string | number | bigint;
};

function metaOf(op: string): OperationMeta {
  const meta = Object.hasOwn(operations, op)
    ? (operations as Record<string, OperationMeta>)[op]
    : undefined;
  if (!meta) throw new Error(`Unknown operation: ${String(op)}`);
  return meta;
}

/**
 * Build the request path of an operation by substituting its path parameters, with the same
 * serialiser the client uses (values are URI-encoded). The result is relative to the base URL.
 * Throws a `ValidationSdkError` for a value that is empty, `.`/`..`, or an object, as the client does.
 */
export function buildOperationPath<Op extends OperationId>(
  op: Op,
  params: PathParamsOf<Op>
): string {
  const meta = metaOf(op);
  const path: Record<string, unknown> = {};
  for (const name of meta.pathParams) {
    const value = (params as Record<string, unknown>)[name];
    if (value === undefined || value === null) {
      throw new Error(`Missing path parameter '${name}' for operation ${String(op)}`);
    }
    path[name] = typeof value === 'bigint' ? value.toString() : value;
  }
  // Same guard as ConsoleClient: an empty, dot-segment or object value would be rewritten by URL
  // resolution into a different resource (e.g. `name: '..'` targets the parent). Throws a
  // ValidationSdkError (side `request`) that never carries the value.
  assertSafePathParams(meta.operationId, path);
  return defaultPathSerializer({ path, url: meta.path });
}

/**
 * Build the full request URL of an operation from the client's base URL. The base is joined
 * verbatim, as the client joins it (the client strips trailing slashes from its configured base).
 */
export function buildOperationUrl<Op extends OperationId>(
  op: Op,
  params: PathParamsOf<Op>,
  baseUrl: string
): string {
  return baseUrl + buildOperationPath(op, params);
}

/** The request {@link buildOperationRequest} derives from an operation input. */
export interface OperationRequest {
  /** Upper-case HTTP method. */
  readonly method: OperationMeta['method'];
  /** Full URL, including the serialised query string when query parameters are set. */
  readonly url: string;
  /**
   * The request body (unserialised): the input without its path and query parameters.
   * `undefined` when the operation takes no body.
   */
  readonly body: Record<string, unknown> | undefined;
}

/**
 * Split a flattened `ConsoleClient` method input into the HTTP request the client sends: path
 * parameters go into the URL path, query parameters into the query string, and the remaining
 * fields form the body.
 *
 * ```ts
 * buildOperationRequest('deleteMember', { email: 'a@b.c' }, 'https://api.cloud.camunda.io');
 * // { method: 'DELETE', url: 'https://api.cloud.camunda.io/members/a%40b.c', body: undefined }
 * ```
 *
 * The body is returned as given; it is not validated.
 */
export function buildOperationRequest<Op extends OperationId>(
  op: Op,
  input: Record<string, unknown> | undefined,
  baseUrl: string
): OperationRequest {
  const meta = metaOf(op);
  const rest: Record<string, unknown> = { ...(input ?? {}) };
  const pathValues: Record<string, unknown> = {};
  for (const name of meta.pathParams) {
    pathValues[name] = rest[name];
    delete rest[name];
  }
  const search = new URLSearchParams();
  for (const name of meta.queryParams) {
    const value = rest[name];
    delete rest[name];
    if (value === undefined || value === null) continue;
    for (const v of Array.isArray(value) ? value : [value]) search.append(name, String(v));
  }
  let url = buildOperationUrl(op, pathValues as PathParamsOf<Op>, baseUrl);
  const query = search.toString();
  if (query) url += `?${query}`;
  const bodyOnly = meta.pathParams.length === 0 && meta.queryParams.length === 0;
  const body =
    meta.requestBodyContentTypes.length === 0 || (bodyOnly && input === undefined)
      ? undefined
      : rest;
  return { method: meta.method, url, body };
}
