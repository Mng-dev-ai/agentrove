// @vitest-environment jsdom
import { render, fireEvent, screen, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FileStructure } from '@/types/file-system.types';
import type { OutsideFilesSupport } from '@/hooks/queries/useMachineQueries';
import { ServiceError } from '@/services/base/ServiceError';
import { View, type ViewProps } from './View';

const h = vi.hoisted(() => ({
  fileContent: undefined as { path: string; content: string } | undefined,
  pendingRaf: null as (() => void) | null,
  models: new Map<string, { content: string; reveals: number[] }>(),
  layoutHeight: 300,
  layoutChangeCb: null as ((info: { height: number }) => void) | null,
  outsideSupport: 'supported' as OutsideFilesSupport,
  outsideQuery: {
    data: undefined as { path: string; content: string; is_binary: boolean } | undefined,
    error: null as Error | null,
    enabledCalls: [] as boolean[],
    refetch: vi.fn(),
  },
}));

function lines(n: number): string {
  return Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');
}

// The jump effect reveals via requestAnimationFrame; capture the callback so
// tests can fire it deterministically instead of driving real timers.
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  h.pendingRaf = null;
  h.models.clear();
  h.layoutHeight = 300;
  h.layoutChangeCb = null;
  h.outsideSupport = 'supported';
  h.outsideQuery.data = undefined;
  h.outsideQuery.error = null;
  h.outsideQuery.enabledCalls = [];
  h.outsideQuery.refetch = vi.fn();
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    h.pendingRaf = () => cb(performance.now());
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    h.pendingRaf = null;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

vi.mock('@monaco-editor/react', async () => {
  const { useEffect } = await import('react');
  function makeMonaco() {
    return {
      editor: {
        registerEditorOpener: () => ({ dispose: () => {} }),
        defineTheme: () => {},
        setTheme: () => {},
      },
      languages: {
        registerDefinitionProvider: () => ({ dispose: () => {} }),
        registerReferenceProvider: () => ({ dispose: () => {} }),
        typescript: {
          typescriptDefaults: { setDiagnosticsOptions: () => {}, setCompilerOptions: () => {} },
          javascriptDefaults: { setDiagnosticsOptions: () => {}, setCompilerOptions: () => {} },
          ScriptTarget: {},
          ModuleKind: {},
          JsxEmit: {},
          ModuleResolutionKind: {},
        },
      },
      KeyMod: { CtrlCmd: 0 },
      KeyCode: { KeyL: 0, KeyI: 0 },
    };
  }
  function makeEditor(modelPath: string) {
    return {
      getModel: () => {
        const model = h.models.get(modelPath);
        return {
          getLineCount: () => (model ? model.content.split('\n').length : 0),
        };
      },
      revealLineInCenter: (line: number) => {
        h.models.get(modelPath)?.reveals.push(line);
      },
      setPosition: () => {},
      setSelection: () => {},
      focus: () => {},
      getLayoutInfo: () => ({ height: h.layoutHeight }),
      onDidLayoutChange: (cb: (info: { height: number }) => void) => {
        h.layoutChangeCb = cb;
        return {
          dispose: () => {
            h.layoutChangeCb = null;
          },
        };
      },
      onDidFocusEditorText: () => ({ dispose: () => {} }),
      onMouseMove: () => ({ dispose: () => {} }),
      addAction: () => {},
    };
  }
  function FakeEditor(props: {
    value: string;
    path: string;
    onMount?: (editor: unknown, monaco: unknown) => void;
  }) {
    const { value, path, onMount } = props;
    useEffect(() => {
      if (!h.models.has(path)) h.models.set(path, { content: value, reveals: [] });
      onMount?.(makeEditor(path), makeMonaco());
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useEffect(() => {
      const model = h.models.get(path);
      if (model) model.content = value;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [value]);
    return null;
  }
  return { default: FakeEditor };
});

vi.mock('@/hooks/queries/useSandboxQueries', () => ({
  useFileContentQuery: () => ({ data: h.fileContent, isLoading: false, error: null }),
  useUpdateFileMutation: () => ({ isPending: false, mutate: vi.fn() }),
  useGitChangedPathsQuery: () => ({ data: { paths: [] } }),
  useGitFileBaselineQuery: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));
vi.mock('@/hooks/queries/useChatQueries', () => ({
  useOutsideFileQuery: (_chatId: string | undefined, _path: string, enabled: boolean) => {
    h.outsideQuery.enabledCalls.push(enabled);
    return {
      data: enabled ? h.outsideQuery.data : undefined,
      isLoading: false,
      error: enabled ? h.outsideQuery.error : null,
      refetch: h.outsideQuery.refetch,
    };
  },
}));
vi.mock('@/hooks/queries/useMachineQueries', () => ({
  useOutsideFilesSupport: () => h.outsideSupport,
}));
vi.mock('@/hooks/useEditorTheme', () => ({
  useEditorTheme: () => ({ currentTheme: 'custom-light', setupEditorTheme: vi.fn() }),
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/editor/file-preview/FilePreview', () => ({
  FilePreview: () => <div data-testid="file-preview" />,
}));

function viewProps(file: FileStructure, targetLine: ViewProps['targetLine']): ViewProps {
  return {
    selectedFile: file,
    fileStructure: [file],
    sandboxId: 'sbx',
    chatId: undefined,
    cwd: undefined,
    targetLine,
    openFiles: [file],
    onFileSelect: vi.fn(),
    onCloseFile: vi.fn(),
  };
}

// The editor is loaded through React.lazy — await the async act so the
// Suspense fallback resolves before the jump effect runs.
async function renderView(file: FileStructure, targetLine: ViewProps['targetLine'] = null) {
  let result!: ReturnType<typeof render>;
  await act(async () => {
    result = render(<View {...viewProps(file, targetLine)} />);
  });
  return result;
}

function modelPath(path: string): string {
  return `sandbox://sbx/${path}`;
}

describe('View jump-to-line reveal', () => {
  it('reveals the requested line when jumping to the open file', async () => {
    const file: FileStructure = { path: 'src/b.ts', type: 'file', content: '' };
    h.fileContent = { path: 'src/b.ts', content: lines(30) };
    await renderView(file, { path: 'src/b.ts', line: 12, nonce: 1 });
    await act(async () => {
      h.pendingRaf?.();
    });
    expect(h.models.get(modelPath('src/b.ts'))?.reveals).toContain(12);
  });

  it('re-reveals the same path/line when the nonce bumps', async () => {
    const file: FileStructure = { path: 'src/b.ts', type: 'file', content: '' };
    h.fileContent = { path: 'src/b.ts', content: lines(30) };
    const { rerender } = await renderView(file, { path: 'src/b.ts', line: 12, nonce: 1 });
    await act(async () => {
      h.pendingRaf?.();
    });
    const model = h.models.get(modelPath('src/b.ts'));
    expect(model?.reveals).toEqual([12]);
    await act(async () => {
      rerender(<View {...viewProps(file, { path: 'src/b.ts', line: 12, nonce: 2 })} />);
    });
    await act(async () => {
      h.pendingRaf?.();
    });
    expect(model?.reveals).toEqual([12, 12]);
  });

  it('reveals the target after jumping from preview back to code for the same file', async () => {
    const file: FileStructure = { path: 'notes.md', type: 'file', content: '' };
    h.fileContent = { path: 'notes.md', content: lines(10) };
    const { rerender } = await renderView(file);
    // notes.md defaults to preview; open in code, return to preview, then jump.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    });
    await act(async () => {
      rerender(<View {...viewProps(file, { path: 'notes.md', line: 4, nonce: 1 })} />);
    });
    await act(async () => {
      h.pendingRaf?.();
    });
    expect(h.models.get(modelPath('notes.md'))?.reveals).toContain(4);
  });

  it('re-reveals the true line after the buffer catches up to a clamped jump', async () => {
    const file: FileStructure = { path: 'src/c.ts', type: 'file', content: '' };
    h.fileContent = { path: 'src/c.ts', content: lines(50) };
    const { rerender } = await renderView(file, { path: 'src/c.ts', line: 90, nonce: 1 });
    await act(async () => {
      h.pendingRaf?.();
    });
    const model = h.models.get(modelPath('src/c.ts'));
    expect(model?.reveals).toEqual([50]);
    h.fileContent = { path: 'src/c.ts', content: lines(100) };
    await act(async () => {
      rerender(<View {...viewProps(file, { path: 'src/c.ts', line: 90, nonce: 1 })} />);
    });
    await act(async () => {
      h.pendingRaf?.();
    });
    expect(model?.reveals).toEqual([50, 90]);
  });

  it('re-centers on the first real layout when revealed at zero height', async () => {
    const file: FileStructure = { path: 'src/d.ts', type: 'file', content: '' };
    h.fileContent = { path: 'src/d.ts', content: lines(30) };
    // Jump fires while the editor tile is still display:none (0-high layout).
    h.layoutHeight = 0;
    await renderView(file, { path: 'src/d.ts', line: 12, nonce: 1 });
    await act(async () => {
      h.pendingRaf?.();
    });
    const model = h.models.get(modelPath('src/d.ts'));
    expect(model?.reveals).toEqual([12]);
    h.layoutHeight = 300;
    await act(async () => {
      h.layoutChangeCb?.({ height: 300 });
    });
    expect(model?.reveals).toEqual([12, 12]);
    // Later layouts (resizes) must not keep yanking the viewport back.
    await act(async () => {
      h.layoutChangeCb?.({ height: 400 });
    });
    expect(model?.reveals).toEqual([12, 12]);
  });
});

describe('View outside-workspace file', () => {
  const NOTES = '/tmp/scratchpad/notes.md';

  function outsideProps(): ViewProps {
    return {
      ...viewProps({ path: 'src/a.ts', type: 'file', content: '' }, null),
      chatId: 'chat-1',
      readOnlyFile: { kind: 'outside', path: NOTES },
    };
  }

  async function renderOutside() {
    let result!: ReturnType<typeof render>;
    await act(async () => {
      result = render(<View {...outsideProps()} />);
    });
    return result;
  }

  function expectNoContent() {
    expect(screen.queryByTestId('file-preview')).toBeNull();
    expect(h.models.size).toBe(0);
    expect(screen.queryByRole('button', { name: 'Raw' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Enter fullscreen' })).toBeNull();
  }

  it('shows the file read-only with no diff toggle', async () => {
    h.outsideQuery.data = { path: NOTES, content: '# Notes', is_binary: false };
    await renderOutside();
    expect(screen.getByText('Read-only')).toBeTruthy();
    expect(screen.queryByText(/Outside workspace/)).toBeNull();
    expect(screen.getByTestId('file-preview')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Changes/ })).toBeNull();
  });

  it.each([
    [404, 'File not found.'],
    [403, 'Permission denied.'],
    [422, 'Not a regular file.'],
    [413, 'This file is too large to open here.'],
    [409, 'Recreate the workspace to open files outside it.'],
    [503, 'Docker is not running'],
  ])('shows only the message for status %i', async (status, message) => {
    h.outsideQuery.error = new ServiceError('Docker is not running', undefined, undefined, status);
    await renderOutside();
    expect(screen.getByText(message)).toBeTruthy();
    expectNoContent();
  });

  it.each([
    ['unsupported', 'Update Agentrove on this machine to open files outside the workspace.'],
    ['offline', 'This machine is offline.'],
  ] as const)(
    'shows the %s machine message without requesting the file',
    async (support, message) => {
      h.outsideSupport = support;
      h.outsideQuery.data = { path: NOTES, content: '# Notes', is_binary: false };
      const { rerender } = await renderOutside();
      await act(async () => {
        rerender(<View {...outsideProps()} />);
      });
      expect(screen.getByText(message)).toBeTruthy();
      expect(h.outsideQuery.enabledCalls.every((enabled) => !enabled)).toBe(true);
      expect(h.outsideQuery.refetch).not.toHaveBeenCalled();
      expectNoContent();
    },
  );

  it('refetches when the open file is claimed again', async () => {
    h.outsideQuery.data = { path: NOTES, content: '# Notes', is_binary: false };
    const { rerender } = await renderOutside();
    expect(h.outsideQuery.refetch).not.toHaveBeenCalled();
    await act(async () => {
      rerender(<View {...outsideProps()} />);
    });
    expect(h.outsideQuery.refetch).toHaveBeenCalledTimes(1);
  });
});
