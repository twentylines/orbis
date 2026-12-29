import { expect, test } from '@playwright/test';

import { testUser } from './helpers/constants';
import { clearDatabase } from './helpers/db';
import { setWelcomeSeen } from './helpers/settings';

test.beforeEach(async () => {
  await clearDatabase();
});

test('user should be redirected to /register', async ({ page }) => {
  await page.goto('/');

  await page.waitForURL(/register/);

  await expect(page.getByRole('textbox', { name: 'Your name' })).toBeVisible();
});

test('user can register a new account', async ({ page }) => {
  await setWelcomeSeen(false);
  await page.goto('/register');

  await page.locator('input[name="username"]').fill(testUser.email);
  await page.locator('input[name="password"]').fill(testUser.password);
  await page.locator('input[name="again"]').fill(testUser.password);
  await page.keyboard.press('Enter');
  if (await page.getByRole('button', { name: 'Use it anyway' }).isVisible()) {
    await page.getByRole('button', { name: 'Use it anyway' }).click();
    await page.locator('input[name="again"]').press('Enter');
  }

  await expect(page.getByRole('textbox', { name: 'Server name' })).toBeFocused();
  for (let step = 0; step < 2; step++) await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Start Orbis' }).click();
  await expect(page.locator('.desktop-view-home')).toBeVisible();
  await expect(page.locator('.setup')).toHaveCount(0);
});
