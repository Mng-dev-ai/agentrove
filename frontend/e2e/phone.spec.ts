import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  API_ORIGIN,
  CHANNEL_NAME,
  LONG_CHAT_TITLE,
  STATIC_ORIGIN,
} from './playwright.config';

const INSET = 34;
const PHONE_HEIGHT = 844;
const KEYBOARD_HEIGHT = 336;
// 844px phone minus a 336px on-screen keyboard
const KEYBOARD_VIEWPORT_HEIGHT = PHONE_HEIGHT - KEYBOARD_HEIGHT;

const problems: string[] = [];

const SILENT_MP3_FRAME = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0xc4]), Buffer.alloc(413)]);
const SILENT_MP3 = Buffer.concat(Array.from({ length: 80 }, () => SILENT_MP3_FRAME));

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

async function typeMetrics(element: Locator): Promise<{ fontSize: number; lineHeight: number }> {
  return element.evaluate((node) => {
    const style = getComputedStyle(node);
    return { fontSize: parseFloat(style.fontSize), lineHeight: parseFloat(style.lineHeight) };
  });
}

async function expectTypeMetrics(
  element: Locator,
  fontSize: number,
  lineHeight: number,
  name: string,
): Promise<void> {
  const metrics = await typeMetrics(element);
  expect(metrics.fontSize, `${name} font-size`).toBeCloseTo(fontSize, 1);
  expect(metrics.lineHeight, `${name} line-height`).toBeCloseTo(lineHeight, 1);
}

// The highlight backdrop overlays the field, so both must share the touch metrics
async function expectBackdropMatches(
  textbox: Locator,
  fontSize: number,
  lineHeight: number,
): Promise<void> {
  await textbox.fill('@foo bar');
  const backdrop = textbox.locator('xpath=preceding-sibling::div[@aria-hidden]');
  await expect(backdrop).toContainText('@foo bar');
  await expectTypeMetrics(textbox, fontSize, lineHeight, 'composer field');
  await expectTypeMetrics(backdrop, fontSize, lineHeight, 'composer backdrop');
}

interface SlideFrame {
  titleBarTop: number;
  composerTop: number;
  composerBottom: number;
  messageTop: number;
  messageBottom: number;
}

// Writes the inset the way the native inset mode does and records every frame of the slide.
// `messageId` tracks one message; without it the last message is tracked.
async function slideKeyboardInset(
  page: Page,
  inset: number,
  messageId: string | null,
): Promise<SlideFrame[]> {
  return page.evaluate(
    ({ inset, messageId }) =>
      new Promise<SlideFrame[]>((resolve) => {
        const query = (selector: string, scope: ParentNode = document): Element => {
          const element = scope.querySelector(selector);
          if (!element) throw new Error(`No ${selector}`);
          return element;
        };
        const scroller = query('[class*="_conversation_"] [class*="_scroller_"]');
        const titleBar = query('[class*="_title-bar_"]');
        const composer = query('[class*="_composer-surface_"]');
        const frames: SlideFrame[] = [];
        const measure = () => {
          const messages = scroller.querySelectorAll('[data-message-id]');
          const message = messageId
            ? query(`[data-message-id="${messageId}"]`, scroller)
            : messages[messages.length - 1];
          const composerRect = composer.getBoundingClientRect();
          const messageRect = message.getBoundingClientRect();
          frames.push({
            titleBarTop: titleBar.getBoundingClientRect().top,
            composerTop: composerRect.top,
            composerBottom: composerRect.bottom,
            messageTop: messageRect.top,
            messageBottom: messageRect.bottom,
          });
        };
        // Created after useChatScroll's observer, so each frame is read after its pin
        // and before paint; a requestAnimationFrame read would precede the pin.
        const observer = new ResizeObserver(measure);
        observer.observe(scroller);
        const root = document.documentElement.style;
        root.setProperty('--keyboard-duration', '250ms');
        root.setProperty('--keyboard-inset', `${inset}px`);
        setTimeout(() => {
          observer.disconnect();
          measure();
          resolve(frames);
        }, 400);
      }),
    { inset, messageId },
  );
}

function expectSlide(frames: SlideFrame[], from: number, to: number): void {
  for (const frame of frames) expect(frame.titleBarTop, 'title bar top').toBe(0);
  const between = new Set(
    frames
      .map((frame) => Math.round(frame.composerBottom))
      .filter((bottom) => bottom > Math.min(from, to) && bottom < Math.max(from, to)),
  );
  expect(between.size, 'composer bottoms strictly inside the slide').toBeGreaterThanOrEqual(3);
  expect(frames[frames.length - 1].composerBottom).toBeCloseTo(to, 0);
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.scrollingElement!.scrollWidth);
  expect(scrollWidth, 'document scrollWidth').toBeLessThanOrEqual(390);
}

async function bounds(element: Locator): Promise<{ top: number; bottom: number }> {
  return element.evaluate((node) => {
    const { top, bottom } = node.getBoundingClientRect();
    return { top, bottom };
  });
}

async function signIn(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForURL('/login');
  await page.getByLabel('Email address').fill(ADMIN_EMAIL);
  await page.getByLabel('Password').fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).tap();
  await page.waitForURL(/\/chat\/[0-9a-f-]+$/);
}

test('production bundle at a phone viewport: composer, sidebar drawer and channel', async ({
  page,
}) => {
  await signIn(page);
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

  await expectBackdropMatches(chatInput, 16, 24);
  const probe = chatComposer.locator('[class*="_probe_"]');
  expect((await typeMetrics(probe)).fontSize, 'composer probe font-size').toBeCloseTo(16, 1);
  await chatInput.fill('');

  await chatComposer.getByRole('button', { name: /^Chat settings/ }).tap();
  const chatSettings = page.getByRole('dialog', { name: 'Chat settings' });
  await chatSettings.getByRole('button', { name: /^Model/ }).tap();
  await expectTypeMetrics(chatSettings.getByPlaceholder('Filter...'), 17.6, 26.4, 'model filter');
  await chatSettings.getByRole('button', { name: 'Back' }).tap();
  await chatSettings.getByRole('button', { name: 'Close' }).tap();
  await expect(chatSettings).toBeHidden();

  const drawer = page.locator('aside[aria-label="Chat history"]');
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await expect(drawer).toBeHidden();
  await toggle.tap();
  await expect(drawer).toBeVisible();
  await toggle.tap();
  await expect(drawer).toBeHidden();

  await toggle.tap();
  await expect(drawer).toBeVisible();
  await page.getByRole('button', { name: 'New thread' }).tap();
  const newThread = page.getByRole('dialog', { name: 'New thread' });
  await expectBackdropMatches(newThread.getByRole('textbox', { name: 'Message input' }), 16, 22);
  await newThread.getByRole('textbox', { name: 'Message input' }).fill('');
  await page.keyboard.press('Escape');
  await expect(newThread).toBeHidden();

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

  await toggle.tap();
  await drawer.getByRole('button', { name: 'Open user menu' }).tap();
  await page.getByRole('button', { name: 'Settings', exact: true }).tap();
  await page.getByRole('button', { name: 'General' }).tap();
  await expectTypeMetrics(
    page.getByRole('combobox', { name: 'Auto-archive idle chats' }),
    16,
    22,
    'auto-archive select',
  );
  await expectTypeMetrics(
    page.getByPlaceholder('ghp_xxxxxxxxxxxxxxxxxxxx'),
    16,
    22,
    'GitHub token input',
  );
});

test('MP3s attached in the chat composer play, fit the phone and can be removed', async ({
  page,
}) => {
  const uploadLimits = page.waitForResponse(`${API_ORIGIN}/api/v1/instance`);
  await signIn(page);
  await uploadLimits;
  const chatInput = page.getByRole('textbox', { name: 'Message input' });
  const composer = page.locator('form', { has: chatInput });
  await composer.getByRole('button', { name: 'Attach file' }).tap();
  const dialog = page.getByRole('dialog').filter({ hasText: 'Upload Files' });
  await dialog
    .locator('input[type="file"][multiple]')
    .setInputFiles({ name: 'voice-note.mp3', mimeType: 'audio/mpeg', buffer: SILENT_MP3 });
  await expect(dialog.locator('audio')).toBeInViewport({ ratio: 1 });
  await dialog.getByRole('button', { name: 'Upload (1)' }).tap();
  await expect(dialog).toBeHidden();

  const player = composer.locator('audio');
  await expect(player).toBeVisible();
  await expect
    .poll(() => player.evaluate((audio: HTMLAudioElement) => audio.duration))
    .toBeCloseTo(2.1, 1);
  await expect(player).toBeInViewport({ ratio: 1 });
  await expectNoHorizontalOverflow(page);

  await composer.getByRole('button', { name: 'Remove voice-note.mp3' }).tap();
  await expect(player).toBeHidden();

  await composer.getByRole('button', { name: 'Attach file' }).tap();
  await dialog.locator('input[type="file"][multiple]').setInputFiles(
    Array.from({ length: 8 }, (_, index) => ({
      name: `voice-${index + 1}.mp3`,
      mimeType: 'audio/mpeg',
      buffer: SILENT_MP3,
    })),
  );
  await dialog.getByRole('button', { name: 'Upload (8)' }).tap();
  await expect(player).toHaveCount(8);
  const send = await bounds(composer.getByRole('button', { name: 'Send message' }));
  expect(send.top, 'Send top').toBeGreaterThanOrEqual(0);
  expect(send.bottom, 'Send bottom').toBeLessThanOrEqual(PHONE_HEIGHT);

  const removeLast = composer.getByRole('button', { name: 'Remove voice-8.mp3' });
  await removeLast.scrollIntoViewIfNeeded();
  const list = await bounds(composer.locator('[class*="_attachments_"]'));
  const remove = await bounds(removeLast);
  expect(remove.top, 'last remove button top').toBeGreaterThanOrEqual(list.top);
  expect(remove.bottom, 'last remove button bottom').toBeLessThanOrEqual(list.bottom);
  await removeLast.tap();
  await expect(player).toHaveCount(7);
});

test('native keyboard inset slides the shell under a fixed header', async ({ page }) => {
  await signIn(page);
  await page.getByRole('button', { name: 'Toggle sidebar' }).tap();
  await page.locator('aside[aria-label="Chat history"]').getByText(LONG_CHAT_TITLE).tap();
  const scroller = page.locator('[class*="_conversation_"] [class*="_scroller_"]');
  const composerSurface = page.locator('[class*="_composer-surface_"]');
  const distanceFromBottom = () =>
    scroller.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await expect(scroller.getByText(/^Message 79:/)).toBeVisible();
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);

  const baselineGap = await page.evaluate(() => {
    const messages = document.querySelectorAll(
      '[class*="_conversation_"] [class*="_scroller_"] [data-message-id]',
    );
    const last = messages[messages.length - 1].getBoundingClientRect();
    const composer = document.querySelector('[class*="_composer-surface_"]')!;
    return composer.getBoundingClientRect().top - last.bottom;
  });
  for (const [inset, from, to] of [
    [KEYBOARD_HEIGHT, PHONE_HEIGHT, KEYBOARD_VIEWPORT_HEIGHT],
    [0, KEYBOARD_VIEWPORT_HEIGHT, PHONE_HEIGHT],
  ]) {
    const frames = await slideKeyboardInset(page, inset, null);
    expectSlide(frames, from, to);
    for (const frame of frames) {
      expect(
        Math.abs(frame.composerTop - frame.messageBottom - baselineGap),
        'pinned last message gap',
      ).toBeLessThanOrEqual(2);
    }
  }

  await scroller.evaluate((node) => {
    node.scrollTop = node.scrollHeight / 2;
  });
  await expect(composerSurface.locator('xpath=..')).toHaveClass(/_composer--scrolled_/);
  const tracked = await scroller.evaluate((node) => {
    const scrollerTop = node.getBoundingClientRect().top;
    const visible = Array.from(node.querySelectorAll('[data-message-id]')).find(
      (message) => message.getBoundingClientRect().top >= scrollerTop,
    );
    if (!visible) throw new Error('No message visible in the scrolled history');
    return {
      id: visible.getAttribute('data-message-id')!,
      top: visible.getBoundingClientRect().top,
    };
  });
  for (const [inset, from, to] of [
    [KEYBOARD_HEIGHT, PHONE_HEIGHT, KEYBOARD_VIEWPORT_HEIGHT],
    [0, KEYBOARD_VIEWPORT_HEIGHT, PHONE_HEIGHT],
  ]) {
    const frames = await slideKeyboardInset(page, inset, tracked.id);
    expectSlide(frames, from, to);
    for (const frame of frames) {
      expect(Math.abs(frame.messageTop - tracked.top), 'history message top').toBeLessThanOrEqual(
        1,
      );
    }
  }
});
