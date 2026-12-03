const REDACTED = '[REDACTED]';

/**
 * Cross-realm brand. A process can load both the ESM and the CJS build of this package (the
 * dual-package hazard), giving two `Secret` classes. `Symbol.for` is shared across them, so a
 * Secret made by either copy is recognised by the other's `instanceof` check.
 */
const BRAND = Symbol.for('@camunda8/console-api.Secret');

/**
 * A credential that cannot be printed by accident. The value lives in a `#private` field, so
 * `util.inspect`, `console.log`, `JSON.stringify` and string interpolation all show
 * `[REDACTED]`. Only {@link Secret.reveal} returns it; the SDK calls it only to build the token
 * request body (enforced by the `no-secret-reveal` lint plugin).
 */
export class Secret {
  readonly #value: string;

  static [Symbol.hasInstance](value: unknown): boolean {
    return (
      typeof value === 'object' &&
      value !== null &&
      (value as Record<symbol, unknown>)[BRAND] === true &&
      typeof (value as { reveal?: unknown }).reveal === 'function'
    );
  }

  get [BRAND](): true {
    return true;
  }

  constructor(value: string) {
    this.#value = value;
  }

  /** Wrap `value` in a Secret, or return it unchanged when it already is one. */
  static from(value: string | Secret): Secret {
    return value instanceof Secret ? value : new Secret(value);
  }

  /** The plain value. Do not log it or put it on an error. */
  reveal(): string {
    return this.#value;
  }

  /** True when the value is the empty string. */
  isEmpty(): boolean {
    return this.#value === '';
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return REDACTED;
  }
}
