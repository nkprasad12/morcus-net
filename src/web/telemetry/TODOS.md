# Telemetry TODOs

Bot-filtering and telemetry signal follow-ups.

## 1. Close the Remaining Header-Coherent Scraper Gap (~7.1% of Total Traffic)

After adding UA and header-coherence rules (`crawlers.ts` + `traffic_counters.ts`), ~92.4% of `nc-rs` traffic is classified as bot and ~0.5% (`~37 req/hr`) is confirmed interactive `partial` / `api` traffic. The remaining ~7.1% (~60k `page`-mode rows over 5 days in the Dec 10–15 audit) is dominated (99.4%) by header-coherent stealth scrapers rotating `Chrome/130–158` across `/work/:author/:name{/:page}`, `/experimentalTexts`, `/dicts`, and `/dicts/id/:id` with valid `Accept-Language`, `Sec-CH-UA`, and paired `Sec-Fetch-Mode` + `Sec-Fetch-Site` headers.

Static request headers cannot separate these from legitimate **no-JS** users (which are explicitly supported and also generate `page`-only traffic without `partial` follow-ups).

### Possible Next Steps

1. **Forward client IP from nginx (prerequisite):**
   - Update `src/devops/reverse_proxy/nginx.conf` to set `proxy_set_header X-Real-IP $remote_addr;` on `prod_backend` / `dev_backend` (currently Node only sees nginx's Docker bridge IP) and read only that trusted header in Express so clients cannot spoof `X-Forwarded-For`.
   - Optionally evaluate stripping `$remote_addr` from nginx's `basic_log` if avoiding on-disk IP logs there as well.
2. **Privacy-preserving per-IP rate tracking without storing IPs:**
   - Generate an ephemeral 32-byte HMAC secret in RAM at server startup (never logged or persisted).
   - Hash `clientIp` with that secret into an in-memory short-TTL sliding window (e.g., 1-minute / 5-minute dual-bucket `Map` or fixed-size Count-Min Sketch) so entries expire quickly and cannot be correlated across restarts.
   - Emit only a coarse rate bucket (e.g., `extras.ipRate`: `"1"`, `"2-5"`, `"6-20"`, `"21+"`) or classify above a burst threshold directly in `TrafficCounterAccumulator` — never writing raw IPs or IP hashes to `ApiCalls` or R2.
3. **Audit residual `page` traffic post-deploy:**
   - Once rate buckets are flowing in `nc-rs`, inspect whether the stealth `Chrome/130–158` scrapers cluster in high-rate IPs vs. distributed (`"1"`) residential proxies, and tune bot-classification thresholds without penalizing low-rate no-JS human sessions.
