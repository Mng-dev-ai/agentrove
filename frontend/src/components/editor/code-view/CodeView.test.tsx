// @vitest-environment jsdom
import { render, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FileStructure } from '@/types/file-system.types';
import type { CodeSidebarProps } from '../code-sidebar/CodeSidebar';
import type { ViewProps } from '../editor-view/View';
import { useUIStore, type FileOpenTarget } from '@/store/uiStore';
import { CodeView, type CodeViewProps } from './CodeView';

const h = vi.hoisted(() => ({
  view: null as ViewProps | null,
  sidebar: null as CodeSidebarProps | null,
}));

vi.mock('../editor-view/View', () => ({
  View: (props: ViewProps) => {
    h.view = props;
    return null;
  },
}));
vi.mock('../code-sidebar/CodeSidebar', () => ({
  CodeSidebar: (props: CodeSidebarProps) => {
    h.sidebar = props;
    return null;
  },
}));
vi.mock('@/hooks/queries/useSandboxQueries', () => ({
  useFilesMetadataQuery: () => ({ data: [], isLoading: false }),
}));
vi.mock('react-resizable-panels', () => ({
  PanelGroup: ({ children }: { children: ReactNode }) => children,
  Panel: ({ children }: { children: ReactNode }) => children,
  PanelResizeHandle: () => null,
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));

const CHAT_ID = 'chat-1';
const README: FileStructure = { path: 'README.md', type: 'file', content: '' };
const OUTSIDE: FileOpenTarget = { kind: 'outside', path: '/tmp/x/README.md' };
const FOREIGN: FileOpenTarget = {
  kind: 'foreign',
  path: '/x/other/src/a.ts',
  relPath: 'src/a.ts',
  workspaceName: 'other',
  workspaceRoot: '/x/other',
  sandboxId: 'sbx-other',
};

function codeViewProps(overrides: Partial<CodeViewProps> = {}): CodeViewProps {
  return {
    files: [README],
    selectedFile: README,
    onFileSelect: vi.fn(),
    openFiles: [README],
    onCloseFile: vi.fn(),
    sandboxId: 'sbx-repo',
    chatId: CHAT_ID,
    ...overrides,
  };
}

async function claim(target: FileOpenTarget) {
  await act(async () => {
    useUIStore.setState({ pendingFileOpen: { target, chatId: CHAT_ID, nonce: 1 } });
  });
}

beforeEach(() => {
  h.view = null;
  h.sidebar = null;
  useUIStore.setState({ pendingFileOpen: null });
});

describe('CodeView outside-workspace files', () => {
  it('claims an outside target before the file tree has loaded', async () => {
    render(<CodeView {...codeViewProps({ files: [], selectedFile: null })} />);
    await claim(OUTSIDE);
    expect(h.view?.outsideFile).toEqual({ path: OUTSIDE.path });
    expect(useUIStore.getState().pendingFileOpen).toBeNull();
  });

  it('passes only the latest of an outside and a foreign preview to View', async () => {
    render(<CodeView {...codeViewProps()} />);
    await claim(OUTSIDE);
    await claim(FOREIGN);
    expect(h.view?.outsideFile).toBeNull();
    expect(h.view?.foreignFile).toEqual(FOREIGN);
    await claim(OUTSIDE);
    expect(h.view?.outsideFile).toEqual({ path: OUTSIDE.path });
    expect(h.view?.foreignFile).toBeNull();
  });

  it('clears the tree selection and leaves when the previously selected file is clicked', async () => {
    const onFileSelect = vi.fn();
    render(<CodeView {...codeViewProps({ onFileSelect })} />);
    await claim(OUTSIDE);
    expect(h.sidebar?.selectedFile).toBeNull();
    await act(async () => {
      h.sidebar?.onFileSelect(README);
    });
    expect(h.view?.outsideFile).toBeNull();
    expect(onFileSelect).toHaveBeenCalledWith(README);
  });

  it('leaves through the sidebar banner exit', async () => {
    render(<CodeView {...codeViewProps()} />);
    await claim(OUTSIDE);
    expect(h.sidebar?.readOnlyWorkspace?.name).toBe('Outside workspace');
    await act(async () => {
      h.sidebar?.readOnlyWorkspace?.onExit();
    });
    expect(h.view?.outsideFile).toBeNull();
    expect(h.sidebar?.readOnlyWorkspace).toBeUndefined();
  });
});
