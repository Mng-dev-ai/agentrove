// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ChatContext } from '@/contexts/ChatContextDefinition';
import { instanceService } from '@/services/instanceService';
import { useUIStore, type UIStoreState } from '@/store/uiStore';
import { MarkDown } from './MarkDown';

const CHAT = {
  chatId: 'chat-1',
  sandboxId: 'sandbox-1',
  worktreeCwd: undefined,
  parentChatId: undefined,
  fileStructure: [],
  workspaces: [],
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

const NEGATIVES = [
  '/api/v1/chats',
  '/v1.0',
  '/repo/.env',
  '~/a.md',
  'src/a.ts',
  '/api/v1/export?file=report.csv',
  '/chat/chats/123/outside-file?path=/tmp/a.md',
  '/docs/page#section.html',
  '/tmp/draft#2.md',
  '/tmp/draft?2.md',
  '```\n/tmp/a.md\n```',
  '```ts\n/tmp/a.md\n```',
  'https://host/a/b.html',
  '`https://host/a/b.html`',
  '`cat /tmp/a.md`',
  '[/tmp/a.md](https://example.com/docs)',
  '$$/tmp/a.md$$',
];

const GLUED = [
  '/repo/__tests__/auth.test.ts',
  'src/__tests__/a.test.ts',
  '~/b/__tests__/c.ts',
  '`src`/a.md',
  '**repo**/src/a.ts',
  '[repo](https://example.com)/src/a.ts',
];

const JOINED = [
  '-v /host/a.conf:/app/a.conf',
  '/a/b.ts:/c/d.ts',
  '(/tmp/a.md,/tmp/b.md)',
  '/tmp/a.md;/tmp/b.md',
];

let openFileInEditor: Mock<UIStoreState['openFileInEditor']>;

function withChat(children: ReactNode) {
  return <ChatContext value={CHAT}>{children}</ChatContext>;
}

function renderMarkdown(content: string, filePaths = true) {
  return render(withChat(<MarkDown content={content} filePaths={filePaths} />));
}

function dispatchOf(name: string) {
  openFileInEditor.mockClear();
  fireEvent.click(screen.getByRole('button', { name }));
  expect(openFileInEditor).toHaveBeenCalledTimes(1);
  const [target, chatId, line] = openFileInEditor.mock.calls[0];
  return { path: typeof target === 'string' ? target : target.path, chatId, line };
}

beforeEach(() => {
  openFileInEditor = vi.fn<UIStoreState['openFileInEditor']>();
  useUIStore.setState({ openFileInEditor });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderWebLink(
  content: string,
  chat: Omit<typeof CHAT, 'sandboxId'> & { sandboxId: string | undefined } = CHAT,
) {
  vi.spyOn(instanceService, 'getInstance').mockResolvedValue({ instance_id: 'instance-1' });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatContext value={chat}>
        <MarkDown content={content} />
      </ChatContext>
    </QueryClientProvider>,
  );
}

const menuItems = () => screen.queryAllByRole('menuitem').map((item) => item.textContent);

describe('MarkDown web links', () => {
  it('opens the link menu on click instead of navigating', () => {
    renderWebLink('[Amazon](https://www.amazon.com/)');

    expect(fireEvent.click(screen.getByRole('link', { name: /Amazon/ }))).toBe(false);
    expect(menuItems()).toEqual([
      'Open in integrated browser',
      'Open in system browser',
      'Copy Link',
    ]);
  });

  it('leaves out the integrated browser without a sandbox', () => {
    renderWebLink('[Amazon](https://www.amazon.com/)', { ...CHAT, sandboxId: undefined });

    fireEvent.click(screen.getByRole('link', { name: /Amazon/ }));
    expect(menuItems()).toEqual(['Open in system browser', 'Copy Link']);
  });

  it('opens no menu from a file link', () => {
    renderWebLink('[spec](file:///tmp/x/spec.md)');

    fireEvent.click(screen.getByRole('button', { name: 'spec' }));
    expect(menuItems()).toEqual([]);
  });
});

function CurrentPath() {
  return <output>{useLocation().pathname}</output>;
}

describe('MarkDown chat links', () => {
  it.each(['6F1C2A9E-3B4D-4E5F-8A7B-9C0D1E2F3A4B', '6f1c2a9e3b4d4e5f8a7b9c0d1e2f3a4b'])(
    'opens the chat written as %s under its canonical id',
    (id) => {
      render(
        <MemoryRouter>
          <MarkDown content={`[thread](/chat/${id})`} />
          <CurrentPath />
        </MemoryRouter>,
      );

      const link = screen.getByRole('link', { name: 'thread' });
      expect(link.getAttribute('href')).toBe('/chat/6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b');
      fireEvent.click(link);
      expect(screen.getByRole('status').textContent).toBe(
        '/chat/6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b',
      );
    },
  );
});

describe('MarkDown filePaths', () => {
  it('turns a whole inline code path into one file link pill', () => {
    renderMarkdown('`/tmp/x/spec.md`');
    const button = screen.getByRole('button', { name: '/tmp/x/spec.md' });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(button.querySelector('code')).toBeNull();
    expect(dispatchOf('/tmp/x/spec.md')).toEqual({
      path: '/tmp/x/spec.md',
      chatId: 'chat-1',
      line: undefined,
    });
  });

  it('links a bare path with its line suffix and leaves trailing punctuation outside', () => {
    const { container } = renderMarkdown('see /tmp/x/spec.md:42:7.');
    expect(dispatchOf('/tmp/x/spec.md:42:7')).toMatchObject({ path: '/tmp/x/spec.md', line: 42 });
    const last = container.querySelector('p')!.lastChild!;
    expect(last.nodeType).toBe(Node.TEXT_NODE);
    expect(last.textContent).toBe('.');
  });

  it('opens line ranges at their start line', () => {
    renderMarkdown('a /repo/src/a.ts:42-50 b `/repo/src/a.ts#L42-L50`');
    expect(dispatchOf('/repo/src/a.ts:42-50')).toMatchObject({ path: '/repo/src/a.ts', line: 42 });
    expect(dispatchOf('/repo/src/a.ts#L42-L50')).toMatchObject({
      path: '/repo/src/a.ts',
      line: 42,
    });
  });

  it('links a Next.js-style path whole, never its suffix', () => {
    renderMarkdown('edit /repo/app/[id]/page.tsx now');
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(dispatchOf('/repo/app/[id]/page.tsx').path).toBe('/repo/app/[id]/page.tsx');
  });

  it('links dotfiles with an extension but not a bare dotfile', () => {
    renderMarkdown('/repo/.env.example and `/repo/.env.example` but not /repo/.env');
    const buttons = screen.getAllByRole('button', { name: '/repo/.env.example' });
    expect(buttons).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '/repo/.env' })).toBeNull();
  });

  it('links a root-level file', () => {
    renderMarkdown('open /report.md');
    expect(dispatchOf('/report.md').path).toBe('/report.md');
  });

  it('round-trips a path containing a percent escape', () => {
    renderMarkdown('open /tmp/100%25.md');
    expect(dispatchOf('/tmp/100%25.md').path).toBe('/tmp/100%25.md');
  });

  it.each(NEGATIVES)('adds no file link to %j', (content) => {
    const { unmount } = renderMarkdown(content, false);
    const without = screen.queryAllByRole('button').length;
    unmount();
    renderMarkdown(content);
    expect(screen.queryAllByRole('button')).toHaveLength(without);
  });

  it('links nothing without filePaths', () => {
    renderMarkdown('see /tmp/x/spec.md and `/tmp/x/spec.md`', false);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('dispatches exactly what a Markdown file link does', () => {
    renderMarkdown('[x](file:///tmp/x/spec.md#L42) and /tmp/x/spec.md:42');
    const generated = dispatchOf('/tmp/x/spec.md:42');
    const authored = dispatchOf('x');
    expect(generated).toEqual(authored);
    expect(openFileInEditor.mock.calls[0]).toEqual([
      { kind: 'outside', path: '/tmp/x/spec.md' },
      'chat-1',
      42,
      false,
    ]);
  });

  it('settles a streamed inline code path into one link', () => {
    const { rerender } = renderMarkdown('see `/tmp/x/spec.m');
    rerender(withChat(<MarkDown content="see `/tmp/x/spec.md`" filePaths />));
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(dispatchOf('/tmp/x/spec.md').path).toBe('/tmp/x/spec.md');
  });

  it.each(GLUED)('links no suffix of %j split by Markdown', (content) => {
    renderMarkdown(content);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('links a backticked path that Markdown would otherwise split', () => {
    renderMarkdown('`/repo/__tests__/auth.test.ts`');
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(dispatchOf('/repo/__tests__/auth.test.ts').path).toBe('/repo/__tests__/auth.test.ts');
  });

  it('links paths at either side of a hard line break', () => {
    renderMarkdown('first line  \n/tmp/a.md  \n/tmp/b.md  \nlast line');
    expect(dispatchOf('/tmp/a.md').path).toBe('/tmp/a.md');
    expect(dispatchOf('/tmp/b.md').path).toBe('/tmp/b.md');
  });

  it.each(JOINED)('links nothing in joined paths %j', (content) => {
    renderMarkdown(content);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('links each path in a spaced list', () => {
    renderMarkdown('/tmp/a.md, /tmp/b.md');
    expect(screen.getAllByRole('button')).toHaveLength(2);
  });
});
