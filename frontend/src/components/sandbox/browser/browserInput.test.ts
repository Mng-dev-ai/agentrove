import { describe, expect, it } from 'vitest';
import { isPasteChord, keyMessage, mouseMessage } from './browserInput';

const VIEWPORT = { width: 1280, height: 800 };
const CANVAS_RECT = { left: 10, top: 20, width: 1000, height: 500 };
const NO_MODIFIERS = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };

describe('browserInput', () => {
  it('maps a click on a letterboxed canvas to page CSS pixels', () => {
    // 1280×800 fits 1000×500 at 0.625: 800×500 drawn, 100px bars left and right.
    const click = { ...NO_MODIFIERS, button: 0, buttons: 1, detail: 1 };

    expect(
      mouseMessage(
        'down',
        { ...click, clientX: 10 + 100 + 400, clientY: 20 + 250 },
        CANVAS_RECT,
        VIEWPORT,
      ),
    ).toEqual({
      type: 'mouse',
      action: 'down',
      x: 640,
      y: 400,
      button: 'left',
      clickCount: 1,
      modifiers: 0,
    });
    expect(
      mouseMessage('down', { ...click, clientX: 10 + 100, clientY: 20 }, CANVAS_RECT, VIEWPORT),
    ).toMatchObject({ x: 0, y: 0 });
  });

  it('sends Meta editing chords as Ctrl from a Mac client and keeps paste local', () => {
    const metaA = { ...NO_MODIFIERS, metaKey: true, key: 'a', code: 'KeyA', keyCode: 65 };

    expect(keyMessage('down', metaA, true)).toEqual({
      type: 'key',
      action: 'down',
      key: 'a',
      code: 'KeyA',
      text: '',
      keyCode: 65,
      modifiers: 2,
    });
    expect(keyMessage('down', metaA, false)).toMatchObject({ modifiers: 4 });

    const metaV = { ...metaA, key: 'v', code: 'KeyV', keyCode: 86 };
    expect(isPasteChord(metaV, true)).toBe(true);
    expect(isPasteChord(metaV, false)).toBe(false);
  });
});
