// @vitest-environment jsdom
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatProvider } from '@/contexts/ChatContext';
import { sandboxService } from '@/services/sandboxService';
import type { GitBranchesData } from '@/types/sandbox.types';
import { ComposerFooter } from './InputControls';

vi.mock('@/hooks/useInputContext', () => ({
  useInputState: () => ({ chatId: 'chat-1', contextUsage: undefined }),
}));
vi.mock('./useComposerSettings', () => ({
  useComposerSettings: () => ({}),
  preventBlur: () => {},
}));
vi.mock('@/components/chat/branch-selector/BranchSelector', () => ({
  BranchSelector: () => <p>branch</p>,
}));

const REPO: GitBranchesData = { branches: ['main'], current_branch: 'main', is_git_repo: true };
const NOT_REPO: GitBranchesData = { branches: [], current_branch: '', is_git_repo: false };

let answer: (data: GitBranchesData) => void;

function renderFooter() {
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatProvider chatId="chat-1" sandboxId="sandbox-1">
        <ComposerFooter />
      </ChatProvider>
    </QueryClientProvider>,
  );
  return container;
}

describe('ComposerFooter on a phone without context usage', () => {
  beforeEach(() => {
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.spyOn(sandboxService, 'getGitBranches').mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('holds its row until the branches answer, then fills it', async () => {
    const container = renderFooter();
    const row = container.firstChild;
    expect(row).not.toBeNull();

    await act(async () => answer(REPO));

    await waitFor(() => expect(container.textContent).toBe('branch'));
    expect(container.firstChild).toBe(row);
  });

  it('drops the row when the workspace is not a repository', async () => {
    const container = renderFooter();
    await act(async () => answer(NOT_REPO));
    await waitFor(() => expect(container.firstChild).toBeNull());
  });
});
