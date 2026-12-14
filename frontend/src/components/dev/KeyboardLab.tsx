import { useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/primitives/Button/Button';
import {
  getKeyboardAck,
  requestKeyboardMode,
  storedKeyboardMode,
  subscribeNativeKeyboard,
  type KeyboardMode,
} from '@/utils/nativeKeyboard';
import {
  clearKeyboardTrace,
  getKeyboardTransitions,
  isTraceOverlayEnabled,
  keyboardTraceJson,
  setTraceOverlayEnabled,
  subscribeKeyboardTrace,
} from '@/utils/keyboardTrace';
import styles from './KeyboardLab.module.scss';

const LAB_STORAGE_KEY = 'agentrove.keyboardLab';
const TAPS_TO_TOGGLE = 5;
const TAP_WINDOW_MS = 3000;
const MODES: KeyboardMode[] = ['off', 'resize', 'inset'];

function KeyboardLab() {
  const ack = useSyncExternalStore(subscribeNativeKeyboard, getKeyboardAck);
  const overlay = useSyncExternalStore(subscribeKeyboardTrace, isTraceOverlayEnabled);
  const transitions = useSyncExternalStore(subscribeKeyboardTrace, getKeyboardTransitions);
  const [selected, setSelected] = useState(storedKeyboardMode);
  const [fallbackJson, setFallbackJson] = useState<string | null>(null);

  const select = (mode: KeyboardMode) => {
    setSelected(mode);
    requestKeyboardMode(mode);
  };

  const copy = () => {
    const json = keyboardTraceJson();
    if (!navigator.clipboard) {
      setFallbackJson(json);
      return;
    }
    navigator.clipboard.writeText(json).then(
      () => setFallbackJson(null),
      () => setFallbackJson(json),
    );
  };

  return (
    <div className={styles.lab}>
      <div className={styles.row}>
        {MODES.map((mode) => (
          <Button
            key={mode}
            size="sm"
            variant={selected === mode ? 'primary' : 'outline'}
            onClick={() => select(mode)}
          >
            {mode}
          </Button>
        ))}
      </div>
      <div className={styles.ack}>
        {ack
          ? `ack: ${ack.mode} / installed ${String(ack.installed)} / ${ack.reason || '-'} / iOS ${ack.ios}`
          : 'ack: none yet'}
      </div>
      <div className={styles.row}>
        <Button size="sm" variant="outline" onClick={() => setTraceOverlayEnabled(!overlay)}>
          Trace overlay: {overlay ? 'on' : 'off'}
        </Button>
        <Button size="sm" variant="outline" onClick={clearKeyboardTrace}>
          Clear
        </Button>
        <Button size="sm" variant="outline" onClick={copy}>
          Copy trace JSON ({transitions.length})
        </Button>
      </div>
      {fallbackJson !== null && (
        <textarea
          className={styles.fallback}
          readOnly
          value={fallbackJson}
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
    </div>
  );
}

export function KeyboardLabSection() {
  const [open, setOpen] = useState(() => localStorage.getItem(LAB_STORAGE_KEY) === 'true');
  const taps = useRef<number[]>([]);

  const tap = () => {
    const now = Date.now();
    taps.current = [...taps.current.filter((time) => now - time < TAP_WINDOW_MS), now];
    if (taps.current.length < TAPS_TO_TOGGLE) return;
    taps.current = [];
    localStorage.setItem(LAB_STORAGE_KEY, String(!open));
    setOpen(!open);
  };

  return (
    <>
      {open && <KeyboardLab />}
      <div className={styles.footer} onClick={tap}>
        iOS app
      </div>
    </>
  );
}
