import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test('Pulse is readable at 320px and recap navigation retains keyboard focus', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/');
  await page.getByLabel('Handle').fill(process.env.COMMONROOM_OWNER_HANDLE ?? 'admin');
  await page.getByLabel('Password').fill(process.env.COMMONROOM_OWNER_PASSWORD ?? '');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Workspace overview' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Needs attention' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Café today' })).toBeVisible();
  const counts = page.getByRole('list', { name: 'Workspace counts' });
  await expect(counts.getByRole('link')).toHaveCount(4);
  expect(await page.locator('.pulse').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(
    true,
  );
  const yesterday = page.getByRole('button', { name: 'Yesterday', exact: true });
  await yesterday.focus();
  await page.keyboard.press('Enter');
  await expect(yesterday).toHaveAttribute('aria-pressed', 'true');
  await expect(yesterday).toBeFocused();
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(
    result.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => v.id),
  ).toEqual([]);
});
