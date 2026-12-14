const TEXT_FIELD_SELECTOR = 'input, textarea, select';

declare global {
  interface WindowEventMap {
    'agentrove-keyboard': CustomEvent<{ overlap: number }>;
  }
}

let overlap = 0;

// The iOS app pins the page scroll, which also stops WebKit revealing the focused field.
function revealFocusedField() {
  if (overlap <= 0) return;
  const field = document.activeElement;
  if (!(field instanceof HTMLElement)) return;
  if (!field.matches(TEXT_FIELD_SELECTOR) && !field.isContentEditable) return;
  if (field.getBoundingClientRect().bottom > document.documentElement.clientHeight - overlap) {
    field.scrollIntoView({ block: 'nearest' });
  }
}

export function listenForNativeKeyboard() {
  window.addEventListener('agentrove-keyboard', (event) => {
    overlap = event.detail.overlap;
    revealFocusedField();
  });
  document.addEventListener('focusin', () => requestAnimationFrame(revealFocusedField));
}
