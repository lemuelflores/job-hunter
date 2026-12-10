import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { SqliteStore } from '../src/infra/sqlite.ts';
import { redisServer } from './fixtures/redis-server.mjs';
import { assessment, result } from './fixtures/workflow.mjs';

test('production inbox displays and updates isolated saved reviews', {
  timeout: 45000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'job-hunter-next-'));
  const redis = await redisServer(t);
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'jobs.sqlite');
  const store = new SqliteStore(path);
  store.saveResults([{ ...result(1), title: 'Production test engineer' }]);
  store.saveListingText(1, 'Saved private source text');
  store.saveAssessment(1, {
    ...assessment,
    eligibility: [
      {
        item: 'Location',
        result: 'fail',
        jd_quote: null,
        candidate_fact: null,
      },
    ],
    requirements: [
      {
        requirement: 'TypeScript',
        priority: 'required',
        status: 'documented',
        jd_quote: 'TypeScript',
        candidate_evidence: null,
      },
    ],
  });
  store.close();

  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const server = spawn(
    process.execPath,
    [
      'node_modules/next/dist/bin/next',
      'start',
      '--hostname',
      '127.0.0.1',
      '--port',
      String(port),
    ],
    {
      env: {
        ...process.env,
        JOB_HUNTER_DB_PATH: path,
        JOB_HUNTER_WEB_PORT: String(port),
        REDIS_URL: redis.url,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const exited = new Promise((resolve) => server.once('exit', resolve));
  t.after(async () => {
    server.kill('SIGTERM');
    await exited;
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => {
      if (String(chunk).includes('Ready')) resolve();
    });
    server.once('error', reject);
    server.once('exit', (code) =>
      reject(new Error(`Next server exited: ${code}`)),
    );
  });
  const base = `http://127.0.0.1:${port}`;
  const html = await (await fetch(`${base}/1`)).text();
  assert.match(html, /Production test engineer/);
  assert.ok(html.includes(assessment.verdict_reason));
  assert.ok(!html.includes('Saved private source text'));
  assert.equal((await fetch(`${base}/999999`)).status, 404);
  assert.equal((await fetch(`${base}/cv.md`)).status, 404);
  assert.equal((await fetch(`${base}/candidate-profile.md`)).status, 404);
  assert.equal((await fetch(`${base}/.env`)).status, 404);
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
  });
  t.after(() => browser.close());
  const noJavaScript = await browser.newContext({ javaScriptEnabled: false });
  const staticPage = await noJavaScript.newPage();
  await staticPage.goto(`${base}/1`);
  await expect(
    staticPage.getByRole('heading', { name: 'Production test engineer' }),
  ).toBeVisible();
  await expect(
    staticPage
      .getByRole('paragraph')
      .filter({ hasText: assessment.verdict_reason }),
  ).toBeVisible();
  await noJavaScript.close();
  const page = await browser.newPage();
  await page.goto(base);
  await t.test(
    'paused assessment banner resumes a recovery probe',
    async () => {
      const database = new SqliteStore(path);
      const now = Date.now();
      try {
        database.initializeAssessmentGate('gemini', now);
        database.transitionAssessmentGate(
          {
            type: 'pause',
            now,
            error: 'Check Gemini access',
            resetAt: now + 3_600_000,
          },
          { baseMs: 10_000, maxDelayMs: 60_000, maxFailures: 2, maxMs: 90_000 },
        );
        await expect(
          page.getByText('Assessments paused · gemini'),
        ).toBeVisible();
        await expect(page.getByText(/before that time/)).toBeVisible();
        await page.route('**/api/inbox/resume', (route) =>
          route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: '{}',
          }),
        );
        await page.getByRole('button', { name: 'Resume', exact: true }).click();
        await expect(
          page
            .getByRole('alert')
            .filter({ hasText: 'Could not start assessment recovery' }),
        ).toBeVisible();
        await page.unroute('**/api/inbox/resume');
        await page.getByRole('button', { name: 'Resume', exact: true }).click();
        await expect(page.getByText(/Resume armed/)).toBeVisible();
        assert.equal(
          database.acquireAssessmentSlot('gemini', Date.now(), 'browser-probe')
            .action,
          'run_probe',
        );
        await expect(page.getByText(/Testing provider recovery/)).toBeVisible();
      } finally {
        database.transitionAssessmentGate(
          { type: 'success', now: Date.now() },
          { baseMs: 10_000, maxDelayMs: 60_000, maxFailures: 2, maxMs: 90_000 },
        );
        database.close();
      }
      await expect(page.getByText('Assessments paused · gemini')).toHaveCount(
        0,
      );
    },
  );
  await t.test(
    'notification history and new failures stay distinct',
    async () => {
      const database = new SqliteStore(path);
      database.addNotification({
        kind: 'search_failed',
        source: 'google',
        target: 'ashby',
        partial: true,
        createdAt: new Date().toISOString(),
      });
      database.close();
      const notificationsPage = await browser.newPage();
      await notificationsPage.goto(base);
      const bell = notificationsPage.getByRole('button', {
        name: /Notifications, 1 unread/,
      });
      await expect(bell).toBeVisible();
      await expect(
        notificationsPage.locator('.notification-toast'),
      ).toHaveCount(0);
      await bell.click();
      await expect(
        notificationsPage.getByText(
          'Google (ashby) search failed. Some results were saved.',
        ),
      ).toBeVisible();
      await expect(
        notificationsPage.getByRole('button', {
          name: 'Notifications',
          exact: true,
        }),
      ).toBeVisible();
      await notificationsPage
        .getByRole('button', { name: 'Clear all' })
        .click();
      await expect(
        notificationsPage.getByText('No notifications.'),
      ).toBeVisible();
      await notificationsPage.keyboard.press('Escape');
      const next = new SqliteStore(path);
      next.addNotification({
        kind: 'search_failed',
        source: 'freehire',
        target: 'freehire',
        partial: false,
        createdAt: new Date().toISOString(),
      });
      next.close();
      await expect(notificationsPage.locator('.notification-toast')).toHaveText(
        'Freehire search failed.',
        { timeout: 10_000 },
      );
      await notificationsPage.reload();
      await expect(
        notificationsPage.getByRole('button', {
          name: /Notifications, 1 unread/,
        }),
      ).toBeVisible();
      await expect(
        notificationsPage.locator('.notification-toast'),
      ).toHaveCount(0);
      await notificationsPage.close();
    },
  );
  await t.test(
    'Autom payment alert persists across reload and clears on recovery',
    async () => {
      const database = new SqliteStore(path);
      const alertPage = await browser.newPage();
      await alertPage.goto(base);
      const alert = alertPage.getByText(
        'Autom requires payment. Add credits or settle outstanding invoices to restore Google searches.',
      );
      database.recordAutomPaymentResult(
        'payment_required',
        database.automPaymentGeneration(),
      );
      await expect(alert).toBeVisible();
      await alertPage.reload();
      await expect(alert).toBeVisible();
      database.recordAutomPaymentResult(
        'success',
        database.automPaymentGeneration(),
      );
      await expect(alert).toHaveCount(0);
      database.close();
      await alertPage.close();
    },
  );
  await t.test('health alerts clear after process recovery', async () => {
    const database = new SqliteStore(path);
    database.recordHeartbeat('workers', Date.now(), false, true);
    database.recordHeartbeat('scheduler', Date.now(), false, true);
    const healthPage = await browser.newPage();
    await healthPage.goto(base);
    await expect(healthPage.locator('.operational-alert')).toHaveText([
      'Scheduler is not ready or has not reported recently. Check the process.',
      'Workers are not ready or have not reported recently. Check the process.',
    ]);
    database.recordHeartbeat('workers', Date.now(), true, true);
    database.recordHeartbeat('scheduler', Date.now(), true, true);
    await expect(healthPage.locator('.operational-alert')).toHaveCount(0);
    database.close();
    await healthPage.close();
  });
  await t.test('a Redis outage shows one actionable alert', async () => {
    const database = new SqliteStore(path);
    database.recordHeartbeat('workers', Date.now() - 60_000, true, true);
    database.recordHeartbeat('scheduler', Date.now() - 60_000, true, true);
    redis.setAvailable(false);
    const healthPage = await browser.newPage();
    await healthPage.goto(base);
    await expect(healthPage.locator('.operational-alert')).toHaveText([
      'Redis is unavailable or not ready. Check the Redis connection; workers and the scheduler cannot operate normally until it recovers.',
    ]);
    database.recordHeartbeat('workers', Date.now(), true, true);
    database.recordHeartbeat('scheduler', Date.now(), true, true);
    redis.setAvailable(true);
    await expect(healthPage.locator('.operational-alert')).toHaveCount(0);
    database.close();
    await healthPage.close();
  });
  await t.test(
    'unknown service health does not produce a generic alert',
    async () => {
      const healthPage = await browser.newPage();
      await healthPage.route('**/api/inbox?*', async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        body.health = {
          redis: 'unknown',
          scheduler: 'unavailable',
          workers: 'unavailable',
        };
        await route.fulfill({ response, json: body });
      });
      await healthPage.goto(base);
      await expect(healthPage.locator('.operational-alert')).toHaveText([
        'Scheduler is not ready or has not reported recently. Check the process.',
        'Workers are not ready or have not reported recently. Check the process.',
      ]);
      await healthPage.close();
    },
  );
  await t.test(
    'notification reads and snapshot clears reconcile across tabs',
    async () => {
      const database = new SqliteStore(path);
      database.clearNotifications(Number.MAX_SAFE_INTEGER);
      const input = {
        kind: 'search_failed',
        source: 'google',
        target: 'ashby',
        partial: false,
        createdAt: new Date().toISOString(),
      };
      database.addNotification(input);
      const first = await browser.newPage();
      const second = await browser.newPage();
      await first.goto(base);
      await second.goto(base);
      await expect(
        first.getByRole('button', { name: /Notifications, 1 unread/ }),
      ).toBeVisible();
      await expect(
        second.getByRole('button', { name: /Notifications, 1 unread/ }),
      ).toBeVisible();
      await first
        .getByRole('button', { name: /Notifications, 1 unread/ })
        .click();
      await expect(
        first.getByRole('button', { name: 'Notifications', exact: true }),
      ).toBeVisible();
      await expect(
        second.getByRole('button', { name: 'Notifications', exact: true }),
      ).toBeVisible();
      database.addNotification({ ...input, target: 'greenhouse' });
      await first.getByRole('button', { name: 'Clear all' }).click();
      await expect(
        first.getByRole('button', { name: /Notifications, 1 unread/ }),
      ).toBeVisible();
      await expect(
        second.getByRole('button', { name: /Notifications, 1 unread/ }),
      ).toBeVisible();
      assert.deepEqual(
        database.notifications().map((item) => item.target),
        ['greenhouse'],
      );
      database.close();
      await first.close();
      await second.close();
    },
  );
  await t.test('manual URL dialog submits and reports success', async () => {
    await page.route('**/api/inbox/add', async (route) => {
      assert.deepEqual(route.request().postDataJSON(), {
        url: 'https://example.com/job',
      });
      await route.fulfill({ json: { id: 2, added: true } });
    });
    await page.getByRole('button', { name: 'Add URL' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a listing' });
    await dialog.getByLabel('Job listing URL').fill('https://example.com/job');
    await dialog.getByRole('button', { name: 'Add listing' }).click();
    await expect(dialog.getByRole('status')).toHaveText(
      'Listing added and queued.',
    );
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).not.toBeVisible();
    await page.unroute('**/api/inbox/add');
  });
  await expect(page).toHaveURL(`${base}/1`);
  await expect(
    page.getByRole('heading', { name: 'Production test engineer' }),
  ).toBeVisible();
  await expect(
    page.getByRole('paragraph').filter({ hasText: assessment.verdict_reason }),
  ).toBeVisible();
  for (const [title, kind, color] of [
    ['Verdict — Skip (2/5)', 'verdict-skip', 'rgb(253, 240, 240)'],
    ['Hard stops', 'hard-stops', 'rgb(255, 243, 246)'],
  ]) {
    const section = page.locator('.report__section--brief').filter({
      has: page.getByRole('heading', { name: title, exact: true }),
    });
    await expect(section).toHaveClass(
      new RegExp(`report__section--${kind}\\b`),
    );
    await expect(section).toHaveCSS('background-color', color);
  }
  for (const emptyTitle of [
    'Decision-changing questions',
    'Concerns to weigh',
    'Strengths',
  ]) {
    await expect(
      page.getByRole('heading', { name: emptyTitle, exact: true }),
    ).toHaveCount(0);
  }
  await expect(page.locator('.report__vitals')).toHaveCSS(
    'background-color',
    'rgb(242, 246, 242)',
  );
  for (const vitalTitle of ['Compensation', 'Schedule', 'Role summary']) {
    await expect(
      page
        .locator('.report__vitals')
        .getByRole('heading', { name: vitalTitle, exact: true }),
    ).toBeVisible();
  }
  await expect(page.locator('.report__labels .badge')).toHaveText(
    'Skip · Score 2 · High confidence',
  );
  await expect(page.locator('.report__labels .badge')).toHaveClass(
    /badge--skip/,
  );
  await expect(
    page.locator('.report-row__badges').getByText('Recommendation: Skip'),
  ).toHaveClass(/badge--skip/);
  await expect(
    page.getByRole('cell', { name: 'fail', exact: true }).locator('.badge'),
  ).toHaveClass(/badge--bad/);
  await expect(
    page.getByRole('cell', { name: 'required', exact: true }).locator('.badge'),
  ).toHaveClass(/badge--info/);
  await expect(
    page
      .getByRole('cell', { name: 'documented', exact: true })
      .locator('.badge'),
  ).toHaveClass(/badge--good/);
  await page.getByRole('link', { name: /Production test engineer/ }).click();
  await expect(page).toHaveURL(`${base}/1`);
  await page.getByRole('button', { name: 'Hide', exact: true }).click();
  await expect(page.getByText('No active listings yet.')).toBeVisible();
  await expect(page).toHaveURL(`${base}/1`);
  await expect(
    page.getByRole('heading', { name: 'Production test engineer' }),
  ).toBeVisible();
  await expect(page.locator('.report__actions button')).toHaveText([
    'Restore',
    'Applied',
    'Reject',
    'Stale',
  ]);
  const hiddenHtml = await (await fetch(`${base}/1`)).text();
  assert.ok(hiddenHtml.includes('Production test engineer'));
  assert.ok(hiddenHtml.includes('Restore'));
  const hiddenPage = await browser.newPage();
  await hiddenPage.goto(`${base}/1`);
  await expect(
    hiddenPage.getByRole('button', { name: 'Restore' }),
  ).toBeVisible();
  await hiddenPage.getByLabel('Filters').click();
  await expect(hiddenPage.getByLabel('Review status')).toHaveValue('hidden');
  await hiddenPage.close();
  await page.getByLabel('Filters').click();
  await page.getByLabel('Review status').selectOption('hidden');
  await page.getByLabel('Filters').click();
  await expect(page).toHaveURL(`${base}/1?status=hidden`);
  await page.getByRole('button', { name: 'Restore' }).click();
  await page.getByLabel('Filters').click();
  await page.getByLabel('Review status').selectOption('active');
  await page.getByLabel('Filters').click();
  await expect(
    page.getByRole('heading', { name: 'Production test engineer' }),
  ).toBeVisible();
  const invalidHost = await new Promise((resolve, reject) => {
    const request = get(
      `${base}/`,
      { headers: { host: `attacker.example:${port}` } },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.on('error', reject);
  });
  assert.equal(invalidHost, 403);
  const invalidOrigin = await fetch(`${base}/api/inbox/status`, {
    method: 'POST',
    headers: {
      origin: 'http://attacker.example',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ id: 1, status: 'hidden' }),
  });
  assert.equal(invalidOrigin.status, 403);

  const updated = new SqliteStore(path);
  updated.saveResults([{ ...result(2), title: 'Second test engineer' }]);
  updated.saveListingText(2, 'Another saved source');
  updated.saveAssessment(2, assessment);
  updated.close();
  await t.test(
    'search changes the results without changing the open report, including on reload',
    async () => {
      const queryPage = await browser.newPage();
      await queryPage.goto(`${base}/2?q=Second`);
      const response = queryPage.waitForResponse((item) => {
        const url = new URL(item.url());
        return (
          url.pathname === '/api/inbox' &&
          url.searchParams.get('q') === 'Production' &&
          item.ok()
        );
      });
      await queryPage.getByLabel('Find an evaluation').fill('Production');
      const body = await (await response).json();
      assert.deepEqual(
        body.listings.map((item) => item.id),
        [2, 1],
      );
      assert.equal(body.total, 2);
      await expect(
        queryPage.getByRole('link', { name: /Production test engineer/ }),
      ).toBeVisible();
      await expect(
        queryPage.getByRole('link', { name: /Second test engineer/ }),
      ).toHaveCount(0);
      await expect(queryPage).toHaveURL(`${base}/2?q=Production&status=active`);
      await expect(
        queryPage.getByRole('heading', { name: 'Second test engineer' }),
      ).toBeVisible();
      await queryPage.getByLabel('Find an evaluation').fill('no matching jobs');
      await expect(
        queryPage.getByText('No listings match your search.'),
      ).toBeVisible();
      await expect(
        queryPage.getByRole('heading', { name: 'Second test engineer' }),
      ).toBeVisible();
      await expect(queryPage).toHaveURL(
        `${base}/2?q=no+matching+jobs&status=active`,
      );
      await queryPage.reload();
      await expect(
        queryPage.getByRole('heading', { name: 'Second test engineer' }),
      ).toBeVisible();
      await queryPage.close();
    },
  );
  await t.test(
    'query-string changes filter the inbox without reloading',
    async () => {
      const queryPage = await browser.newPage();
      await Promise.all([
        queryPage.waitForResponse(
          (response) => new URL(response.url()).pathname === '/api/inbox',
        ),
        queryPage.goto(`${base}/2`),
      ]);
      await expect(
        queryPage.getByRole('link', { name: /Second test engineer/ }),
      ).toBeVisible();
      await queryPage.evaluate(() =>
        history.replaceState(null, '', '/2?q=Production'),
      );
      await expect(queryPage.getByLabel('Find an evaluation')).toHaveValue(
        'Production',
      );
      await expect(
        queryPage.getByRole('link', { name: /Production test engineer/ }),
      ).toBeVisible();
      await expect(
        queryPage.getByRole('link', { name: /Second test engineer/ }),
      ).toHaveCount(0);
      await queryPage.close();
    },
  );
  await t.test(
    'an external query change cancels a pending search',
    async () => {
      const queryPage = await browser.newPage();
      await queryPage.goto(`${base}/2`);
      await expect(queryPage.getByLabel('Find an evaluation')).toBeVisible();
      await queryPage.clock.install();
      await queryPage.getByLabel('Find an evaluation').fill('Second');
      await queryPage.evaluate(() =>
        history.replaceState(null, '', '/2?q=Production'),
      );
      await expect(queryPage.getByLabel('Find an evaluation')).toHaveValue(
        'Production',
      );
      await queryPage.clock.fastForward(300);
      await expect(queryPage).toHaveURL(/q=Production/);
      await expect(
        queryPage.getByRole('link', { name: /Second test engineer/ }),
      ).toHaveCount(0);
      await queryPage.close();
    },
  );
  await t.test(
    'typing and applying a search does not add history entries',
    async () => {
      const searchPage = await browser.newPage();
      await searchPage.goto(`${base}/2`);
      await expect(searchPage.getByLabel('Find an evaluation')).toBeVisible();
      await searchPage.clock.install({
        time: new Date('2026-01-01T00:00:00Z'),
      });
      await searchPage.clock.pauseAt(new Date('2026-01-01T00:00:00Z'));
      await searchPage.evaluate(() => {
        window.historyWrites = [];
        for (const method of ['pushState', 'replaceState']) {
          const original = history[method].bind(history);
          history[method] = (...args) => {
            window.historyWrites.push({ method, url: String(args[2]) });
            return original(...args);
          };
        }
      });
      const startLength = await searchPage.evaluate(() => history.length);
      await searchPage
        .getByLabel('Find an evaluation')
        .pressSequentially('Production');
      assert.equal(
        await searchPage.evaluate(() => history.length),
        startLength,
      );
      assert.deepEqual(
        await searchPage.evaluate(() => window.historyWrites),
        [],
      );
      await searchPage.clock.fastForward(300);
      await expect(searchPage).toHaveURL(/q=Production/);
      assert.equal(
        await searchPage.evaluate(() => history.length),
        startLength,
      );
      assert.deepEqual(
        await searchPage.evaluate(() => [
          ...new Set(
            window.historyWrites.map((entry) => `${entry.method} ${entry.url}`),
          ),
        ]),
        ['replaceState /2?q=Production&status=active'],
      );
      await searchPage.close();
    },
  );
  await t.test(
    'filter links survive root redirect, listing navigation and reload',
    async () => {
      const filteredPage = await browser.newPage();
      await filteredPage.goto(
        `${base}/?q=engineer&recommendation=Skip&minScore=2`,
      );
      await expect(filteredPage.getByLabel('Find an evaluation')).toHaveValue(
        'engineer',
      );
      await filteredPage
        .getByRole('link', { name: /Production test engineer/ })
        .click();
      await expect(filteredPage).toHaveURL(
        `${base}/1?q=engineer&recommendation=Skip&minScore=2`,
      );
      await filteredPage.reload();
      await expect(filteredPage.getByLabel('Find an evaluation')).toHaveValue(
        'engineer',
      );
      await filteredPage.getByLabel('Find an evaluation').fill('Production');
      await expect(filteredPage).toHaveURL(/q=Production/);
      await filteredPage.goBack();
      await expect(filteredPage.getByLabel('Find an evaluation')).toHaveValue(
        'engineer',
      );
      await filteredPage.goForward();
      await expect(filteredPage.getByLabel('Find an evaluation')).toHaveValue(
        'Production',
      );
      await filteredPage.close();
    },
  );
  const staticNavigation = await browser.newContext({
    javaScriptEnabled: false,
  });
  const staticNavigationPage = await staticNavigation.newPage();
  await staticNavigationPage.goto(`${base}/1`);
  await staticNavigationPage
    .getByRole('link', { name: /Second test engineer/ })
    .click();
  await expect(staticNavigationPage).toHaveURL(`${base}/2`);
  await expect(
    staticNavigationPage.getByRole('heading', { name: 'Second test engineer' }),
  ).toBeVisible();
  await staticNavigation.close();
  await page.reload();
  await page.getByRole('link', { name: /Second test engineer/ }).click();
  await expect(page).toHaveURL(`${base}/2?status=active`);
  await expect(
    page.getByRole('heading', { name: 'Second test engineer' }),
  ).toBeVisible();
  await page.getByLabel('Find an evaluation').fill('Production test engineer');
  await expect(page).toHaveURL(
    `${base}/2?q=Production+test+engineer&status=active`,
  );
  await page.getByLabel('Find an evaluation').clear();
  await page.getByRole('link', { name: /Second test engineer/ }).click();
  await page.getByRole('link', { name: /Production test engineer/ }).click();
  await expect(page).toHaveURL(`${base}/1?status=active`);
  await page.goBack();
  await expect(page).toHaveURL(`${base}/2?status=active`);
  await expect(
    page.getByRole('heading', { name: 'Second test engineer' }),
  ).toBeVisible();

  await t.test(
    'refresh failures retain the inbox and recover on a later poll',
    async () => {
      const refreshPage = await browser.newPage();
      await refreshPage.clock.install();
      let reads = 0;
      await refreshPage.route('**/api/inbox?*', async (route) => {
        reads++;
        if (reads === 1) {
          await route.fulfill({ status: 503, body: 'unavailable' });
          return;
        }
        await route.continue();
      });
      await refreshPage.goto(`${base}/1`);
      await expect(refreshPage.locator('p[role="alert"]')).toHaveText(
        'Could not refresh listings. Retrying…',
      );
      await expect(refreshPage.locator('.operational-alert')).toHaveText([
        'Could not refresh listings. Retrying…',
        'Service health cannot be checked.',
      ]);
      await expect(
        refreshPage.getByRole('heading', { name: 'Production test engineer' }),
      ).toBeVisible();
      await refreshPage.clock.fastForward(5000);
      await expect(refreshPage.locator('p[role="alert"]')).toHaveCount(0);
      assert.equal(reads, 2);
      await refreshPage.close();
    },
  );

  await t.test(
    'malformed refreshes do not replace saved listings with an empty inbox',
    async () => {
      const refreshPage = await browser.newPage();
      await refreshPage.route('**/api/inbox?*', (route) =>
        route.fulfill({ json: { listings: 'invalid' } }),
      );
      await refreshPage.goto(`${base}/1`);
      await expect(refreshPage.locator('p[role="alert"]')).toHaveText(
        'Could not refresh listings. Retrying…',
      );
      await expect(
        refreshPage.getByRole('heading', { name: 'Production test engineer' }),
      ).toBeVisible();
      await refreshPage.close();
    },
  );

  await t.test('a slow refresh does not create overlapping polls', async () => {
    const refreshPage = await browser.newPage();
    await refreshPage.clock.install();
    let reads = 0;
    let started;
    const requestStarted = new Promise((resolve) => {
      started = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    await refreshPage.route('**/api/inbox?*', async (route) => {
      reads++;
      started();
      await gate;
      await route.continue();
    });
    await refreshPage.goto(`${base}/1`);
    await requestStarted;
    await refreshPage.clock.fastForward(30000);
    assert.equal(reads, 1);
    release();
    await refreshPage.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/inbox',
    );
    await refreshPage.close();
  });

  await t.test(
    'an older refresh cannot undo a completed status change',
    async () => {
      const refreshPage = await browser.newPage();
      let started;
      const requestStarted = new Promise((resolve) => {
        started = resolve;
      });
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      let finished;
      const staleFinished = new Promise((resolve) => {
        finished = resolve;
      });
      let reads = 0;
      await refreshPage.route('**/api/inbox?*', async (route) => {
        reads++;
        if (reads !== 1) {
          await route.continue();
          return;
        }
        const response = await route.fetch();
        started();
        await gate;
        await route.fulfill({ response });
        finished();
      });
      await refreshPage.goto(`${base}/1`);
      await requestStarted;
      await refreshPage
        .getByRole('button', { name: 'Hide', exact: true })
        .click();
      await expect(
        refreshPage.getByRole('link', { name: /Production test engineer/ }),
      ).toHaveCount(0);
      release();
      await staleFinished;
      await expect(
        refreshPage.getByRole('link', { name: /Production test engineer/ }),
      ).toHaveCount(0);
      await refreshPage.close();
    },
  );

  await t.test(
    'a successful status change remains visible if its refresh fails',
    async () => {
      const restored = await fetch(`${base}/api/inbox/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 1, status: 'active' }),
      });
      assert.equal(restored.status, 200);
      const refreshPage = await browser.newPage();
      await refreshPage.route('**/api/inbox/stream*', (route) =>
        route.fulfill({ status: 503, body: 'unavailable' }),
      );
      await refreshPage.goto(`${base}/1`);
      await expect(refreshPage.locator('p[role="alert"]')).toHaveText(
        'Could not refresh listings. Retrying…',
      );
      await refreshPage
        .getByRole('button', { name: 'Hide', exact: true })
        .click();
      await expect(refreshPage.locator('p[role="alert"]')).toBeVisible();
      await expect(
        refreshPage.getByRole('link', { name: /Production test engineer/ }),
      ).toHaveCount(0);
      await refreshPage.close();
    },
  );

  await t.test('a failed status change leaves the listing active', async () => {
    const restored = await fetch(`${base}/api/inbox/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, status: 'active' }),
    });
    assert.equal(restored.status, 200);
    const actionPage = await browser.newPage();
    await actionPage.route('**/api/inbox/status', (route) =>
      route.fulfill({ status: 503, body: 'unavailable' }),
    );
    await actionPage.goto(`${base}/1`);
    await actionPage.getByRole('button', { name: 'Hide', exact: true }).click();
    await expect(
      actionPage.getByRole('link', { name: /Production test engineer/ }),
    ).toBeVisible();
    await expect(
      actionPage.getByRole('button', { name: 'Hide', exact: true }),
    ).toBeEnabled();
    const persisted = new SqliteStore(path);
    assert.equal(persisted.getJob(1).status, 'active');
    persisted.close();
    await actionPage.close();
  });

  await t.test(
    'marking a listing stale moves it to the stale filter',
    async () => {
      const actionPage = await browser.newPage();
      await actionPage.goto(`${base}/1`);
      const actions = actionPage.locator('.report__actions');
      await expect(actions.locator('button')).toHaveText([
        'Applied',
        'Hide',
        'Reject',
        'Stale',
      ]);
      await actionPage
        .getByRole('button', { name: 'Stale', exact: true })
        .click();
      await expect(
        actionPage.getByRole('link', { name: /Production test engineer/ }),
      ).toHaveCount(0);
      await actionPage.getByLabel('Filters').click();
      await actionPage.getByLabel('Review status').selectOption('stale');
      await actionPage.getByLabel('Filters').click();
      await expect(
        actionPage.getByRole('button', { name: 'Restore' }),
      ).toBeVisible();
      const persisted = new SqliteStore(path);
      assert.equal(persisted.getJob(1).status, 'stale');
      persisted.close();
      await actionPage.close();
    },
  );

  await t.test(
    'live stream pushes changed listings without periodic inbox HTTP polling and preserves filters and focus',
    async (t) => {
      const writer = new SqliteStore(path);
      writer.setReviewStatus('1', 'active');
      writer.setReviewStatus('2', 'active');
      writer.close();

      const livePage = await browser.newPage();
      t.after(() => livePage.close());
      let inboxSnapshotReads = 0;
      livePage.on('request', (req) => {
        if (new URL(req.url()).pathname === '/api/inbox') {
          inboxSnapshotReads += 1;
        }
      });

      await Promise.all([
        livePage.waitForResponse(
          (res) => new URL(res.url()).pathname === '/api/inbox' && res.ok(),
        ),
        livePage.goto(`${base}/2`),
      ]);
      await expect(
        livePage.getByRole('heading', { name: 'Second test engineer' }),
      ).toBeVisible();
      assert.equal(inboxSnapshotReads, 1);

      const searchInput = livePage.getByLabel('Find an evaluation');
      await searchInput.focus();
      await expect(searchInput).toBeFocused();

      // External discovery and assessment appear within ~1s without any /api/inbox HTTP request.
      const external = new SqliteStore(path);
      external.saveResults([
        { ...result(3), company: 'Realtime Labs', title: 'Live systems role' },
      ]);
      await expect(
        livePage.getByRole('link', { name: /Live systems role/ }),
      ).toBeVisible({ timeout: 2_000 });
      await expect(livePage.getByRole('status')).toContainText(
        '3 of 3 listings',
      );

      external.saveListingText(3, 'Private live text');
      external.saveAssessment(3, {
        ...assessment,
        verdict: 'Apply',
        score: 4.5,
      });
      await expect(
        livePage
          .getByRole('link', { name: /Live systems role/ })
          .getByText('Recommendation: Apply'),
      ).toBeVisible({ timeout: 2_000 });

      // Selection and focus are preserved on listing 2 while listing 3 updates.
      await expect(
        livePage.getByRole('heading', { name: 'Second test engineer' }),
      ).toBeVisible();
      await expect(searchInput).toBeFocused();

      // When listing 3 changes status externally, it disappears immediately from active filter.
      external.setReviewStatus('3', 'hidden');
      external.close();
      await expect(
        livePage.getByRole('link', { name: /Live systems role/ }),
      ).toHaveCount(0, { timeout: 2_000 });
      await expect(livePage.getByRole('status')).toContainText(
        '2 of 2 listings',
      );
      assert.equal(inboxSnapshotReads, 1);
    },
  );

  await t.test(
    'stream outage shows warning, catches up on reconnect without backlog toasts, and handles background resume',
    async (t) => {
      const brokenPage = await browser.newPage();
      t.after(() => brokenPage.close());
      let rejectBroken = true;
      let streamAttempts = 0;
      await brokenPage.route('**/api/inbox/stream*', async (route) => {
        streamAttempts += 1;
        if (rejectBroken) {
          await route.fulfill({ status: 503, body: 'stream down' });
          return;
        }
        await route.continue();
      });

      await brokenPage.goto(`${base}/2`);
      await expect(brokenPage.locator('p[role="alert"]')).toHaveText(
        'Could not refresh listings. Retrying…',
      );
      await expect(
        brokenPage.getByRole('heading', { name: 'Second test engineer' }),
      ).toBeVisible();

      // Commit a listing change and notification while disconnected.
      const storeWhileDown = new SqliteStore(path);
      storeWhileDown.saveResults([
        { ...result(3), company: 'Realtime Labs', title: 'Live systems role' },
      ]);
      storeWhileDown.setReviewStatus('3', 'active');
      storeWhileDown.addNotification({
        kind: 'search_failed',
        source: 'google',
        target: 'lever',
        partial: false,
        createdAt: new Date().toISOString(),
      });
      storeWhileDown.close();

      // Restore stream and verify automatic catch-up without backlog toast replay.
      rejectBroken = false;
      await expect(brokenPage.locator('p[role="alert"]')).toHaveCount(0, {
        timeout: 6_000,
      });
      await expect(
        brokenPage.getByRole('link', { name: /Live systems role/ }),
      ).toBeVisible();
      await expect(brokenPage.locator('.notification-toast')).toHaveCount(0);
      await expect(
        brokenPage.getByRole('button', { name: /Notifications, \d+ unread/ }),
      ).toBeVisible();
      assert.ok(streamAttempts >= 2);

      // Verify background-tab visibility resume reconnects cleanly when disconnected.
      rejectBroken = true;
      const cleanupStore = new SqliteStore(path);
      cleanupStore.setReviewStatus('3', 'hidden');
      cleanupStore.close();

      await brokenPage.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'hidden',
        });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      rejectBroken = false;
      await brokenPage.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'visible',
        });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await expect(
        brokenPage.getByRole('link', { name: /Live systems role/ }),
      ).toHaveCount(0, { timeout: 3_000 });

      // Extended reconnect cycles do not accumulate parallel stream connections.
      let concurrentStreams = 0;
      let maxConcurrentStreams = 0;
      const cyclePage = await browser.newPage();
      t.after(() => cyclePage.close());
      let cycleFailuresLeft = 3;
      await cyclePage.route('**/api/inbox/stream*', async (route) => {
        concurrentStreams += 1;
        maxConcurrentStreams = Math.max(
          maxConcurrentStreams,
          concurrentStreams,
        );
        try {
          if (cycleFailuresLeft > 0) {
            cycleFailuresLeft -= 1;
            await route.fulfill({ status: 503, body: 'unavailable' });
            return;
          }
          await route.continue();
        } finally {
          concurrentStreams -= 1;
        }
      });
      await cyclePage.goto(`${base}/2`);
      await expect(cyclePage.locator('p[role="alert"]')).toHaveText(
        'Could not refresh listings. Retrying…',
      );
      await expect(cyclePage.locator('p[role="alert"]')).toHaveCount(0, {
        timeout: 8_000,
      });
      assert.equal(maxConcurrentStreams, 1);
    },
  );

  for (const action of ['Stale', 'Applied']) {
    await t.test(
      `clicking a non-first listing after marking another ${action} keeps the clicked listing selected`,
      async (t) => {
        const writer = new SqliteStore(path);
        writer.setReviewStatus('1', 'active');
        writer.setReviewStatus('2', 'active');
        writer.setReviewStatus('3', 'active');
        writer.close();

        const actionPage = await browser.newPage();
        t.after(() => actionPage.close());
        await actionPage.goto(`${base}/2`);
        await actionPage
          .getByRole('button', { name: action, exact: true })
          .click();
        await expect(
          actionPage.getByRole('link', { name: /Second test engineer/ }),
        ).toHaveCount(0);
        await expect(
          actionPage.getByRole('heading', { name: 'Second test engineer' }),
        ).toBeVisible();
        await expect(
          actionPage.getByRole('link', { name: /Live systems role/ }),
        ).toBeVisible();

        const target = actionPage.getByRole('link', {
          name: /Production test engineer/,
        });
        await target.click();
        await expect(
          actionPage.getByRole('heading', { name: 'Production test engineer' }),
        ).toBeVisible();
        await expect(target).toHaveAttribute('aria-current', 'page');
        await expect(actionPage).toHaveURL(`${base}/1`);
        await actionPage.goBack();
        await expect(actionPage).toHaveURL(`${base}/2`);
        await expect(
          actionPage.getByRole('heading', { name: 'Second test engineer' }),
        ).toBeVisible();
        await expect(target).toBeVisible();
      },
    );
  }
});
