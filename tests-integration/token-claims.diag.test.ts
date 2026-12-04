/**
 * TEMPORARY diagnostic for https://github.com/camunda/console-api-js/issues/16 — remove after.
 * Prints only the client ID claim and the permission claim (space-separated permission names)
 * of the integration client's access token. Never prints the token or any other claim value.
 */
import { it } from 'vitest';

it('diagnostic: token client ID and permission claims (#16)', async () => {
  const res = await fetch(
    process.env.CAMUNDA_CONSOLE_OAUTH_URL ?? 'https://login.cloud.camunda.io/oauth/token',
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: process.env.CAMUNDA_CONSOLE_CLIENT_ID ?? '',
        client_secret: process.env.CAMUNDA_CONSOLE_CLIENT_SECRET ?? '',
        audience: process.env.CAMUNDA_CONSOLE_OAUTH_AUDIENCE ?? 'api.cloud.camunda.io',
      }),
    }
  );
  if (!res.ok) throw new Error(`token request failed: HTTP ${res.status}`);
  const { access_token } = (await res.json()) as { access_token: string };
  const claims = JSON.parse(
    Buffer.from(access_token.split('.')[1], 'base64url').toString()
  ) as Record<string, unknown>;
  console.log('[#16] claim names:', Object.keys(claims).sort().join(', '));
  for (const [k, v] of Object.entries(claims)) {
    if (/clientId$|permissions/i.test(k)) console.log(`[#16] ${k} =`, v);
  }
  if ('scope' in claims) console.log('[#16] scope =', claims.scope);
});
