// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ViewSwitcher } from './ViewSwitcher';
import { useUIStore } from '@/store/uiStore';

vi.mock('@/hooks/queries/useModelQueries', () => ({ useModelMap: () => new Map() }));
vi.mock('@/hooks/queries/useChatQueries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useChatQuery: () => ({ data: undefined }),
}));

afterEach(() => vi.restoreAllMocks());

it('marks only the painted view active on a phone carrying a wide layout', () => {
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(390);
  useUIStore.setState({
    openTabs: ['agent:primary', 'diff', 'editor'],
    visibleLayout: [['diff', 'editor']],
    focusedTile: 'editor',
    activeAgentTile: 'agent:primary',
    splitChatIds: [],
    mobileSessionPanelOpen: false,
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/chat/c1']}>
        <ViewSwitcher />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  fireEvent.click(screen.getByRole('button', { name: 'Views' }));

  const active = screen
    .getAllByRole('menuitemcheckbox')
    .filter((item) => item.getAttribute('aria-checked') === 'true')
    .map((item) => item.textContent);
  expect(active).toEqual(['Editor']);
});
