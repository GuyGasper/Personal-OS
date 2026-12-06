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
  await page.route('**/api/budget/plaid/items', route => route.fulfill({ json: [] }));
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

test('connects through an OAuth return, reconnects the same bank and refreshes the ledger on sync', async ({ page }) => {
  let item = false;
  let reconnect = false;
  let imported = false;
  let activeLink: 'new' | 'update' = 'new';
  let exchanges = 0;
  let syncAttempts = 0;
  await page.route('**/api/budget/session', route => route.fulfill({ json: { environment: 'production' } }));
  await page.route('**/api/budget/accounts', route => route.fulfill({ json: [] }));
  await page.route('**/api/budget/transactions?*', route => route.fulfill({ json: { transactions: [] } }));
  await page.route('**/api/budget/summary?*', route => route.fulfill({ json: { currency: 'USD', spent: imported ? 12.50 : 0, categories: [] } }));
  await page.route('**/api/budget/plaid/items', route => route.fulfill({ json: item ? [{
    id: 'chase-id', lastSuccessAt: imported ? '2026-12-01T16:43:00Z' : null, reconnectRequired: reconnect,
    transactionsReady: imported, accounts: [{ name: 'Chase Checking', mask: '1234' }],
  }] : [] }));
  await page.route('**/api/budget/plaid/link-flow', route => {
    if (route.request().method() === 'POST') {
      expect(route.request().headers()['x-budget-request']).toBe('1');
      const { itemId } = route.request().postDataJSON();
      if (item) expect(itemId).toBe('chase-id');
      activeLink = itemId ? 'update' : 'new';
    }
    return route.fulfill({ json: { id: activeLink, linkToken: `link-${activeLink}`, expiration: '2099-01-01T00:00:00Z' } });
  });
  await page.route('**/api/budget/plaid/link-flow/*/complete', route => {
    expect(new URL(route.request().url()).pathname).toContain(`/${activeLink}/complete`);
    expect(route.request().postDataJSON()).toEqual({ publicToken: activeLink === 'new' ? 'public-fixture' : null });
    if (activeLink === 'new') exchanges++;
    item = true;
    reconnect = false;
    return route.fulfill({ json: { itemId: 'chase-id', reconnected: activeLink === 'update' } });
  });
  await page.route('**/api/budget/plaid/items/chase-id/sync', route => {
    syncAttempts++;
    if (syncAttempts === 1) {
      reconnect = true;
      return route.fulfill({ status: 502, json: { code: 'ITEM_LOGIN_REQUIRED' } });
    }
    if (syncAttempts === 2) return route.fulfill({ json: { changes: 0, transactionsReady: false } });
    imported = true;
    return route.fulfill({ json: { changes: 1, transactionsReady: true } });
  });
  await page.route('https://cdn.plaid.com/link/v2/stable/link-initialize.js', route => route.fulfill({
    contentType: 'application/javascript', body: `window.Plaid = {create(options) {return {
      open() {
        if (!options.receivedRedirectUri) {
          location.assign('/budgeting/plaid/callback?oauth_state_id=fixture-state');
        } else if (options.receivedRedirectUri === location.href && new URL(location.href).searchParams.get('oauth_state_id') === 'fixture-state') {
          setTimeout(() => options.onSuccess(options.token === 'link-update' ? null : 'public-fixture'), 0);
        }
      }, destroy() {}
    };}};`,
  }));
  await page.goto('/budgeting');
  await page.getByRole('button', { name: 'Connect bank' }).click();
  await expect(page.getByText('Bank connected. Choose Sync now to import transactions.')).toBeVisible();
  await expect(page).toHaveURL(/\/budgeting$/);
  await expect(page.getByText('Chase Checking ••1234')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect bank' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByText('Reconnect required.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sync now' })).toBeDisabled();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByText('Bank reconnected. Choose Sync now to update transactions.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sync now' })).toBeEnabled();
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByText('Plaid is still preparing transactions.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByText('Last synced', { exact: false })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Personal spending' })).toContainText('$12.50');
  expect(exchanges).toBe(1);
  expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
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
