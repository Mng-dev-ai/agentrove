// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeKeyboardEvent } from './nativeKeyboard';

vi.mock('@/utils/platform', () => ({ isMobileApp: () => true }));

function dispatchNative(detail: NativeKeyboardEvent) {
  window.dispatchEvent(new CustomEvent('agentrove-keyboard', { detail }));
}

describe('nativeKeyboard', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete window.webkit;
  });

  it('retries until the native handler appears, then says hello once', async () => {
    const postMessage = vi.fn();
    await import('./nativeKeyboard');
    vi.advanceTimersByTime(250);
    vi.advanceTimersByTime(250);
    expect(postMessage).not.toHaveBeenCalled();

    window.webkit = { messageHandlers: { agentroveKeyboard: { postMessage } } };
    vi.advanceTimersByTime(250);
    vi.advanceTimersByTime(250);

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({});
  });

  it('stands the page down only after a successful native install', async () => {
    const { isNativeKeyboardActive } = await import('./nativeKeyboard');
    dispatchNative({ type: 'ack', installed: false, reason: 'web view has no superview' });
    expect(isNativeKeyboardActive()).toBe(false);

    dispatchNative({ type: 'ack', installed: true, reason: '' });
    expect(isNativeKeyboardActive()).toBe(true);
  });
});
