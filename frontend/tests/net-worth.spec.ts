import { expect, test } from '@playwright/test';

test.use({ timezoneId: 'America/Chicago' });

test('sorts holdings by the magnitude of each latest captured balance', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.abort());
  await page.route('**/api/budget/session', route => route.fulfill({ json: { environment: 'sandbox' } }));
  const fixture = [
    { name: 'A small checking', value: 120, liability: false, date: '2026-12-17' },
    { name: 'B portfolio', value: 550, liability: false, date: '2026-12-08' },
    { name: 'C unvalued investment', value: null, liability: false, date: null },
    { name: 'D zero-balance wallet', value: 0, liability: false, date: '2026-12-17' },
    { name: 'E small credit card', value: -50, liability: true, date: '2026-12-17' },
    { name: 'F large loan', value: -500, liability: true, date: '2026-12-09' },
    { name: 'G unvalued debt', value: null, liability: true, date: null },
  ];
  await page.route('**/api/budget/net-worth', route => route.fulfill({ json: {
    today: '2026-12-17', tastytradeConfigured: false,
    portfolio: { assets: 670, liabilities: 550, netWorth: 120, history: [{ date: '2026-12-17', value: 120 }], tastytradeSyncedAt: null,
      accounts: fixture.map((account, index) => ({ ...account, id: `fixture-${index}`, source: 'MANUAL',
        included: true, mask: null, recordedAt: null, note: null })) },
  } }));
  await page.goto('/net-worth');
  const assets = page.getByRole('list', { name: 'Assets accounts' }).getByRole('listitem');
  const liabilities = page.getByRole('list', { name: 'Liabilities accounts' }).getByRole('listitem');
  await expect(assets).toContainText(['B portfolio', 'A small checking', 'D zero-balance wallet', 'C unvalued investment']);
  await expect(liabilities).toContainText(['F large loan', 'E small credit card', 'G unvalued debt']);
});

test('opens Net Worth from Budgeting and keeps separate dated Fidelity valuations', async ({ page, baseURL, isMobile }, testInfo) => {
  const token = process.env.PLAYWRIGHT_BUDGET_TEST_TOKEN;
  test.skip(!token || !baseURL || new URL(baseURL).hostname !== '127.0.0.1', 'Requires an isolated budgeting test stack');
  await page.route('https://fonts.googleapis.com/**', route => route.abort());
  await page.goto('/budgeting');
  await page.getByLabel('Budgeting access token').fill(token!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('link', { name: 'Net Worth' }).click();
  await expect(page.getByRole('heading', { name: 'Net Worth', exact: true })).toBeVisible();
  await expect(page.getByText('Tastytrade setup required', { exact: true })).toBeVisible();

  const addAccount = page.getByRole('button', { name: 'Add account', exact: true });
  const suffix = `${isMobile ? 'mobile' : 'desktop'} ${testInfo.retry}`;
  const personal = `Fidelity Personal ${suffix}`;
  const retirement = `Fidelity 401(k) ${suffix}`;
  for (const name of [personal, retirement]) {
    await addAccount.click();
    const dialog = page.getByRole('dialog', { name: 'Add manual account' });
    await dialog.getByLabel('Account name').fill(name);
    if (name === personal) await dialog.getByLabel('Account number last four digits (optional)').fill('0042');
    await dialog.getByRole('button', { name: 'Create account' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('listitem').filter({ hasText: name })).toContainText('No valuation yet');
  }

  await page.getByRole('button', { name: `Update ${personal}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add valuation' });
  const dateInput = dialog.getByLabel('Valuation date');
  const today = new Date(await dateInput.inputValue());
  today.setUTCDate(today.getUTCDate() - 7);
  await dateInput.fill(today.toISOString().slice(0, 10));
  await dialog.getByLabel('Value (USD)').fill('1234.56');
  await dialog.getByLabel('Note (optional)').fill('Account statement');
  await dialog.getByRole('button', { name: 'Save valuation' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: personal })).toContainText('$1,234.56');
  await page.getByRole('button', { name: 'Add valuation', exact: true }).click();
  await dialog.getByRole('combobox', { name: 'Account', exact: true }).selectOption({ label: retirement });
  await dialog.getByLabel('Value (USD)').fill('8000');
  await dialog.getByRole('button', { name: 'Save valuation' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: retirement })).toContainText('$8,000.00');
  await page.reload();
  const personalRow = page.getByRole('listitem').filter({ hasText: personal });
  const retirementRow = page.getByRole('listitem').filter({ hasText: retirement });
  await expect(personalRow).toContainText('Account statement');
  await expect(personalRow).toContainText('··0042');
  await expect(retirementRow).toContainText('$8,000.00');
  await expect(retirementRow).not.toContainText('··');
  await retirementRow.getByRole('button', { name: `Edit account ending for ${retirement}`, exact: true }).click();
  const endingDialog = page.getByRole('dialog', { name: 'Edit account ending' });
  await endingDialog.getByLabel('Account number last four digits (optional)').fill('0248');
  await endingDialog.getByRole('button', { name: 'Save account ending' }).click();
  await expect(retirementRow).toContainText('··0248');
  await expect(retirementRow).toContainText('$8,000.00');
  await page.getByRole('button', { name: 'Previous valuation date' }).click();
  await expect(page.getByRole('button', { name: 'Next valuation date' })).toBeEnabled();
  await page.getByRole('button', { name: `Exclude ${personal}`, exact: true }).click();
  const showExcluded = page.getByRole('button', { name: 'Show excluded accounts', exact: true });
  await expect(showExcluded).toHaveAttribute('aria-expanded', 'false');
  await expect(personalRow).toHaveCount(0);
  await page.getByRole('button', { name: 'Add valuation', exact: true }).click();
  await expect(dialog.getByRole('option', { name: personal, exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  await showExcluded.click();
  const excluded = page.getByRole('region', { name: 'Excluded from totals' });
  await expect(excluded).toContainText(personal);
  await page.reload();
  await expect(showExcluded).toBeVisible();
  await expect(excluded).toHaveCount(0);
  await showExcluded.click();
  await excluded.getByRole('button', { name: `Include ${personal}`, exact: true }).click();
  await expect(page.getByRole('region', { name: 'Assets', exact: true })).toContainText(personal);
  await personalRow.getByRole('button', { name: `Rename ${personal}`, exact: true }).click();
  const renameDialog = page.getByRole('dialog', { name: 'Rename account' });
  const renamed = `Personal Brokerage ${suffix}`;
  await renameDialog.getByRole('textbox', { name: 'Account name' }).fill(renamed);
  await renameDialog.getByRole('button', { name: 'Save name', exact: true }).click();
  const renamedRow = page.getByRole('listitem').filter({ hasText: renamed });
  await expect(renamedRow).toContainText('··0042');
  await expect(renamedRow).toContainText('$1,234.56');
  await page.reload();
  await expect(renamedRow).toContainText('$1,234.56');
  await expect(personalRow).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
