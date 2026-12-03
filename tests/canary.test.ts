import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsoleClient, type Logger, Secret, TokenProvider } from '../src';
import { safeUrl } from '../src/errors';
import { fakeLogger } from './helpers';

/**
 * Credential canary: the client id, client secret and access token are unique sentinels. Every
 * failure path below must leave them out of logs, console, stdout/stderr, the thrown error
 * (inspected deeply, `cause` chain included) and `util.inspect(client)`.
 */
const CLIENT_ID = 'CANARY-ID-6f1c2b9e';
const CLIENT_SECRET = 'CANARY-SECRET-9d4e7a13';
const ACCESS_TOKEN = 'CANARY-TOKEN-3b8f0c52';
const SENTINELS = [CLIENT_ID, CLIENT_SECRET, ACCESS_TOKEN];
// The OAuth URL carries userinfo and a query string, which must be stripped from messages.
const OAUTH = 'https://login.test/oauth/token?k=URLQUERY-55bc';
const OAUTH_CLEAN = 'https://login.test/oauth/token';

type Handler = (url: string, body: string) => Response | Promise<Response>;

function makeFetch(token: Handler, api: Handler): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const body = await req.text();
    const url = new URL(req.url);
    return url.host === 'login.test' ? token(req.url, body) : api(req.url, body);
  }) as typeof fetch;
}

const tokenOk = () => Response.json({ access_token: ACCESS_TOKEN, expires_in: 3600 });
const echo = (status: number) => (url: string, body: string) =>
  new Response(JSON.stringify({ error: 'bad', echo: body, url }), { status });
const netFail = () => {
  throw new TypeError(`fetch failed: ${CLIENT_SECRET} ${ACCESS_TOKEN} ${CLIENT_ID}`, {
    cause: new Error(`socket ${CLIENT_SECRET}`),
  });
};
// A credential-shaped `code` (on the error and in its cause chain) must not pass as a code.
const codeFail = () => {
  const e = new TypeError('fetch failed', {
    cause: Object.assign(new Error('x'), { code: 'CANARY_TOKEN_3b8f0c52' }),
  });
  (e as { code?: string }).code = 'CANARY_SECRET_9d4e7a13';
  throw e;
};
const timeout = () => {
  const e = new DOMException(`The operation timed out ${ACCESS_TOKEN}`, 'TimeoutError');
  (e as { cause?: unknown }).cause = new Error(CLIENT_SECRET);
  throw e;
};
const abort = () => {
  const e = new DOMException(`This operation was aborted ${ACCESS_TOKEN}`, 'AbortError');
  (e as { cause?: unknown }).cause = new Error(CLIENT_SECRET);
  throw e;
};

// The headers arrive, then the body stream errors: the generated client's body read fails.
const streamFail = (name: string, status: number) => () =>
  streamReject(status, () => {
    const e = new DOMException(`stream ${name} ${ACCESS_TOKEN}`, name);
    (e as { cause?: unknown }).cause = new Error(CLIENT_SECRET);
    return e;
  });
// The body stream rejects with an arbitrary (possibly non-Error) reason.
const streamReject = (status: number, reason: () => unknown) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.error(reason());
      },
    }),
    { status, headers: { 'content-type': 'application/json' } }
  );

let output: string[];
beforeEach(() => {
  output = [];
  const capture = (...args: unknown[]) => {
    output.push(args.map((a) => inspect(a, { depth: Infinity, showHidden: true })).join(' '));
  };
  for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
    vi.spyOn(console, m).mockImplementation(capture);
  }
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown) => {
      output.push(String(chunk));
      return true;
    }) as typeof stream.write);
  }
});
afterEach(() => vi.restoreAllMocks());

function assertClean(label: string, ...things: unknown[]) {
  const text = [
    ...output,
    ...things.map((t) => inspect(t, { depth: Infinity, showHidden: true })),
    ...things.map((t) => {
      try {
        return JSON.stringify(t) ?? '';
      } catch {
        return '';
      }
    }),
    ...things.map((t) => String(t)),
  ].join('\n');
  for (const s of SENTINELS) {
    expect(text.includes(s), `${label}: sentinel ${s} leaked`).toBe(false);
  }
  expect(/CANARY[-_]/.test(text), `${label}: a sentinel fragment leaked`).toBe(false);
}

function client(fetchImpl: typeof fetch) {
  const { logger, events } = fakeLogger();
  const c = new ConsoleClient({
    fetch: fetchImpl,
    logger: logger as Logger,
    config: {
      CAMUNDA_CONSOLE_CLIENT_ID: CLIENT_ID,
      CAMUNDA_CONSOLE_CLIENT_SECRET: CLIENT_SECRET,
      CAMUNDA_CONSOLE_BASE_URL: 'https://console.test',
      CAMUNDA_CONSOLE_OAUTH_URL: OAUTH,
      CAMUNDA_SDK_LOG_LEVEL: 'silly',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 2,
    },
    sleep: async () => {},
  });
  return { c, events };
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a failure');
}

const cases: Array<[string, Handler, Handler, string]> = [
  ['token 401', echo(401), echo(200), 'AuthSdkError'],
  ['token 400', echo(400), echo(200), 'AuthSdkError'],
  ['token 403', echo(403), echo(200), 'AuthSdkError'],
  ['token 500', echo(500), echo(200), 'AuthSdkError'],
  ['token 503', echo(503), echo(200), 'AuthSdkError'],
  ['token network error', netFail, echo(200), 'AuthSdkError'],
  ['token timeout', timeout, echo(200), 'AuthSdkError'],
  [
    'token malformed (non-JSON)',
    () => new Response(`not json ${ACCESS_TOKEN}`, { status: 200 }),
    echo(200),
    'AuthSdkError',
  ],
  [
    'token malformed (no access_token)',
    () => Response.json({ token: ACCESS_TOKEN, secret: CLIENT_SECRET }),
    echo(200),
    'AuthSdkError',
  ],
  [
    'token malformed (not header-safe)',
    () => Response.json({ access_token: `${ACCESS_TOKEN}\nX-Evil: 1`, expires_in: 3600 }),
    echo(200),
    'AuthSdkError',
  ],
  ['API network error', tokenOk, netFail, 'NetworkSdkError'],
  ['API network error (credential-shaped code)', tokenOk, codeFail, 'NetworkSdkError'],
  ['token network error (credential-shaped code)', codeFail, echo(200), 'AuthSdkError'],
  ['API timeout', tokenOk, timeout, 'NetworkSdkError'],
  ['API abort', tokenOk, abort, 'CancelSdkError'],
  ['API 500', tokenOk, echo(500), 'HttpSdkError'],
  ['API body stream error (200)', tokenOk, streamFail('Error', 200), 'NetworkSdkError'],
  ['API body stream error (500)', tokenOk, streamFail('Error', 500), 'NetworkSdkError'],
  ['API body stream abort', tokenOk, streamFail('AbortError', 200), 'CancelSdkError'],
  ...[200, 500].flatMap(
    (status): Array<[string, Handler, Handler, string]> => [
      [
        `API body stream rejects with a string (${status})`,
        tokenOk,
        () => streamReject(status, () => `stream ${ACCESS_TOKEN} ${CLIENT_SECRET}`),
        'NetworkSdkError',
      ],
      [
        `API body stream rejects with an object (${status})`,
        tokenOk,
        () => streamReject(status, () => ({ token: ACCESS_TOKEN, secret: CLIENT_SECRET })),
        'NetworkSdkError',
      ],
    ]
  ),
];

describe('credential canary', () => {
  for (const [label, token, api, name] of cases) {
    it(`${label}: no sentinel leaks`, async () => {
      const { c, events } = client(makeFetch(token, api));
      const err = await failure(c.getClusters());
      expect((err as Error).name).toBe(name);
      if (name === 'AuthSdkError') {
        expect((err as Error).message).toContain(OAUTH_CLEAN);
        expect((err as Error).message).not.toMatch(/URLPASS|URLQUERY|urluser/);
      }
      // HttpSdkError.body is the documented exception: the API body is returned as-is. The
      // echo handler never returns a sentinel for API calls unless the request carried one.
      assertClean(label, err, events, c);
    });
  }

  // Low-level `client.client.*` calls share the transport, so body-read failures are sanitized
  // there too, in both throwOnError modes.
  for (const [label, api] of [
    ['stream Error', streamFail('Error', 200)],
    ['stream Error 500', streamFail('Error', 500)],
    ['stream string', () => streamReject(200, () => `s ${ACCESS_TOKEN} ${CLIENT_SECRET}`)],
    ['stream object', () => streamReject(500, () => ({ t: ACCESS_TOKEN, s: CLIENT_SECRET }))],
  ] as Array<[string, Handler]>) {
    for (const throwOnError of [false, true]) {
      it(`low-level call, ${label}, throwOnError=${throwOnError}: no sentinel leaks`, async () => {
        const { c, events } = client(makeFetch(tokenOk, api));
        let err: unknown;
        try {
          const r = (await c.client.get({ url: '/clusters', throwOnError })) as {
            error?: unknown;
          };
          err = r.error;
        } catch (e) {
          err = e;
        }
        expect((err as Error).name).toBe('NetworkSdkError');
        assertClean(label, err, events, c);
      });
    }
  }

  // A 2xx body that is not valid JSON: JSON.parse's SyntaxError quotes the body text, so it
  // must be mapped to a sanitized error on the facade and on low-level calls.
  const badJson = () =>
    new Response(`{"t":"${ACCESS_TOKEN}","s":"${CLIENT_SECRET}"`, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  it('malformed 2xx JSON via the facade: no sentinel leaks', async () => {
    const { c, events } = client(makeFetch(tokenOk, badJson));
    const err = await failure(c.getClusters());
    expect((err as Error).name).toBe('NetworkSdkError');
    expect((err as Error).message).toContain('could not be parsed');
    assertClean('malformed json', err, events, c);
  });
  for (const throwOnError of [false, true]) {
    it(`malformed 2xx JSON, low-level, throwOnError=${throwOnError}: no sentinel leaks`, async () => {
      const { c, events } = client(makeFetch(tokenOk, badJson));
      let err: unknown;
      try {
        const r = (await c.client.get({ url: '/clusters', throwOnError })) as { error?: unknown };
        err = r.error;
      } catch (e) {
        err = e;
      }
      expect((err as Error).name).toBe('NetworkSdkError');
      assertClean('malformed json low-level', err, events, c);
    });
  }

  it('cancelling an errored low-level stream body never rejects with the raw reason', async () => {
    const api = () => streamReject(200, () => new Error(`${ACCESS_TOKEN} ${CLIENT_SECRET}`));
    const { c } = client(makeFetch(tokenOk, api));
    const r = (await c.client.get({ url: '/clusters', parseAs: 'stream' })) as {
      data: ReadableStream<Uint8Array>;
    };
    const reader = r.data.getReader();
    await reader.read().catch(() => {});
    const err = await reader.cancel('x').then(
      () => undefined,
      (e: unknown) => e
    );
    if (err !== undefined) expect((err as Error).name).toBe('NetworkSdkError');
    assertClean('stream cancel', err, [], c);
  });

  // A discarded 401 / retryable response whose body stream already errored: cancelling it
  // rejects with the raw reason, which must not escape the auth-refresh or retry path.
  for (const status of [401, 429, 503]) {
    it(`discarded ${status} with an errored body: retry proceeds, no sentinel leaks`, async () => {
      let n = 0;
      const api: Handler = (url, body) =>
        n++ === 0
          ? streamReject(status, () => new Error(`${ACCESS_TOKEN} ${CLIENT_SECRET}`))
          : echo(500)(url, body);
      const { c, events } = client(makeFetch(tokenOk, api));
      const err = await failure(c.getClusters());
      expect((err as Error).name).toBe('HttpSdkError');
      expect(n).toBeGreaterThan(1);
      assertClean(`discarded ${status}`, err, events, c);
    });
  }

  it('a parsed non-2xx API body is still surfaced as HttpSdkError.body', async () => {
    const { c } = client(makeFetch(tokenOk, () => Response.json({ e: 1 }, { status: 500 })));
    const err = (await failure(c.getClusters())) as { name: string; body: unknown };
    expect(err.name).toBe('HttpSdkError');
    expect(err.body).toEqual({ e: 1 });
  });

  it('API 401 followed by a failed token refresh: no sentinel leaks', async () => {
    let tokenCalls = 0;
    const { c, events } = client(
      makeFetch(
        (...a) => (tokenCalls++ === 0 ? tokenOk() : echo(401)(...a)),
        () => new Response(null, { status: 401 })
      )
    );
    const err = await failure(c.getClusters());
    expect((err as Error).name).toBe('AuthSdkError');
    assertClean('401 refresh', err, events, c);
  });

  it('a hydrated client and its token provider do not reveal credentials', async () => {
    const { c, events } = client(makeFetch(tokenOk, () => Response.json([])));
    await c.getClusters();
    assertClean('client', c, events, c.config, (c as unknown as { tokens: unknown }).tokens);
    const p = new TokenProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      oauthUrl: OAUTH,
      audience: 'a',
    });
    assertClean('provider', p);
  });
});

describe('Secret', () => {
  it('prints [REDACTED] everywhere and reveals only on request', () => {
    const s = new Secret(CLIENT_SECRET);
    expect(`${s}`).toBe('[REDACTED]');
    expect(JSON.stringify({ s })).toBe('{"s":"[REDACTED]"}');
    expect(inspect({ s }, { showHidden: true, depth: Infinity })).not.toContain(CLIENT_SECRET);
    expect(Object.keys(s)).toEqual([]);
    expect(s.reveal()).toBe(CLIENT_SECRET);
    expect(Secret.from(s)).toBe(s);
  });

  it('strips userinfo and query from URLs in error messages', () => {
    expect(safeUrl('https://u:p@host.test/a/b?token=x#f')).toBe('https://host.test/a/b');
    expect(safeUrl('not a url')).toBe('[invalid URL]');
  });
});
