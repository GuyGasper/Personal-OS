import { expect, test } from '@playwright/test';

test.use({ timezoneId: 'America/Chicago' });
const fixedDate = new Date('2026-11-23T18:00:00Z');
test.beforeEach(async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.abort());
  await page.clock.install({ time: fixedDate });
  await page.route('**/api/running/shoes', route => route.fulfill({ json: shoeResponse() }));
});

function mileageResponse(startDate = '2026-08-26', endDate = '2026-11-23') {
  const first = Date.parse(startDate + 'T00:00:00Z');
  const count = (Date.parse(endDate + 'T00:00:00Z') - first) / 86_400_000 + 1;
  const days = Array.from({ length: count }, (_, index) => ({
    date: new Date(first + index * 86_400_000).toISOString().slice(0, 10),
    distanceMeters: index === 0 ? 1609.344 : index === count - 2 ? 3218.688 : index === count - 1 ? 321868.8 : 0,
  }));
  return { timezone: 'America/Chicago', startDate, endDate, days };
}

async function mockMileage(page: import('@playwright/test').Page, response?: ReturnType<typeof mileageResponse>) {
  await page.route('**/api/running/mileage?*', async route => {
    expect(route.request().headers().authorization).toBeUndefined();
    expect(new URL(route.request().url()).searchParams.get('timezone')).toBe('America/Chicago');
    const query = new URL(route.request().url()).searchParams;
    await route.fulfill({ json: response ?? mileageResponse(query.get('startDate')!, query.get('endDate')!) });
  });
}

async function selectDateRange(page: import('@playwright/test').Page, start: string, end: string) {
  await page.getByRole('button', { name: 'Custom date range', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Choose your dates' });
  await picker.getByLabel('Start date', { exact: true }).fill(start);
  await picker.getByLabel('End date', { exact: true }).fill(end);
  await picker.getByRole('button', { name: 'Apply dates' }).click();
}

test('shows only the Budgeting and Running tools and opens mileage without a token prompt', async ({ page }) => {
  const errors: string[] = [];
  const apiRequests: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.url().includes('/api/')) apiRequests.push(request.url()); });
  await mockMileage(page);
  await page.goto('/');
  const tools = page.getByRole('navigation', { name: 'Workspace tools' });
  await expect(tools.getByRole('link')).toHaveCount(2);
  const budgeting = tools.getByRole('link', { name: 'Budgeting', exact: true });
  const running = tools.getByRole('link', { name: 'Running', exact: true });
  await expect(budgeting).toHaveAttribute('href', '/budgeting');
  await expect(running).toHaveAttribute('href', '/running');
  await expect(page.getByRole('heading', { name: 'Network', exact: true })).toHaveCount(0);
  await expect.poll(() => tools.locator('img').evaluateAll(images => images.map(image => (image as HTMLImageElement).naturalWidth))).toEqual([1440, 1440]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(apiRequests).toEqual([]);
  await running.click();
  await expect(page).toHaveURL(/\/running$/);
  await expect(page.getByRole('heading', { name: 'Weekly mileage' })).toBeVisible();
  await expect(page.getByLabel('Running access token')).toHaveCount(0);
  await page.getByRole('link', { name: /Back to workspace/ }).click();
  await expect(page.getByRole('heading', { name: 'Your workspace', exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Running', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('loads 90 days of mileage and inspects weeks in both chart views', async ({ page }) => {
  await mockMileage(page);
  const requests: URL[] = [];
  page.on('request', request => { if (request.url().includes('/api/running/mileage')) requests.push(new URL(request.url())); });
  await page.goto('/running');
  await expect(page.getByRole('heading', { name: 'Weekly mileage' })).toBeVisible();
  await expect(page.locator('.running-summary dd')).toHaveText(['203.0 mi', '15.8 mi', '3']);
  await expect(page.locator('.running-date-label')).toContainText(/Aug 26.*Nov 23, 2026/);
  expect(requests).toHaveLength(1);
  expect(requests[0].pathname).toBe('/api/running/mileage');
  expect(requests[0].searchParams.get('startDate')).toBe('2026-08-26');
  expect(requests[0].searchParams.get('endDate')).toBe('2026-11-23');

  const weeks = page.getByRole('group', { name: 'Select a week' });
  const selection = page.locator('#running-week-detail');
  const weekMiles = selection.locator('dd').nth(1);
  const activeWeek = weeks.getByRole('button', { pressed: true });
  await expect(activeWeek).toHaveAccessibleName(/Nov 16.*22, 2.0 mi, 1 day run/);
  await expect(weekMiles).toHaveText('2.0 mi');
  await weeks.getByRole('button', { name: /Aug 26.*30, 1.0 mi/ }).click();
  await expect(activeWeek).toHaveAccessibleName(/Aug 26.*30, 1.0 mi/);
  await expect(selection).toContainText('Partial week');
  await activeWeek.press('ArrowRight');
  await expect(activeWeek).toBeFocused();
  await expect(weekMiles).toHaveText('0.0 mi');
  await activeWeek.press('End');
  await expect(weekMiles).toHaveText('200.0 mi');
  await expect(selection).toContainText('Nov 23');

  await page.getByRole('button', { name: 'Cumulative', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Cumulative mileage' })).toBeVisible();
  await expect(weekMiles).toHaveText('203.0 mi');
  const cumulativePlot = page.getByRole('button', { name: 'Inspect cumulative miles by week' });
  await cumulativePlot.click({ position: { x: 2, y: 20 } });
  await expect(weekMiles).toHaveText('1.0 mi');
  await cumulativePlot.press('End');
  await expect(weekMiles).toHaveText('203.0 mi');
  await page.getByRole('button', { name: 'Previous week' }).click();
  await expect(weekMiles).toHaveText('3.0 mi');
  await expect(selection).toContainText('Cumulative miles');
  expect(requests).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
  expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
  await page.getByRole('button', { name: 'Refresh mileage' }).click();
  await expect(page.getByRole('button', { name: 'Refresh mileage' })).toBeEnabled();
  await expect(weekMiles).toHaveText('3.0 mi');
  expect(requests).toHaveLength(2);
});

test('recovers from a failure without showing a partial total', async ({ page }) => {
  await page.route('**/api/running/mileage?*', route => route.fulfill({ status: 503, json: {} }));
  await page.goto('/running');
  await expect(page.getByRole('alert')).toHaveText('Your mileage could not be loaded. Please try again.');
  await expect(page.locator('.running-summary')).toHaveCount(0);
  await page.unroute('**/api/running/mileage?*');
  const response = mileageResponse();
  response.days.forEach(day => { day.distanceMeters = 0; });
  await mockMileage(page, response);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('.running-summary dd').first()).toHaveText('0.0 mi');
  await expect(page.getByText(/No runs recorded in this period/)).toBeVisible();
});

for (const failure of ['invalid response', 'missing day', 'duplicate day', 'invalid distance', 'wrong end date']) {
  test(`rejects ${failure}`, async ({ page }) => {
    const response = mileageResponse();
    if (failure === 'missing day') response.days.pop();
    if (failure === 'duplicate day') response.days[1].date = response.days[0].date;
    if (failure === 'invalid distance') response.days[1].distanceMeters = -1;
    if (failure === 'wrong end date') response.endDate = '2026-11-22';
    await page.route('**/api/running/mileage?*', route => route.fulfill({ json: failure === 'invalid response' ? {} : response }));
    await page.goto('/running');
    await expect(page.getByRole('alert')).toHaveText('The running data response was not recognized.');
    await expect(page.getByRole('heading', { name: 'Weekly mileage' })).toHaveCount(0);
  });
}

test('client routes still serve the workspace', async ({ page }) => {
  await page.goto('/workspace');
  await expect(page.getByRole('heading', { name: 'Your workspace', exact: true })).toBeVisible();
});

test('reads public mileage from the real database-backed API', async ({ request }) => {
  const response = await request.get('/api/running/mileage?timezone=America%2FChicago');
  expect(response.ok()).toBeTruthy();
  const data = await response.json();
  expect(data.days).toHaveLength(365);
  expect(Object.keys(data).sort()).toEqual(['days', 'endDate', 'startDate', 'timezone']);
  expect(Object.keys(data.days[0]).sort()).toEqual(['date', 'distanceMeters']);
  expect((await request.get('/api/strava/activities')).ok()).toBeFalsy();
});

test('applies a custom window, refreshes it, and switches between quick ranges', async ({ page }) => {
  const dates: string[] = [];
  await page.route('**/api/running/mileage?*', route => {
    const query = new URL(route.request().url()).searchParams;
    dates.push(`${query.get('startDate')}/${query.get('endDate')}`);
    const response = mileageResponse(query.get('startDate')!, query.get('endDate')!);
    response.days.forEach((day, index) => { day.distanceMeters = (index + 1) * 1609.344; });
    return route.fulfill({ json: response });
  });
  await page.goto('/running');
  await expect(page.getByRole('heading', { name: 'Weekly mileage' })).toBeVisible();
  await selectDateRange(page, '2026-11-17', '2026-11-23');
  await expect(page.locator('.running-summary dd')).toHaveText(['28.0 mi', '28.0 mi', '7']);
  const weeks = page.getByRole('group', { name: 'Select a week' });
  await expect(weeks.getByRole('button')).toHaveCount(2);
  await expect(weeks.getByRole('button').first()).toHaveAccessibleName(/Nov 17.*22, 21.0 mi, 6 days run/);
  await expect(weeks.getByRole('button').last()).toHaveAccessibleName(/Nov 23, 7.0 mi, 1 day run/);
  await page.getByRole('button', { name: 'Refresh mileage' }).click();
  await expect(page.getByRole('button', { name: 'Refresh mileage' })).toBeEnabled();
  expect(dates.slice(-2)).toEqual(['2026-11-17/2026-11-23', '2026-11-17/2026-11-23']);
  await page.getByRole('button', { name: 'Last 30 days' }).click();
  await expect(page.locator('.running-date-label')).toContainText(/Oct 25.*Nov 23, 2026/);
  await expect(page.locator('.running-summary dd').first()).toHaveText('465.0 mi');
  await page.getByRole('button', { name: 'Last 90 days' }).click();
  await expect(page.locator('.running-summary dd').first()).toHaveText('4,095.0 mi');
  expect(dates.slice(-2)).toEqual(['2026-10-25/2026-11-23', '2026-08-26/2026-11-23']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
});

test('supports a single day and pages through multi-year weekly mileage', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await mockMileage(page);
  await page.goto('/running');
  await expect(page.getByRole('heading', { name: 'Weekly mileage' })).toBeVisible();
  await selectDateRange(page, '2026-11-20', '2026-11-20');
  await expect(page.locator('.running-summary dd')).toHaveText(['1.0 mi', '—', '1']);
  const weekDetail = page.locator('#running-week-detail');
  await expect(weekDetail).toContainText('Nov 20');
  await page.getByRole('button', { name: 'Cumulative', exact: true }).click();
  await expect(page.locator('.running-line-dot')).toBeVisible();
  expect(await page.locator('.running-cumulative-line path').evaluateAll(paths => paths.every(path => !/NaN|Infinity/.test(path.getAttribute('d') ?? '')))).toBeTruthy();

  await selectDateRange(page, '2024-01-01', '2025-12-31');
  await expect(page.locator('.running-date-label')).toContainText(/Jan 1, 2024.*Dec 31, 2025/);
  await page.getByRole('button', { name: 'Weekly', exact: true }).click();
  const weekWindow = page.getByRole('group', { name: 'Chart date window' });
  await expect(weekWindow.getByRole('button', { name: 'Later weeks' })).toBeDisabled();
  await weekWindow.getByRole('button', { name: 'Earlier weeks' }).click();
  await expect(weekWindow.getByRole('button', { name: 'Later weeks' })).toBeEnabled();
  const selectedWeek = page.getByRole('group', { name: 'Select a week' }).getByRole('button', { pressed: true });
  await selectedWeek.press('End');
  await expect(weekDetail).toContainText(/Dec 29.*31/);
  await expect(page.locator('.running-summary dd').first()).toHaveText('203.0 mi');
  expect(errors).toEqual([]);
});

test('validates dates without replacing the current graph or querying invalid ranges', async ({ page }) => {
  await mockMileage(page);
  let requests = 0;
  page.on('request', request => { if (request.url().includes('/api/running/mileage')) requests++; });
  await page.goto('/running');
  await expect(page.getByRole('heading', { name: 'Weekly mileage' })).toBeVisible();
  await page.getByRole('button', { name: 'Custom date range' }).click();
  for (const [start, end, message] of [
    ['2026-11-23', '2026-11-22', 'Start date must be on or before end date.'],
    ['2026-11-23', '2026-11-24', 'End date cannot be in the future.'],
    ['', '2026-11-23', 'Choose both a start and end date.'],
    ['1900-01-01', '2026-11-23', 'Choose a date range of 36,600 days or fewer.'],
  ]) {
    await page.getByLabel('Start date', { exact: true }).fill(start);
    await page.getByLabel('End date', { exact: true }).fill(end);
    await page.getByRole('button', { name: 'Apply dates' }).click();
    await expect(page.getByRole('alert')).toHaveText(message);
    await expect(page.locator('.running-summary dd').first()).toHaveText('203.0 mi');
  }
  expect(requests).toBe(1);
});

test('selects both dates in the custom calendar and applies them directly', async ({ page, isMobile }) => {
  await mockMileage(page);
  await page.goto('/running');
  await expect(page.getByRole('heading', { name: 'Weekly mileage' })).toBeVisible();
  await page.getByRole('button', { name: 'Custom date range' }).click();
  const picker = page.getByRole('dialog', { name: 'Choose your dates' });
  await expect(picker).toBeVisible();
  await expect(page.locator('input[type=date]')).toHaveCount(0);
  await expect(picker.getByRole('grid')).toHaveCount(isMobile ? 1 : 2);
  await picker.getByRole('button', { name: 'Tuesday, November 17, 2026', exact: true }).click();
  await expect(picker.getByLabel('Start date', { exact: true })).toHaveValue('2026-11-17');
  await expect(picker.getByLabel('End date', { exact: true })).toHaveValue('');
  await picker.getByRole('button', { name: 'Apply dates' }).click();
  await expect(picker.getByRole('alert')).toHaveText('Choose both a start and end date.');
  await picker.getByRole('button', { name: 'Monday, November 23, 2026', exact: true }).click();
  await expect(picker.locator('[role=gridcell][aria-selected=true]')).toHaveCount(7);
  expect(await picker.evaluate(node => node.scrollWidth <= node.clientWidth)).toBeTruthy();
  await picker.getByRole('button', { name: 'Apply dates' }).click();
  await expect(picker).not.toBeVisible();
  await expect(page.locator('.running-date-label')).toContainText(/Nov 17.*23, 2026/);
});

test('calendar selections support reversed clicks and a single day', async ({ page }) => {
  await mockMileage(page);
  await page.goto('/running');
  await expect(page.getByRole('heading', { name: 'Weekly mileage' })).toBeVisible();
  await page.getByRole('button', { name: 'Custom date range' }).click();
  const picker = page.getByRole('dialog', { name: 'Choose your dates' });
  await picker.getByRole('button', { name: 'Friday, November 20, 2026', exact: true }).click();
  await picker.getByRole('button', { name: 'Tuesday, November 17, 2026', exact: true }).click();
  await expect(picker.getByLabel('Start date', { exact: true })).toHaveValue('2026-11-17');
  await expect(picker.getByLabel('End date', { exact: true })).toHaveValue('2026-11-20');
  await picker.getByRole('button', { name: 'Apply dates' }).click();
  await expect(page.locator('.running-date-label')).toContainText(/Nov 17.*20, 2026/);
  await page.getByRole('button', { name: 'Custom date range' }).click();
  await picker.getByRole('button', { name: 'Friday, November 20, 2026', exact: true }).click();
  await picker.getByRole('button', { name: 'Friday, November 20, 2026', exact: true }).click();
  await picker.getByRole('button', { name: 'Apply dates' }).click();
  await expect(page.locator('.running-date-label')).toHaveText('Nov 20, 2026');
});

test('presets and cancellation preserve the applied range and keyboard focus', async ({ page }) => {
  await mockMileage(page);
  let requests = 0;
  page.on('request', request => { if (request.url().includes('/api/running/mileage')) requests++; });
  await page.goto('/running');
  await expect(page.getByRole('heading', { name: 'Weekly mileage' })).toBeVisible();
  const trigger = page.getByRole('button', { name: 'Custom date range' });
  await trigger.click();
  const picker = page.getByRole('dialog', { name: 'Choose your dates' });
  await picker.getByRole('button', { name: 'Last 30 days', exact: true }).click();
  await expect(picker.getByLabel('Start date', { exact: true })).toHaveValue('2026-10-25');
  await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(trigger).toBeFocused();
  await expect(page.locator('.running-date-label')).toContainText(/Aug 26.*Nov 23, 2026/);
  expect(requests).toBe(1);
  await trigger.click();
  await picker.getByRole('button', { name: 'Last 30 days', exact: true }).click();
  await picker.getByRole('button', { name: 'Apply dates' }).click();
  await expect(page.locator('.running-date-label')).toContainText(/Oct 25.*Nov 23, 2026/);
  expect(requests).toBe(2);
  await trigger.click();
  await expect(picker.getByRole('button', { name: 'Tuesday, November 24, 2026', exact: true })).toBeDisabled();
  await picker.getByRole('button', { name: 'Friday, November 20, 2026', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(picker.getByRole('button', { name: 'Saturday, November 21, 2026', exact: true })).toBeFocused();
  await page.keyboard.press('PageUp');
  await expect(picker.getByRole('button', { name: 'Wednesday, October 21, 2026', exact: true })).toBeFocused();
  await page.keyboard.press('Shift+PageUp');
  await expect(picker.getByRole('button', { name: 'Tuesday, October 21, 2025', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(picker).not.toBeVisible();
  await expect(trigger).toBeFocused();
});

test('typed dates apply with Enter and the picker fits a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await mockMileage(page);
  await page.goto('/running');
  await expect(page.getByRole('heading', { name: 'Weekly mileage' })).toBeVisible();
  await page.getByRole('button', { name: 'Custom date range' }).click();
  const picker = page.getByRole('dialog', { name: 'Choose your dates' });
  expect(await picker.evaluate(node => node.scrollWidth <= node.clientWidth)).toBeTruthy();
  await picker.getByLabel('Start date', { exact: true }).fill('2026-11-17');
  await picker.getByLabel('End date', { exact: true }).fill('2026-11-23');
  await picker.getByLabel('End date', { exact: true }).press('Enter');
  await expect(picker).not.toBeVisible();
  await expect(page.locator('.running-date-label')).toContainText(/Nov 17.*23, 2026/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
});

function shoeResponse() {
  return { status: 'ready', updatedAt: '2026-11-23T12:00:00Z', shoes: [
    { id: 'g1', name: 'Daily trainer', distanceMeters: 160934.4, primary: true },
    { id: 'g2', name: 'Tempo pair', distanceMeters: 296437.2, primary: false },
    { id: 'g3', name: 'Long-run pair', distanceMeters: 643737.6, primary: false },
  ] };
}

test('shoe card uses imported names and lifetime miles and follows retirement in Strava', async ({ page }) => {
  await mockMileage(page);
  let response = shoeResponse();
  const requests: string[] = [];
  await page.route('**/api/running/shoes', route => {
    requests.push(route.request().method());
    expect(route.request().headers().authorization).toBeUndefined();
    return route.fulfill({ json: response });
  });
  await page.goto('/running');
  const card = page.getByRole('region', { name: 'Shoe rotation' });
  const active = card.getByRole('list', { name: 'Active shoes' });
  await expect(active.getByRole('listitem')).toHaveCount(3);
  await expect(card.getByRole('meter', { name: 'Daily trainer mileage' })).toHaveAttribute('aria-valuetext', '100.0 miles of a 350 mile retirement target');
  await expect(card.getByRole('meter', { name: 'Long-run pair mileage' })).toHaveAttribute('aria-valuetext', '400.0 miles of a 350 mile retirement target');
  await expect(card.getByRole('heading', { name: 'Long-run pair', exact: true })).toBeVisible();
  await expect(card.getByText('Retirement target reached', { exact: true })).toHaveCount(2);
  await expect(card.getByRole('button', { name: /Retire|Restore|Undo/ })).toHaveCount(0);
  await expect(card.getByText('Preview', { exact: true })).toHaveCount(0);
  await expect(card.getByRole('link', { name: 'Manage in Strava' })).toHaveAttribute('href', 'https://www.strava.com/settings/gear');
  response = { ...response, shoes: response.shoes.filter(shoe => shoe.id !== 'g2') };
  await card.getByRole('button', { name: 'Refresh shoes' }).click();
  await expect(active.getByRole('listitem')).toHaveCount(2);
  await expect(active.getByRole('heading', { name: 'Tempo pair', exact: true })).toHaveCount(0);
  expect(requests).toEqual(['GET', 'GET']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
});

test('shoe import states show clear guidance without sample shoes', async ({ page }) => {
  await mockMileage(page);
  for (const [status, message] of [
    ['not_synced', 'Your shoes will appear after the next Strava import.'],
    ['profile_access_required', 'Reconnect Strava with profile access to update your shoes.'],
    ['authorization_required', 'Reconnect Strava to update your shoes.'],
    ['ready', 'No active shoes in Strava. Retired shoes are hidden from this card.'],
  ]) {
    await page.route('**/api/running/shoes', route => route.fulfill({ json: { status, updatedAt: null, shoes: [] } }));
    await page.goto('/running');
    const card = page.getByRole('region', { name: 'Shoe rotation' });
    await expect(card.getByText(message, { exact: true })).toBeVisible();
    await expect(card.getByRole('meter')).toHaveCount(0);
  }
});

test('shoe errors can recover and retain previously imported totals', async ({ page }) => {
  await mockMileage(page);
  await page.route('**/api/running/shoes', route => route.fulfill({ json: { ...shoeResponse(), shoes: [{ id: 'g1', name: 'Bad', distanceMeters: -1 }] } }));
  await page.goto('/running');
  const card = page.getByRole('region', { name: 'Shoe rotation' });
  await expect(card.getByRole('alert')).toHaveText('The shoe data response was not recognized.');
  await expect(card.getByRole('meter')).toHaveCount(0);
  await page.route('**/api/running/shoes', route => route.fulfill({ json: shoeResponse() }));
  await card.getByRole('button', { name: 'Refresh shoes' }).click();
  await expect(card.getByRole('meter')).toHaveCount(3);
  await page.route('**/api/running/shoes', route => route.fulfill({ status: 503, json: {} }));
  await card.getByRole('button', { name: 'Refresh shoes' }).click();
  await expect(card.getByRole('alert')).toHaveText('Your shoes could not be loaded. Please try again.');
  await expect(card.getByRole('meter')).toHaveCount(3);
  await page.route('**/api/running/shoes', route => route.fulfill({ json: { ...shoeResponse(), status: 'profile_access_required' } }));
  await card.getByRole('button', { name: 'Refresh shoes' }).click();
  await expect(card.getByRole('status')).toHaveText('Reconnect Strava with profile access to update your shoes.');
  await expect(card.getByRole('meter')).toHaveCount(3);
});
