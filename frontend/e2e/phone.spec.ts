import { expect, test, type Locator, type Page } from '@playwright/test';
import { ADMIN_EMAIL, ADMIN_PASSWORD, CHANNEL_NAME, STATIC_ORIGIN } from './playwright.config';

const INSET = 34;

const problems: string[] = [];

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        super(...args);
        this.addEventListener('error', (event) =>
          console.error(`Worker error (${String(args[0])}): ${event.message}`),
        );
      }
    };
  });
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  // API responses (e.g. 400 for a repo without a remote) also log "Failed to load
  // resource"; static-origin failures are caught by the response listeners below.
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
      problems.push(`console: ${message.text()}`);
    }
  });
  page.on('requestfailed', (request) => {
    if (request.url().startsWith(STATIC_ORIGIN)) {
      problems.push(`requestfailed: ${request.url()} ${request.failure()?.errorText}`);
    }
  });
  page.on('response', (response) => {
    if (response.url().startsWith(STATIC_ORIGIN) && response.status() >= 400) {
      problems.push(`HTTP ${response.status()}: ${response.url()}`);
    }
  });
});

test.afterEach(() => {
  expect(problems).toEqual([]);
});

async function composerGap(page: Page, textbox: Locator, inset: number): Promise<number> {
  await page.addStyleTag({ content: `html:root{--safe-area-bottom:${inset}px}` });
  return textbox.evaluate((input) => {
    const form = input.closest('form');
    if (!form) throw new Error('Message input has no enclosing form');
    // Content-box bottoms: a padding-bottom inset on the footer grows its own rect and
    // would hide a doubled inset from a plain getBoundingClientRect().bottom.
    const bottoms = [input, ...Array.from(form.querySelectorAll('*'))]
      .filter((element) => element.checkVisibility({ visibilityProperty: true }))
      .map((element) => {
        const style = getComputedStyle(element);
        return (
          element.getBoundingClientRect().bottom -
          parseFloat(style.paddingBottom) -
          parseFloat(style.borderBottomWidth)
        );
      });
    return window.innerHeight - Math.max(...bottoms);
  });
}

async function expectInsetAppliedOnce(page: Page, textbox: Locator): Promise<void> {
  const bare = await composerGap(page, textbox, 0);
  const inset = await composerGap(page, textbox, INSET);
  expect(
    Math.abs(inset - bare - INSET),
    `composer bottom gap grew by ${inset - bare}px for a ${INSET}px safe-area inset (${bare}px -> ${inset}px)`,
  ).toBeLessThanOrEqual(1);
}

// iOS Safari zooms the page into a focused text field whose font-size is under 16px
async function expectNoFocusZoom(page: Page, textbox: Locator): Promise<void> {
  const touch = await page.evaluate(() => matchMedia('(hover: none)').matches);
  expect(touch, '(hover: none)').toBe(true);
  const fontSize = await textbox.evaluate((input) => parseFloat(getComputedStyle(input).fontSize));
  expect(fontSize, 'composer font-size').toBeGreaterThanOrEqual(16);
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.scrollingElement!.scrollWidth);
  expect(scrollWidth, 'document scrollWidth').toBeLessThanOrEqual(390);
}

test('production bundle at a phone viewport: composer, sidebar drawer and channel', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForURL('/login');
  await page.getByLabel('Email address').fill(ADMIN_EMAIL);
  await page.getByLabel('Password').fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).tap();

  await page.waitForURL(/\/chat\/[0-9a-f-]+$/);
  const chatInput = page.getByRole('textbox', { name: 'Message input' });
  await expect(chatInput).toBeVisible();

  await chatInput.tap();
  await expect(chatInput).toBeFocused();
  await expect(chatInput).toBeInViewport({ ratio: 1 });

  const chatComposer = page.locator('form', { has: chatInput });
  await expect(chatComposer.getByRole('button', { name: 'Branch' })).toBeVisible();
  await expectInsetAppliedOnce(page, chatInput);
  await expectNoFocusZoom(page, chatInput);
  await expectNoHorizontalOverflow(page);

  const drawer = page.locator('aside[aria-label="Chat history"]');
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await expect(drawer).toBeHidden();
  await toggle.tap();
  await expect(drawer).toBeVisible();
  await toggle.tap();
  await expect(drawer).toBeHidden();

  await toggle.tap();
  await expect(drawer).toBeVisible();
  await drawer.getByText(CHANNEL_NAME).tap();
  await page.waitForURL(/\/channels\/[0-9a-f-]+$/, { waitUntil: 'load' });
  await expect(drawer).toBeHidden();
  const channelInput = page.getByRole('textbox', { name: 'Message input' });
  await expect(channelInput).toBeVisible();

  await expectInsetAppliedOnce(page, channelInput);
  await expectNoFocusZoom(page, channelInput);
  await expectNoHorizontalOverflow(page);
});
