// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel } from '@/types/channel.types';
import { ChannelComposer } from './ChannelComposer';

const { mutateAsync } = vi.hoisted(() => ({ mutateAsync: vi.fn() }));

vi.mock('@/hooks/useChatContext', () => ({ useChatContext: () => ({ fileStructure: [] }) }));
vi.mock('@/hooks/queries/useChannelQueries', () => ({
  usePostChannelMessageMutation: () => ({ mutateAsync, isPending: false }),
  useStopChannelMutation: () => ({ mutate: vi.fn() }),
}));

const CHANNEL = {
  id: 'ch1',
  name: 'team',
  anchor_chat_id: 'chat-m1',
  members: [{ id: 'm1', chat_id: 'chat-m1', model_id: 'model', display_name: 'Ada' }],
} as Channel;

function Composer() {
  const [draft, setDraft] = useState('');
  return (
    <ChannelComposer
      channel={CHANNEL}
      isBusy={false}
      onSend={vi.fn()}
      draft={draft}
      setDraft={setDraft}
      disabled={false}
    />
  );
}

function renderComposer(text: string) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Composer />
    </QueryClientProvider>,
  );
  const textbox = screen.getByLabelText<HTMLTextAreaElement>('Message input');
  fireEvent.change(textbox, { target: { value: text, selectionStart: text.length } });
  return textbox;
}

describe('ChannelComposer Enter during IME composition', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    Element.prototype.scrollIntoView = vi.fn();
    mutateAsync.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('does not post on an Enter with keyCode 229', () => {
    const textbox = renderComposer('hello');
    fireEvent.keyDown(textbox, { key: 'Enter', keyCode: 229 });
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(textbox.value).toBe('hello');
  });

  it('does not pick a member from the open mention list on a composing Enter', () => {
    const textbox = renderComposer('@Ad');
    expect(screen.getByText('Ada')).toBeTruthy();
    fireEvent.keyDown(textbox, { key: 'Enter', isComposing: true });
    expect(textbox.value).toBe('@Ad');
    expect(mutateAsync).not.toHaveBeenCalled();
  });
});

describe('ChannelComposer Enter on a touch-only device', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(hover: none) and (pointer: coarse)',
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    mutateAsync.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('leaves plain Enter to the textarea and posts on Ctrl+Enter', () => {
    const textbox = renderComposer('hello');
    expect(fireEvent.keyDown(textbox, { key: 'Enter' })).toBe(true);
    expect(mutateAsync).not.toHaveBeenCalled();

    fireEvent.keyDown(textbox, { key: 'Enter', ctrlKey: true });
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });
});
