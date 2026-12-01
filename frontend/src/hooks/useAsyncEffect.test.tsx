// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useAsyncEffect } from './useAsyncEffect';

afterEach(() => {
  vi.restoreAllMocks();
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('useAsyncEffect', () => {
  it('flips cancelled() to true after unmount so post-await work can bail', async () => {
    let probe: (() => boolean) | null = null;
    let resolveGate: () => void = () => {};
    const gate = new Promise<void>((r) => {
      resolveGate = r;
    });

    const { unmount } = renderHook(() =>
      useAsyncEffect(async (cancelled) => {
        probe = cancelled;
        await gate;
      }, []),
    );

    expect(probe!()).toBe(false);
    unmount();
    resolveGate();
    await flush();
    expect(probe!()).toBe(true);
  });

  it('logs rejections only when the effect is still active', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderHook(() =>
      useAsyncEffect(async () => {
        throw new Error('boom');
      }, []),
    );
    await flush();
    expect(errorSpy).toHaveBeenCalledWith('useAsyncEffect error:', expect.any(Error));
  });

  it('swallows a rejection that surfaces after unmount', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let reject: (e: unknown) => void = () => {};
    const gate = new Promise<void>((_, rej) => {
      reject = rej;
    });

    const { unmount } = renderHook(() => useAsyncEffect(async () => gate, []));
    unmount();
    reject(new Error('late'));
    await flush();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
