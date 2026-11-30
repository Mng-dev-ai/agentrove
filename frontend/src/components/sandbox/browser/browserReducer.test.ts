import { describe, expect, it } from 'vitest';
import {
  browserReducer,
  INITIAL_BROWSER_STATE,
  type BrowserAction,
  type BrowserServerState,
  type BrowserState,
} from './browserReducer';

const SERVER_STATE: BrowserServerState = {
  status: 'ready',
  install_progress: null,
  tabs: [{ id: 't1', url: 'http://localhost:3000/', title: 'App', active: true }],
  url: 'http://localhost:3000/',
  title: 'App',
  loading: false,
  viewport: { width: 1280, height: 800 },
  control: 'agent',
  agent_chat: { id: 'chat-1', title: 'Fix login' },
  dialog: null,
  error: null,
};

function run(actions: BrowserAction[]): BrowserState {
  return actions.reduce(browserReducer, INITIAL_BROWSER_STATE);
}

function stateMessage(overrides: Partial<BrowserServerState> = {}): BrowserAction {
  return { type: 'message', message: { type: 'state', ...SERVER_STATE, ...overrides } };
}

describe('browserReducer', () => {
  it('holds "taking control" until the takeover is acknowledged', () => {
    const taking = run([{ type: 'open' }, stateMessage(), { type: 'take_control' }]);
    expect(taking).toMatchObject({ phase: 'live', takingControl: true });

    // A state broadcast that still shows the agent does not end the wait.
    const stillTaking = browserReducer(taking, stateMessage({ loading: true }));
    expect(stillTaking).toMatchObject({ phase: 'live', takingControl: true });

    const acknowledged = browserReducer(stillTaking, {
      type: 'message',
      message: { type: 'control', control: 'user' },
    });
    expect(acknowledged).toMatchObject({
      phase: 'live',
      takingControl: false,
      server: { control: 'user' },
    });

    const userState = browserReducer(taking, stateMessage({ control: 'user' }));
    expect(userState).toMatchObject({ takingControl: false, server: { control: 'user' } });
  });

  it('tells the attach-time stopped state apart from a browser that stopped', () => {
    const attached = run([{ type: 'open' }, stateMessage({ status: 'stopped' })]);
    expect(attached).toMatchObject({ phase: 'live', hasRun: false });

    const stopped = [stateMessage({ status: 'starting' }), stateMessage({ status: 'stopped' })];
    expect(stopped.reduce(browserReducer, attached)).toMatchObject({ hasRun: true });
  });

  it.each([
    [4001, 'auth_failed'],
    [4004, 'sandbox_not_found'],
    [1006, 'unsupported_machine'],
  ])('maps close %i before the first state to %s', (code, reason) => {
    expect(run([{ type: 'open' }, { type: 'close', code }])).toEqual({ phase: 'closed', reason });
  });

  it('treats a close after a state as a disconnect', () => {
    expect(run([stateMessage(), { type: 'close', code: 1006 }])).toEqual({
      phase: 'closed',
      reason: 'disconnected',
    });
  });
});
