import { expect, test } from '@playwright/test';

test('selecting a listing does not reformat every card in a large inbox', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2026-11-15T00:00:00Z') });
  await page.goto('/?volume=1000');
  const beta = page.getByRole('link', { name: /Beta/ });
  await expect(beta).toBeVisible();
  await page.evaluate(() => {
    const original = Date.parse;
    let count = 0;
    Date.parse = (value) => {
      count += 1;
      return original(value);
    };
    Object.defineProperty(window, '__dateParseCount', {
      get: () => count,
    });
  });
  await beta.click();
  await expect(beta).toHaveAttribute('aria-current', 'page');
  const count = await page.evaluate(() =>
    Reflect.get(window, '__dateParseCount'),
  );
  expect(count).toBeLessThan(30);
});

for (const width of [375, 1280]) {
  test(`search focus outline remains visible at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    const search = page.getByLabel('Find an evaluation');
    await search.focus();
    await expect(search).toBeFocused();
    const image = await search.screenshot();
    const edges = await page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Canvas is unavailable');
      context.drawImage(image, 0, 0);
      const x = Math.floor(canvas.width / 2);
      const y = Math.floor(canvas.height / 2);
      return [
        [1, y],
        [canvas.width - 2, y],
        [x, 1],
        [x, canvas.height - 2],
      ].map(([x, y]) => Array.from(context.getImageData(x, y, 1, 1).data));
    }, image.toString('base64'));
    expect(edges).toEqual(
      Array.from({ length: 4 }, () => [143, 198, 174, 255]),
    );
  });
}

test('search applies the latest input after typing pauses', async ({
  page,
}) => {
  await page.goto('/');
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:00Z'));
  const search = page.getByLabel('Find an evaluation');
  await search.fill('Al');
  await page.clock.fastForward(200);
  await search.fill('Alpha');
  await expect(search).toHaveValue('Alpha');
  await expect(page.getByRole('link', { name: /Beta/ })).toBeVisible();
  await expect(page).not.toHaveURL(/q=/);
  await page.clock.fastForward(299);
  await expect(page.getByRole('link', { name: /Beta/ })).toBeVisible();
  await page.clock.fastForward(1);
  await expect(page.getByRole('link', { name: /Beta/ })).toHaveCount(0);
  await expect(page).toHaveURL(/q=Alpha/);
});

test('clearing filters cancels a pending search', async ({ page }) => {
  await page.goto('/');
  await page.clock.install();
  await page.getByLabel('Find an evaluation').fill('Alpha');
  await page.getByLabel('Filters').click();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.clock.fastForward(300);
  await expect(page.getByLabel('Find an evaluation')).toHaveValue('');
  await expect(page.getByRole('link', { name: /Beta/ })).toBeVisible();
  await expect(page).not.toHaveURL(/q=/);
});

test('changing another filter while search is pending preserves both', async ({
  page,
}) => {
  await page.goto('/');
  await page.clock.install();
  await page.getByLabel('Find an evaluation').fill('Alpha');
  await page.getByLabel('Filters').click();
  await page.getByLabel('Recommendation').selectOption('Apply');
  await page.clock.fastForward(300);
  await expect(page).toHaveURL(/q=Alpha/);
  await expect(page).toHaveURL(/recommendation=Apply/);
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Find an evaluation')).toHaveValue('Alpha');
});

test('browser history cancels a pending search and restores the URL query', async ({
  page,
}) => {
  await page.goto('/?q=Alpha');
  await page.evaluate(() => history.pushState(null, '', '/?q=Beta'));
  await page.clock.install();
  await page.getByLabel('Find an evaluation').fill('Gamma');
  await page.goBack();
  await page.clock.fastForward(300);
  await expect(page.getByLabel('Find an evaluation')).toHaveValue('Alpha');
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
  await expect(page).toHaveURL(/q=Alpha/);
});

test('URL filters restore search, multiple recommendations and minimum score', async ({
  page,
}) => {
  await page.goto(
    '/?q=engineer&status=active&recommendation=Apply&recommendation=Maybe&minScore=3.5',
  );
  await expect(page.getByLabel('Find an evaluation')).toHaveValue('engineer');
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Beta/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Gamma/ })).toHaveCount(0);
  await page.getByLabel('Filters').click();
  await expect(page.getByLabel('Minimum score')).toHaveValue('3.5');
  await expect(page.getByLabel('Recommendation')).toHaveAttribute('size', '1');
  await expect(page.getByLabel('Recommendation')).toHaveValues([
    'Apply',
    'Maybe',
  ]);
});

test('recommendation picker can select another option using the keyboard', async ({
  page,
}) => {
  await page.goto('/?recommendation=Apply');
  await page.getByLabel('Filters').click();
  const recommendation = page.getByLabel('Recommendation');
  await recommendation.click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(recommendation).toHaveValues(['Apply', 'Maybe']);
  await expect(page).toHaveURL(/recommendation=Apply/);
  await expect(page).toHaveURL(/recommendation=Maybe/);
});

test('recommendation picker can deselect an option using the keyboard', async ({
  page,
}) => {
  await page.goto('/?recommendation=Apply&recommendation=Maybe');
  await page.getByLabel('Filters').click();
  const recommendation = page.getByLabel('Recommendation');
  await recommendation.click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(recommendation).toHaveValues(['Apply']);
  await expect(page).not.toHaveURL(/recommendation=Maybe/);
});

test('minimum score includes its boundary and excludes lower or missing scores', async ({
  page,
}) => {
  await page.goto('/?minScore=4');
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Beta/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Gamma/ })).toHaveCount(0);
});

test('minimum score applies only after slider movement pauses', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByLabel('Filters').click();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:00Z'));
  const slider = page.getByRole('slider', { name: 'Minimum score' });
  await slider.fill('2');
  await page.clock.fastForward(200);
  await slider.fill('4');
  await expect(slider).toHaveValue('4');
  await expect(page.getByRole('link', { name: /Beta/ })).toBeVisible();
  await expect(page).not.toHaveURL(/minScore=/);
  await page.clock.fastForward(299);
  await expect(page.getByRole('link', { name: /Beta/ })).toBeVisible();
  await page.clock.fastForward(1);
  await expect(page).toHaveURL(/minScore=4/);
  await expect(page.getByRole('link', { name: /Beta/ })).toHaveCount(0);
});

test('a pending minimum score applies after closing filters', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByLabel('Filters').click();
  await page.clock.install();
  await page.getByRole('slider', { name: 'Minimum score' }).fill('4');
  await page.keyboard.press('Escape');
  await page.clock.fastForward(300);
  await expect(page).toHaveURL(/minScore=4/);
  await expect(page.getByRole('link', { name: /Beta/ })).toHaveCount(0);
});

test('clearing filters cancels a pending minimum score', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Filters').click();
  await page.clock.install();
  await page.getByRole('slider', { name: 'Minimum score' }).fill('4');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.clock.fastForward(300);
  await expect(page.getByRole('slider', { name: 'Minimum score' })).toHaveValue(
    '0',
  );
  await expect(page).not.toHaveURL(/minScore=/);
  await expect(page.getByRole('link', { name: /Beta/ })).toBeVisible();
});

test('pending search and minimum score both apply', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Filters').click();
  await page.clock.install();
  await page.getByLabel('Find an evaluation').fill('Alpha');
  await page.getByRole('slider', { name: 'Minimum score' }).fill('4');
  await page.clock.fastForward(300);
  await expect(page).toHaveURL(/q=Alpha/);
  await expect(page).toHaveURL(/minScore=4/);
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
});

test('browser history cancels a pending minimum score', async ({ page }) => {
  await page.goto('/?minScore=3');
  await page.evaluate(() => history.pushState(null, '', '/?minScore=2'));
  await page.getByLabel('Filters').click();
  await page.clock.install();
  await page.getByRole('slider', { name: 'Minimum score' }).fill('4');
  await page.goBack();
  await page.clock.fastForward(300);
  await expect(page).toHaveURL(/minScore=3/);
  await expect(page.getByRole('slider', { name: 'Minimum score' })).toHaveValue(
    '3',
  );
  await expect(page.getByRole('link', { name: /Beta/ })).toBeVisible();
});

test('slider zero includes unscored listings and arrow keys apply fractional minimums', async ({
  page,
}) => {
  await page.goto('/?minScore=0');
  await expect(page.getByRole('link', { name: /Gamma/ })).toBeVisible();
  await page.getByLabel('Filters').click();
  const slider = page.getByRole('slider', { name: 'Minimum score' });
  await expect(slider).toHaveValue('0');
  await slider.focus();
  await page.keyboard.press('ArrowRight');
  await expect(slider).toHaveValue('0.1');
  await expect(page.getByRole('link', { name: /Gamma/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
  await expect(page).toHaveURL(/minScore=0.1/);
  await page.reload();
  await page.getByLabel('Filters').click();
  await expect(slider).toHaveValue('0.1');
});

test('clearing resets all filters', async ({ page }) => {
  await page.goto('/?q=Alpha&recommendation=Apply&minScore=4&volume=1000');
  await page.getByLabel('Filters').click();
  await page.getByLabel('Recommendation').selectOption(['Apply', 'Maybe']);
  await expect(page.getByLabel('Recommendation')).toHaveValues([
    'Apply',
    'Maybe',
  ]);
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByLabel('Find an evaluation')).toHaveValue('');
  await expect(page.getByLabel('Minimum score')).toHaveValue('0');
  await expect(page.getByLabel('Recommendation')).toHaveValues([]);
  await expect(page.getByRole('status')).toContainText(
    '1,006 of 1,006 listings',
  );
  await expect(page).toHaveURL(/volume=1000/);
});

test('filter changes update the URL and survive reload', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Find an evaluation').fill('Alpha');
  await page.getByLabel('Filters').click();
  await page.getByLabel('Minimum score').fill('3.5');
  await page.getByLabel('Recommendation').selectOption('Apply');
  await expect(page).toHaveURL(/q=Alpha/);
  await expect(page).toHaveURL(/minScore=3.5/);
  await expect(page).toHaveURL(/recommendation=Apply/);
  await page.reload();
  await expect(page.getByLabel('Find an evaluation')).toHaveValue('Alpha');
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Beta/ })).toHaveCount(0);
});

test('add URL dialog preserves a draft and restores focus after Escape', async ({
  page,
}) => {
  await page.goto('/');
  const trigger = page.getByRole('button', { name: 'Add URL' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Add a listing' });
  const input = dialog.getByLabel('Job listing URL');
  await expect(input).toBeFocused();
  await input.fill('https://example.com/draft');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(input).toHaveValue('https://example.com/draft');
});

test('clicking the backdrop dismisses the add URL dialog without clearing its draft', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Add URL' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a listing' });
  await dialog.getByLabel('Job listing URL').fill('https://example.com/draft');
  await page.mouse.click(5, 5);
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'Add URL' }).click();
  await expect(dialog.getByLabel('Job listing URL')).toHaveValue(
    'https://example.com/draft',
  );
});

test('filter and add URL overlays animate unless reduced motion is requested', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByLabel('Filters').click();
  const filters = page.getByRole('dialog', { name: 'Filter listings' });
  await expect(filters).not.toHaveCSS('animation-name', 'none');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Add URL' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a listing' });
  await expect(dialog).not.toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(dialog).toHaveCSS('animation-name', 'none');
  await page.keyboard.press('Escape');
  await page.getByLabel('Filters').click();
  await expect(filters).toHaveCSS('animation-name', 'none');
});

test('filter and add URL overlays animate when dismissed', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Filters').click();
  await page.keyboard.press('Escape');
  await expect(page.locator('.filters__panel[data-state="closed"]')).toHaveCSS(
    'animation-name',
    'popover-out',
  );
  await page.getByRole('button', { name: 'Add URL' }).click();
  await page.keyboard.press('Escape');
  await expect(page.locator('.add-dialog[data-state="closed"]')).toHaveCSS(
    'animation-name',
    'dialog-out',
  );
  await expect(
    page.locator('.add-dialog__overlay[data-state="closed"]'),
  ).toHaveCSS('animation-name', 'overlay-out');
});

test('missing identity reflects processing without replacing the report', async ({
  page,
}) => {
  await page.goto('/?identity=missing');
  await expect(page.getByRole('link', { name: /Company pending/ })).toHaveCount(
    2,
  );
  await expect(
    page.getByRole('link', { name: /Company unavailable/ }),
  ).toHaveCount(1);
  await page.getByRole('link', { name: /Company unavailable/ }).click();
  await expect(
    page.getByRole('heading', { name: 'Title unavailable' }),
  ).toBeVisible();
  await expect(
    page.getByText('Company: Report company · Role: Report role'),
  ).toBeVisible();
});

test('shows the listing location beside the company, including unknown locations', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: /Alpha/ })).toContainText(
    'Alpha · Remote in Germany',
  );
  await expect(page.getByRole('link', { name: /Beta/ })).toContainText(
    'Beta · Location unknown',
  );
  await page.getByRole('link', { name: /Alpha/ }).click();
  await expect(page.locator('.report__eyebrow')).toHaveText(
    'Alpha · Remote in Germany',
  );
});

test('search and recommendation filters select a complete report', async ({
  page,
}) => {
  await page.goto('/');
  for (const emptyHeading of [
    'Hard stops',
    'Decision-changing questions',
    'Strengths',
    'Concerns to weigh',
  ]) {
    await expect(
      page.getByRole('heading', { name: emptyHeading, exact: true }),
    ).toHaveCount(0);
  }
  await page.getByLabel('Find an evaluation').fill('Beta');
  await expect(page.getByRole('link', { name: /Beta/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Alpha/ })).toHaveCount(0);
  await page.getByRole('link', { name: /Beta/ }).click();
  await expect(
    page.getByRole('heading', { name: 'Platform engineer' }),
  ).toBeVisible();
  for (const populatedHeading of [
    'Hard stops',
    'Decision-changing questions',
    'Strengths',
    'Concerns to weigh',
  ]) {
    await expect(
      page.getByRole('heading', { name: populatedHeading, exact: true }),
    ).toBeVisible();
  }
  const explicitGap = page.getByText('explicit gap', { exact: true });
  await expect(explicitGap).toBeVisible();
  await expect(explicitGap).toHaveClass(/badge--bad/);
  await expect(page.getByText('Not stated').first()).toBeVisible();
  await page.getByLabel('Find an evaluation').clear();
  await page.getByLabel('Filters').click();
  await page.getByLabel('Recommendation').selectOption('Apply');
  await expect(page.getByRole('link', { name: /Beta/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
});

test('clicking outside dismisses filters without clearing selections', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByLabel('Filters').click();
  await page.getByLabel('Recommendation').selectOption('Apply');
  await expect(page.getByLabel('Review status')).toBeVisible();
  await page.getByLabel('Find an evaluation').click();
  await expect(page.getByLabel('Review status')).toBeHidden();
  await expect(page.getByRole('link', { name: /Beta/ })).toHaveCount(0);
  await page.getByLabel('Filters').click();
  await expect(page.getByLabel('Recommendation')).toHaveValues(['Apply']);
});

test('Escape dismisses filters and returns focus to the trigger', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByLabel('Filters').click();
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('Review status')).toBeHidden();
  await expect(page.getByLabel('Filters')).toBeFocused();
});

test('fixture actions hide and restore without losing saved assessment', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('link', { name: /Alpha/ }).click();
  await page.getByRole('button', { name: 'Hide', exact: true }).click();
  await expect(page.getByRole('link', { name: /Alpha/ })).toHaveCount(0);
  await expect(page.getByText('Strong match for the role.')).toBeVisible();
  await expect(page.locator('.report__actions button')).toHaveText([
    'Restore',
    'Applied',
    'Reject',
    'Stale',
  ]);
  await page.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
  await expect(page.getByText('Strong match for the role.')).toBeVisible();
});

test('applied listings can be filtered and restored', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: /Alpha/ }).click();
  await expect(page.locator('.report__actions button').first()).toHaveText(
    'Applied',
  );
  await page.getByRole('button', { name: 'Applied', exact: true }).click();
  await expect(page.getByRole('link', { name: /Alpha/ })).toHaveCount(0);
  await page.getByLabel('Filters').click();
  await page.getByLabel('Review status').selectOption('applied');
  await page.getByLabel('Filters').click();
  await page.getByRole('link', { name: /Alpha/ }).click();
  await page.getByRole('button', { name: 'Restore' }).click();
  await page.getByLabel('Filters').click();
  await page.getByLabel('Review status').selectOption('active');
  await page.getByLabel('Filters').click();
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
});

test('narrow layout remains operable with keyboard and long text', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/');
  await page.getByLabel('Find an evaluation').focus();
  await page.keyboard.type('Beta');
  await page.getByRole('link', { name: /Beta/ }).focus();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('heading', { name: 'Platform engineer' }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test('filter controls remain usable on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 600 });
  await page.goto('/');
  await page.getByLabel('Filters').click();
  await page.getByLabel('Recommendation').selectOption(['Apply', 'Maybe']);
  await page.getByRole('slider', { name: 'Minimum score' }).fill('4');
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Beta/ })).toHaveCount(0);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test('failed assessments offer retry and show waiting afterward', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('link', { name: /Gamma/ }).click();
  await expect(page.getByText('Assessment unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(
    page.getByText('This evaluation is waiting to start.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
});

test('an older listing that was not queued is not presented as a failure', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('link', { name: /Historical listing/ }).click();
  await expect(
    page.getByRole('heading', { name: 'Evaluation', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('This evaluation has not been queued.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
});

test('a hidden failed listing can be restored but not retried until active', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('link', { name: /Gamma/ }).click();
  await page.getByRole('button', { name: 'Hide', exact: true }).click();
  await page.getByLabel('Filters').click();
  await page.getByLabel('Review status').selectOption('hidden');
  await page.getByLabel('Filters').click();
  await page.getByRole('link', { name: /Gamma/ }).click();
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible();
});

test('untrusted text remains text and unsafe source links are not clickable', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('link', { name: /Unsafe/ }).click();
  await expect(page.getByText('<img src=x onerror=alert(1)>')).toBeVisible();
  await expect(page.locator('img')).toHaveCount(0);
  await expect(page.getByText('Source link unavailable')).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'View', exact: true }),
  ).toHaveCount(0);
});

test('source links containing credentials are not clickable', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('link', { name: /Credential link/ }).click();
  await expect(page.getByText('Source link unavailable')).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'View', exact: true }),
  ).toHaveCount(0);
});

test('a large inbox remains searchable and displays long report content', async ({
  page,
}) => {
  await page.goto('/?volume=1000');
  await expect(page.getByRole('status')).toContainText(
    '1,006 of 1,006 listings',
  );
  await page.getByLabel('Find an evaluation').fill('Company 999');
  await expect(page.getByRole('status')).toContainText('1 of 1,006 listings');
  await page.getByRole('link', { name: /Company 999/ }).click();
  await expect(page.getByRole('heading', { name: 'Role 999' })).toBeVisible();
  await expect(page.getByText(/A lengthy responsibility/)).toBeVisible();
});

test('loading and failed requests are distinguishable from an empty inbox', async ({
  page,
}) => {
  await page.goto('/?state=loading');
  await expect(page.getByRole('status')).toHaveText('Loading listings…');
  await page.goto('/?state=error');
  await expect(page.getByRole('alert')).toHaveText('Could not load listings.');
  await page.goto('/?state=empty');
  await expect(page.getByText('No active listings yet.')).toBeVisible();
  await page.getByLabel('Filters').click();
  await page.getByLabel('Review status').selectOption('hidden');
  await page.getByLabel('Filters').click();
  await expect(page.getByText('No listings in this view.')).toBeVisible();
  await page.goto('/?q=nonexistent');
  await expect(page.getByText('No listings match your search.')).toBeVisible();
});

test('rejected listings can be restored', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: /Alpha/ }).click();
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await page.getByLabel('Filters').click();
  await page.getByLabel('Review status').selectOption('rejected');
  await page.getByLabel('Filters').click();
  await page.getByRole('link', { name: /Alpha/ }).click();
  await page.getByRole('button', { name: 'Restore' }).click();
  await page.getByLabel('Filters').click();
  await page.getByLabel('Review status').selectOption('active');
  await page.getByLabel('Filters').click();
  await expect(page.getByRole('link', { name: /Alpha/ })).toBeVisible();
});

test('review status lives inside filters and dates use relative time', async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date('2026-01-02T00:00:00Z'));
  await page.goto('/');
  await expect(page.getByLabel('Review status')).toBeHidden();
  await expect(page.getByText('Found: 1 day ago').first()).toBeVisible();
  await expect(page.getByText('Posted: date unknown').first()).toBeVisible();
  await page.getByLabel('Filters').click();
  await expect(page.getByLabel('Review status')).toBeVisible();
});
