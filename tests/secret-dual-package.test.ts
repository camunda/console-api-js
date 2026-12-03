import { describe, expect, it } from 'vitest';
import { resolveConfig } from '../src/config';
import { Secret } from '../src/secret';

// Simulates a Secret built by the other (ESM vs CJS) copy of this package.
function foreignSecret(value: string): unknown {
  class OtherSecret {
    readonly #v = value;
    get [Symbol.for('@camunda8/console-api.Secret')]() {
      return true;
    }
    reveal() {
      return this.#v;
    }
    isEmpty() {
      return this.#v === '';
    }
  }
  return new OtherSecret();
}

describe('Secret across package copies', () => {
  it('recognises a Secret from another copy of the package', () => {
    const s = foreignSecret('abc');
    expect(s instanceof Secret).toBe(true);
    expect(Secret.from(s as Secret)).toBe(s);
    expect({} instanceof Secret).toBe(false);
    expect(('abc' as unknown) instanceof Secret).toBe(false);
  });

  it('keeps a foreign Secret credential as-is in config resolution', () => {
    const s = foreignSecret('the-secret');
    const cfg = resolveConfig(
      { CAMUNDA_CONSOLE_CLIENT_ID: 'id', CAMUNDA_CONSOLE_CLIENT_SECRET: s as Secret } as never,
      {}
    );
    expect(JSON.stringify(cfg)).not.toContain('the-secret');
    expect(cfg.clientSecret).toBe(s);
  });
});
