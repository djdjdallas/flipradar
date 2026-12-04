// Unit tests for lib/redact-url.js
//   node --test tests/analytics-redaction/redact.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactString, redactDeep, redactAnalyticsEvent, isCredentialPath, REDACTED } from '../../lib/redact-url.js';

const JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';

test('query-string tokens are redacted, other params kept', () => {
  const out = redactString(`https://www.flipchecker.io/auth/extension/callback?token=${JWT}&refresh_token=abc123def&user=%7B%22email%22%3A%22a%40b.c%22%7D&utm_source=x`);
  assert.equal(out, `https://www.flipchecker.io/auth/extension/callback?token=${REDACTED}&refresh_token=${REDACTED}&user=${REDACTED}&utm_source=x`);
});

test('fragment tokens are redacted (extension v2 hand-off, Supabase email links)', () => {
  assert.equal(
    redactString('https://www.flipchecker.io/auth/extension/callback#token=aaa&refresh_token=bbb'),
    `https://www.flipchecker.io/auth/extension/callback#token=${REDACTED}&refresh_token=${REDACTED}`);
  assert.equal(
    redactString('https://www.flipchecker.io/dashboard#access_token=aaa&expires_in=3600&refresh_token=bbb&type=recovery'),
    `https://www.flipchecker.io/dashboard#access_token=${REDACTED}&expires_in=3600&refresh_token=${REDACTED}&type=recovery`);
});

test('OAuth code and token_hash are redacted', () => {
  assert.equal(redactString('/auth/callback?code=4/0AbCd&extension=true'), `/auth/callback?code=${REDACTED}&extension=true`);
  assert.equal(redactString('/auth/confirm?token_hash=pkce_abc&type=email'), `/auth/confirm?token_hash=${REDACTED}&type=email`);
});

test('a bare JWT is redacted wherever it appears', () => {
  assert.equal(redactString(`Request failed for Bearer ${JWT}`), `Request failed for Bearer ${REDACTED}`);
});

test('parameter names are matched whole and case-insensitively', () => {
  assert.equal(redactString('/x?TOKEN=abc'), `/x?TOKEN=${REDACTED}`);
  // "mytoken" and "codec" are different parameters and must be left alone
  assert.equal(redactString('/x?mytoken=abc&codec=h264'), '/x?mytoken=abc&codec=h264');
});

test('ordinary strings are returned untouched', () => {
  for (const s of ['', 'https://www.flipchecker.io/pricing', '/guide/how-to-use-flipchecker?ref=nav', 'Nintendo Switch OLED']) {
    assert.equal(redactString(s), s);
  }
  assert.equal(redactString(42), 42);
  assert.equal(redactString(null), null);
});

test('redactDeep walks nested objects and arrays without mutating the input', () => {
  const input = { a: '/cb?token=secret', b: [{ c: '/cb#refresh_token=secret2' }], n: 5, z: null };
  const copy = JSON.parse(JSON.stringify(input));
  const out = redactDeep(input);
  assert.deepEqual(input, copy);
  assert.equal(JSON.stringify(out).includes('secret'), false);
  assert.equal(out.n, 5);
});

test('isCredentialPath matches only the extension callback', () => {
  assert.equal(isCredentialPath('/auth/extension/callback'), true);
  assert.equal(isCredentialPath('/auth/extension/callback/'), true);
  assert.equal(isCredentialPath('/auth/extension'), false);
  assert.equal(isCredentialPath('/auth/callback'), false);
  assert.equal(isCredentialPath('/dashboard'), false);
  assert.equal(isCredentialPath(undefined), false);
});

test('analytics hook drops events from the credential page', () => {
  assert.equal(redactAnalyticsEvent({ event: '$pageview', properties: { $pathname: '/auth/extension/callback', $current_url: 'x?token=a' } }), null);
  assert.equal(redactAnalyticsEvent(null), null);
});

test('analytics hook redacts event, $set and $set_once properties everywhere else', () => {
  const out = redactAnalyticsEvent({
    event: '$pageview',
    properties: { $pathname: '/dashboard', $current_url: '/dashboard#access_token=aaa', $referrer: '/auth/extension/callback?token=bbb&refresh_token=ccc' },
    $set: { $current_url: '/dashboard#access_token=aaa' },
    $set_once: { $initial_current_url: '/auth/extension/callback?token=bbb', $initial_referrer: '$direct' }
  });
  const json = JSON.stringify(out);
  for (const secret of ['aaa', 'bbb', 'ccc']) assert.equal(json.includes(secret), false, secret);
  assert.equal(out.event, '$pageview');
  assert.equal(out.$set_once.$initial_referrer, '$direct');
});
