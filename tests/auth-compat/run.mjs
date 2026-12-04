// Auth compatibility + security regression tests. Run with: npm run test:auth
//
// Starts, on throwaway ports and in a temp directory:
//   1. a real local PostgreSQL cluster (schema.sql + this repo's migrations 005, 007, 008)
//   2. supabase-stub.mjs (JWT verification + PostgREST-style access to that database)
//   3. `next dev` for this app, pointed at the stub
// then calls the real route handlers over HTTP and checks responses AND database state.
//
// Nothing here talks to production. Requires PostgreSQL server binaries
// (initdb, pg_ctl, psql) on the machine; set PG_BIN if they are not auto-detected.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSupabaseStub, signJwt } from './supabase-stub.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const JWT_SECRET = crypto.randomBytes(32).toString('hex');
const IS_ROOT = process.getuid && process.getuid() === 0;
const RUN_AS = IS_ROOT ? (process.env.PG_OS_USER || 'postgres') : null; // postgres refuses to run as root

const results = [];
let section = '';
const check = (name, pass, detail = '') => {
  results.push({ section, name, pass: !!pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  [${section}] ${name}${pass || !detail ? '' : `\n        -> ${detail}`}`);
};
// Pre-existing behaviour observed outside this fix's scope: reported, not asserted
const note = (name, detail) => console.log(`NOTE  [${section}] ${name}\n        -> ${detail}`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// ── PostgreSQL ───────────────────────────────────────────────────────────
function findPgBin() {
  if (process.env.PG_BIN) return process.env.PG_BIN;
  try { return execFileSync('pg_config', ['--bindir']).toString().trim(); } catch { /* fall through */ }
  const base = '/usr/lib/postgresql';
  if (fs.existsSync(base)) {
    const v = fs.readdirSync(base).sort((a, b) => Number(b) - Number(a))[0];
    if (v) return path.join(base, v, 'bin');
  }
  throw new Error('PostgreSQL binaries not found. Set PG_BIN.');
}
const PG_BIN = findPgBin();
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'flipchecker-auth-'));
fs.chmodSync(work, 0o755);
const pgData = path.join(work, 'pgdata');
const pgPort = await freePort();
const asPg = (bin, args, opts = {}) => RUN_AS
  ? execFileSync('runuser', ['-u', RUN_AS, '--', path.join(PG_BIN, bin), ...args], opts)
  : execFileSync(path.join(PG_BIN, bin), args, opts);

if (RUN_AS) {
  fs.mkdirSync(pgData);
  execFileSync('chown', ['-R', RUN_AS, pgData]);
}
asPg('initdb', ['-D', pgData, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8'], { stdio: 'pipe' });
asPg('pg_ctl', ['-D', pgData, '-w', '-l', path.join(pgData, 'log.txt'),
  '-o', `-p ${pgPort} -c listen_addresses='' -k ${pgData}`, 'start'], { stdio: 'pipe' });

const psqlArgs = ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-h', pgData, '-p', String(pgPort), '-U', 'postgres', '-d', 'postgres'];
/** Run SQL as the database superuser (setup and assertions only). */
const db = (sql) => asPg('psql', psqlArgs, { input: sql, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();

let next;
let stub;
const cleanup = () => {
  try { next?.kill('SIGTERM'); } catch { /* ignore */ }
  try { stub?.server.close(); } catch { /* ignore */ }
  try { asPg('pg_ctl', ['-D', pgData, '-m', 'immediate', 'stop'], { stdio: 'pipe' }); } catch { /* ignore */ }
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
};
process.on('SIGINT', () => { cleanup(); process.exit(130); });

try {
  // Schema: reconstructed base, then the repo's REAL migrations
  db(fs.readFileSync(path.join(HERE, 'schema.sql'), 'utf8'));
  for (const m of ['005_features.sql', '007_security_hardening.sql', '008_remove_api_keys.sql']) {
    db(fs.readFileSync(path.join(ROOT, 'supabase/migrations', m), 'utf8'));
  }
  // 009 is a proposed, not-yet-applied migration. Default: test with it.
  // WITHOUT_009=1 tests the route's own (best-effort) behaviour against the
  // schema as it is today.
  const WITH_009 = process.env.WITHOUT_009 !== '1';
  if (WITH_009) db(fs.readFileSync(path.join(ROOT, 'supabase/migrations/009_deal_limit_guard.sql'), 'utf8'));
  console.log(`Schema: migrations 005, 007, 008${WITH_009 ? ', 009 (proposed)' : ' (009 NOT applied)'}\n`);

  // ── Seed ───────────────────────────────────────────────────────────────
  const U = {
    A: { id: crypto.randomUUID(), email: 'a@test.local', tier: 'free' },
    B: { id: crypto.randomUUID(), email: 'b@test.local', tier: 'free' },
    P: { id: crypto.randomUUID(), email: 'pro@test.local', tier: 'pro' },
    L: { id: crypto.randomUUID(), email: 'limit@test.local', tier: 'free', lookups: 10 },   // at daily lookup limit
    D: { id: crypto.randomUUID(), email: 'deals@test.local', tier: 'free', deals: 25 },     // at saved-deal limit (25 real rows)
    C: { id: crypto.randomUUID(), email: 'race@test.local', tier: 'free', deals: 24 },      // one below the limit
    X: { id: crypto.randomUUID(), email: 'drift@test.local', tier: 'free', deals: 0 }       // 25 real rows, counter reset to 0
  };
  db(Object.values(U).map(u =>
    `INSERT INTO profiles (id, email, tier, lookups_used_today, deals_saved_count) VALUES ('${u.id}', '${u.email}', '${u.tier}', ${u.lookups || 0}, ${u.deals || 0});`).join('\n'));
  const ids = {};
  for (const k of ['A', 'B', 'P']) {
    ids[`deal${k}`] = db(`INSERT INTO deals (user_id, source_url, user_title, user_asking_price, status) VALUES ('${U[k].id}', 'https://example.test/${k}', 'Deal of ${k}', 100, 'watching') RETURNING id;`);
    ids[`alert${k}`] = db(`INSERT INTO alerts (user_id, search_query, max_price) VALUES ('${U[k].id}', 'query of ${k}', 500) RETURNING id;`);
    ids[`filter${k}`] = db(`INSERT INTO watchlist_filters (user_id, keywords, max_buy_price, min_profit) VALUES ('${U[k].id}', 'kw ${k}', 100, 10) RETURNING id;`);
  }
  db(`UPDATE profiles SET deals_saved_count = 1 WHERE id IN ('${U.A.id}', '${U.B.id}', '${U.P.id}');`);
  // Real rows for the limit tests (inserted as superuser; the 009 trigger allows up to the limit)
  const seedDeals = (u, n) => db(`INSERT INTO deals (user_id, source_url, user_title, fb_listing_id)
    SELECT '${u.id}', 'https://example.test/seed/' || g, 'Seed ' || g, 'seed-' || g FROM generate_series(1, ${n}) g;`);
  seedDeals(U.D, 25); seedDeals(U.C, 24); seedDeals(U.X, 25);
  // Cached prices so /api/price-lookup never calls eBay
  db(['estimate', 'ebay_sold'].map(src =>
    `INSERT INTO price_cache (search_query, source, sample_count, price_low, price_high, price_avg, price_median, raw_data, expires_at)
     VALUES ('test widget', '${src}', 12, 200, 260, 230, 228, '[]', now() + interval '1 day');`).join('\n'));
  db(`INSERT INTO price_history (search_query, source, sample_count, price_low, price_high, price_avg, price_median) VALUES ('test widget', 'ebay_sold', 12, 200, 260, 230, 228);`);

  // ── Supabase stub ──────────────────────────────────────────────────────
  stub = createSupabaseStub({ jwtSecret: JWT_SECRET, psqlBin: path.join(PG_BIN, 'psql'), pgHost: pgData, pgPort, pgUser: 'postgres', runAs: RUN_AS });
  const stubPort = await freePort();
  await new Promise(r => stub.server.listen(stubPort, '127.0.0.1', r));
  const SUPABASE_URL = `http://127.0.0.1:${stubPort}`;
  const ANON_KEY = signJwt({ role: 'anon', iss: 'supabase' }, JWT_SECRET);
  const SERVICE_KEY = signJwt({ role: 'service_role', iss: 'supabase' }, JWT_SECRET);

  const now = Math.floor(Date.now() / 1000);
  const userJwt = (u, { exp = now + 3600, secret = JWT_SECRET } = {}) =>
    signJwt({ sub: u.id, email: u.email, role: 'authenticated', aud: 'authenticated', iat: now - 10, exp }, secret);
  const token = Object.fromEntries(Object.entries(U).map(([k, u]) => [k, userJwt(u)]));
  const expiredToken = userJwt(U.P, { exp: now - 60 });
  const forgedToken = userJwt(U.P, { secret: 'attacker-secret' });           // right claims, wrong signature
  const tamperedToken = (() => {                                              // A's signature, P's claims
    const [h, , s] = token.A.split('.');
    const body = Buffer.from(JSON.stringify({ sub: U.P.id, role: 'authenticated', exp: now + 3600 })).toString('base64url');
    return `${h}.${body}.${s}`;
  })();

  // Session cookie in the format @supabase/ssr reads (sb-<ref>-auth-token)
  const cookieFor = (u, jwt = userJwt(u), exp = now + 3600) => {
    const session = { access_token: jwt, refresh_token: 'test-refresh', token_type: 'bearer', expires_in: exp - now, expires_at: exp, user: { id: u.id, email: u.email, aud: 'authenticated', role: 'authenticated' } };
    return `sb-127-auth-token=base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
  };

  // ── Next.js ────────────────────────────────────────────────────────────
  const appPort = await freePort();
  const APP = `http://127.0.0.1:${appPort}`;
  let nextLog = '';
  next = spawn(process.execPath, [path.join(ROOT, 'node_modules/next/dist/bin/next'), 'dev', '-p', String(appPort), '-H', '127.0.0.1'], {
    cwd: ROOT,
    env: {
      ...process.env,
      NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_KEY,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
      NEXT_PUBLIC_APP_URL: APP,
      NEXT_PUBLIC_POSTHOG_KEY: 'phc_test',
      NEXT_PUBLIC_POSTHOG_HOST: SUPABASE_URL,
      ANTHROPIC_API_KEY: 'test',
      STRIPE_SECRET_KEY: 'sk_test_dummy',
      RESEND_API_KEY: 're_test_dummy',
      APIFY_API_TOKEN: '',
      NEXT_TELEMETRY_DISABLED: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  next.stdout.on('data', d => { nextLog += d; });
  next.stderr.on('data', d => { nextLog += d; });

  /** Call the app. Returns { status, body, location }. */
  const call = async (method, urlPath, { bearer, cookie, headers = {}, body } = {}) => {
    const h = { ...headers };
    if (bearer !== undefined) h.Authorization = bearer;
    if (cookie) h.Cookie = cookie;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(APP + urlPath, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, body: json, location: res.headers.get('location') };
  };
  const B = (t) => `Bearer ${t}`;

  // Wait for the dev server
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`${APP}/api/usage`); if (r.status) break; } catch { await sleep(500); }
    if (i === 119) throw new Error('next dev did not start:\n' + nextLog.slice(-2000));
  }

  // Direct call to the data API as a browser client would make it (user JWT, no app code)
  const rest = async (method, restPath, jwt, body, prefer = 'return=representation') => {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${restPath}`, {
      method, headers: { apikey: ANON_KEY, Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json', Prefer: prefer },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* empty */ }
    return { status: res.status, body: json };
  };

  // ═══ 1. Credential matrix ═══════════════════════════════════════════════
  section = 'credentials';
  const endpoints = [
    ['GET', '/api/usage'],
    ['GET', '/api/alerts'],
    ['GET', '/api/deals'],
    ['GET', '/api/watchlist/filters'],
    ['GET', '/api/watchlist/alerts'],
    ['GET', '/api/price-history?query=test%20widget'],
    ['GET', '/api/analytics'],
    ['POST', '/api/price-lookup', { query: 'test widget' }],
    ['POST', '/api/alerts/match', { alert_id: ids.alertP, listing_title: 'x', listing_price: 1, source_url: 'https://example.test/m' }]
  ];
  const cases = [
    ['valid Bearer JWT', { bearer: B(token.P) }, 200],
    ['valid cookie session', { cookie: cookieFor(U.P) }, 200],
    ['expired JWT', { bearer: B(expiredToken) }, 401],
    ['forged JWT (wrong signature)', { bearer: B(forgedToken) }, 401],
    ['tampered JWT (claims swapped)', { bearer: B(tamperedToken) }, 401],
    ['garbage token', { bearer: 'Bearer not-a-jwt' }, 401],
    ['no credentials', {}, 401],
    ['expired cookie session', { cookie: cookieFor(U.P, expiredToken, now - 60) }, 401],
    ['invalid Bearer + VALID cookie (no fallback)', { bearer: B(forgedToken), cookie: cookieFor(U.P) }, 401],
    ['expired Bearer + VALID cookie (no fallback)', { bearer: B(expiredToken), cookie: cookieFor(U.P) }, 401],
    ['non-Bearer scheme + VALID cookie (no fallback)', { bearer: 'Basic dXNlcjpwYXNz', cookie: cookieFor(U.P) }, 401],
    ['empty Authorization + VALID cookie (no fallback)', { bearer: '', cookie: cookieFor(U.P) }, 401],
    ['removed API key (X-API-Key only)', { headers: { 'X-API-Key': 'fr_abcdef123456' } }, 401],
    ['removed API key as Bearer fr_', { bearer: 'Bearer fr_abcdef123456' }, 401]
  ];
  for (const [method, urlPath, body] of endpoints) {
    for (const [label, creds, expected] of cases) {
      const r = await call(method, urlPath, { ...creds, body });
      check(`${method} ${urlPath.split('?')[0]} :: ${label} -> ${expected}`, r.status === expected, `got ${r.status} ${JSON.stringify(r.body)?.slice(0, 160)}`);
    }
  }

  // ═══ 2. Identity: the Bearer token decides who you are ══════════════════
  section = 'identity';
  let r = await call('GET', '/api/usage', { bearer: B(token.A), cookie: cookieFor(U.P) });
  check('Bearer A + cookies of Pro user P -> acts as A (tier free)', r.status === 200 && r.body.tier === 'free', JSON.stringify(r.body));
  r = await call('GET', '/api/deals', { bearer: B(token.A), cookie: cookieFor(U.P) });
  check('Bearer A + cookies P -> only A\'s deals', r.status === 200 && r.body.deals.length === 1 && r.body.deals[0].user_id === U.A.id, JSON.stringify(r.body).slice(0, 200));
  r = await call('GET', '/api/analytics', { bearer: B(token.A), cookie: cookieFor(U.P) });
  check('Bearer A + cookies P -> Pro-only analytics refused (403)', r.status === 403, `got ${r.status}`);
  r = await call('GET', '/api/usage', { bearer: B(token.P) });
  check('/api/usage with valid Bearer -> 200 with nested lookups/deals (no refresh loop)',
    r.status === 200 && r.body.tier === 'pro' && typeof r.body.lookups?.limit === 'number' && typeof r.body.deals?.saved === 'number', JSON.stringify(r.body));

  // The user-scoped client is really used: queries reach the data API as the user
  stub.log.length = 0;
  await call('GET', '/api/deals', { bearer: B(token.A) });
  const asUser = stub.log.filter(e => e.role === 'authenticated' && e.sub === U.A.id).map(e => e.path);
  check('Bearer request: profile + deals queries run as role=authenticated, sub=A',
    asUser.includes('profiles') && asUser.includes('deals'), JSON.stringify(stub.log));
  check('Bearer request: service role NOT used to authenticate or read the profile',
    !stub.log.some(e => e.role === 'service_role'), JSON.stringify(stub.log));
  check('Bearer request: nothing runs as anon', !stub.log.some(e => e.role === 'anon'), JSON.stringify(stub.log));
  stub.log.length = 0;
  await call('GET', '/api/deals', { cookie: cookieFor(U.A) });
  check('Cookie request: same queries run as role=authenticated, sub=A',
    stub.log.filter(e => e.role === 'authenticated' && e.sub === U.A.id).some(e => e.path === 'deals') && !stub.log.some(e => e.role === 'service_role'),
    JSON.stringify(stub.log));

  // ═══ 3. Cross-account access ════════════════════════════════════════════
  section = 'cross-account';
  for (const [how, creds] of [['Bearer', { bearer: B(token.A) }], ['cookie', { cookie: cookieFor(U.A) }]]) {
    r = await call('GET', '/api/deals', creds);
    check(`${how}: GET /api/deals lists only own rows`, r.body.deals.every(d => d.user_id === U.A.id) && r.body.total === r.body.deals.length);
    r = await call('GET', '/api/alerts', creds);
    check(`${how}: GET /api/alerts lists only own rows`, r.status === 200 && r.body.alerts.length === 1 && r.body.alerts[0].id === ids.alertA, JSON.stringify(r.body));
    r = await call('GET', '/api/watchlist/filters', creds);
    check(`${how}: GET /api/watchlist/filters lists only own rows`, r.body.filters.length === 1 && r.body.filters[0].id === ids.filterA);

    r = await call('PATCH', '/api/deals', { ...creds, body: { id: ids.dealB, status: 'sold', notes: 'hijacked' } });
    check(`${how}: PATCH another user's deal is refused and row unchanged`,
      r.status !== 200 && db(`SELECT status || '|' || coalesce(notes,'') FROM deals WHERE id='${ids.dealB}'`) === 'watching|', `status ${r.status}`);
    r = await call('PATCH', '/api/deals', { ...creds, body: { id: ids.dealA, user_id: U.B.id } });
    check(`${how}: PATCH cannot reassign own deal to another user`,
      db(`SELECT user_id FROM deals WHERE id='${ids.dealA}'`) === U.A.id, `status ${r.status}`);
    const countBefore = db(`SELECT deals_saved_count FROM profiles WHERE id='${U.A.id}'`);
    r = await call('DELETE', `/api/deals?id=${ids.dealB}`, creds);
    check(`${how}: DELETE another user's deal -> 404 and the row stays`, r.status === 404 && db(`SELECT count(*) FROM deals WHERE id='${ids.dealB}'`) === '1', `status ${r.status}`);
    check(`${how}: a failed DELETE does not change the caller's saved-deal counter`,
      db(`SELECT deals_saved_count FROM profiles WHERE id='${U.A.id}'`) === countBefore);
    r = await call('POST', '/api/alerts/match', { ...creds, body: { alert_id: ids.alertB, listing_title: 'x' } });
    check(`${how}: alert match against another user's alert -> 404, nothing written`,
      r.status === 404 && db(`SELECT count(*) FROM alert_matches WHERE alert_id='${ids.alertB}'`) === '0', `status ${r.status}`);
    r = await call('POST', '/api/watchlist/alerts', { ...creds, body: { filter_id: ids.filterB, listing_title: 'x', listing_url: 'https://example.test/x' } });
    check(`${how}: watchlist alert against another user's filter -> 404, nothing written`,
      r.status === 404 && db(`SELECT count(*) FROM watchlist_alerts WHERE filter_id='${ids.filterB}'`) === '0', `status ${r.status}`);
    await call('DELETE', `/api/watchlist/filters?id=${ids.filterB}`, creds);
    check(`${how}: DELETE another user's watchlist filter leaves it in place`, db(`SELECT count(*) FROM watchlist_filters WHERE id='${ids.filterB}'`) === '1');
  }

  // ═══ 4. Own-data writes work with a Bearer token ════════════════════════
  section = 'bearer writes';
  const savedBefore = Number(db(`SELECT deals_saved_count FROM profiles WHERE id='${U.A.id}'`));
  r = await call('POST', '/api/deals', { bearer: B(token.A), body: { url: 'https://www.facebook.com/marketplace/item/111/', title: 'Switch OLED', price: 120, itemId: '111', extractionMethod: 'ai', priceData: { ebayLow: 200, ebayHigh: 260, ebayAvg: 230 } } });
  const newDeal = r.body?.deal;
  check('POST /api/deals (extension payload) saves for the token\'s user', r.status === 200 && newDeal?.user_id === U.A.id && newDeal?.fb_listing_id === '111', JSON.stringify(r.body).slice(0, 200));
  check('estimated profit uses 0.87 (200*0.87-120 = 54)', Number(newDeal?.estimated_profit_low) === 54, String(newDeal?.estimated_profit_low));
  check('deals_saved_count incremented by 1', Number(db(`SELECT deals_saved_count FROM profiles WHERE id='${U.A.id}'`)) === savedBefore + 1);
  r = await call('PATCH', '/api/deals', { bearer: B(token.A), body: { id: newDeal?.id, status: 'contacted' } });
  check('PATCH own deal with Bearer -> 200', r.status === 200 && r.body.deal.status === 'contacted', `status ${r.status}`);
  r = await call('POST', '/api/alerts/match', { bearer: B(token.A), body: { alert_id: ids.alertA, listing_title: 'x', listing_price: 5, source_url: 'https://example.test/y' } });
  check('POST /api/alerts/match own alert with Bearer -> 200 and trigger count bumped',
    r.status === 200 && db(`SELECT times_triggered FROM alerts WHERE id='${ids.alertA}'`) === '1', `status ${r.status}`);
  r = await call('POST', '/api/watchlist/alerts', { bearer: B(token.A), body: { filter_id: ids.filterA, listing_title: 'x', listing_price: 5, listing_url: 'https://example.test/z', fb_listing_id: '222' } });
  check('POST /api/watchlist/alerts own filter with Bearer -> 200', r.status === 200 && r.body.alert?.user_id === U.A.id, `status ${r.status}`);
  r = await call('DELETE', `/api/deals?id=${newDeal?.id}`, { bearer: B(token.A) });
  check('DELETE own deal with Bearer -> removed', r.status === 200 && db(`SELECT count(*) FROM deals WHERE id='${newDeal?.id}'`) === '0');

  // ═══ 5. Tiers and limits ════════════════════════════════════════════════
  section = 'tiers & limits';
  for (const [how, mk] of [['Bearer', (k) => ({ bearer: B(token[k]) })], ['cookie', (k) => ({ cookie: cookieFor(U[k]) })]]) {
    const before = Number(db(`SELECT lookups_used_today FROM profiles WHERE id='${U.A.id}'`));
    r = await call('POST', '/api/price-lookup', { ...mk('A'), body: { query: 'Test Widget' } });
    check(`${how}: free user price lookup -> 200, tier source "estimate", prices returned`,
      r.status === 200 && r.body.source === 'estimate' && Number(r.body.prices.low) === 200 && r.body.usage.limit === 10, JSON.stringify(r.body).slice(0, 200));
    check(`${how}: lookup is counted against the caller`, Number(db(`SELECT lookups_used_today FROM profiles WHERE id='${U.A.id}'`)) === before + 1);
    r = await call('POST', '/api/price-lookup', { ...mk('P'), body: { query: 'test widget' } });
    check(`${how}: Pro user price lookup -> source "ebay_sold", limit 10000`, r.status === 200 && r.body.source === 'ebay_sold' && r.body.usage.limit === 10000, JSON.stringify(r.body).slice(0, 200));
    r = await call('POST', '/api/price-lookup', { ...mk('L'), body: { query: 'test widget' } });
    check(`${how}: free user at daily limit -> 429 and counter not raised`,
      r.status === 429 && db(`SELECT lookups_used_today FROM profiles WHERE id='${U.L.id}'`) === '10', `status ${r.status}`);
    r = await call('POST', '/api/deals', { ...mk('D'), body: { url: 'https://example.test/over', title: 'Over limit', price: 5, itemId: `over-${how}` } });
    check(`${how}: free user at 25 saved deals -> 403 "Deal limit reached", nothing saved`,
      r.status === 403 && r.body.error === 'Deal limit reached' && db(`SELECT count(*) FROM deals WHERE user_id='${U.D.id}'`) === '25', `status ${r.status}`);
    r = await call('GET', '/api/price-history?query=test%20widget', mk('A'));
    check(`${how}: free user price history -> 403`, r.status === 403);
    r = await call('GET', '/api/price-history?query=test%20widget', mk('P'));
    check(`${how}: Pro user price history -> 200 with data`, r.status === 200 && r.body.history.length === 1);
    r = await call('GET', '/api/analytics', mk('A'));
    check(`${how}: free user analytics -> 403`, r.status === 403);
    r = await call('GET', '/api/analytics', mk('P'));
    check(`${how}: Pro user analytics -> 200`, r.status === 200);
    r = await call('POST', '/api/watchlist/filters', { ...mk('A'), body: { keywords: 'second', max_buy_price: 50, min_profit: 5 } });
    check(`${how}: free user over watchlist filter limit -> 403`, r.status === 403, `status ${r.status}`);
  }
  r = await call('POST', '/api/deals', { bearer: B(token.P), body: { url: 'https://example.test/pro', title: 'Pro deal', price: 5, itemId: 'pro-1' } });
  check('Pro user can save deals (unlimited tier)', r.status === 200 && r.body.deal.user_id === U.P.id, `status ${r.status}`);

  // ═══ 5b. Deal integrity ═════════════════════════════════════════════════
  section = 'deal integrity';
  const rows = (u) => Number(db(`SELECT count(*) FROM deals WHERE user_id='${u.id}'`));
  const counter = (u) => Number(db(`SELECT deals_saved_count FROM profiles WHERE id='${u.id}'`));
  const dealBody = (itemId) => ({ url: `https://example.test/i/${itemId}`, title: `Item ${itemId}`, price: 10, itemId });

  // -- Counter cannot be manipulated through DELETE
  const base = rows(U.A);
  r = await call('POST', '/api/deals', { bearer: B(token.A), body: dealBody('del-1') });
  const delId = r.body?.deal?.id;
  check('create: counter equals real row count', rows(U.A) === base + 1 && counter(U.A) === base + 1, `rows ${rows(U.A)} counter ${counter(U.A)}`);
  r = await call('DELETE', `/api/deals?id=${delId}`, { bearer: B(token.A) });
  check('delete own deal -> 200, counter equals real row count', r.status === 200 && rows(U.A) === base && counter(U.A) === base, `status ${r.status} rows ${rows(U.A)} counter ${counter(U.A)}`);
  r = await call('DELETE', `/api/deals?id=${delId}`, { bearer: B(token.A) });
  check('delete the same deal again -> 404, counter unchanged', r.status === 404 && counter(U.A) === base, `status ${r.status} counter ${counter(U.A)}`);
  const bogus = await Promise.all(Array.from({ length: 8 }, () => call('DELETE', `/api/deals?id=${crypto.randomUUID()}`, { bearer: B(token.A) })));
  check('8 parallel deletes of unknown ids -> all 404, counter unchanged',
    bogus.every(x => x.status === 404) && counter(U.A) === base, `counter ${counter(U.A)} expected ${base}`);

  // -- A stale counter does not grant extra saves (limit uses real rows)
  r = await call('POST', '/api/deals', { bearer: B(token.X), body: dealBody('drift-1') });
  check('user with 25 real deals but counter 0 -> still 403', r.status === 403 && rows(U.X) === 25, `status ${r.status} rows ${rows(U.X)}`);

  // -- Updates at the limit
  r = await call('POST', '/api/deals', { bearer: B(token.D), body: { ...dealBody('seed-3'), title: 'Renamed at limit' } });
  check('at the limit: re-saving an existing listing updates it (200, no new row)',
    r.status === 200 && r.body.isUpdate === true && rows(U.D) === 25 && db(`SELECT user_title FROM deals WHERE user_id='${U.D.id}' AND fb_listing_id='seed-3'`) === 'Renamed at limit',
    `status ${r.status} rows ${rows(U.D)}`);
  const dId = db(`SELECT id FROM deals WHERE user_id='${U.D.id}' AND fb_listing_id='seed-4'`);
  r = await call('PATCH', '/api/deals', { bearer: B(token.D), body: { id: dId, status: 'contacted' } });
  check('at the limit: PATCH of an existing deal works', r.status === 200 && r.body.deal.status === 'contacted', `status ${r.status}`);
  r = await call('DELETE', `/api/deals?id=${dId}`, { bearer: B(token.D) });
  r = await call('POST', '/api/deals', { bearer: B(token.D), body: dealBody('after-delete') });
  check('at the limit: after deleting one, exactly one new deal can be saved', r.status === 200 && rows(U.D) === 25 && counter(U.D) === 25, `status ${r.status} rows ${rows(U.D)}`);
  r = await call('POST', '/api/deals', { bearer: B(token.D), body: dealBody('one-too-many') });
  check('at the limit: the next new deal is refused again', r.status === 403 && rows(U.D) === 25, `status ${r.status} rows ${rows(U.D)}`);

  // -- Concurrent creation at limit - 1
  const burst = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    call('POST', '/api/deals', { bearer: B(token.C), body: dealBody(`burst-${i}`) })));
  const okCount = burst.filter(x => x.status === 200).length;
  const summary = `200s=${okCount} 403s=${burst.filter(x => x.status === 403).length} other=${burst.filter(x => ![200, 403].includes(x.status)).map(x => x.status)} rows=${rows(U.C)} counter=${counter(U.C)}`;
  if (WITH_009) {
    check('10 parallel creates at 24/25 -> exactly one succeeds, 25 rows, counter 25',
      okCount === 1 && rows(U.C) === 25 && counter(U.C) === 25 && burst.every(x => [200, 403].includes(x.status)), summary);
  } else {
    // Without the database guard the route can only bound this, not make it exact
    note('10 parallel creates at 24/25 WITHOUT migration 009 (route-only, best effort)', summary);
    check('without 009: no server errors, and the counter still equals the real row count',
      burst.every(x => [200, 403].includes(x.status)) && counter(U.C) === rows(U.C), summary);
  }

  // -- Concurrent saves of the same listing
  const pBase = rows(U.P);
  const dup = await Promise.all(Array.from({ length: 6 }, () => call('POST', '/api/deals', { bearer: B(token.P), body: dealBody('same-listing') })));
  const dupRows = Number(db(`SELECT count(*) FROM deals WHERE user_id='${U.P.id}' AND fb_listing_id='same-listing'`));
  if (WITH_009) {
    check('6 parallel saves of the same listing -> all 200, exactly one row',
      dup.every(x => x.status === 200) && dupRows === 1 && rows(U.P) === pBase + 1 && counter(U.P) === rows(U.P), `statuses ${dup.map(x => x.status)} rows ${dupRows}`);
  } else {
    note('6 parallel saves of the same listing WITHOUT migration 009 (no unique index)', `statuses ${dup.map(x => x.status)} rows for that listing: ${dupRows}`);
  }

  // -- PATCH only changes allowlisted fields
  const snap = () => db(`SELECT user_id || '|' || coalesce(listing_title,'') || '|' || coalesce(estimated_profit_low::text,'') || '|' || coalesce(actual_profit::text,'') || '|' || source_url || '|' || (created_at > now() - interval '1 day') FROM deals WHERE id='${ids.dealA}'`);
  const before = snap();
  r = await call('PATCH', '/api/deals', { bearer: B(token.A), body: {
    id: ids.dealA, status: 'contacted',
    user_id: U.B.id, listing_title: 'overwritten', estimated_profit_low: 99999, actual_profit: 5000,
    source_url: 'https://evil.example/', created_at: '2000-01-01T00:00:00Z', fb_listing_id: 'seed-1'
  } });
  check('PATCH with extra fields -> 200, status changed, every non-allowlisted field ignored',
    r.status === 200 && r.body.deal.status === 'contacted' && snap() === before, `status ${r.status}\n           before ${before}\n           after  ${snap()}`);
  r = await call('PATCH', '/api/deals', { bearer: B(token.A), body: { id: ids.dealA, user_id: U.B.id, actual_profit: 1 } });
  check('PATCH with only non-allowlisted fields -> 400', r.status === 400, `status ${r.status}`);
  r = await call('PATCH', '/api/deals', { bearer: B(token.A), body: { id: ids.dealA, status: 'hacked' } });
  check('PATCH with an invalid status -> 400', r.status === 400, `status ${r.status}`);
  r = await call('PATCH', '/api/deals', { bearer: B(token.A), body: { id: ids.dealA, sold_price: -5 } });
  check('PATCH with a negative price -> 400', r.status === 400, `status ${r.status}`);
  r = await call('PATCH', '/api/deals', { cookie: cookieFor(U.A), body: { id: ids.dealA, status: 'purchased', purchase_price: '', sold_price: '', notes: 'n' } });
  check('PATCH from the dashboard form with empty price inputs -> 200, prices null', r.status === 200 && r.body.deal.purchase_price === null && r.body.deal.notes === 'n', `status ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
  r = await call('PATCH', '/api/deals', { cookie: cookieFor(U.A), body: { id: ids.dealA, status: 'sold', purchase_price: '100', sold_price: '200', actual_profit: 9999 } });
  check('marking sold: actual profit is computed by the server (200*0.84-100 = 68), client value ignored',
    r.status === 200 && Number(r.body.deal.actual_profit) === 68, `status ${r.status} actual_profit ${r.body?.deal?.actual_profit}`);
  r = await call('PATCH', '/api/deals', { bearer: B(token.A), body: { id: crypto.randomUUID(), status: 'sold' } });
  check('PATCH of an unknown deal -> 404', r.status === 404, `status ${r.status}`);

  // ═══ 6. Migration 007 protections still hold for a user JWT ═════════════
  // These go straight to the data API with a normal user's token, bypassing
  // the app, which is what an attacker with a stolen/own JWT would do.
  section = 'migration 007';
  r = await rest('POST', 'rpc/increment_usage', token.A, { p_user_id: U.B.id, p_action: 'price_lookup' });
  check('user JWT cannot call increment_usage (burn another user\'s quota)',
    r.status === 403 && db(`SELECT lookups_used_today FROM profiles WHERE id='${U.B.id}'`) === '0', `status ${r.status} ${JSON.stringify(r.body)}`);
  r = await rest('POST', 'rpc/decrement_deal_count', token.A, { p_user_id: U.B.id });
  check('user JWT cannot call decrement_deal_count', r.status === 403 && db(`SELECT deals_saved_count FROM profiles WHERE id='${U.B.id}'`) === '1', `status ${r.status}`);
  r = await rest('POST', 'rpc/increment_alert_triggers', token.A, { p_alert_id: ids.alertB, p_user_id: U.B.id });
  check('user JWT cannot call increment_alert_triggers', r.status === 403, `status ${r.status}`);
  r = await rest('PATCH', `profiles?id=eq.${U.A.id}`, token.A, { tier: 'pro' });
  check('user JWT cannot upgrade own tier', r.status === 403 && db(`SELECT tier FROM profiles WHERE id='${U.A.id}'`) === 'free', `status ${r.status}`);
  r = await rest('PATCH', `profiles?id=eq.${U.A.id}`, token.A, { lookups_used_today: 0 });
  check('user JWT cannot reset own usage counter', r.status === 403, `status ${r.status}`);
  r = await rest('PATCH', `profiles?id=eq.${U.A.id}`, token.A, { full_name: 'Allowed Edit' });
  check('user JWT can still edit an allowed profile column', r.status === 200 && db(`SELECT full_name FROM profiles WHERE id='${U.A.id}'`) === 'Allowed Edit', `status ${r.status} ${JSON.stringify(r.body)}`);
  r = await rest('POST', 'price_cache', token.A, { search_query: 'poison', source: 'estimate', price_low: 1, price_high: 2 });
  check('user JWT cannot write the shared price cache', r.status === 403 && db(`SELECT count(*) FROM price_cache WHERE search_query='poison'`) === '0', `status ${r.status}`);
  r = await rest('POST', 'price_history', token.A, { search_query: 'poison', source: 'estimate' });
  check('user JWT cannot write shared price history', r.status === 403, `status ${r.status}`);
  r = await rest('GET', 'deals?select=*', token.A);
  check('RLS: unfiltered deals query with user JWT returns only own rows', r.status === 200 && r.body.length > 0 && r.body.every(d => d.user_id === U.A.id));
  r = await rest('GET', 'profiles?select=*', token.A);
  check('RLS: unfiltered profiles query with user JWT returns only own row', r.status === 200 && r.body.length === 1 && r.body[0].id === U.A.id);
  r = await rest('GET', 'deals?select=*', ANON_KEY);
  check('RLS: anon key sees no deals', r.status === 200 && r.body.length === 0, JSON.stringify(r.body));

  section = 'migration 008';
  check('profiles.api_key column does not exist',
    db(`SELECT count(*) FROM information_schema.columns WHERE table_name='profiles' AND column_name='api_key'`) === '0');
  check('generate_api_key / revoke_api_key functions do not exist',
    db(`SELECT count(*) FROM pg_proc WHERE proname IN ('generate_api_key','revoke_api_key')`) === '0');
  r = await call('POST', '/api/api-key', { bearer: B(token.A) });
  check('/api/api-key route is gone (404)', r.status === 404, `status ${r.status}`);

  // ═══ 7. Routes that were NOT changed keep their behaviour ═══════════════
  section = 'unchanged routes';
  for (const p of ['/api/extract', '/api/vision-extract']) {
    r = await call('POST', p, { body: { pageText: 'x', screenshot: 'x' } });
    check(`${p}: no credentials -> 401`, r.status === 401);
    r = await call('POST', p, { cookie: cookieFor(U.P), body: { pageText: 'x', screenshot: 'x' } });
    check(`${p}: cookies only -> 401 (still Bearer-only)`, r.status === 401);
    r = await call('POST', p, { bearer: B(expiredToken), body: { pageText: 'x', screenshot: 'x' } });
    check(`${p}: expired Bearer -> 401`, r.status === 401);
  }
  for (const p of ['/api/checkout', '/api/billing/portal']) {
    r = await call('POST', p, { body: {} });
    check(`${p}: no credentials -> 401`, r.status === 401, `status ${r.status}`);
    r = await call('POST', p, { bearer: B(token.P), body: {} });
    check(`${p}: Bearer only -> 401 (billing stays cookie-only)`, r.status === 401, `status ${r.status}`);
  }

  // ═══ 8. Dashboard ═══════════════════════════════════════════════════════
  section = 'dashboard';
  r = await call('GET', '/dashboard');
  check('GET /dashboard signed out -> redirect to /auth/login', [302, 307].includes(r.status) && /\/auth\/login/.test(r.location || ''), `status ${r.status} ${r.location}`);
  r = await call('GET', '/dashboard', { cookie: cookieFor(U.A) });
  check('GET /dashboard with cookie session -> 200', r.status === 200, `status ${r.status}`);
  r = await call('GET', '/dashboard', { bearer: B(token.A) });
  check('GET /dashboard with Bearer only -> still redirects (pages are cookie-only)', [302, 307].includes(r.status), `status ${r.status}`);
} catch (err) {
  section = 'run';
  check('test run completed without an exception', false, err.stack || String(err));
} finally {
  cleanup();
}

const failed = results.filter(x => !x.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) console.log('Failed:\n' + failed.map(f => `  [${f.section}] ${f.name}`).join('\n'));
process.exit(failed.length ? 1 : 0);
