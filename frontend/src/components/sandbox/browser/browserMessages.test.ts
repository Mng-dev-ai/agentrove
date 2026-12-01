import { describe, expect, it } from 'vitest';
import {
  WS_CLOSE_AUTH_FAILED,
  WS_CLOSE_INVALID_CWD,
  WS_CLOSE_SANDBOX_NOT_FOUND,
} from '@/config/constants';
import browserMessages from '@/test/browserMessages.json';
import { keyMessage, mouseMessage, wheelMessage } from './browserInput';
import { browserReducer, INITIAL_BROWSER_STATE, type BrowserServerMessage } from './browserReducer';

const VIEWPORT = { width: 1280, height: 800 };
const CANVAS_RECT = { left: 0, top: 0, ...VIEWPORT };
const POINTER = {
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  clientX: 640,
  clientY: 400,
};
// Parsed the way useBrowserSocket parses a text frame.
const SERVER_MESSAGES: BrowserServerMessage[] = JSON.parse(JSON.stringify(browserMessages.server));

function clientEntry(type: string) {
  return browserMessages.client.find((entry) => entry.type === type);
}

describe('browserMessages.json', () => {
  it('matches what the input builders send', () => {
    expect(
      mouseMessage('down', { ...POINTER, button: 0, buttons: 1, detail: 5 }, CANVAS_RECT, VIEWPORT),
    ).toEqual(clientEntry('mouse'));
    expect(
      wheelMessage({ ...POINTER, deltaX: 0, deltaY: 3, deltaMode: 1 }, CANVAS_RECT, VIEWPORT),
    ).toEqual(clientEntry('wheel'));
    expect(keyMessage('down', { ...POINTER, key: 'a', code: 'KeyA', keyCode: 65 }, false)).toEqual(
      clientEntry('key'),
    );
  });

  it.each(SERVER_MESSAGES.filter((message) => message.type === 'state'))(
    'reduces the $status state to a live browser',
    (message) => {
      expect(browserReducer(INITIAL_BROWSER_STATE, { type: 'message', message })).toMatchObject({
        phase: 'live',
        server: message,
      });
    },
  );

  it('holds the close codes the backend sends', () => {
    expect(browserMessages.closeCodes).toMatchObject({
      WS_CLOSE_AUTH_FAILED,
      WS_CLOSE_SANDBOX_NOT_FOUND,
      WS_CLOSE_INVALID_CWD,
    });
  });
});
