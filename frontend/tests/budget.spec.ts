import { expect, test } from '@playwright/test';

test.use({ timezoneId: 'America/Chicago' });

test('opens the private ledger from the workspace and keeps bank amounts separate from spending', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-05T18:00:00Z') });
  let signedIn = false;
  await page.route('**/api/budget/session', async route => {
    if (route.request().method() === 'POST') {
      expect(route.request().headers()['x-budget-request']).toBe('1');
      signedIn = route.request().headers().authorization === 'Bearer fixture-access-token';
    }
    await route.fulfill(signedIn ? { json: { environment: 'sandbox' } } : { status: 401 });
  });
  const entry = { plaidId: 'bank', accountId: 'checking', date: '2026-12-02', merchantName: null, currency: 'USD',
    unofficialCurrency: null, categoryName: null, split: false, splitNeedsReview: false, matchedManualId: null, matchNeedsReview: false };
  await page.route('**/api/budget/accounts', route => route.fulfill({ json: [{ id: 'checking', name: 'Checking', mask: '1234' }] }));
  await page.route('**/api/budget/summary?*', route => {
    const month = new URL(route.request().url()).searchParams.get('month');
    return route.fulfill({ json: { month, currency: 'USD', spent: month === '2026-12' ? 80 : 0,
      categories: month === '2026-12' ? [{ categoryId: 'pets', name: 'Pets', spent: 30 }, { categoryId: 'home', name: 'Household', spent: 50 }] : [] } });
  });
  await page.route('**/api/budget/transactions?*', route => {
    const month = new URL(route.request().url()).searchParams.get('month');
    return route.fulfill({ json: { transactions: month === '2026-12' ? [
      { ...entry, id: 'food', name: 'Pet food', amount: 60, treatment: 'PERSONAL', split: true },
      { ...entry, id: 'partner', plaidId: null, accountId: null, name: 'Supplies', amount: 50, treatment: 'PERSONAL', categoryName: 'Household' },
      { ...entry, id: 'payment', name: 'Partner payment', amount: 20, treatment: 'SETTLEMENT' },
    ] : [] } });
  });
  await page.goto('/');
  await page.getByRole('link', { name: /Budgeting/ }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Budgeting' })).toBeVisible();
  await expect(page.getByText('Pet food')).toHaveCount(0);
  await page.getByLabel('Budgeting access token').fill('fixture-access-token');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByText('Sandbox data')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Personal spending' })).toContainText('$80.00');
  const transactions = page.getByRole('list', { name: 'Monthly transactions' });
  await expect(transactions.getByRole('listitem').filter({ hasText: 'Pet food' })).toContainText('$60.00');
  await expect(transactions.getByRole('listitem').filter({ hasText: 'Supplies' })).toContainText('Manual expense');
  await expect(transactions.getByRole('listitem').filter({ hasText: 'Partner payment' })).toContainText('Settlement');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByLabel('Month', { exact: true }).fill('2026-11');
  await expect(page.getByText('No transactions for November 2026.')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Personal spending' })).toContainText('$0.00');
});

test('signs in, reloads with the real session cookie, and signs out', async ({ page, context, baseURL, request, isMobile }) => {
  const token = process.env.PLAYWRIGHT_BUDGET_TEST_TOKEN;
  test.skip(!token || !baseURL || new URL(baseURL).hostname !== '127.0.0.1', 'Requires an isolated budgeting test stack');
  const month = isMobile ? '2026-09' : '2026-08';
  await page.clock.install({ time: new Date(`${month}-10T18:00:00Z`) });
  const headers = { Authorization: `Bearer ${token}` };
  const fixture = await request.post('/api/budget/transactions/manual', { headers,
    data: { date: `${month}-01`, name: 'Browser test expense', amount: 42.25, currency: 'USD' } });
  expect(fixture.status()).toBe(201);
  const id = (await fixture.json()).entry.id;
  try {
    await page.goto('/budgeting');
    await expect(page.getByRole('heading', { name: 'Sign in to Budgeting' })).toBeVisible();
    await expect(page.getByText('Browser test expense')).toHaveCount(0);
    await page.getByLabel('Budgeting access token').fill('incorrect-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText('That budgeting access token is incorrect.');
    await page.getByLabel('Budgeting access token').fill(token!);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText('Browser test expense')).toBeVisible();
    expect((await context.cookies()).find(cookie => cookie.name === '__Host-personal-os-budget')).toMatchObject({
      httpOnly: true, secure: true, sameSite: 'Strict', path: '/',
    });
    await page.reload();
    await expect(page.getByRole('region', { name: 'Personal spending' })).toContainText('$42.25');
    expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sign in to Budgeting' })).toBeVisible();
    await expect(page.getByText('Browser test expense')).toHaveCount(0);
    expect((await context.cookies()).some(cookie => cookie.name === '__Host-personal-os-budget')).toBe(false);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Sign in to Budgeting' })).toBeVisible();
  } finally {
    expect((await request.delete(`/api/budget/transactions/manual/${id}`, { headers })).status()).toBe(204);
  }
});
