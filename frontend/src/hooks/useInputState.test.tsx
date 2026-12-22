// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { startVideoUpload, videoUploadState } from '@/utils/videoUpload';
import { useInputState } from './useInputState';

describe('useInputState', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('restores unsent text for the same chat after a remount and never for another chat', () => {
    const first = renderHook(() => useInputState({ chatId: 'chat-a' }));
    act(() => first.result.current.setInputMessage('draft for a'));
    first.unmount();

    expect(renderHook(() => useInputState({ chatId: 'chat-a' })).result.current.inputMessage).toBe(
      'draft for a',
    );
    expect(renderHook(() => useInputState({ chatId: 'chat-b' })).result.current.inputMessage).toBe(
      '',
    );
  });

  it('restores attached files for the same chat after a remount and never for another chat', () => {
    const photo = new File(['a'], 'photo.png', { type: 'image/png' });
    const first = renderHook(() => useInputState({ chatId: 'chat-e' }));
    act(() => first.result.current.setInputFiles([photo]));
    first.unmount();

    expect(renderHook(() => useInputState({ chatId: 'chat-f' })).result.current.inputFiles).toEqual(
      [],
    );
    expect(renderHook(() => useInputState({ chatId: 'chat-e' })).result.current.inputFiles).toEqual(
      [photo],
    );
  });

  it('keeps a video uploading while its composer is unmounted', () => {
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    const video = new File(['v'], 'clip.mp4', { type: 'video/mp4' });
    const first = renderHook(() => useInputState({ chatId: 'chat-g' }));
    act(() => first.result.current.setInputFiles([video]));
    startVideoUpload(video, LOCAL_MACHINE_ID);
    first.unmount();

    expect(renderHook(() => useInputState({ chatId: 'chat-g' })).result.current.inputFiles).toEqual(
      [video],
    );
    expect(videoUploadState(video)).toEqual({ status: 'uploading', progress: 0 });
  });

  it('forgets the text once the composer is cleared', () => {
    const first = renderHook(() => useInputState({ chatId: 'chat-c' }));
    act(() => first.result.current.setInputMessage('sent soon'));
    act(() => first.result.current.clearInput());
    first.unmount();

    expect(renderHook(() => useInputState({ chatId: 'chat-c' })).result.current.inputMessage).toBe(
      '',
    );
  });

  it('forgets the text when a clear lands after the composer unmounted', () => {
    const first = renderHook(() => useInputState({ chatId: 'chat-d' }));
    act(() => first.result.current.setInputMessage('/btw question'));
    const { setInputMessage } = first.result.current;
    first.unmount();
    act(() => setInputMessage(''));

    expect(renderHook(() => useInputState({ chatId: 'chat-d' })).result.current.inputMessage).toBe(
      '',
    );
  });
});
