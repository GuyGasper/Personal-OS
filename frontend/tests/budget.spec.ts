import { expect, test } from '@playwright/test';

test.use({ timezoneId: 'America/Chicago' });
test.beforeEach(async ({ page }) => { await page.route('https://fonts.googleapis.com/**', route => route.abort()); });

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
  let hidden = false;
  const food = () => ({ ...entry, id: 'food', name: 'Pet food', amount: 60, amountDecimal: '60',
    classification: 'DEFAULT', treatment: 'PERSONAL', split: true, hidden, personalAmount: hidden ? 0 : 30 });
  const movement = [
    { ...entry, id: 'payment', name: 'Partner payment', amount: 20, treatment: 'SETTLEMENT' },
    { ...entry, id: 'payroll', name: 'Payroll', amount: -600, treatment: 'INCOME' },
    { ...entry, id: 'investing', name: 'Brokerage transfer', amount: 100, treatment: 'TRANSFER' },
  ];
  await page.route('**/api/budget/accounts', route => route.fulfill({ json: [{ id: 'checking', name: 'Checking', mask: '1234' }] }));
  await page.route('**/api/budget/plaid/items', route => route.fulfill({ json: [] }));
  await page.route('**/api/budget/categories', route => route.fulfill({ json: [{ id: 'pets', name: 'Pets', archived: false }] }));
  await page.route('**/api/budget/people', route => route.fulfill({ json: [] }));
  await page.route('**/api/budget/transactions/food', route => route.fulfill({ json: { entry: food(), splits: [
    { amountDecimal: '30', excluded: false, categoryId: 'pets' }, { amountDecimal: '30', excluded: true, categoryId: null },
  ] } }));
  await page.route('**/api/budget/transactions/food/visibility', route => {
    expect(route.request().method()).toBe('PUT');
    expect(route.request().headers()['x-budget-request']).toBe('1');
    hidden = route.request().postDataJSON().hidden;
    return route.fulfill({ status: 204 });
  });
  await page.route('**/api/budget/summary?*', route => {
    const month = new URL(route.request().url()).searchParams.get('month');
    return route.fulfill({ json: { month, currency: 'USD', spent: month === '2026-12' ? (hidden ? 50 : 80) : 0,
      excluded: month === '2026-12' ? (hidden ? 80 : 50) : 0, review: { count: 0, transactions: [] },
      categories: month === '2026-12' ? [
        ...(!hidden ? [{ categoryId: 'pets', name: 'Pets', spent: 30 }] : []), { categoryId: 'home', name: 'Household', spent: 50 },
      ] : [] } });
  });
  await page.route('**/api/budget/transactions?*', route => {
    const query = new URL(route.request().url()).searchParams;
    const filter = query.get('filter');
    const entries = query.get('month') !== '2026-12' ? [] : filter === 'HIDDEN' ? (hidden ? [food()] : [])
      : filter === 'MONEY_MOVEMENT' ? movement : [
        ...(!hidden ? [food()] : []),
        { ...entry, id: 'partner', plaidId: null, accountId: null, name: 'Supplies', amount: 50, treatment: 'PERSONAL', categoryName: 'Household' },
        ...movement,
      ];
    return route.fulfill({ json: { transactions: entries } });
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
  const overview = page.getByRole('region', { name: 'Personal spending' });
  const ledgerTotal = overview.locator('.budget-total');
  await expect(overview).toContainText('$50.00 excluded from spending');
  const editFood = page.getByRole('button', { name: 'Edit Pet food' });
  const dialog = page.getByRole('dialog');
  await editFood.click();
  await dialog.getByRole('button', { name: 'Hide payment' }).click();
  await expect(ledgerTotal).toContainText('$50.00');
  await expect(overview).toContainText('$80.00 excluded from spending');
  await expect(editFood).toHaveCount(0);
  const transactionFilters = page.getByRole('group', { name: 'Transaction filters' });
  await transactionFilters.getByRole('button', { name: 'Hidden', exact: true }).click();
  await expect(transactions.getByRole('listitem').filter({ hasText: 'Pet food' })).toContainText('Hidden');
  await editFood.click();
  await dialog.getByRole('button', { name: 'Restore payment' }).click();
  await expect(ledgerTotal).toContainText('$80.00');
  await transactionFilters.getByRole('button', { name: 'All', exact: true }).click();
  await expect(editFood).toBeVisible();
  const moneyMovement = transactionFilters.getByRole('button', { name: 'Transfers & income' });
  await moneyMovement.click();
  await expect(moneyMovement).toHaveAttribute('aria-pressed', 'true');
  await expect(transactions.getByRole('listitem')).toHaveCount(3);
  await expect(transactions.getByRole('listitem').filter({ hasText: 'Payroll' })).toContainText(/\$600\.00\s*Money in/);
  await expect(transactions.getByRole('listitem').filter({ hasText: 'Brokerage transfer' })).toContainText('Money out');
  await expect(transactions.getByRole('listitem').filter({ hasText: 'Partner payment' })).toContainText('Money out');
  await expect(ledgerTotal).toContainText('$80.00');
  await expect(editFood).toHaveCount(0);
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
    await expect(page.getByRole('list', { name: 'Monthly transactions' }).getByText('Browser test expense')).toBeVisible();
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

test('manages categories and rules, and adds, splits, edits, and removes a manual expense', async ({ page, baseURL, isMobile }) => {
  const token = process.env.PLAYWRIGHT_BUDGET_TEST_TOKEN;
  test.skip(!token || !baseURL || new URL(baseURL).hostname !== '127.0.0.1', 'Requires an isolated budgeting test stack');
  const month = isMobile ? '2026-07' : '2026-06';
  const category = isMobile ? 'Household mobile' : 'Household desktop';
  const renamed = `${category} renamed`;
  const merchant = `fixture merchant ${month}`;
  await page.clock.install({ time: new Date(`${month}-12T18:00:00Z`) });
  await page.goto('/budgeting');
  await page.getByLabel('Budgeting access token').fill(token!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Manage categories' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('New category').fill(category);
  await dialog.getByRole('button', { name: 'Create category' }).click();
  await dialog.getByRole('button', { name: `Rename ${category}`, exact: true }).click();
  await dialog.getByLabel('Rename category').fill(renamed);
  await dialog.getByRole('button', { name: 'Save name' }).click();
  await dialog.getByRole('button', { name: `Archive ${renamed}` }).click();
  await dialog.getByRole('button', { name: `Restore ${renamed}` }).click();
  await dialog.getByLabel('Merchant name').fill(merchant);
  await dialog.getByLabel('Rule category').selectOption({ label: renamed });
  await dialog.getByRole('button', { name: 'Preview existing transactions' }).click();
  await expect(dialog.getByText('Eligible existing transactions: 0.', { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: 'Save rule', exact: true }).click();
  const removeRule = dialog.getByRole('button', { name: `Remove rule for ${merchant}` });
  await removeRule.click();
  await expect(dialog.getByText('Rule removed.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();

  const ledgerTotal = page.getByRole('region', { name: 'Personal spending' });
  await page.getByRole('button', { name: 'Add expense', exact: true }).click();
  await expect(dialog.getByLabel('Date', { exact: true })).toHaveValue(`${month}-12`);
  await dialog.getByLabel('Description').fill('Pet supplies reimbursement');
  await dialog.getByLabel('Amount (USD)', { exact: true }).fill('75.25');
  await dialog.getByRole('combobox', { name: 'Category', exact: true }).selectOption({ label: renamed });
  await dialog.getByLabel('Note (optional)').fill('My share of a shared purchase');
  await dialog.getByRole('button', { name: 'Add expense', exact: true }).click();
  await expect(ledgerTotal).toContainText('$75.25');
  const breakdown = page.getByRole('region', { name: 'By category' });
  await breakdown.getByRole('button', { name: new RegExp(renamed) }).click();
  await expect(page.getByRole('button', { name: `Clear ${renamed} category filter` })).toBeVisible();
  const edit = page.getByRole('button', { name: 'Edit Pet supplies reimbursement' });
  await edit.click();
  await expect(dialog.getByLabel('Note (optional)')).toHaveValue('My share of a shared purchase');
  await dialog.getByRole('button', { name: 'Split payment', exact: true }).click();
  const first = dialog.getByRole('group', { name: 'Share 1' });
  const second = dialog.getByRole('group', { name: 'Share 2' });
  await first.getByLabel('Amount').fill('50');
  await second.getByLabel('Amount').fill('25');
  await expect(dialog.getByRole('button', { name: 'Save split' })).toBeDisabled();
  await second.getByLabel('Amount').fill('25.25');
  await expect(second.getByLabel('Counts toward spending')).toHaveValue('excluded');
  await dialog.getByRole('button', { name: 'Save split' }).click();
  await expect(ledgerTotal.getByText('$50.00').first()).toBeVisible();
  await expect(page.getByRole('list', { name: 'Monthly transactions' })).toContainText('$75.25');

  await page.reload();
  await edit.click();
  await expect(second.getByLabel('Amount')).toHaveValue('25.25');
  await dialog.getByRole('button', { name: 'Remove split' }).click();
  await edit.click();
  await dialog.getByLabel('Amount (USD)', { exact: true }).fill('50.55');
  await dialog.getByRole('combobox', { name: 'Category', exact: true }).selectOption('');
  await dialog.getByRole('button', { name: 'Save expense' }).click();
  await expect(ledgerTotal).toContainText('$50.55');
  const review = page.getByRole('region', { name: 'Needs review', exact: true });
  await review.getByRole('button', { name: 'Review transactions' }).click();
  const search = page.getByRole('searchbox', { name: 'Search transactions' });
  await search.fill('no such payment');
  await expect(page.getByText('No matching transactions.')).toBeVisible();
  await search.fill('PET supplies');
  await expect(edit).toBeVisible();
  await review.getByRole('button', { name: /Pet supplies reimbursement/ }).click();
  await dialog.getByRole('button', { name: 'Delete expense' }).click();
  await dialog.getByRole('button', { name: 'Cancel deletion' }).click();
  await dialog.getByRole('button', { name: 'Delete expense' }).click();
  await dialog.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(ledgerTotal).toContainText('$0.00');
  await expect(review).toContainText('You’re caught up');
  await expect(edit).toHaveCount(0);
});

test('captures a partner expense in a settlement and marks it paid from history', async ({ page, baseURL, isMobile }) => {
  const token = process.env.PLAYWRIGHT_BUDGET_TEST_TOKEN;
  test.skip(!token || !baseURL || new URL(baseURL).hostname !== '127.0.0.1', 'Requires an isolated budgeting test stack');
  const month = isMobile ? '2026-05' : '2026-04';
  const person = isMobile ? 'Sarah mobile' : 'Sarah desktop';
  await page.clock.install({ time: new Date(month + '-12T18:00:00Z') });
  await page.goto('/budgeting');
  await page.getByLabel('Budgeting access token').fill(token!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const settlements = page.getByRole('button', { name: 'Settlements', exact: true });
  await settlements.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'People', exact: true }).click();
  await dialog.getByLabel('Person name').fill(person);
  await dialog.getByRole('button', { name: 'Add person', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Rename ' + person })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();

  await page.getByRole('button', { name: 'Add expense', exact: true }).click();
  await dialog.getByLabel('Description').fill('My share of supplies');
  await dialog.getByLabel('Amount (USD)', { exact: true }).fill('50.25');
  await dialog.getByRole('combobox', { name: 'Pay to (optional)' }).selectOption({ label: person });
  await dialog.getByRole('button', { name: 'Add expense', exact: true }).click();
  const total = page.getByRole('region', { name: 'Personal spending' }).locator('.budget-total');
  await expect(total).toContainText('$50.25');

  await settlements.click();
  await dialog.getByRole('combobox', { name: 'Settle with' }).selectOption({ label: person });
  await expect(dialog.getByText('You pay ' + person + ' $50.25', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Save settlement' }).click();
  await expect(dialog.getByText('Awaiting payment', { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: 'Mark as paid' }).click();
  await expect(dialog.getByText(/^Paid · Created/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  await expect(dialog.getByText('No open items for ' + person + '.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'History', exact: true }).click();
  await expect(dialog.getByRole('listitem').filter({ hasText: person })).toContainText('Paid');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(total).toContainText('$50.25');
});
