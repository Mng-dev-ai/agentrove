import { describe, expect, it, vi } from 'vitest';
import fixture from '../../src-tauri/fixtures/desktop_update_state.json';
import { attachDesktopUpdate } from '@/services/desktopUpdateService';
import type { DesktopUpdateState } from '@/store/updateStore';
import { DESKTOP_UPDATE_STATE_KEYS } from '@/test/fixtures';

const { listen, invoke } = vi.hoisted(() => ({
  listen: vi.fn(async () => () => {}),
  invoke: vi.fn(async () => undefined),
}));

vi.mock('@tauri-apps/api/event', () => ({ listen }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const FIXTURE_STATES = fixture.states as DesktopUpdateState[];

describe('desktop update state fixture', () => {
  it('has an entry for exactly the statuses in the DesktopUpdateState union', () => {
    expect([...new Set(FIXTURE_STATES.map((state) => state.status))].sort()).toEqual(
      Object.keys(DESKTOP_UPDATE_STATE_KEYS).sort(),
    );
  });

  it.each(FIXTURE_STATES)('carries exactly the keys of a $status state', (state) => {
    expect(Object.keys(state)).toEqual(Object.keys(DESKTOP_UPDATE_STATE_KEYS[state.status]));
  });

  it('covers downloading with a known and an unknown total', () => {
    const totals = FIXTURE_STATES.flatMap((state) =>
      state.status === 'downloading' ? [state.totalBytes] : [],
    );
    expect(totals.some((total) => typeof total === 'number')).toBe(true);
    expect(totals).toContain(null);
  });

  it('subscribes to the fixture event', async () => {
    await attachDesktopUpdate();
    expect(listen).toHaveBeenCalledWith(fixture.event, expect.any(Function));
  });
});
