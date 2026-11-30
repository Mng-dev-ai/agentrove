// Mirrors backend WS_CLOSE_* codes in app/constants.py
export const WS_CLOSE_AUTH_FAILED = 4001;
export const WS_CLOSE_SANDBOX_NOT_FOUND = 4004;

export const INITIAL_BROWSER_STATE: BrowserState = { phase: 'connecting', open: false };

export type BrowserControl = 'idle' | 'agent' | 'user';

export interface BrowserTab {
  id: string;
  url: string;
  title: string;
  active: boolean;
}

export interface BrowserViewport {
  width: number;
  height: number;
}

export interface BrowserDialog {
  kind: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  default: string;
}

export interface BrowserServerState {
  status: 'installing' | 'starting' | 'ready' | 'stopped' | 'unavailable';
  install_progress: number | null;
  tabs: BrowserTab[];
  url: string;
  title: string;
  loading: boolean;
  viewport: BrowserViewport;
  control: BrowserControl;
  agent_chat: { id: string; title: string } | null;
  dialog: BrowserDialog | null;
  error: { code: string; message: string } | null;
}

export type BrowserServerMessage =
  | ({ type: 'state' } & BrowserServerState)
  | { type: 'control'; control: BrowserControl }
  | { type: 'error'; code: string; message: string }
  | { type: 'ping' };

export type BrowserCloseReason =
  | 'auth_failed'
  | 'sandbox_not_found'
  | 'unsupported_machine'
  | 'disconnected';

export type BrowserState =
  | { phase: 'connecting'; open: boolean }
  // hasRun: the browser left `stopped` since connect or Reset, so a later `stopped` is a real stop.
  | { phase: 'live'; server: BrowserServerState; takingControl: boolean; hasRun: boolean }
  | { phase: 'closed'; reason: BrowserCloseReason };

export type BrowserAction =
  | { type: 'connect' }
  | { type: 'open' }
  | { type: 'message'; message: BrowserServerMessage }
  | { type: 'take_control' }
  | { type: 'reset' }
  | { type: 'close'; code: number }
  | { type: 'fail'; reason: BrowserCloseReason };

function closeReason(code: number, hadState: boolean): BrowserCloseReason {
  if (code === WS_CLOSE_AUTH_FAILED) return 'auth_failed';
  if (code === WS_CLOSE_SANDBOX_NOT_FOUND) return 'sandbox_not_found';
  // A backend without the browser route rejects the upgrade before any state.
  return hadState ? 'disconnected' : 'unsupported_machine';
}

function applyMessage(state: BrowserState, message: BrowserServerMessage): BrowserState {
  if (message.type === 'state') {
    const live = state.phase === 'live' ? state : null;
    return {
      phase: 'live',
      server: message,
      takingControl: !!live?.takingControl && message.control !== 'user',
      hasRun: !!live?.hasRun || message.status !== 'stopped',
    };
  }
  if (message.type === 'control' && state.phase === 'live') {
    return {
      ...state,
      server: { ...state.server, control: message.control },
      takingControl: false,
    };
  }
  return state;
}

export function browserReducer(state: BrowserState, action: BrowserAction): BrowserState {
  switch (action.type) {
    case 'connect':
      return INITIAL_BROWSER_STATE;
    case 'open':
      return state.phase === 'connecting' ? { phase: 'connecting', open: true } : state;
    case 'message':
      return applyMessage(state, action.message);
    case 'take_control':
      return state.phase === 'live' ? { ...state, takingControl: true } : state;
    case 'reset':
      return state.phase === 'live' ? { ...state, hasRun: false } : state;
    case 'close':
      return { phase: 'closed', reason: closeReason(action.code, state.phase === 'live') };
    case 'fail':
      return { phase: 'closed', reason: action.reason };
  }
}
