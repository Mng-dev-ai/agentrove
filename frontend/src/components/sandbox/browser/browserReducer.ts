// Mirrors backend WS_CLOSE_* codes in app/constants.py
export const WS_CLOSE_AUTH_FAILED = 4001;
export const WS_CLOSE_SANDBOX_NOT_FOUND = 4004;

export const INITIAL_BROWSER_STATE: BrowserState = { phase: 'connecting' };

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

export interface BrowserErrorBody {
  code: string;
  message: string;
}

export type CookiesResultMessage =
  | { type: 'cookies_result'; id: string | null; error: BrowserErrorBody }
  | { type: 'cookies_result'; id: string; stored: number; dropped: number[] }
  | { type: 'cookies_result'; id: string };

export interface BrowserServerState {
  status: 'installing' | 'starting' | 'ready' | 'stopped' | 'unavailable';
  install_progress: number | null;
  tabs: BrowserTab[];
  url: string;
  loading: boolean;
  viewport: BrowserViewport;
  control: BrowserControl;
  agent_chat: { title: string } | null;
  dialog: BrowserDialog | null;
  error: BrowserErrorBody | null;
  cookie_import?: boolean;
}

export type BrowserServerMessage =
  | ({ type: 'state' } & BrowserServerState)
  | { type: 'error'; code: string; message: string }
  | { type: 'ping' }
  | CookiesResultMessage;

export type BrowserCloseReason =
  | 'auth_failed'
  | 'sandbox_not_found'
  | 'unsupported_machine'
  | 'disconnected';

export type BrowserState =
  | { phase: 'connecting' }
  // hasRun: the browser left `stopped` since connect or Reset, so a later `stopped` is a real stop.
  | { phase: 'live'; server: BrowserServerState; hasRun: boolean }
  | { phase: 'closed'; reason: BrowserCloseReason };

export type BrowserAction =
  | { type: 'connect' }
  | { type: 'message'; message: BrowserServerMessage }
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
    return {
      phase: 'live',
      server: message,
      hasRun: (state.phase === 'live' && state.hasRun) || message.status !== 'stopped',
    };
  }
  return state;
}

export function browserReducer(state: BrowserState, action: BrowserAction): BrowserState {
  switch (action.type) {
    case 'connect':
      return INITIAL_BROWSER_STATE;
    case 'message':
      return applyMessage(state, action.message);
    case 'reset':
      return state.phase === 'live' ? { ...state, hasRun: false } : state;
    case 'close':
      return { phase: 'closed', reason: closeReason(action.code, state.phase === 'live') };
    case 'fail':
      return { phase: 'closed', reason: action.reason };
  }
}
