// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { queryClient as productionClient } from '@/lib/queryClient';
import { useMachineStore } from '@/store/machineStore';
import { ChatPage } from './ChatPage';

const CHAT_ID = '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b';

vi.mock('@/components/layout/Sidebar/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/Layout/layoutState', () => ({ useLayoutSidebar: () => {} }));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('@/components/layout/WorkspaceSurface/WorkspaceSurface', () => ({
  WorkspaceSurface: () => <p>chat</p>,
  WorkspaceTile: () => null,
}));

beforeEach(() => {
  localStorage.clear();
  const store = useMachineStore.getState();
  store.addMachine({ id: 'vps', name: 'vps', url: 'https://vps.ts.net', pairing: null });
  store.setConnection('vps', { status: 'online' });
});

afterEach(() => {
  useMachineStore.getState().removeMachine('vps');
  vi.unstubAllGlobals();
});

it('leaves a chat the local server does not have when the paired machine fails', async () => {
  const detailHosts: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const { host, pathname } = new URL(String(input), location.href);
    if (!pathname.endsWith(`/chats/${CHAT_ID}`)) return Response.json([]);
    detailHosts.push(host);
    if (host === 'vps.ts.net') throw new TypeError('Failed to fetch');
    return Response.json({ detail: 'Chat not found' }, { status: 404 });
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: productionClient.getDefaultOptions() })}
    >
      <MemoryRouter initialEntries={[`/chat/${CHAT_ID}`]}>
        <Routes>
          <Route path="/chat/:chatId" element={<ChatPage />} />
          <Route path="/" element={<p>home</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText('home', undefined, { timeout: 5_000 })).toBeTruthy();
  expect(detailHosts).toContain('vps.ts.net');
});
