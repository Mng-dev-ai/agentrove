import type { BrowserViewport } from './browserReducer';

// CDP Input modifier bitmask.
const MODIFIER_ALT = 1;
const MODIFIER_CTRL = 2;
const MODIFIER_META = 4;
const MODIFIER_SHIFT = 8;

// The remote browser runs on Linux, where these editing shortcuts use Ctrl.
// ⌘V is absent: the paste chord stays local so the page gets this machine's clipboard.
const MAC_META_TO_CTRL_CODES = new Set(['KeyA', 'KeyC', 'KeyX', 'KeyZ', 'KeyY']);

const MOUSE_BUTTONS = ['left', 'middle', 'right'] as const;

const WHEEL_LINE_PX = 16;

const MOMENTUM_DECAY_MS = 325;

// CSS px per ms.
const MOMENTUM_MIN_SPEED = 0.05;

// The server's MouseMessage schema caps clickCount; a larger one is dropped silently.
const MAX_CLICK_COUNT = 3;

type MouseButton = (typeof MOUSE_BUTTONS)[number] | 'none';

export type WheelInputMessage = {
  type: 'wheel';
  x: number;
  y: number;
  dx: number;
  dy: number;
  modifiers: number;
};

export interface Velocity {
  x: number;
  y: number;
}

export type BrowserInputMessage =
  | {
      type: 'mouse';
      action: 'move' | 'down' | 'up';
      x: number;
      y: number;
      button: MouseButton;
      clickCount: number;
      modifiers: number;
    }
  | WheelInputMessage
  | {
      type: 'key';
      action: 'down' | 'up';
      key: string;
      code: string;
      text: string;
      keyCode: number;
      modifiers: number;
    }
  | { type: 'text'; text: string };

export interface ImportCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  expires?: number;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export type CookiesRequest =
  | { type: 'cookies_import'; id: string; cookies: ImportCookie[] }
  | { type: 'cookies_clear'; id: string };

export type BrowserClientMessage =
  | BrowserInputMessage
  | { type: 'auth'; token: string }
  | {
      type: 'view';
      width: number;
      height: number;
      visible: boolean;
      auto: boolean;
      max_in_flight: number;
    }
  | { type: 'frame_ack' }
  | { type: 'navigate'; url: string }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'reload' }
  | { type: 'tab_select'; tab: string }
  | { type: 'tab_close'; tab: string }
  | { type: 'tab_new' }
  | { type: 'dialog'; accept: boolean; text?: string }
  | { type: 'take_control' }
  | { type: 'release' }
  | { type: 'reset' }
  | { type: 'stop' }
  | CookiesRequest;

interface ModifierKeys {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

interface PointerInput extends ModifierKeys {
  clientX: number;
  clientY: number;
}

interface MouseInput extends PointerInput {
  button: number;
  buttons: number;
  detail: number;
}

interface WheelInput extends PointerInput {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
}

interface KeyInput extends ModifierKeys {
  key: string;
  code: string;
  keyCode: number;
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function letterbox(width: number, height: number, viewport: BrowserViewport) {
  const scale = Math.min(width / viewport.width, height / viewport.height);
  return {
    scale,
    offsetX: (width - viewport.width * scale) / 2,
    offsetY: (height - viewport.height * scale) / 2,
  };
}

function clamp(value: number, max: number): number {
  return Math.min(Math.max(value, 0), max);
}

export function toPagePoint(
  clientX: number,
  clientY: number,
  rect: Rect,
  viewport: BrowserViewport,
): { x: number; y: number } {
  const { scale, offsetX, offsetY } = letterbox(rect.width, rect.height, viewport);
  return {
    x: Math.round(clamp((clientX - rect.left - offsetX) / scale, viewport.width)),
    y: Math.round(clamp((clientY - rect.top - offsetY) / scale, viewport.height)),
  };
}

function modifierMask(e: ModifierKeys): number {
  return (
    (e.altKey ? MODIFIER_ALT : 0) |
    (e.ctrlKey ? MODIFIER_CTRL : 0) |
    (e.metaKey ? MODIFIER_META : 0) |
    (e.shiftKey ? MODIFIER_SHIFT : 0)
  );
}

function heldButton(buttons: number): MouseButton {
  if (buttons & 1) return 'left';
  if (buttons & 2) return 'right';
  if (buttons & 4) return 'middle';
  return 'none';
}

export function mouseMessage(
  action: 'move' | 'down' | 'up',
  e: MouseInput,
  rect: Rect,
  viewport: BrowserViewport,
): BrowserInputMessage {
  return {
    type: 'mouse',
    action,
    ...toPagePoint(e.clientX, e.clientY, rect, viewport),
    button: action === 'move' ? heldButton(e.buttons) : (MOUSE_BUTTONS[e.button] ?? 'none'),
    clickCount: action === 'move' ? 0 : Math.min(e.detail, MAX_CLICK_COUNT),
    modifiers: modifierMask(e),
  };
}

export function wheelMessage(
  e: WheelInput,
  rect: Rect,
  viewport: BrowserViewport,
): WheelInputMessage {
  const unit = e.deltaMode === 1 ? WHEEL_LINE_PX : e.deltaMode === 2 ? viewport.height : 1;
  return {
    type: 'wheel',
    ...toPagePoint(e.clientX, e.clientY, rect, viewport),
    dx: e.deltaX * unit,
    dy: e.deltaY * unit,
    modifiers: modifierMask(e),
  };
}

// The finger drags the content, so the wheel goes the opposite way, in remote page pixels.
export function touchScrollMessage(
  clientX: number,
  clientY: number,
  dx: number,
  dy: number,
  rect: Rect,
  viewport: BrowserViewport,
): WheelInputMessage {
  const { scale } = letterbox(rect.width, rect.height, viewport);
  return {
    type: 'wheel',
    ...toPagePoint(clientX, clientY, rect, viewport),
    dx: -dx / scale,
    dy: -dy / scale,
    modifiers: 0,
  };
}

export function momentumStep(velocity: Velocity, elapsedMs: number): Velocity | null {
  const decay = Math.exp(-elapsedMs / MOMENTUM_DECAY_MS);
  const next = { x: velocity.x * decay, y: velocity.y * decay };
  return Math.hypot(next.x, next.y) < MOMENTUM_MIN_SPEED ? null : next;
}

export function isPasteChord(e: KeyInput, isMacClient: boolean): boolean {
  return e.code === 'KeyV' && (isMacClient ? e.metaKey : e.ctrlKey) && !e.altKey;
}

export function keyMessage(
  action: 'down' | 'up',
  e: KeyInput,
  isMacClient: boolean,
): BrowserInputMessage {
  const metaAsCtrl = isMacClient && e.metaKey && MAC_META_TO_CTRL_CODES.has(e.code);
  const modifiers = metaAsCtrl
    ? (modifierMask(e) & ~MODIFIER_META) | MODIFIER_CTRL
    : modifierMask(e);
  const printable = !(modifiers & (MODIFIER_CTRL | MODIFIER_META));
  const text = !printable ? '' : e.key.length === 1 ? e.key : e.key === 'Enter' ? '\r' : '';
  return { type: 'key', action, key: e.key, code: e.code, text, keyCode: e.keyCode, modifiers };
}
