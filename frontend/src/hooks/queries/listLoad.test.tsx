// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { queryClient as productionClient } from '@/lib/queryClient';
import { useInfiniteChatsQuery } from './useChatQueries';
import { useModelsQuery } from './useModelQueries';

const fetchMock = vi.fn<typeof fetch>();

function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: productionClient.getDefaultOptions() })}
    >
      {children}
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset().mockImplementation(
    (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted', 'AbortError')),
        );
      }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  { rule: 'list', useSilentQuery: () => useInfiniteChatsQuery().isError },
  { rule: 'default', useSilentQuery: () => useModelsQuery().isError },
])('fails after one header timeout with the $rule retry rule', async ({ useSilentQuery }) => {
  const { result } = renderHook(useSilentQuery, { wrapper });
  await act(() => vi.advanceTimersByTimeAsync(20_100));
  expect(result.current).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
