/**
 * Generates the operation catalogue (`src/gen/catalogue.gen.ts`) from the committed spec
 * snapshot: per-operation HTTP routing keyed by `ConsoleClient` method name, and the spec
 * metadata (operations + component schemas) consumed by `./operations` and `./spec-metadata`.
 *
 * Runs after `openapi-ts` in `npm run generate:offline`, so CI's generation-drift check covers
 * it. Deterministic: the output depends only on the spec file and `OPERATION_METHODS`.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { OPERATION_METHODS } from '../src/client';

type Json = Record<string, unknown>;
type Parameter = { in: string; name: string; required?: boolean; schema?: Json } & Json;
type Operation = {
  operationId: string;
  tags?: string[];
  summary?: string;
  description?: string;
  parameters?: Parameter[];
  requestBody?: { content?: Record<string, { schema?: Json }> };
  responses: Record<string, { content?: Record<string, { schema?: Json }> }>;
} & Json;

const SPEC_FILE = 'spec/console-api.json';
const OUT_FILE = 'src/gen/catalogue.gen.ts';
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

const raw = readFileSync(new URL(`../${SPEC_FILE}`, import.meta.url), 'utf8');
const spec = JSON.parse(raw) as {
  paths: Record<string, Record<string, Operation | Parameter[]>>;
  components: { schemas: Record<string, Json> };
};
const specHash = `sha256:${createHash('sha256').update(raw).digest('hex')}`;
const methodNames: Record<string, string> = OPERATION_METHODS;

const refName = (schema: Json | undefined): string | undefined =>
  typeof schema?.$ref === 'string' ? schema.$ref.split('/').pop() : undefined;

/** `getBackupSchedule` -> { verb: 'get', resource: 'backup-schedule' }. */
function cliNaming(method: string, pathParams: string[]) {
  const words = method.split(/(?=[A-Z])/).map((w) => w.toLowerCase());
  const verb = words[0];
  const resource = words.slice(1).join('-');
  return {
    resource,
    verb,
    command: resource ? [resource, verb] : [verb],
    aliases: [],
    audience: 'public',
    positional: pathParams,
  };
}

const routing: Record<string, Json> = {};
/** Inline request/response schemas, lifted under deterministic names so consumers can resolve them. */
const inlineSchemas: Record<string, Json> = {};

/**
 * The schema name to reference for an operation's request or success-response schema: the
 * component name for a `$ref`, otherwise the inline schema lifted under `inlineName`.
 */
function schemaRef(schema: Json | undefined, inlineName: string): string | undefined {
  if (!schema) return undefined;
  const ref = refName(schema);
  if (ref) return ref;
  if (
    Object.hasOwn(spec.components.schemas, inlineName) ||
    Object.hasOwn(inlineSchemas, inlineName)
  ) {
    throw new Error(`Inline schema name ${inlineName} collides with an existing schema`);
  }
  inlineSchemas[inlineName] = schema;
  return inlineName;
}
const metadata: Json[] = [];
const referenced = new Set<string>();

for (const path of Object.keys(spec.paths).sort()) {
  const item = spec.paths[path];
  const shared = (Array.isArray(item.parameters) ? item.parameters : []) as Parameter[];
  for (const httpMethod of HTTP_METHODS) {
    const op = item[httpMethod] as Operation | undefined;
    if (!op) continue;
    const method = methodNames[op.operationId];
    if (!method) throw new Error(`No OPERATION_METHODS entry for ${op.operationId}`);
    const params = [...shared, ...(op.parameters ?? [])];
    const pathParams = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    const queryParams = params.filter((p) => p.in === 'query');
    const contentTypes = Object.keys(op.requestBody?.content ?? {});
    const successCode = Object.keys(op.responses)
      .filter((c) => /^2\d\d$/.test(c))
      .sort()[0];
    const success = successCode ? op.responses[successCode] : undefined;
    const requestBodySchema = op.requestBody?.content?.['application/json']?.schema;
    const responseSchema = success?.content?.['application/json']?.schema;
    const requestBodySchemaRef = schemaRef(requestBodySchema, `${op.operationId}RequestBody`);
    const successResponseSchemaRef = schemaRef(responseSchema, `${op.operationId}Response`);
    collectRefs(requestBodySchema);
    collectRefs(responseSchema);
    for (const p of params) collectRefs(p.schema);

    routing[method] = {
      operationId: op.operationId,
      method: httpMethod.toUpperCase(),
      path,
      pathParams,
      queryParams: queryParams.map((p) => p.name),
      requestBodyContentTypes: contentTypes,
      successStatus: successCode ? Number(successCode) : 200,
    };

    const vendorExtensions = Object.fromEntries(
      Object.entries(op).filter(([k]) => k.startsWith('x-'))
    );
    const parameters = params
      .filter((p) => p.in === 'path' || p.in === 'query')
      .map(({ name, in: where, required, description, example, examples, schema }) => ({
        name,
        in: where,
        required: required === true,
        ...(description !== undefined ? { description } : {}),
        ...(example !== undefined ? { example } : {}),
        ...(examples !== undefined ? { examples } : {}),
        ...(schema !== undefined ? { schema } : {}),
      }));
    metadata.push({
      operationId: op.operationId,
      methodName: method,
      path,
      method: httpMethod,
      tags: op.tags ?? [],
      ...(op.summary !== undefined ? { summary: op.summary } : {}),
      ...(op.description !== undefined ? { description: op.description } : {}),
      eventuallyConsistent: false,
      hasRequestBody: op.requestBody !== undefined,
      requestBodyUnion: false,
      bodyOnly: op.requestBody !== undefined && pathParams.length === 0 && queryParams.length === 0,
      pathParams,
      queryParams: parameters.filter((p) => p.in === 'query').map(({ in: _in, ...rest }) => rest),
      parameters,
      requestBodyUnionRefs: [],
      optionalTenantIdInBody: false,
      optionalTenantIdInBodyVariants: [],
      optionalTenantIdsInBody: false,
      sourceFile: SPEC_FILE.replace(/^spec\//, ''),
      requestBodyContentTypes: contentTypes,
      ...(requestBodySchemaRef ? { requestBodySchemaRef } : {}),
      ...(successResponseSchemaRef ? { successResponseSchemaRef } : {}),
      ...(successCode ? { successStatus: Number(successCode) } : {}),
      ...(Object.keys(vendorExtensions).length ? { vendorExtensions } : {}),
      cli: cliNaming(method, pathParams),
    });
  }
}

function collectRefs(schema: unknown): void {
  if (!schema || typeof schema !== 'object') return;
  if (Array.isArray(schema)) {
    for (const s of schema) collectRefs(s);
    return;
  }
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$ref' && typeof v === 'string') {
      const name = v.split('/').pop() as string;
      if (!referenced.has(name)) {
        referenced.add(name);
        collectRefs(spec.components.schemas[name]);
      }
    } else collectRefs(v);
  }
}

const routingSorted = Object.fromEntries(
  Object.keys(routing)
    .sort()
    .map((k) => [k, routing[k]])
);
const schemas = Object.fromEntries(
  [...referenced, ...Object.keys(inlineSchemas)]
    .sort()
    .map((name) => [name, inlineSchemas[name] ?? spec.components.schemas[name]])
);
const operationIds = metadata.map((m) => m.operationId as string).sort();

const out = `// This file is generated by scripts/generate-catalogue.ts from ${SPEC_FILE}. Do not edit.

/** SHA-256 hash of the spec snapshot the SDK was generated from. */
export const SPEC_HASH = ${JSON.stringify(specHash)};

/** HTTP routing of every operation, keyed by \`ConsoleClient\` method name. */
export const operationRouting = ${JSON.stringify(routingSorted, null, 2)} as const;

/** The \`operationId\` of every operation in the spec the SDK was built from. */
export type SpecOperationId =
${operationIds.map((id) => `  | ${JSON.stringify(id)}`).join('\n')};

/** Per-operation spec metadata, in path order. */
export const specOperations = ${JSON.stringify(metadata, null, 2)};

/**
 * Component schemas reachable from any operation (transitive closure of \`$ref\`s), plus inline
 * request/success-response schemas lifted as \`<OperationId>RequestBody\` / \`<OperationId>Response\`.
 */
export const specSchemas: Record<string, Record<string, unknown>> = ${JSON.stringify(schemas, null, 2)};
`;

writeFileSync(new URL(`../${OUT_FILE}`, import.meta.url), out);
console.log(
  `Wrote ${OUT_FILE}: ${metadata.length} operations, ${Object.keys(schemas).length} schemas.`
);
