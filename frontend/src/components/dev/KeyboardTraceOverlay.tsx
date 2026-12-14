import { useSyncExternalStore } from 'react';
import {
  getKeyboardTransitions,
  isTraceOverlayEnabled,
  subscribeKeyboardTrace,
  summarizeTransition,
  type KeyboardTransition,
} from '@/utils/keyboardTrace';
import styles from './KeyboardTraceOverlay.module.scss';

const VISIBLE_TRANSITIONS = 3;

function round(value: number | null): string {
  return value === null ? '-' : String(Math.round(value));
}

function describe(transition: KeyboardTransition): string {
  const summary = summarizeTransition(transition);
  return [
    `#${transition.tid} ${transition.mode} ${transition.opening ? 'open' : 'close'}`,
    `ov ${round(transition.overlap)} ${round(transition.durationMs)}ms`,
    `js ${round(transition.jsDelay)}`,
    `hdr ${round(summary.headerMove)}`,
    `gap ${round(summary.gapMin)}..${round(summary.gapMax)}`,
    `off ${round(summary.nativeOffset)} cl ${summary.clamps}`,
    `vv ${transition.viewportResizes}/${transition.viewportScrolls}`,
    transition.superseded ? 'sup' : '',
  ].join(' | ');
}

export function KeyboardTraceOverlay() {
  const enabled = useSyncExternalStore(subscribeKeyboardTrace, isTraceOverlayEnabled);
  const transitions = useSyncExternalStore(subscribeKeyboardTrace, getKeyboardTransitions);
  if (!enabled) return null;
  return (
    <div className={styles.overlay} aria-hidden="true">
      {transitions.slice(-VISIBLE_TRANSITIONS).map((transition) => (
        <div key={transition.tid}>{describe(transition)}</div>
      ))}
    </div>
  );
}
