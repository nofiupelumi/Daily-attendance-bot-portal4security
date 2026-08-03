#!/usr/bin/env node
import { Command } from 'commander';
import { chromium } from 'playwright';
import dotenv from 'dotenv';
import { promises as fs } from 'fs';
import path from 'path';

dotenv.config();

const program = new Command();
program
  .option('--action <action>', 'Action to run: login | logout | daily-log | clock-in | clock-out | dry-run', 'dry-run')
  .parse(process.argv);

const opts = program.opts();

const BASE_URL = process.env.P4S_BASE_URL || 'https://portal4security.com';
const EMAIL = process.env.P4S_EMAIL;
const PASSWORD = process.env.P4S_PASSWORD;
const LAT = parseFloat(process.env.P4S_LAT || '6.5244'); // Lagos
const LON = parseFloat(process.env.P4S_LON || '3.3792');
const DESKTOP_UA = process.env.P4S_UA ||
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

// Configurable timeouts / retry config (all overridable via env vars)
const NAV_TIMEOUT = parseInt(process.env.P4S_NAV_TIMEOUT_MS || '120000', 10);
const CHALLENGE_MAX_WAIT = parseInt(process.env.P4S_CHALLENGE_MAX_WAIT_MS || '60000', 10);
const NAV_RETRIES = parseInt(process.env.P4S_NAV_RETRIES || '2', 10);
const ARTIFACTS_DIR = process.env.P4S_ARTIFACTS_DIR || 'artifacts';

// Helpers
function lagosTimeHM() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const hh = parts.find(p => p.type === 'hour')?.value || '00';
  const mm = parts.find(p => p.type === 'minute')?.value || '00';
  return `${hh}:${mm}`;
}

async function ensureArtifactsDir() {
  await fs.mkdir(ARTIFACTS_DIR, { recursive: true });
}

/** Save a screenshot and the full page HTML to the artifacts directory. */
async function saveArtifacts(page, tag) {
  try {
    await ensureArtifactsDir();
    const ts = Date.now();
    const screenshotPath = path.join(ARTIFACTS_DIR, `${tag}_${ts}.png`);
    const htmlPath = path.join(ARTIFACTS_DIR, `${tag}_${ts}.html`);
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
    const html = await page.content().catch(() => '');
    if (html) await fs.writeFile(htmlPath, html).catch(() => {});
    console.log(`[artifacts] Saved: ${screenshotPath}, ${htmlPath}`);
  } catch (e) {
    console.warn(`[artifacts] Could not save artifacts: ${e.message}`);
  }
}

/** Return true when the current page looks like an anti-bot / Cloudflare interstitial. */
async function isChallengeActive(page) {
  try {
    const content = await page.content();
    const lower = content.toLowerCase();
    const challengePhrases = [
      'checking your browser',
      'enable javascript and cookies',
      'cf-browser-verification',
      'cloudflare ray id',
      'ddos protection',
      'verifying you are human',
      'verify you are human',
    ];
    return challengePhrases.some(phrase => lower.includes(phrase));
  } catch {
    return false;
  }
}

function isRetriableNavigationError(err) {
  const msg = String(err?.message || '');
  const retriableSignals = [
    'Timeout',
    'ERR_TIMED_OUT',
    'ERR_CONNECTION_RESET',
    'ERR_CONNECTION_CLOSED',
    'ERR_CONNECTION_ABORTED',
    'ERR_NETWORK_CHANGED',
    'ERR_NAME_NOT_RESOLVED',
    'ERR_INTERNET_DISCONNECTED',
  ];
  return retriableSignals.some((signal) => msg.includes(signal));
}

/**
 * Navigate to a URL with retry logic and anti-bot challenge detection.
 * Retries up to NAV_RETRIES times with exponential back-off, then polls for the
 * challenge to clear before handing control back to the caller.
 */
async function navigateWithRetry(page, url, { waitUntil = 'domcontentloaded', timeout = NAV_TIMEOUT, readySelectors = [] } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= NAV_RETRIES + 1; attempt++) {
    try {
      const t0 = Date.now();
      console.log(`[nav] Attempt ${attempt}/${NAV_RETRIES + 1}: navigating to ${url} (waitUntil=${waitUntil}, timeout=${timeout}ms)`);
      const response = await page.goto(url, { waitUntil, timeout });
      const elapsed = Date.now() - t0;
      const status = response ? response.status() : 'n/a';
      console.log(`[nav] Reached ${page.url()} | status=${status} | elapsed=${elapsed}ms`);

      if (readySelectors.length) {
        for (const selector of readySelectors) {
          await page.waitForSelector(selector, { state: 'visible', timeout: Math.min(timeout, 15000) });
        }
        console.log(`[nav] Ready selectors visible: ${readySelectors.join(', ')}`);
        // All intended selectors are visible → the real page has loaded; skip challenge handling
        return response;
      }

      // Poll until any anti-bot interstitial clears
      if (await isChallengeActive(page)) {
        console.log('[nav] Anti-bot challenge detected. Waiting for auto-redirect...');
        const challengeStart = Date.now();
        let cleared = false;
        while (Date.now() - challengeStart < CHALLENGE_MAX_WAIT) {
          await page.waitForTimeout(3000);
          if (!(await isChallengeActive(page))) {
            cleared = true;
            break;
          }
          console.log(`[nav] Still on challenge page... (${Math.round((Date.now() - challengeStart) / 1000)}s elapsed)`);
        }
        if (!cleared) {
          await saveArtifacts(page, 'challenge');
          throw new Error(
            `Anti-bot challenge page did not clear after ${CHALLENGE_MAX_WAIT}ms on ${url}. ` +
            `The site WAF/CDN may need to allow-list GitHub Actions runner IPs. ` +
            `Artifacts saved to ${ARTIFACTS_DIR}/.`
          );
        }
        console.log(`[nav] Challenge cleared. Final URL: ${page.url()}`);
      }
      return response;
    } catch (err) {
      lastError = err;
      const retriable = isRetriableNavigationError(err);
      console.warn(`[nav] Attempt ${attempt} failed (${retriable ? 'retriable' : 'non-retriable'}): ${err.message}`);
      await saveArtifacts(page, `nav_attempt_${attempt}`);
      if (!retriable) {
        throw err;
      }
      if (attempt <= NAV_RETRIES) {
        const backoff = 5000 * (2 ** (attempt - 1));
        console.log(`[nav] Retrying in ${backoff}ms...`);
        await page.waitForTimeout(backoff);
      }
    }
  }
  throw lastError;
}

// Daily log defaults and inputs
const DAILY_LOG_CHOICES = [
  'Laravel LMS development updates continues',
  'Scrapers Libraries updated',
  'SPBS Codebase Update',
  'HR Dashboard Code updates for Additional features',
  'Institutions Certificate Bot Development Continues',
  'Booklet Extraction Bot Training Continues',
  'Automation update for TAT',
  'Model fine tuning',
  'General development update',
];

const DAILY_LOG_TIME = process.env.DAILY_LOG_TIME || lagosTimeHM();
const DAILY_LOG_ACTIVITY = process.env.DAILY_LOG_ACTIVITY || 'Routine duties';
const DAILY_LOG_COMMENT = process.env.DAILY_LOG_COMMENT || 'AI update & Code improvement';
const DAILY_LOG_REPORT = process.env.DAILY_LOG_REPORT || DAILY_LOG_CHOICES[Math.floor(Math.random() * DAILY_LOG_CHOICES.length)];
const OFFICER_NAME = process.env.OFFICER_NAME || '';

function assertEnv() {
  if (!EMAIL || !PASSWORD) {
    throw new Error('Missing P4S_EMAIL or P4S_PASSWORD env vars');
  }
}

async function login(page) {
  await navigateWithRetry(page, `${BASE_URL}/login`, {
    waitUntil: 'domcontentloaded',
    readySelectors: ['#email', '#password', 'button[type="submit"]'],
  });
  await page.fill('#email', EMAIL);
  await page.fill('#password', PASSWORD);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle' }),
    page.click('button[type="submit"]')
  ]);

  // Accept multiple valid post-login destinations
  const url = page.url();
  const ok = [
    `${BASE_URL}/welcome`,
    `${BASE_URL}/add-facility`,
    BASE_URL + '/',
  ].some(prefix => url === prefix || url.startsWith(prefix));

  if (!ok) {
    const err = await page.locator('.alert.alert-danger, .invalid-feedback').first().textContent().catch(() => '');
    throw new Error(`Login may have failed. Current URL: ${url} ${err ? `| Error: ${err}` : ''}`);
  }
}

async function logout(page) {
  // App defines GET or POST /logout via AuthController::__invoke
  await navigateWithRetry(page, `${BASE_URL}/logout`);
}

async function submitAttendanceForm(page) {
  // Ensure hidden lat/long are set (not required by validation, but good to include)
  await page.evaluate(({ lat, lon }) => {
    const latEl = document.getElementById('lat'); if (latEl) latEl.value = String(lat);
    const lonEl = document.getElementById('long'); if (lonEl) lonEl.value = String(lon);
  }, { lat: LAT, lon: LON });

  // Try up to 3 times to align the HH:MM with the server-rendered readonly input
  for (let i = 0; i < 3; i++) {
  const val = await page.inputValue('#time').catch(() => '');
  const expected = lagosTimeHM();
  console.log(`[clock] Attempt ${i+1} | form #time=${val} | lagos now=${expected}`);
    if (val === expected) {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle' }),
        (async () => {
          const btn = page.locator('form#locationForm button[type="submit"]');
          await btn.scrollIntoViewIfNeeded().catch(() => {});
          await btn.click();
        })()
      ]);
      return;
    }
    // Refresh to get a fresh readonly time value
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('form#locationForm', { timeout: 5000 }).catch(() => {});
  }

  // Fallback: remove readonly and set to current Lagos time, then submit
  await page.evaluate(() => {
    const t = document.getElementById('time');
    if (t) t.removeAttribute('readonly');
  });
  await page.fill('#time', lagosTimeHM());
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle' }),
    (async () => {
      const btn = page.locator('form#locationForm button[type="submit"]');
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.click();
    })()
  ]);
}

async function clockIn(page) {
  await navigateWithRetry(page, `${BASE_URL}/clock-in`, { waitUntil: 'domcontentloaded' });
  // If already marked, there will be no form
  const hasForm = await page.$('form#locationForm');
  if (!hasForm) {
    return; // Nothing to do
  }
  await submitAttendanceForm(page);

  // Verify success
  const ok = await page.locator('.alert.alert-success').first().textContent().catch(() => '');
  if (!ok || !/Attendance marked successfully/i.test(ok)) {
    const errText = await page.locator('.alert.alert-danger, .invalid-feedback').allTextContents().catch(() => []);
    if (errText.length) throw new Error(`Clock-in may have failed: ${errText.join(' | ')}`);
  }
}

async function clockOut(page) {
  await navigateWithRetry(page, `${BASE_URL}/clock-out`, { waitUntil: 'domcontentloaded' });
  // If message says "You have not clocked in today", just exit gracefully
  const noEntry = await page.getByText('You have not clocked in today', { exact: false }).first().isVisible().catch(() => false);
  if (noEntry) return;

  const hasForm = await page.$('form#locationForm');
  if (!hasForm) return;

  await submitAttendanceForm(page);

  // Verify success
  const ok = await page.locator('.alert.alert-success').first().textContent().catch(() => '');
  if (!ok || !/You have clocked out successfully/i.test(ok)) {
    const errText = await page.locator('.alert.alert-danger, .invalid-feedback').allTextContents().catch(() => []);
    if (errText.length) throw new Error(`Clock-out may have failed: ${errText.join(' | ')}`);
  }
}

async function addDailyLog(page) {
  await navigateWithRetry(page, `${BASE_URL}/daily-activity-log`, { waitUntil: 'domcontentloaded' });

  // In case TinyMCE is used, we still can set the underlying textarea value.
  await page.fill('input#time', DAILY_LOG_TIME);

  // Officer name
  const officerNameSelector = 'input#officername';
  if (await page.$(officerNameSelector)) {
    const currentVal = await page.inputValue(officerNameSelector).catch(() => '');
    await page.fill(officerNameSelector, OFFICER_NAME || currentVal || '');
  }

  // Activity may be hidden based on company id, fill only if present
  if (await page.$('input#activity')) {
    await page.fill('input#activity', DAILY_LOG_ACTIVITY);
  }

  await page.fill('input#comment', DAILY_LOG_COMMENT);

  // If TinyMCE is present, set content via its API, else fill textarea
  const reportSelector = 'textarea#report';
  if (await page.$('iframe.tox-edit-area__iframe')) {
    const frame = await (await page.$('iframe.tox-edit-area__iframe')).contentFrame();
    await frame.evaluate((html) => {
      document.body.innerHTML = html;
    }, DAILY_LOG_REPORT.replace(/\n/g, '<br/>'));
  } else if (await page.$(reportSelector)) {
    await page.fill(reportSelector, DAILY_LOG_REPORT);
  }

  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle' }),
    page.click('button[type="submit"]')
  ]);

  // Verify success alert appears
  const successText = await page.locator('.alert.alert-success').first().textContent().catch(() => '');
  if (!successText || !/added a daily log successfully/i.test(successText)) {
    // Best effort: ensure we’re still on the form page without validation errors
    const errText = await page.locator('.invalid-feedback, .alert.alert-danger').allTextContents().catch(() => []);
    if (errText.length) {
      throw new Error(`Daily log might have failed: ${errText.join(' | ')}`);
    }
  }
}

(async () => {
  if (opts.action !== 'dry-run') assertEnv();

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    geolocation: { latitude: LAT, longitude: LON },
    locale: 'en-GB',
    userAgent: DESKTOP_UA,
    viewport: { width: 1366, height: 768 },
  });
  // Allow geolocation for our origin
  await context.grantPermissions(['geolocation'], { origin: BASE_URL });
  const page = await context.newPage();
  // Set global timeouts to match configurable NAV_TIMEOUT
  page.setDefaultNavigationTimeout(NAV_TIMEOUT);
  page.setDefaultTimeout(NAV_TIMEOUT);
  // Auto-accept confirm/alert prompts (used by clock-in/out pages)
  page.on('dialog', async (dialog) => {
    try { await dialog.accept(); } catch {}
  });

  try {
    switch (opts.action) {
      case 'login':
        await login(page);
        break;
      case 'logout':
        await login(page);
        await logout(page);
        break;
      case 'clock-in':
        await login(page);
        await clockIn(page);
        break;
      case 'clock-out':
        await login(page);
        await clockOut(page);
        break;
      case 'daily-log':
        await login(page);
        await addDailyLog(page);
        break;
      case 'dry-run':
        console.log('Dry run OK');
        break;
      default:
        throw new Error(`Unknown action: ${opts.action}`);
    }
    console.log(`Action ${opts.action} completed.`);
    await browser.close();
    process.exit(0);
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    await saveArtifacts(page, `error_${opts.action}`);
    await browser.close();
    process.exit(1);
  }
})();
