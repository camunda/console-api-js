import { authError, safeUrl } from './errors';
import type { Logger } from './logger';
import { Secret } from './secret';
import { buildUserAgent } from './version';

/** Refresh tokens this many ms before they expire, so a request never carries a stale token. */
const EXPIRY_SKEW_MS = 60_000;

/**
 * OAuth 2.0 client-credentials token provider for the Console API.
 *
 * - Caches the token in memory until shortly before it expires.
 * - Concurrent callers share one in-flight token request.
 * - `invalidate()` drops the cached token (used after a 401).
 * - Throws `AuthSdkError` on failure. The token endpoint's response body is never read into an
 *   error or a log: it can echo back client input, and a token response carries an access token.
 */
export class TokenProvider {
  #token?: { value: Secret; expiresAt: number };
  #inFlight?: Promise<string>;
  readonly #clientId: Secret;
  readonly #clientSecret: Secret;
  readonly #oauthUrl: string;
  readonly #audience: string;
  readonly #userAgent?: string;
  readonly #fetchImpl: typeof fetch;
  readonly #now: () => number;
  readonly #logger?: Logger;

  constructor(
    config: {
      clientId: string | Secret;
      clientSecret: string | Secret;
      oauthUrl: string;
      audience: string;
      userAgent?: string;
    },
    fetchImpl: typeof fetch = globalThis.fetch,
    now: () => number = Date.now,
    logger?: Logger
  ) {
    this.#clientId = Secret.from(config.clientId);
    this.#clientSecret = Secret.from(config.clientSecret);
    this.#oauthUrl = config.oauthUrl;
    this.#audience = config.audience;
    this.#userAgent = config.userAgent;
    this.#fetchImpl = fetchImpl;
    this.#now = now;
    this.#logger = logger;
  }

  async getToken(): Promise<string> {
    if (this.#token && this.#now() < this.#token.expiresAt - EXPIRY_SKEW_MS) {
      // Revealed only for the caller building the `Authorization: Bearer` header.
      return this.#token.value.reveal();
    }
    this.#inFlight ??= this.#fetchToken().finally(() => {
      this.#inFlight = undefined;
    });
    return this.#inFlight;
  }

  invalidate(): void {
    this.#token = undefined;
  }

  /**
   * The token request boundary. Anything thrown inside is replaced by an AuthSdkError built
   * only from allow-listed fields: a fixed message, the endpoint URL without userinfo or query,
   * and the HTTP status. No `cause`, no underlying message.
   */
  async #fetchToken(): Promise<string> {
    const endpoint = safeUrl(this.#oauthUrl);
    try {
      return await this.#requestToken(endpoint);
    } catch (e) {
      if (e instanceof TokenBoundaryError) {
        throw authError(`Token request to ${endpoint} failed: ${e.reason}`, { status: e.status });
      }
      this.#logger?.debug('auth.token.failed', { reason: 'network-error' });
      throw authError(`Token request to ${endpoint} failed: network error`);
    }
  }

  async #requestToken(endpoint: string): Promise<string> {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.#clientId.reveal(),
      client_secret: this.#clientSecret.reveal(),
      audience: this.#audience,
    });
    const res = await this.#fetchImpl(this.#oauthUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        'user-agent': buildUserAgent(this.#userAgent),
      },
      body,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      this.#logger?.debug('auth.token.failed', { status: res.status });
      throw new TokenBoundaryError(`HTTP ${res.status}`, res.status);
    }
    let json: { access_token?: unknown; expires_in?: unknown };
    try {
      json = await res.json();
    } catch {
      throw new TokenBoundaryError('the response body is non-JSON', res.status);
    }
    if (typeof json?.access_token !== 'string' || !json.access_token) {
      throw new TokenBoundaryError('the response has no access_token', res.status);
    }
    // Reject a token that cannot go into an Authorization header: setting it would throw a
    // platform error that quotes the token, outside this boundary.
    if (!HEADER_SAFE_TOKEN.test(json.access_token)) {
      throw new TokenBoundaryError('the access_token is not header-safe', res.status);
    }
    const expiresInSec = typeof json.expires_in === 'number' ? json.expires_in : 0;
    const token = new Secret(json.access_token);
    this.#token = { value: token, expiresAt: this.#now() + expiresInSec * 1000 };
    this.#logger?.debug('auth.token.fetched', { expiresInSec, endpoint });
    return token.reveal();
  }
}

/** Visible ASCII only: what a Bearer credential may contain, with no whitespace or controls. */
const HEADER_SAFE_TOKEN = /^[\x21-\x7E]+$/;

/** An internal, allow-listed failure inside the token boundary. Never leaves this module. */
class TokenBoundaryError {
  constructor(
    readonly reason: string,
    readonly status: number
  ) {}
}
