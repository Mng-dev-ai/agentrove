// @vitest-environment jsdom

import { fireEvent, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSwipeGesture } from './useSwipeGesture';

const at = (clientX: number) => ({ clientX, clientY: 100 });

describe('useSwipeGesture', () => {
  let onSwipeRight: ReturnType<typeof vi.fn<() => void>>;
  let plain: HTMLDivElement;
  let tagged: HTMLDivElement;

  beforeEach(() => {
    onSwipeRight = vi.fn();
    plain = document.createElement('div');
    const pane = document.createElement('div');
    pane.setAttribute('data-no-swipe', '');
    tagged = document.createElement('div');
    pane.appendChild(tagged);
    document.body.append(plain, pane);
    renderHook(() => useSwipeGesture({ onSwipeRight }));
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('fires on a single-finger right swipe', () => {
    fireEvent.touchStart(plain, { touches: [at(10)] });
    fireEvent.touchEnd(plain, { touches: [], changedTouches: [at(200)] });
    expect(onSwipeRight).toHaveBeenCalledOnce();
  });

  it('ignores a swipe that starts inside a data-no-swipe element', () => {
    fireEvent.touchStart(tagged, { touches: [at(10)] });
    fireEvent.touchEnd(tagged, { touches: [], changedTouches: [at(200)] });
    expect(onSwipeRight).not.toHaveBeenCalled();
  });

  it('stays disarmed when a second finger lands', () => {
    fireEvent.touchStart(plain, { touches: [at(10)] });
    fireEvent.touchStart(plain, { touches: [at(10), at(50)] });
    fireEvent.touchEnd(plain, { touches: [at(50)], changedTouches: [at(200)] });
    fireEvent.touchEnd(plain, { touches: [], changedTouches: [at(240)] });
    expect(onSwipeRight).not.toHaveBeenCalled();
  });

  it('disarms on touchcancel', () => {
    fireEvent.touchStart(plain, { touches: [at(10)] });
    fireEvent.touchCancel(plain, { touches: [], changedTouches: [at(10)] });
    fireEvent.touchEnd(plain, { touches: [], changedTouches: [at(200)] });
    expect(onSwipeRight).not.toHaveBeenCalled();
  });
});
