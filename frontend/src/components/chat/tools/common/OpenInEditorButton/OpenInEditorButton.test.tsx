// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ChatContext } from '@/contexts/ChatContextDefinition';
import { useUIStore, type UIStoreState } from '@/store/uiStore';
import type { Workspace } from '@/types/workspace.types';
import { OpenInEditorButton } from './OpenInEditorButton';

const WORKSPACE: Workspace = {
  id: 'repo',
  name: 'repo',
  user_id: 'u1',
  sandbox_id: 'sbx-repo',
  sandbox_provider: 'host',
  workspace_path: '/x/repo',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  chat_count: 0,
  last_chat_at: null,
};

const CHAT = {
  chatId: 'chat-1',
  sandboxId: 'sbx-repo',
  worktreeCwd: undefined,
  parentChatId: undefined,
  fileStructure: [],
  workspaces: [WORKSPACE],
  workspacesLoaded: true,
  builtinSlashCommands: {
    claude: [],
    codex: [],
    copilot: [],
    grok: [],
    opencode: [],
    antigravity: [],
  },
  personas: [],
};

let openFileInEditor: Mock<UIStoreState['openFileInEditor']>;

function clickOpen(filePath: string) {
  render(
    <ChatContext value={CHAT}>
      <OpenInEditorButton filePath={filePath} />
    </ChatContext>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Open in editor' }));
}

beforeEach(() => {
  openFileInEditor = vi.fn<UIStoreState['openFileInEditor']>();
  useUIStore.setState({ openFileInEditor });
});

afterEach(() => {
  cleanup();
});

describe('OpenInEditorButton', () => {
  it('opens a path outside every workspace as an outside file', () => {
    clickOpen('/root/other/spotify_ctrl.py');

    expect(openFileInEditor).toHaveBeenCalledWith(
      { kind: 'outside', path: '/root/other/spotify_ctrl.py' },
      'chat-1',
    );
  });

  it('passes a path inside the chat workspace through unchanged', () => {
    clickOpen('/x/repo/.worktrees/abc/src/a.ts');

    expect(openFileInEditor).toHaveBeenCalledWith('/x/repo/.worktrees/abc/src/a.ts', 'chat-1');
  });
});
