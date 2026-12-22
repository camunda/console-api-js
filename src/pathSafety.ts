import { validationError } from './errors';

/**
 * A path parameter value that serializes to an empty or `.`/`..` segment would not survive
 * URL construction: the WHATWG URL parser collapses empty segments and resolves dot ones, so
 * `name: '..'` turns `DELETE /clusters/{id}/external-idps/..` into a DELETE of the cluster
 * itself. The generated serializer stringifies scalars and arrays (`['..']` becomes `..`, `[]`
 * becomes ``), and expands objects into `key,value` pairs that can carry `/` and `?` unencoded,
 * so objects and empty arrays are always rejected. Values containing `/` or `%` are
 * percent-encoded into their segment (`%2e` is sent as `%252e`), so they are safe and are not
 * decoded here.
 */
function unsafePathSegment(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'object' && !Array.isArray(value)) return true;
  if (Array.isArray(value) && value.length === 0) return true;
  const values = Array.isArray(value) ? value : [value];
  return values.some((v) => {
    if (v !== null && typeof v === 'object') return true;
    const s = typeof v === 'string' ? v : String(v);
    return s === '' || s === '.' || s === '..';
  });
}

/**
 * Reject any path parameter that would not survive URL construction (see
 * {@link unsafePathSegment}), before the generated client builds the URL. Runs in the
 * request-validator wrapper, so it applies to every facade operation in every validation
 * mode — including `none`, which only disables the schema check, never this safety check.
 * The error is a ValidationSdkError (side `request`) and never carries the value.
 */
export function assertSafePathParams(operationId: string, path: unknown): void {
  if (!path || typeof path !== 'object') return;
  for (const [key, value] of Object.entries(path as Record<string, unknown>)) {
    if (unsafePathSegment(value)) {
      throw validationError({
        side: 'request',
        operationId,
        issues: [
          {
            code: 'invalid_string',
            path: ['path', key],
            message:
              'is empty, a dot segment, or an object, which URL resolution would rewrite into a different resource',
          },
        ],
      });
    }
  }
}
