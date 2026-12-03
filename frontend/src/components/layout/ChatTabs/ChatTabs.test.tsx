// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ChatTabs } from './ChatTabs';

const TITLES: Record<string, string> = { current: 'Current chat', other: 'Other chat' };

vi.mock('@/hooks/queries/useChatQueries', () => ({
  useChatQuery: (chatId: string) => ({ data: { title: TITLES[chatId] }, error: null }),
}));

function renderTabs(tabs: string[]) {
  return render(
    <MemoryRouter initialEntries={['/chat/current']}>
      <ChatTabs tabs={tabs} />
    </MemoryRouter>,
  );
}

describe('ChatTabs', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('has no close button when the routed chat is the only tab', () => {
    renderTabs(['current']);
    expect(screen.getByText('Current chat')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Close .* tab$/ })).toBeNull();
  });

  it('keeps the close button with two tabs and on a lone tab for another chat', () => {
    const { unmount } = renderTabs(['current', 'other']);
    expect(screen.getByRole('button', { name: 'Close Current chat tab' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close Other chat tab' })).toBeTruthy();
    unmount();

    renderTabs(['other']);
    expect(screen.getByRole('button', { name: 'Close Other chat tab' })).toBeTruthy();
  });
});
