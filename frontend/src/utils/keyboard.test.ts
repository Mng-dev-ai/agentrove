import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isImeComposing, isSubmitEnter } from './keyboard';

const BASE = { key: 'Enter', keyCode: 13, shiftKey: false, metaKey: false, ctrlKey: false };

const platform = vi.hoisted(() => ({ touchOnly: false }));

vi.mock('@/utils/platform', () => ({ isTouchOnlyDevice: () => platform.touchOnly }));

type KeyInit = Partial<Pick<KeyboardEvent, 'key' | 'keyCode' | 'shiftKey' | 'metaKey' | 'ctrlKey'>>;

const domEvent = (init: KeyInit & { isComposing?: boolean }) =>
  ({ ...BASE, isComposing: false, ...init }) as unknown as KeyboardEvent;

const reactEvent = (init: KeyInit, isComposing = false) =>
  ({
    ...BASE,
    ...init,
    nativeEvent: { isComposing },
  }) as unknown as React.KeyboardEvent;

describe('isImeComposing', () => {
  it.each([
    ['React isComposing', reactEvent({}, true), true],
    ['DOM isComposing', domEvent({ isComposing: true }), true],
    ['React keyCode 229', reactEvent({ keyCode: 229 }), true],
    ['DOM keyCode 229', domEvent({ keyCode: 229 }), true],
    ['plain Enter', reactEvent({}), false],
  ])('%s', (_, event, expected) => {
    expect(isImeComposing(event)).toBe(expected);
  });
});

describe('isSubmitEnter', () => {
  beforeEach(() => {
    platform.touchOnly = false;
  });

  it.each([
    ['plain Enter on desktop', false, {}, true],
    ['plain Enter on touch-only', true, {}, false],
    ['Shift+Enter on desktop', false, { shiftKey: true }, false],
    ['Cmd+Enter on touch-only', true, { metaKey: true }, true],
    ['Ctrl+Enter on touch-only', true, { ctrlKey: true }, true],
    ['composing Enter on desktop', false, { keyCode: 229 }, false],
    ['non-Enter key', false, { key: 'a' }, false],
  ])('%s', (_, touchOnly, init, expected) => {
    platform.touchOnly = touchOnly;
    expect(isSubmitEnter(reactEvent(init))).toBe(expected);
  });
});
