import { isMobileApp } from '@/utils/platform';
import {
  getKeyboardAck,
  type KeyboardDid,
  type KeyboardMode,
  type KeyboardWill,
} from '@/utils/nativeKeyboard';

const MAX_TRANSITIONS = 10;
const MAX_SAMPLES = 120;
const SETTLE_MS = 300;
const OVERLAY_STORAGE_KEY = 'agentrove.keyboardTraceOverlay';
const TEXT_FIELD_SELECTOR = 'input, textarea, select, [contenteditable="true"]';

export interface TraceSample {
  kind: 'focusin' | 'focusout' | 'event' | 'frame';
  t: number;
  titleBarTop: number | null;
  mainTop: number | null;
  composerTop: number | null;
  composerBottom: number | null;
  composerPaddingBottom: string | null;
  lastMessageBottom: number | null;
  scrollerTop: number | null;
  scrollY: number;
  innerHeight: number;
  viewportHeight: number | null;
  viewportOffsetTop: number | null;
  shellHeight: number | null;
  keyboardInset: string;
}

export interface KeyboardTransition {
  tid: number;
  mode: KeyboardMode;
  opening: boolean;
  overlap: number;
  durationMs: number;
  jsDelay: number;
  baseline: TraceSample | null;
  samples: TraceSample[];
  will: KeyboardWill;
  did: KeyboardDid | null;
  superseded: boolean;
  viewportResizes: number;
  viewportScrolls: number;
}

export interface TransitionSummary {
  headerMove: number;
  gapMin: number | null;
  gapMax: number | null;
  nativeOffset: number;
  clamps: number;
}

let transitions: KeyboardTransition[] = [];
let active: KeyboardTransition | null = null;
let activeFrame = 0;
let focusBaseline: TraceSample | null = null;
let overlayEnabled = localStorage.getItem(OVERLAY_STORAGE_KEY) === 'true';
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((listener) => listener());
}

export function subscribeKeyboardTrace(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getKeyboardTransitions(): KeyboardTransition[] {
  return transitions;
}

export function isTraceOverlayEnabled(): boolean {
  return overlayEnabled;
}

export function setTraceOverlayEnabled(enabled: boolean) {
  overlayEnabled = enabled;
  localStorage.setItem(OVERLAY_STORAGE_KEY, String(enabled));
  notify();
}

export function clearKeyboardTrace() {
  transitions = [];
  notify();
}

export function keyboardTraceJson(): string {
  return JSON.stringify({ ack: getKeyboardAck(), transitions }, null, 2);
}

function top(element: Element | null): number | null {
  return element ? element.getBoundingClientRect().top : null;
}

function takeSample(kind: TraceSample['kind'], nativeMs: number): TraceSample {
  const titleBar = document.querySelector('[class*="_title-bar_"]');
  const main = document.getElementById('main-content');
  const composer = document.querySelector('[class*="_composer-surface_"]');
  const scroller =
    composer?.closest('[class*="_conversation_"]')?.querySelector('[class*="_scroller_"]') ?? null;
  const messages = scroller?.querySelectorAll('[data-message-id]');
  const lastMessage =
    messages && messages.length > 0
      ? messages[messages.length - 1]
      : (scroller?.firstElementChild?.lastElementChild ?? null);
  const composerRect = composer?.getBoundingClientRect();
  const viewport = window.visualViewport;
  return {
    kind,
    t: Date.now() - nativeMs,
    titleBarTop: top(titleBar),
    mainTop: top(main),
    composerTop: composerRect ? composerRect.top : null,
    composerBottom: composerRect ? composerRect.bottom : null,
    composerPaddingBottom: composer ? getComputedStyle(composer).paddingBottom : null,
    lastMessageBottom: lastMessage ? lastMessage.getBoundingClientRect().bottom : null,
    scrollerTop: scroller ? scroller.scrollTop : null,
    scrollY: window.scrollY,
    innerHeight: window.innerHeight,
    viewportHeight: viewport ? viewport.height : null,
    viewportOffsetTop: viewport ? viewport.offsetTop : null,
    shellHeight: main?.parentElement?.parentElement?.getBoundingClientRect().height ?? null,
    keyboardInset: getComputedStyle(document.documentElement)
      .getPropertyValue('--keyboard-inset')
      .trim(),
  };
}

export function summarizeTransition(transition: KeyboardTransition): TransitionSummary {
  const reference = transition.baseline ?? transition.samples[0];
  let headerMove = 0;
  let gapMin: number | null = null;
  let gapMax: number | null = null;
  for (const sample of transition.samples) {
    if (reference?.titleBarTop != null && sample.titleBarTop != null) {
      headerMove = Math.max(headerMove, Math.abs(sample.titleBarTop - reference.titleBarTop));
    }
    if (sample.composerTop != null && sample.lastMessageBottom != null) {
      const gap = sample.composerTop - sample.lastMessageBottom;
      gapMin = gapMin === null ? gap : Math.min(gapMin, gap);
      gapMax = gapMax === null ? gap : Math.max(gapMax, gap);
    }
  }
  const { will, did } = transition;
  return {
    headerMove,
    gapMin,
    gapMax,
    nativeOffset: Math.max(
      Math.abs(will.offsetY),
      did ? Math.max(did.maxOffsetY, Math.abs(did.offsetY)) : 0,
    ),
    clamps: did ? did.clamps : will.clamps,
  };
}

function finishActive(superseded: boolean) {
  if (!active) return;
  cancelAnimationFrame(activeFrame);
  active.superseded = superseded;
  active = null;
  transitions = [...transitions];
  notify();
}

function sampleFrame() {
  if (!active) return;
  const transition = active;
  transition.samples.push(takeSample('frame', transition.will.nativeMs));
  const elapsed = Date.now() - transition.will.nativeMs;
  if (
    transition.samples.length >= MAX_SAMPLES ||
    elapsed > transition.durationMs + SETTLE_MS + transition.jsDelay
  ) {
    finishActive(false);
    return;
  }
  activeFrame = requestAnimationFrame(sampleFrame);
}

function startTransition(will: KeyboardWill) {
  finishActive(true);
  const transition: KeyboardTransition = {
    tid: will.tid,
    mode: will.mode,
    opening: will.overlap > 0,
    overlap: will.overlap,
    durationMs: will.durationMs,
    jsDelay: Date.now() - will.nativeMs,
    baseline: focusBaseline,
    samples: [takeSample('event', will.nativeMs)],
    will,
    did: null,
    superseded: false,
    viewportResizes: 0,
    viewportScrolls: 0,
  };
  transitions = [...transitions, transition].slice(-MAX_TRANSITIONS);
  active = transition;
  activeFrame = requestAnimationFrame(sampleFrame);
  notify();
}

function attachDid(did: KeyboardDid) {
  const transition = transitions.find((item) => item.tid === did.tid && item.did === null);
  if (!transition) return;
  transition.did = did;
  transitions = [...transitions];
  notify();
}

function onFocusChange(event: FocusEvent) {
  if (!(event.target instanceof Element) || !event.target.matches(TEXT_FIELD_SELECTOR)) return;
  focusBaseline = takeSample(event.type === 'focusin' ? 'focusin' : 'focusout', Date.now());
}

function countViewport(event: Event) {
  if (!active) return;
  if (event.type === 'resize') active.viewportResizes += 1;
  else active.viewportScrolls += 1;
}

if (isMobileApp()) {
  window.addEventListener('agentrove-keyboard', (event) => {
    const detail = event.detail;
    if (detail.type === 'will' && detail.changed) startTransition(detail);
    else if (detail.type === 'did') attachDid(detail);
  });
  document.addEventListener('focusin', onFocusChange);
  document.addEventListener('focusout', onFocusChange);
  window.visualViewport?.addEventListener('resize', countViewport);
  window.visualViewport?.addEventListener('scroll', countViewport);
}
