/**
 * The spec metadata the SDK was generated from, versioned with the package, so consumers never
 * need a second copy of the spec that can drift from the SDK. Published as
 * `@camunda8/console-api/spec-metadata`. The shape follows the spec metadata the other Camunda
 * SDKs publish (camunda-schema-bundler's `spec-metadata.json`), so one consumer can read both.
 *
 * ```ts
 * import { getComponentSchema, getOperationMetadata, specMetadata } from '@camunda8/console-api/spec-metadata';
 *
 * specMetadata.specHash; // 'sha256:…'
 * const op = getOperationMetadata('CreateCluster');
 * op.methodName; // 'createCluster'
 * op.cli?.command; // ['cluster', 'create']
 * const body = getComponentSchema(op.requestBodySchemaRef!);
 * ```
 *
 * Operations are keyed by their spec `operationId` (PascalCase, e.g. `GetClusters`);
 * `methodName` is the `ConsoleClient` method and the key in `./operations`.
 *
 * @module
 */
import { SPEC_HASH, type SpecOperationId, specOperations, specSchemas } from './gen/catalogue.gen';

export type { SpecOperationId };

/** A JSON Schema (OpenAPI 3 schema object). `$ref`s resolve against {@link SpecMetadata.schemas}. */
export interface SpecJsonSchema {
  readonly $ref?: string;
  readonly type?: string;
  readonly format?: string;
  readonly description?: string;
  readonly example?: unknown;
  readonly enum?: readonly unknown[];
  readonly properties?: { readonly [name: string]: SpecJsonSchema };
  readonly required?: readonly string[];
  readonly items?: SpecJsonSchema;
  readonly allOf?: readonly SpecJsonSchema[];
  readonly oneOf?: readonly SpecJsonSchema[];
  readonly anyOf?: readonly SpecJsonSchema[];
  readonly additionalProperties?: boolean | SpecJsonSchema;
  readonly [keyword: string]: unknown;
}

/** A query parameter of an operation, with its documentation. */
export interface SpecOperationQueryParam {
  readonly name: string;
  readonly required: boolean;
  readonly description?: string;
  readonly example?: unknown;
  readonly examples?: { readonly [name: string]: unknown };
  readonly schema?: SpecJsonSchema;
  readonly [field: string]: unknown;
}

/** Documentation of a path or query parameter. */
export interface SpecOperationParameter extends SpecOperationQueryParam {
  readonly in: 'path' | 'query';
}

/** CLI command naming of an operation, derived from its `ConsoleClient` method name. */
export interface SpecOperationCli {
  /** Resource group, kebab case (e.g. `backup-schedule`). */
  readonly resource: string;
  /** Leaf verb (e.g. `get`). */
  readonly verb: string;
  /** The command path: `[resource, verb]`. */
  readonly command: readonly string[];
  readonly aliases: readonly (readonly string[])[];
  readonly audience: 'public' | 'operator';
  /** Positional argument names (the path parameters), in order. */
  readonly positional: readonly string[];
  readonly [field: string]: unknown;
}

/** Metadata of one operation. */
export interface SpecOperationMetadata<Id extends string = string> {
  /** The operationId in the OpenAPI spec. */
  readonly operationId: Id;
  /** The `ConsoleClient` method name (the key in `./operations`). */
  readonly methodName: string;
  /** Path template relative to the base URL. Build URLs with `buildOperationUrl`. */
  readonly path: string;
  /** Lower-case HTTP method. */
  readonly method: string;
  readonly tags: readonly string[];
  readonly summary?: string;
  readonly description?: string;
  readonly eventuallyConsistent: boolean;
  readonly hasRequestBody: boolean;
  readonly requestBodyUnion: boolean;
  /** True when the operation has a request body and no path/query parameters. */
  readonly bodyOnly: boolean;
  readonly pathParams: readonly string[];
  readonly queryParams: readonly SpecOperationQueryParam[];
  /** Every path and query parameter, in declaration order. */
  readonly parameters: readonly SpecOperationParameter[];
  readonly requestBodyUnionRefs: readonly string[];
  readonly optionalTenantIdInBody: boolean;
  readonly optionalTenantIdInBodyVariants: readonly string[];
  readonly optionalTenantIdsInBody: boolean;
  /** Source spec file. */
  readonly sourceFile: string;
  readonly requestBodyContentTypes: readonly string[];
  /** Component schema name of the request body, when it is a `$ref`. */
  readonly requestBodySchemaRef?: string;
  /** Component schema name of the JSON success response, when it is a `$ref`. */
  readonly successResponseSchemaRef?: string;
  /** HTTP status of the success response. */
  readonly successStatus?: number;
  /** Every `x-*` key of the operation. */
  readonly vendorExtensions?: { readonly [key: string]: unknown };
  /** CLI command naming; `null` when the operation gets no CLI command. */
  readonly cli: SpecOperationCli | null;
  readonly [field: string]: unknown;
}

/** The spec metadata document. */
export interface SpecMetadata<Id extends string = string> {
  /** Version of the metadata format. */
  readonly schemaVersion: string;
  /** SHA-256 hash of the spec snapshot the SDK was generated from. */
  readonly specHash: string;
  /** Every operation of the spec. */
  readonly operations: readonly SpecOperationMetadata<Id>[];
  /**
   * Component schemas reachable from any operation's parameters, request body or success
   * response. Every `#/components/schemas/<name>` `$ref` inside resolves within this map.
   */
  readonly schemas: { readonly [name: string]: SpecJsonSchema };
}

/** The spec metadata the SDK was generated from. */
export const specMetadata: SpecMetadata<SpecOperationId> = {
  schemaVersion: '2.2.0',
  specHash: SPEC_HASH,
  operations: specOperations as unknown as readonly SpecOperationMetadata<SpecOperationId>[],
  schemas: specSchemas as SpecMetadata['schemas'],
};

const byId = new Map(specMetadata.operations.map((op) => [op.operationId as string, op]));

/** True when `id` is the `operationId` of an operation in the spec metadata. */
export function hasOperationMetadata(id: string): id is SpecOperationId {
  return byId.has(id);
}

/**
 * The spec metadata of one operation, by its spec `operationId`. Throws for an unknown ID
 * (check untrusted input with {@link hasOperationMetadata} first).
 */
export function getOperationMetadata<Id extends SpecOperationId>(
  id: Id
): SpecOperationMetadata<SpecOperationId> & { readonly operationId: Id } {
  const op = byId.get(id);
  if (!op) throw new Error(`Unknown operation: ${String(id)}`);
  return op as SpecOperationMetadata<SpecOperationId> & { readonly operationId: Id };
}

/** A component schema by name, or `undefined` when there is none. */
export function getComponentSchema(name: string): SpecJsonSchema | undefined {
  return Object.hasOwn(specMetadata.schemas, name) ? specMetadata.schemas[name] : undefined;
}

/**
 * Resolves a schema that is a `$ref` to a component schema (following chains of `$ref`s).
 * Returns any other schema unchanged, and `undefined` for a `$ref` that does not resolve.
 */
export function resolveSchemaRef(schema: SpecJsonSchema): SpecJsonSchema | undefined {
  let current: SpecJsonSchema | undefined = schema;
  const seen = new Set<string>();
  while (current?.$ref !== undefined) {
    const ref: string = current.$ref;
    if (seen.has(ref) || !ref.startsWith('#/components/schemas/')) return undefined;
    seen.add(ref);
    current = getComponentSchema(ref.slice('#/components/schemas/'.length));
  }
  return current;
}
