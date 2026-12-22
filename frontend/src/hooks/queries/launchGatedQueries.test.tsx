// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inboxService } from '@/services/inboxService';
import { instanceService } from '@/services/instanceService';
import { useAuthStore } from '@/store/authStore';
import { useLaunchGateStore } from '@/store/launchGateStore';
import { useMachineStore } from '@/store/machineStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { useInboxAcrossMachines } from './useInboxQueries';
import { useMachineCapability, useOutsideFilesSupport, useUploadLimits } from './useMachineQueries';

const REMOTE_ID = 'vps';

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

beforeEach(() => {
  useAuthStore.setState({ isAuthenticated: true });
  useMachineStore.setState({
    machines: [{ id: REMOTE_ID, name: 'VPS', url: 'https://vps.test', pairing: null }],
    connections: { [REMOTE_ID]: { status: 'online' } },
  });
  useLaunchGateStore.setState({ settled: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  useAuthStore.setState({ isAuthenticated: false });
  useMachineStore.setState({ machines: [], connections: {} });
  useLaunchGateStore.setState({ settled: true });
});

it('requests the inboxes only once the launch settles', () => {
  const listInbox = vi.spyOn(inboxService, 'listInbox').mockReturnValue(new Promise(() => {}));
  renderHook(() => useInboxAcrossMachines(), { wrapper });
  expect(listInbox).not.toHaveBeenCalled();

  act(() => useLaunchGateStore.getState().release());
  expect(listInbox).toHaveBeenCalledTimes(2);
});

it.each([
  { name: 'useUploadLimits', useHook: () => useUploadLimits(LOCAL_MACHINE_ID) },
  {
    name: 'useMachineCapability',
    useHook: () => useMachineCapability(LOCAL_MACHINE_ID, 'chat_archive'),
  },
  { name: 'useOutsideFilesSupport', useHook: () => useOutsideFilesSupport(LOCAL_MACHINE_ID) },
])('$name requests /instance only once the launch settles', ({ useHook }) => {
  const getInstance = vi
    .spyOn(instanceService, 'getInstance')
    .mockReturnValue(new Promise(() => {}));
  renderHook<unknown, unknown>(useHook, { wrapper });
  expect(getInstance).not.toHaveBeenCalled();

  act(() => useLaunchGateStore.getState().release());
  expect(getInstance).toHaveBeenCalledTimes(1);
});
