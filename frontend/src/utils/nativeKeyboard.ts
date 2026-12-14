import { isMobileApp } from '@/utils/platform';

const RETRY_INTERVAL_MS = 250;
const MAX_RETRIES = 40;
const TEXT_FIELD_SELECTOR = 'input, textarea, select';

export interface KeyboardAck {
  type: 'ack';
  installed: boolean;
  reason: string;
}

export interface KeyboardDid {
  type: 'did';
  overlap: number;
}

export type NativeKeyboardEvent = KeyboardAck | KeyboardDid;

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        agentroveKeyboard?: { postMessage: (body: Record<string, never>) => void };
      };
    };
  }

  interface WindowEventMap {
    'agentrove-keyboard': CustomEvent<NativeKeyboardEvent>;
  }
}

let ack: KeyboardAck | null = null;
let overlap = 0;
const subscribers = new Set<() => void>();

export function isNativeKeyboardActive(): boolean {
  return ack?.installed === true;
}

export function subscribeNativeKeyboard(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

function sayHello(attempt: number) {
  const handler = window.webkit?.messageHandlers?.agentroveKeyboard;
  if (handler) {
    handler.postMessage({});
    return;
  }
  if (attempt < MAX_RETRIES) {
    setTimeout(() => sayHello(attempt + 1), RETRY_INTERVAL_MS);
  }
}

// Native pins the page scroll, which also stops WebKit revealing the focused field.
function revealFocusedField() {
  if (!isNativeKeyboardActive() || overlap <= 0) return;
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
  } else {
    overlap = detail.overlap;
    revealFocusedField();
  }
});

document.addEventListener('focusin', () => requestAnimationFrame(revealFocusedField));

if (isMobileApp()) sayHello(0);
