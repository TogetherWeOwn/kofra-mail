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
}
