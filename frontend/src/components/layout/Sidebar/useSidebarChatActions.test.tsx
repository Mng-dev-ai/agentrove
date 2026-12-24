// @vitest-environment jsdom
import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useChatQuery, useInfiniteMessagesQuery } from '@/hooks/queries/useChatQueries';
import { chatService } from '@/services/chatService';
import { useSidebarChatActions } from './useSidebarChatActions';

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

afterEach(() => vi.restoreAllMocks());

it('reads a tapped chat once, before its page opens', () => {
  const getChat = vi.spyOn(chatService, 'getChat').mockReturnValue(new Promise(() => {}));
  const getMessages = vi.spyOn(chatService, 'getMessages').mockReturnValue(new Promise(() => {}));
  const readsAtSelect: number[] = [];

  const { result } = renderHook(
    () => {
      const [openChatId, setOpenChatId] = useState<string>();
      useChatQuery(openChatId);
      useInfiniteMessagesQuery(openChatId);
      return useSidebarChatActions({
        selectedChatId: openChatId ?? null,
        isMobile: true,
        navigate: vi.fn(),
        scrollContainerRef: { current: null },
        onChatSelect: (chatId) => {
          readsAtSelect.push(getChat.mock.calls.length, getMessages.mock.calls.length);
          setOpenChatId(chatId);
        },
      });
    },
    { wrapper },
  );
  act(() => result.current.handleChatSelect('A'));

  expect(readsAtSelect).toEqual([1, 1]);
  expect(getChat).toHaveBeenCalledTimes(1);
  expect(getMessages).toHaveBeenCalledTimes(1);
});
