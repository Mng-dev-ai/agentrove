// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isNativeKeyboardActive,
  requestKeyboardMode,
  type NativeKeyboardEvent,
} from './nativeKeyboard';

vi.mock('@/utils/platform', () => ({ isMobileApp: () => false }));

function dispatchNative(detail: NativeKeyboardEvent) {
  window.dispatchEvent(new CustomEvent('agentrove-keyboard', { detail }));
}

describe('nativeKeyboard', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete window.webkit;
  });

  it('retries until the native handler appears, then posts the mode', () => {
    vi.useFakeTimers();
    const postMessage = vi.fn();

    requestKeyboardMode('inset');
    vi.advanceTimersByTime(250);
    vi.advanceTimersByTime(250);
    expect(postMessage).not.toHaveBeenCalled();

    window.webkit = { messageHandlers: { agentroveKeyboard: { postMessage } } };
    vi.advanceTimersByTime(250);

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ mode: 'inset' });
    expect(localStorage.getItem('agentrove.keyboardMode')).toBe('inset');
  });

  it('stands the page down only after a successful native install', () => {
    dispatchNative({
      type: 'ack',
      requested: 'resize',
      mode: 'off',
      installed: false,
      reason: 'resize needs iOS 17',
      ios: '16.7',
    });
    expect(isNativeKeyboardActive()).toBe(false);

    dispatchNative({
      type: 'ack',
      requested: 'inset',
      mode: 'inset',
      installed: true,
      reason: '',
      ios: '18.2',
    });
    expect(isNativeKeyboardActive()).toBe(true);
  });
});
