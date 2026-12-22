// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { modelService } from '@/services/modelService';
import { settingsService } from '@/services/settingsService';
import { workspaceService } from '@/services/workspaceService';
import { useLaunchGateStore } from '@/store/launchGateStore';
import type { Chat } from '@/types/chat.types';
import {
  PaneSessionPanel,
  PaneSessionPanelSlot,
  SessionPanelSlotsProvider,
} from './PaneSessionPanel';

vi.mock('./SessionPanel', () => ({ SessionPanel: () => null }));

const CHAT = { id: 'chat-1', workspace_id: 'workspace' } as Chat;

afterEach(() => {
  vi.restoreAllMocks();
  useLaunchGateStore.setState({ settled: true });
});

it.each([
  { width: 1400, requests: 1 },
  { width: 390, requests: 0 },
])('at $width px, a panel opened while the launch is held requests: $requests', (row) => {
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(row.width);
  const unanswered = () => new Promise<never>(() => {});
  const getModels = vi.spyOn(modelService, 'getModels').mockImplementation(unanswered);
  const getSettings = vi.spyOn(settingsService, 'getSettings').mockImplementation(unanswered);
  vi.spyOn(workspaceService, 'listWorkspaces').mockImplementation(unanswered);
  useLaunchGateStore.setState({ settled: false });
  const client = new QueryClient();
  const pane = (open: boolean) => (
    <QueryClientProvider client={client}>
      <SessionPanelSlotsProvider>
        <PaneSessionPanel agentTile="agent:primary" chat={CHAT} />
        {open && <PaneSessionPanelSlot agentTile="agent:primary" headed={false} />}
      </SessionPanelSlotsProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(pane(false));
  expect(getModels).not.toHaveBeenCalled();

  rerender(pane(true));
  expect(getModels).toHaveBeenCalledTimes(row.requests);
  expect(getSettings).toHaveBeenCalledTimes(row.requests);
});
