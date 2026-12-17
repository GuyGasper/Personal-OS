import { expect, test } from '@playwright/test';

test.use({ timezoneId: 'America/Chicago' });

test('opens Net Worth from Budgeting and keeps separate dated Fidelity valuations', async ({ page, baseURL, isMobile }, testInfo) => {
  const token = process.env.PLAYWRIGHT_BUDGET_TEST_TOKEN;
  test.skip(!token || !baseURL || new URL(baseURL).hostname !== '127.0.0.1', 'Requires an isolated budgeting test stack');
  await page.route('https://fonts.googleapis.com/**', route => route.abort());
  await page.goto('/budgeting');
  await page.getByLabel('Budgeting access token').fill(token!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('link', { name: 'Net Worth' }).click();
  await expect(page.getByRole('heading', { name: 'Net Worth', exact: true })).toBeVisible();

  const addAccount = page.getByRole('button', { name: 'Add account', exact: true });
  const suffix = `${isMobile ? 'mobile' : 'desktop'} ${testInfo.retry}`;
  const personal = `Fidelity Personal ${suffix}`;
  const retirement = `Fidelity 401(k) ${suffix}`;
  for (const name of [personal, retirement]) {
    await addAccount.click();
    const dialog = page.getByRole('dialog', { name: 'Add manual account' });
    await dialog.getByLabel('Account name').fill(name);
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
  await expect(page.getByRole('listitem').filter({ hasText: personal })).toContainText('Account statement');
  await expect(page.getByRole('listitem').filter({ hasText: retirement })).toContainText('$8,000.00');
  await page.getByRole('button', { name: 'Previous valuation date' }).click();
  await expect(page.getByRole('button', { name: 'Next valuation date' })).toBeEnabled();
  await page.getByRole('button', { name: `Exclude ${personal}`, exact: true }).click();
  await expect(page.getByRole('region', { name: 'Excluded from totals' })).toContainText(personal);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
