const REDACTED = '[REDACTED]';

/**
 * A credential that cannot be printed by accident. The value lives in a `#private` field, so
 * `util.inspect`, `console.log`, `JSON.stringify` and string interpolation all show
 * `[REDACTED]`. Only {@link Secret.reveal} returns it; the SDK calls it only to build the token
 * request body (enforced by the `no-secret-reveal` lint plugin).
 */
export class Secret {
  readonly #value: string;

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
