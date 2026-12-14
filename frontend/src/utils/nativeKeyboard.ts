import { isMobileApp } from '@/utils/platform';

const MODE_STORAGE_KEY = 'agentrove.keyboardMode';
const RETRY_INTERVAL_MS = 250;
const MAX_RETRIES = 40;
const KEYBOARD_MODES = ['off', 'resize', 'inset'] as const;
const TEXT_FIELD_SELECTOR = 'input, textarea, select';

export type KeyboardMode = (typeof KEYBOARD_MODES)[number];

export interface KeyboardAck {
  type: 'ack';
  mode: KeyboardMode;
  requested: KeyboardMode;
  installed: boolean;
  reason: string;
  ios: string;
}

interface KeyboardDiagnostics {
  tid: number;
  clamps: number;
  maxOffsetY: number;
  offsetY: number;
  endFrame: number[];
}

export interface KeyboardWill extends KeyboardDiagnostics {
  type: 'will';
  mode: KeyboardMode;
  nativeMs: number;
  overlap: number;
  durationMs: number;
  changed: boolean;
  hiding: boolean;
}

export interface KeyboardDid extends KeyboardDiagnostics {
  type: 'did';
  mode: KeyboardMode;
  nativeMs: number;
  overlap: number;
  changed: boolean;
}

export type NativeKeyboardEvent = KeyboardAck | KeyboardWill | KeyboardDid;

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        agentroveKeyboard?: { postMessage: (body: { mode: KeyboardMode }) => void };
      };
    };
  }

  interface WindowEventMap {
    'agentrove-keyboard': CustomEvent<NativeKeyboardEvent>;
  }
}

let ack: KeyboardAck | null = null;
let overlap = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const subscribers = new Set<() => void>();

export function getKeyboardAck(): KeyboardAck | null {
  return ack;
}

export function isNativeKeyboardActive(): boolean {
  return ack?.installed === true && ack.mode !== 'off';
}

export function subscribeNativeKeyboard(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

export function storedKeyboardMode(): KeyboardMode {
  const stored = localStorage.getItem(MODE_STORAGE_KEY);
  return KEYBOARD_MODES.find((mode) => mode === stored) ?? 'off';
}

function postMode(mode: KeyboardMode, attempt: number) {
  const handler = window.webkit?.messageHandlers?.agentroveKeyboard;
  if (handler) {
    handler.postMessage({ mode });
    return;
  }
  if (attempt < MAX_RETRIES) {
    retryTimer = setTimeout(() => postMode(mode, attempt + 1), RETRY_INTERVAL_MS);
  }
}

export function requestKeyboardMode(mode: KeyboardMode) {
  localStorage.setItem(MODE_STORAGE_KEY, mode);
  clearTimeout(retryTimer);
  postMode(mode, 0);
}

// In inset mode native pins the page scroll, which also stops WebKit revealing the field.
function revealFocusedField() {
  if (ack?.installed !== true || ack.mode !== 'inset' || overlap <= 0) return;
  const field = document.activeElement;
  if (!(field instanceof HTMLElement)) return;
  if (!field.matches(TEXT_FIELD_SELECTOR) && !field.isContentEditable) return;
  if (field.getBoundingClientRect().bottom > document.documentElement.clientHeight - overlap) {
    field.scrollIntoView({ block: 'nearest' });
  }
}

window.addEventListener('agentrove-keyboard', (event) => {
  const detail = event.detail;
  if (detail.type === 'ack') {
    ack = detail;
    subscribers.forEach((listener) => listener());
  } else if (detail.type === 'did') {
    overlap = detail.overlap;
    revealFocusedField();
  }
});

document.addEventListener('focusin', () => requestAnimationFrame(revealFocusedField));

if (isMobileApp()) postMode(storedKeyboardMode(), 0);
