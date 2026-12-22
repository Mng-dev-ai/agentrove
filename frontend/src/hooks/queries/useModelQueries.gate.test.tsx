// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { modelService } from '@/services/modelService';
import { useLaunchGateStore } from '@/store/launchGateStore';
import { useMachinesModelMaps, useModelsQuery } from './useModelQueries';

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

afterEach(() => {
  vi.restoreAllMocks();
  useLaunchGateStore.setState({ settled: true });
});

it.each([
  { name: 'useModelsQuery', useHook: () => useModelsQuery() },
  { name: 'useMachinesModelMaps', useHook: () => useMachinesModelMaps(true) },
])('$name requests the models only once the launch settles', ({ useHook }) => {
  const getModels = vi.spyOn(modelService, 'getModels').mockReturnValue(new Promise(() => {}));
  useLaunchGateStore.setState({ settled: false });
  renderHook<unknown, unknown>(useHook, { wrapper });
  expect(getModels).not.toHaveBeenCalled();

  act(() => useLaunchGateStore.getState().release());
  expect(getModels).toHaveBeenCalledTimes(1);
});
