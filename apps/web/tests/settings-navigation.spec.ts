import { expect, test } from './fixtures/mail';

for (const exit of ['Back to mail', 'Starred'] as const) {
  test(`one click reopens Mail settings after leaving via ${exit}`, async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('searchbox')).toBeEnabled();
    const accountMenu = page.getByRole('button', { name: 'Account menu' });
    const settingsLink = page.getByRole('link', { name: 'Mail settings' });
    const settingsHeading = page.getByRole('heading', { name: 'Mail settings' });

    await accountMenu.click();
    await settingsLink.click();
    await expect(settingsHeading).toBeFocused();
    await expect(page).toHaveURL(/#mail-settings$/);

    const exitButton = page.getByRole('button', { name: exit, exact: true });
    if (exit === 'Starred' && !(await exitButton.isVisible())) {
      await page.getByRole('button', { name: 'Navigation menu' }).click();
    }
    await exitButton.click();
    await expect(page.getByRole('heading', { name: exit === 'Starred' ? 'Starred' : 'Inbox' })).toBeFocused();
    await expect(page).toHaveURL(/#mail$/);

    await accountMenu.click();
    await settingsLink.click();
    await expect(settingsHeading).toBeFocused();
    await expect(page).toHaveURL(/#mail-settings$/);
  });

  test(`one click reopens Mail settings after leaving via ${exit} following a failed settings read`, async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('searchbox')).toBeEnabled();
    const accountMenu = page.getByRole('button', { name: 'Account menu' });
    const settingsLink = page.getByRole('link', { name: 'Mail settings' });
    const settingsHeading = page.getByRole('heading', { name: 'Mail settings' });

    await page.route(
      '**/api/v1/settings',
      route => route.fulfill({
        status: 503,
        json: { type: 'about:blank', title: 'Settings unavailable', status: 503 },
      }),
      { times: 1 },
    );

    const refused = page.waitForResponse('**/api/v1/settings');
    await accountMenu.click();
    await settingsLink.click();
    expect((await refused).status()).toBe(503);
    await expect(page.getByRole('alert')).toBeVisible();

    // After a failed settings read, one click opens Mail settings, and leaving via Back to mail / Starred
    // still allows reopening Mail settings in one click.
    await accountMenu.click();
    await settingsLink.click();
    await expect(settingsHeading).toBeFocused();
    await expect(page).toHaveURL(/#mail-settings$/);

    const exitButton = page.getByRole('button', { name: exit, exact: true });
    if (exit === 'Starred' && !(await exitButton.isVisible())) {
      await page.getByRole('button', { name: 'Navigation menu' }).click();
    }
    await exitButton.click();
    await expect(page.getByRole('heading', { name: exit === 'Starred' ? 'Starred' : 'Inbox' })).toBeFocused();
    await expect(page).toHaveURL(/#mail$/);

    await accountMenu.click();
    await settingsLink.click();
    await expect(settingsHeading).toBeFocused();
    await expect(page).toHaveURL(/#mail-settings$/);
  });
}
