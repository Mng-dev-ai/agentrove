// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { listenForNativeKeyboard } from './nativeKeyboard';

function fieldEndingAt(bottom: number) {
  const field = document.createElement('input');
  document.body.append(field);
  field.getBoundingClientRect = () => DOMRect.fromRect({ y: bottom - 40, height: 40 });
  field.scrollIntoView = vi.fn();
  return field;
}

describe('listenForNativeKeyboard', () => {
  it('reveals the focused field only when the keyboard covers it', () => {
    listenForNativeKeyboard();
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 844 });
    const covered = fieldEndingAt(700);
    const visible = fieldEndingAt(400);
    covered.focus();

    window.dispatchEvent(new CustomEvent('agentrove-keyboard', { detail: { overlap: 336 } }));
    expect(covered.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });

    visible.focus();
    window.dispatchEvent(new CustomEvent('agentrove-keyboard', { detail: { overlap: 336 } }));
    expect(visible.scrollIntoView).not.toHaveBeenCalled();
  });
});
