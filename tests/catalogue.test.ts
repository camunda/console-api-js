import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OPERATION_METHODS } from '../src';
import {
  buildOperationPath,
  buildOperationRequest,
  type OperationId,
  operations,
} from '../src/operations';
import {
  getComponentSchema,
  getOperationMetadata,
  hasOperationMetadata,
  resolveSchemaRef,
  specMetadata,
} from '../src/spec-metadata';

const spec = JSON.parse(readFileSync(new URL('../spec/console-api.json', import.meta.url), 'utf8'));
const specOps = Object.entries(
  spec.paths as Record<string, Record<string, { operationId: string }>>
).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, op]) => ({ path, method, operationId: op.operationId }))
);
const BASE = 'https://api.cloud.camunda.io';

describe('operation catalogue', () => {
  it('routes every spec operation under its ConsoleClient method name', () => {
    expect(Object.keys(operations).sort()).toEqual(Object.values(OPERATION_METHODS).sort());
    for (const { path, method, operationId } of specOps) {
      const meta = operations[(OPERATION_METHODS as Record<string, OperationId>)[operationId]];
      expect(meta).toMatchObject({ operationId, path, method: method.toUpperCase() });
    }
  });

  it('builds path, query and body like the client', () => {
    expect(buildOperationRequest('deleteMember', { email: 'a@b.c' }, BASE)).toEqual({
      method: 'DELETE',
      url: `${BASE}/members/a%40b.c`,
      body: undefined,
    });
    expect(
      buildOperationRequest(
        'updateSecret',
        { clusterUuid: 'c1', secretName: 's', secretValue: 'v' },
        BASE
      )
    ).toEqual({ method: 'PUT', url: `${BASE}/clusters/c1/secrets/s`, body: { secretValue: 'v' } });
    expect(buildOperationRequest('createCluster', undefined, BASE).body).toBeUndefined();
    expect(buildOperationRequest('createCluster', { name: 'x' }, BASE).body).toEqual({ name: 'x' });
    expect(buildOperationPath('getRestoreStatus', { clusterUuid: 'c', backupId: 1n })).toBe(
      '/clusters/c/backups/1/restore'
    );
  });

  it('rejects unknown operations and missing path parameters', () => {
    expect(() => buildOperationRequest('nope' as OperationId, {}, BASE)).toThrow(
      /Unknown operation/
    );
    expect(() => buildOperationRequest('getCluster', {}, BASE)).toThrow(/clusterUuid/);
  });
});

describe('spec metadata', () => {
  it('describes every spec operation', () => {
    expect(specMetadata.specHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(specMetadata.operations.map((o) => o.operationId).sort()).toEqual(
      specOps.map((o) => o.operationId).sort()
    );
    expect(hasOperationMetadata('GetClusters')).toBe(true);
    expect(hasOperationMetadata('toString')).toBe(false);
    expect(() => getOperationMetadata('x' as 'GetClusters')).toThrow();
  });

  it('carries method name, CLI naming and resolvable schema refs', () => {
    const op = getOperationMetadata('CreateCluster');
    expect(op).toMatchObject({ methodName: 'createCluster', method: 'post', bodyOnly: true });
    expect(op.cli?.command).toEqual(['cluster', 'create']);
    expect(getComponentSchema(op.requestBodySchemaRef as string)?.properties).toBeDefined();
    expect(getOperationMetadata('GetCluster').cli?.positional).toEqual(['clusterUuid']);
    const refs = JSON.stringify(specMetadata.schemas).match(/#\/components\/schemas\/\w+/g) ?? [];
    for (const ref of refs) expect(resolveSchemaRef({ $ref: ref }), ref).toBeDefined();
  });

  it('has unique CLI commands', () => {
    const cmds = specMetadata.operations.map((o) => o.cli?.command.join(' '));
    expect(new Set(cmds).size).toBe(cmds.length);
  });
});
