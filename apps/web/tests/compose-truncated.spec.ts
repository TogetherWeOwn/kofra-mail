import AxeBuilder from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { expect, test } from './fixtures/mail';

test.use({ sending: true });

const truncatedNotice = 'The quoted text was cut off. The end of the original message is not included.';

async function noSeriousIssues(page: Page) {
  expect((await new AxeBuilder({ page }).exclude('iframe').analyze()).violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

async function folder(page: Page, name: 'Inbox' | 'Drafts' | 'All mail') {
  const button = page.getByRole('button', { name, exact: true });
  if (!(await button.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await button.click();
}

async function openLongQuote(page: Page, action: string) {
  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();
  await folder(page, 'All mail');
  const unread = page.locator('#count-all');
  const beforeOpen = await unread.innerText();
  await page.getByRole('button', { name: /^Mira Chen.*Long plain message/ }).click();
  await expect(unread).not.toHaveText(beforeOpen);
  await page.getByRole('button', { name: action, exact: true }).click();

  const compose = page.getByRole('dialog', { name: 'New message' });
  const body = compose.getByLabel('Message body');
  const notice = compose.getByText(truncatedNotice, { exact: true });
  const send = compose.getByRole('button', { name: 'Send', exact: true });
  return { compose, body, notice, send };
}

async function restoreAndRefresh(page: Page) {
  // Marking the message read left the list stale. Focus checks views once,
  // then refreshes the list. Hold that second response until we see it busy.
  const refreshViews = Promise.withResolvers<Route>();
  let views = 0;
  await page.route('**/api/v1/views?bound=1', route => {
    if (++views === 1) return route.continue();
    refreshViews.resolve(route);
  }, { times: 2 });
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new Event('focus'));
  });
  const route = await refreshViews.promise;
  const response = await route.fetch();
  expect(response.ok()).toBe(true);
  const content = page.locator('#mail-content');
  await expect(content).toHaveAttribute('aria-busy', 'true');
  await route.fulfill({ response });
  await expect(content).toHaveAttribute('aria-busy', 'false');
  await expect(content.locator('[role="alert"]')).toHaveCount(0);
}

for (const [action, prefix] of [['Forward', 'Fwd'], ['Reply', 'Re']]) {
  for (const edit of ['strip prefixes', 'replace preview']) {
    test(`${action} tracks the truncated preview through edits and draft reopen: ${edit}`, async ({ page }) => {
      const { compose, body, notice, send } = await openLongQuote(page, action);
      async function checkWarning(warn: boolean) {
        if (warn) {
          await expect(notice).toBeVisible();
          await expect(send).toHaveAccessibleDescription(/quoted text was cut off/i);
        } else {
          await expect(notice).toHaveCount(0);
          await expect(send).not.toHaveAccessibleDescription(/cut off/i);
        }
      }

      await checkWarning(true);
      const original = await body.inputValue();
      const keep = edit === 'strip prefixes';
      const edited = keep ? original.replace(/^> ?/gm, '') : '> my own words';
      if (keep) {
        // Replace thousands of lines in one input event.
        await body.evaluate((field: HTMLTextAreaElement, value) => {
          field.value = value;
          field.dispatchEvent(new Event('input', { bubbles: true }));
        }, edited);
        await checkWarning(true);
      } else {
        await body.fill(edited);
        await checkWarning(false);
        await body.press('ControlOrMeta+z');
        await expect(body).toHaveValue(original);
        await checkWarning(true);
        await body.fill(edited);
      }
      await restoreAndRefresh(page);
      await checkWarning(keep);
      await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
      await expect(compose).toBeHidden();
      await folder(page, 'Drafts');
      await page.getByRole('button', { name: `Open draft ${prefix}: Long plain message` }).click();
      await expect(body).toHaveValue(edited);
      await checkWarning(keep);
    });
  }

  test(`${action} clears the truncation warning only when the entire quote is removed`, async ({ page }) => {
    const { compose, body, notice, send } = await openLongQuote(page, action);
    await expect(notice).toBeVisible();
    await body.fill('My own words\n> Preview of long plain message');
    await expect(notice).toBeVisible();
    await expect(send).toHaveAccessibleDescription(/quoted text was cut off/i);

    await body.fill('My own words');
    await expect(notice).toHaveCount(0);
    await expect(send).not.toHaveAccessibleDescription(/cut off/i);
    await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(compose).toBeHidden();
    await folder(page, 'Drafts');
    await page.getByRole('button', { name: `Open draft ${prefix}: Long plain message` }).click();
    await expect(body).toHaveValue('My own words');
    await expect(notice).toHaveCount(0);
    await expect(send).not.toHaveAccessibleDescription(/cut off/i);
  });
}

test('warns in Compose when quoted text is truncated and stays silent for short messages', async ({ page }) => {
  const { compose, notice, send } = await openLongQuote(page, 'Forward');
  await expect(notice).toBeVisible();
  await expect(send).toHaveAccessibleDescription(/quoted text was cut off/i);
  await expect(compose.getByLabel('Message body')).not.toHaveValue(/Unique tail after the preview/);
  await noSeriousIssues(page);

  await restoreAndRefresh(page);
  await expect(notice).toBeVisible();

  await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(compose).toBeHidden();
  await folder(page, 'Drafts');
  await page.getByRole('button', { name: 'Open draft Fwd: Long plain message' }).click();
  await expect(notice).toBeVisible();
  await compose.getByRole('button', { name: 'Discard draft' }).click();
  await expect(compose).toBeHidden();

  await folder(page, 'All mail');
  await page.getByRole('button', { name: /^Mira Chen.*Long plain message/ }).click();
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(notice).toBeVisible();
  await compose.getByRole('button', { name: 'Discard draft' }).click();
  await expect(compose).toBeHidden();

  await folder(page, 'Inbox');
  await page.getByRole('button', { name: /^Mira Chen.*Project schedule/ }).click();
  await page.getByRole('button', { name: 'Forward', exact: true }).click();
  await expect(compose).toBeVisible();
  await expect(notice).toHaveCount(0);
  await expect(send).not.toHaveAccessibleDescription(/cut off/i);

  await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(compose).toBeHidden();
  await folder(page, 'Drafts');
  await page.getByRole('button', { name: 'Open draft Fwd: Project schedule' }).click();
  await expect(compose).toBeVisible();
  await expect(notice).toHaveCount(0);
  await compose.getByRole('button', { name: 'Discard draft' }).click();
  await expect(compose).toBeHidden();

  await folder(page, 'Inbox');
  await page.getByRole('button', { name: /^Mira Chen.*Project schedule/ }).click();
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(compose).toBeVisible();
  await expect(notice).toHaveCount(0);
  await compose.getByRole('button', { name: 'Discard draft' }).click();
});

for (const edit of ['punctuation', 'partial line', 'coincidence']) {
  test(`truncated quote identity survives navigation: ${edit}`, async ({ page }) => {
    const { compose, body, notice, send } = await openLongQuote(page, 'Reply');
    const line = '> Preview of long plain message';
    const original = await body.inputValue();
    const end = original.indexOf(line) + line.length;
    await expect(notice).toBeVisible();

    async function select(start: number, stop: number) {
      await body.evaluate((field: HTMLTextAreaElement, range) => {
        field.focus();
        field.setSelectionRange(range.start, range.stop);
      }, { start, stop });
    }

    const keep = edit !== 'coincidence';
    let expected: string;
    if (keep) {
      expected = edit === 'punctuation' ? original.slice(0, end) + '!' : original.slice(0, end - 'message'.length);
      await select(end, original.length);
      await body.press('Delete');
      await select(edit === 'punctuation' ? end : end - 'message'.length, end);
      await body.press(edit === 'punctuation' ? '!' : 'Backspace');
    } else {
      // The reply itself contains an identical line outside the generated quote.
      await select(0, 0);
      expected = 'My reply\n' + line + '\n';
      await page.keyboard.insertText(expected);
      await select(expected.length, (await body.inputValue()).length);
      await body.press('Delete');
    }
    async function check() {
      await expect(body).toHaveValue(expected);
      await expect(notice).toHaveCount(keep ? 1 : 0);
      if (keep) await expect(send).toHaveAccessibleDescription(/cut off/i);
      else await expect(send).not.toHaveAccessibleDescription(/cut off/i);
    }
    await check();
    await body.press('ControlOrMeta+z');
    await expect(notice).toBeVisible();
    await body.press('ControlOrMeta+Shift+z');
    await check();
    await restoreAndRefresh(page);
    await check();
    for (let i = 0; i < 2; i++) {
      await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
      await expect(compose).toBeHidden();
      await folder(page, 'Inbox');
      await folder(page, 'Drafts');
      await page.getByRole('button', { name: 'Open draft Re: Long plain message' }).click();
      await check();
    }
    if (keep) {
      // Even the shared initial "P" was selected and replaced.
      await select(expected.indexOf('Preview'), expected.length);
      await page.keyboard.insertText('Please reply');
      await expect(notice).toHaveCount(0);
      await expect(send).not.toHaveAccessibleDescription(/cut off/i);
    }
  });
}
