# Credential exposure tests

Session tokens for the Chrome extension are handed over in the URL of
`/auth/extension/callback`. These tests check that nothing sends that URL anywhere.

```bash
node --test tests/analytics-redaction/redact.test.mjs   # unit, no dependencies
node tests/analytics-redaction/browser.mjs              # real Chromium, needs Playwright
```

`browser.mjs` runs `next dev`, opens the auth pages with fake marker tokens and inspects every
request the page makes (URL, Referer header, decompressed analytics bodies). Analytics traffic is
intercepted in the browser, so nothing is sent to PostHog. It includes a control check that a
normal `$pageview` is visible, so the other checks cannot pass by measuring nothing.

Not covered: what PostHog, Vercel or Supabase already stored before this fix. See the PR for
the count-only query to run against production.
