import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { isTouchOnlyDevice } from '@/utils/platform';

type AnyKeyboardEvent = ReactKeyboardEvent | KeyboardEvent;

// WebKit can send the candidate-confirming Enter after compositionend, as keyCode 229
export const isImeComposing = (event: AnyKeyboardEvent): boolean =>
  ('nativeEvent' in event ? event.nativeEvent.isComposing : event.isComposing) ||
  event.keyCode === 229;

export const isSubmitEnter = (event: AnyKeyboardEvent): boolean =>
  !isImeComposing(event) &&
  event.key === 'Enter' &&
  !event.shiftKey &&
  (event.metaKey || event.ctrlKey || !isTouchOnlyDevice());
