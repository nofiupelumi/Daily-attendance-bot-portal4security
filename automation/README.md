# Automation bots for Portal4Security

This folder contains a small Playwright bot and GitHub Actions workflows to automate:
- Clock-in (Entry Attendance) at 08:00 Africa/Lagos on Mon/Tue/Wed/Fri
- Clock-out (Exit Attendance) at 18:00 Africa/Lagos on Mon/Tue/Wed/Fri (posts a Daily Log first)
- Manually add a Daily Activity Log (on-demand workflow)

All actions target the live site at https://portal4security.com. No credentials are stored in the repo; add them as GitHub Secrets.

## Secrets to add (Repository → Settings → Secrets and variables → Actions)
- P4S_EMAIL: Your login email
- P4S_PASSWORD: Your login password
- (Optional) P4S_BASE_URL: Defaults to https://portal4security.com
- (Optional) P4S_LAT and P4S_LON: Geolocation to use (defaults to Lagos coordinates)
- (Optional) P4S_UA: User-Agent string (defaults to a Desktop Chrome UA)
- (Optional for daily log) DAILY_LOG_TIME in HH:MM (Africa/Lagos), DAILY_LOG_ACTIVITY, DAILY_LOG_COMMENT, DAILY_LOG_REPORT, OFFICER_NAME

## Local run (optional)
You can run the bot locally for testing without committing secrets:

1) From repo root, install deps under automation folder:

```
cd automation/p4s-bot
npm ci || npm install
npx playwright install --with-deps
```

2) Create `.env` from example and fill credentials:

```
cp .env.example .env
# edit .env to set P4S_EMAIL, P4S_PASSWORD, etc.
```

3) Run the bot:

```
node bot.js --action clock-in
node bot.js --action daily-log
node bot.js --action clock-out
```

Notes:
- Clock-in/out require the form time to match server time (HH:MM). The bot refreshes to sync and sets geolocation, then submits.
- Default comment is "AI update & Code improvement". Report is random from a predefined list unless DAILY_LOG_REPORT is provided.

## Troubleshooting: Anti-bot / Cloudflare challenge pages

After a hosting migration the site may temporarily present a Cloudflare-style "Checking your browser" interstitial to all visitors, including GitHub Actions runners.

### How the bot handles it
- **Automatic detection**: The bot checks the page HTML for known challenge phrases (`checking your browser`, `just a moment`, `ray id`, etc.) after every navigation.
- **Auto-wait**: If a challenge is detected, the bot polls every 3 seconds for up to `P4S_CHALLENGE_MAX_WAIT_MS` (default 60 s) waiting for the page to auto-redirect.
- **Retries**: If navigation times out, the bot retries up to `P4S_NAV_RETRIES` times (default 2) with a 5–10 s back-off.
- **Artifacts on failure**: If the challenge does not clear, the bot saves a full-page screenshot (`challenge_<ts>.png`) and the raw HTML (`challenge_<ts>.html`) to the `artifacts/` directory, which is then uploaded as a GitHub Actions artifact.

### Inspecting failure artifacts
1. Open the failed workflow run in GitHub → **Summary** → **Artifacts** section.
2. Download `p4s-artifacts-clockin` (or clockout / dailylog).
3. Open the `.html` file in a browser or the `.png` screenshot to see exactly what the bot encountered.

### Permanent fix: Allow-list GitHub Actions IPs
If the challenge page persists, the most reliable fix is to tell your WAF/CDN to stop challenging GitHub Actions runner traffic:

- **Hostinger**: Security → WAF → Add a rule to bypass challenge for the GitHub Actions IP ranges, or temporarily set Bot Fight Mode to "Off" for the login path.
- **Cloudflare**: Security → WAF → Firewall Rules → create a "bypass" or "allow" rule matching `ip.src in $github_actions_ips`.

GitHub publishes its runner IP ranges at: https://api.github.com/meta (look for `actions` key).

### Configurable env vars for resilience
| Variable | Default | Description |
|---|---|---|
| `P4S_NAV_TIMEOUT_MS` | `120000` | Max ms per navigation attempt |
| `P4S_CHALLENGE_MAX_WAIT_MS` | `60000` | Max ms to wait for a challenge page to clear |
| `P4S_NAV_RETRIES` | `2` | Number of retries on navigation timeout |
| `P4S_ARTIFACTS_DIR` | `artifacts` | Directory where debug screenshots/HTML are saved |
