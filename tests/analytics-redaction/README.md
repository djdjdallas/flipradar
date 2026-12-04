# Analytics redaction tests

```bash
node --test tests/analytics-redaction/redact.test.mjs   # unit, no dependencies
node tests/analytics-redaction/browser.mjs              # real Chromium, needs Playwright
```

`browser.mjs` runs `next dev`, opens the sign-in pages with fake marker values and inspects every
request the page makes. Analytics traffic is intercepted in the browser, so nothing is sent out.
A control check confirms a normal `$pageview` is visible, so the other checks cannot pass by
measuring nothing.
