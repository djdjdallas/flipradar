// Real-browser check: does anything on the extension auth pages leak session
// tokens to analytics, the server or the Referer header?
//
//   node tests/analytics-redaction/browser.mjs
//
// Starts `next dev` with a fake analytics key, opens the auth callback page in
// Chromium with FAKE marker tokens, intercepts every request the page makes and
// searches URLs, headers and (decompressed) bodies for the markers.
// Analytics ingestion is intercepted in the browser, so nothing leaves the machine.
// Needs Playwright with Chromium (not a dependency of this repo).

import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ACCESS = 'FAKEACCESSTOKEN_aaaa1111';
const REFRESH = 'FAKEREFRESHTOKEN_bbbb2222';
const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass: !!pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${pass || !detail ? '' : `\n        -> ${detail}`}`);
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** Every readable form of a request body (raw, gunzipped, base64-decoded, URL-decoded). */
function bodyVariants(buf) {
  if (!buf) return [];
  const out = [buf.toString('utf8')];
  try { out.push(zlib.gunzipSync(buf).toString('utf8')); } catch { /* not gzip */ }
  try { out.push(decodeURIComponent(buf.toString('utf8'))); } catch { /* not urlencoded */ }
  const m = /data=([^&]+)/.exec(buf.toString('utf8'));
  if (m) { try { out.push(Buffer.from(decodeURIComponent(m[1]), 'base64').toString('utf8')); } catch { /* ignore */ } }
  return out;
}
const hasMarker = (s) => !!s && (s.includes(ACCESS) || s.includes(REFRESH) ||
  s.includes(encodeURIComponent(ACCESS)) || s.includes(encodeURIComponent(REFRESH)));

const port = await freePort();
const APP = `http://127.0.0.1:${port}`;
const next = spawn(process.execPath, [path.join(ROOT, 'node_modules/next/dist/bin/next'), 'dev', '-p', String(port), '-H', '127.0.0.1'], {
  cwd: ROOT,
  env: {
    ...process.env,
    NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:9',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon',
    SUPABASE_SERVICE_ROLE_KEY: 'service',
    NEXT_PUBLIC_POSTHOG_KEY: 'phc_test_key',
    NEXT_TELEMETRY_DISABLED: '1'
  },
  stdio: ['ignore', 'pipe', 'pipe']
});
let serverLog = '';
next.stdout.on('data', d => { serverLog += d; });
next.stderr.on('data', d => { serverLog += d; });

let browser;
try {
  for (let i = 0; i < 120; i++) {
    try { await fetch(`${APP}/support`); break; } catch { await sleep(500); }
    if (i === 119) throw new Error('next dev did not start');
  }

  browser = await chromium.launch({ channel: 'chromium', args: ['--disable-blink-features=AutomationControlled'] });

  /**
   * Open a URL and record everything the page sends.
   * @returns {{ analytics: object[], leaks: string[], finalUrl: string, serverSaw: boolean }}
   */
  async function visit(url, { cookies = [], waitForPath = null } = {}) {
    // The analytics SDK drops events from automated browsers, which would make
    // every check pass for the wrong reason. Present as a normal browser.
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    });
    if (cookies.length) await context.addCookies(cookies);
    const page = await context.newPage();
    const navigations = [];
    page.on('framenavigated', f => { if (f === page.mainFrame()) navigations.push(f.url()); });
    const analytics = [];
    const leaks = [];
    const logBefore = serverLog.length;

    await page.route('**/*', async (route) => {
      const req = route.request();
      const reqUrl = req.url();
      const isAnalytics = reqUrl.includes('/ingest/') || reqUrl.includes('posthog.com');
      const isDocument = req.isNavigationRequest();
      const bodies = bodyVariants(req.postDataBuffer());
      const referer = req.headers().referer || '';

      if (isAnalytics) {
        analytics.push({ url: reqUrl, bodies });
        if (hasMarker(reqUrl) || bodies.some(hasMarker)) leaks.push(`analytics request ${new URL(reqUrl).pathname}`);
      }
      // The page's own navigation URL legitimately carries the tokens; anything else must not
      if (!isDocument && hasMarker(referer)) leaks.push(`Referer header on ${new URL(reqUrl).pathname}`);
      if (!isDocument && !isAnalytics && hasMarker(reqUrl)) leaks.push(`request URL ${new URL(reqUrl).pathname}`);

      if (isAnalytics) return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      if (!reqUrl.startsWith(APP)) return route.fulfill({ status: 204, body: '' }); // fonts etc: stay offline
      return route.continue();
    });

    await page.addInitScript(() => {
      window.close = () => {}; // keep the page open for inspection
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
    });
    await page.goto(url, { waitUntil: 'load' });
    if (waitForPath) await page.waitForURL(u => u.pathname === waitForPath, { timeout: 20000 });
    await sleep(6000); // analytics batches flush on a timer
    const finalUrl = page.url();
    const referrerMeta = await page.evaluate(() => document.querySelector('meta[name="referrer"]')?.content || null);
    await context.close();
    return { analytics, leaks, finalUrl, referrerMeta, navigations, serverSaw: hasMarker(serverLog.slice(logBefore)) };
  }

  const user = encodeURIComponent(JSON.stringify({ id: 'u1', email: 'person@example.test' }));
  const params = `token=${ACCESS}&refresh_token=${REFRESH}&user=${user}`;

  // Sanity: the harness really sees analytics traffic on a normal page
  const control = await visit(`${APP}/support`);
  const sawPageview = control.analytics.some(a => a.bodies.some(b => b.includes('$pageview') && b.includes('/support')));
  check('control: a $pageview with the page URL is observed on a normal page (harness can see events)', sawPageview,
    'no decodable $pageview seen; the checks below would pass without measuring anything');

  // The callback page with values in the fragment (the only supported form),
  // and with a query string (not supported, but must still be handled safely).
  for (const [label, url] of [
    ['fragment callback', `${APP}/auth/extension/callback#${params}`],
    ['unexpected query-string callback', `${APP}/auth/extension/callback?${params}`]
  ]) {
    const v = await visit(url);
    check(`${label}: nothing sent to analytics, Referer or other requests`, v.leaks.length === 0, [...new Set(v.leaks)].join('; '));
    const events = v.analytics.filter(a => a.bodies.some(b => b.includes('"event"')));
    check(`${label}: no analytics events from the callback page`, events.length === 0, `${events.length} event requests`);
    check(`${label}: address bar cleared`, !hasMarker(v.finalUrl), v.finalUrl.replace(ACCESS, '<access>').replace(REFRESH, '<refresh>'));
    check(`${label}: page sets a no-referrer policy`, v.referrerMeta === 'no-referrer', String(v.referrerMeta));
    if (label.startsWith('fragment')) {
      check(`${label}: values never reach the web server`, !v.serverSaw);
    }
  }

  // The sign-in page hand-off itself. A fake, unexpired session cookie makes the
  // Supabase browser client report a signed-in user without any network call.
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const session = { access_token: ACCESS, refresh_token: REFRESH, token_type: 'bearer', expires_in: 3600, expires_at: exp, user: { id: 'u1', email: 'person@example.test', user_metadata: {} } };
  const cookies = [{ name: 'sb-127-auth-token', value: 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url'), url: APP }];

  const handoff = await visit(`${APP}/auth/extension`, { cookies, waitForPath: '/auth/extension/callback' });
  const nav = handoff.navigations.find(u => u.includes('/auth/extension/callback') && hasMarker(u)) || '';
  check('sign-in page: hand-off uses the URL fragment, never the query string',
    hasMarker(new URL(nav || APP).hash) && !hasMarker(new URL(nav || APP).search),
    handoff.navigations.map(u => u.replace(ACCESS, '<a>').replace(REFRESH, '<r>').slice(0, 90)).join(' -> '));
  check('sign-in page: nothing sent to analytics or Referer, and the server never saw the values',
    handoff.leaks.length === 0 && !handoff.serverSaw, [...new Set(handoff.leaks)].join('; '));

  // Password sign-in on the normal web login page: what the user types must
  // not reach analytics (autocapture, exception capture or replay).
  {
    const PASSWORD = 'FAKEPASSWORD_cccc3333';
    const context = await browser.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' });
    const page = await context.newPage();
    const bodies = [];
    await page.route('**/*', async (route) => {
      const u = route.request().url();
      if (u.includes('/ingest/')) { bodies.push(...bodyVariants(route.request().postDataBuffer())); return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); }
      if (!u.startsWith(APP)) return route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"invalid_grant","error_description":"Invalid login credentials"}' });
      return route.continue();
    });
    await page.goto(`${APP}/auth/login`, { waitUntil: 'load' });
    await page.fill('input[type="email"]', 'person@example.test');
    await page.fill('input[type="password"]', PASSWORD);
    await page.click('button[type="submit"]');
    await sleep(6000);
    await context.close();
    check('web login: analytics events were captured during the attempt (harness can see them)', bodies.some(b => b.includes('"event"')));
    check('web login: the typed password never appears in any analytics request', !bodies.some(b => b.includes(PASSWORD)));
  }

  // A credential in the URL of an ORDINARY page (Supabase email links land on
  // normal pages with #access_token=...): analytics must not start on that load,
  // because the SDK would store the URL on the person profile and send it with
  // the feature-flag request, which bypasses the redaction hook.
  const normal = await visit(`${APP}/support#access_token=${ACCESS}&refresh_token=${REFRESH}&type=recovery`);
  check('ordinary page with tokens in the fragment: no token in any analytics request (events AND flag requests)',
    normal.leaks.length === 0, [...new Set(normal.leaks)].join('; '));
  check('ordinary page with tokens in the fragment: analytics not started on that page load',
    normal.analytics.length === 0, `${normal.analytics.length} analytics requests`);
} catch (err) {
  check('run completed without an exception', false, err.stack || String(err));
} finally {
  await browser?.close();
  next.kill('SIGTERM');
}

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
