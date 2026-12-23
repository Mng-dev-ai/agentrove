// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import toast from 'react-hot-toast';
import {
  sortFiles,
  getAncestorFolderPaths,
  findFileInStructure,
  findFileByToolPath,
  findOwningWorkspace,
  resolveFileLinkTarget,
  detectLanguage,
  filterChatAttachmentFiles,
  buildFileStructureFromSandboxFiles,
  hasActualFiles,
  traverseFileStructure,
  fetchAttachmentBlob,
  downloadAttachmentFile,
  convertDataUrlToUploadedFile,
} from './file';
import type { FileStructure } from '@/types/file-system.types';
import type { FileMetadata } from '@/types/sandbox.types';
import type { Workspace } from '@/types/workspace.types';
import { DEFAULT_UPLOAD_LIMITS } from '@/utils/fileTypes';

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

const fileNode = (path: string): FileStructure => ({ path, type: 'file', content: '' });
const folderNode = (path: string, children: FileStructure[]): FileStructure => ({
  path,
  type: 'folder',
  content: '',
  children,
});

const workspace = (name: string, workspacePath: string): Workspace => ({
  id: name,
  name,
  user_id: 'u1',
  sandbox_id: `sbx-${name}`,
  sandbox_provider: 'host',
  workspace_path: workspacePath,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  chat_count: 0,
  last_chat_at: null,
});

const upload = (name: string, type: string, size: number): File =>
  ({ name, type, size }) as unknown as File;

describe('sortFiles', () => {
  it('places folders before files and sorts each group by path', () => {
    const sorted = sortFiles([fileNode('zeta.md'), fileNode('alpha.md'), folderNode('src', [])]);
    expect(sorted.map((f) => f.path)).toEqual(['src', 'alpha.md', 'zeta.md']);
  });

  it('recurses into folder children', () => {
    const sorted = sortFiles([folderNode('src', [fileNode('src/b.ts'), fileNode('src/a.ts')])]);
    expect(sorted[0].children?.map((c) => c.path)).toEqual(['src/a.ts', 'src/b.ts']);
  });
});

describe('getAncestorFolderPaths', () => {
  it('returns each cumulative ancestor folder, excluding the file itself', () => {
    expect(getAncestorFolderPaths('a/b/c/file.ts')).toEqual(['a', 'a/b', 'a/b/c']);
  });

  it('returns an empty array for a root-level file', () => {
    expect(getAncestorFolderPaths('file.ts')).toEqual([]);
  });
});

describe('findFileInStructure', () => {
  const tree = [folderNode('src', [fileNode('src/a.ts')]), fileNode('root.ts')];

  it('finds nested and top-level entries by exact path', () => {
    expect(findFileInStructure(tree, 'src/a.ts')?.path).toBe('src/a.ts');
    expect(findFileInStructure(tree, 'root.ts')?.path).toBe('root.ts');
  });

  it('returns undefined for an unknown path', () => {
    expect(findFileInStructure(tree, 'nope.ts')).toBeUndefined();
  });
});

describe('findFileByToolPath', () => {
  const tree = [folderNode('src', [fileNode('src/foo.ts')])];

  it('matches an absolute tool path by stripping leading segments', () => {
    expect(findFileByToolPath(tree, '/home/user/project/src/foo.ts')?.path).toBe('src/foo.ts');
  });

  it('matches an already-relative path directly', () => {
    expect(findFileByToolPath(tree, 'src/foo.ts')?.path).toBe('src/foo.ts');
  });

  it('returns undefined for a relative path with no match', () => {
    expect(findFileByToolPath(tree, 'other/foo.ts')).toBeUndefined();
  });
});

describe('findOwningWorkspace', () => {
  it('does not let a root claim a sibling that shares its name prefix', () => {
    const owner = findOwningWorkspace(
      [workspace('aux', '/x/aux'), workspace('aux-dotcom', '/x/aux-dotcom/')],
      '/x/aux-dotcom/src/foo.ts',
    );
    expect(owner?.workspace.name).toBe('aux-dotcom');
    expect(owner?.relPath).toBe('src/foo.ts');
  });

  it('picks the longest matching root for nested workspaces', () => {
    const owner = findOwningWorkspace(
      [workspace('outer', '/x/outer'), workspace('inner', '/x/outer/packages/inner')],
      '/x/outer/packages/inner/src/foo.ts',
    );
    expect(owner?.workspace.name).toBe('inner');
    expect(owner?.relPath).toBe('src/foo.ts');
  });

  it('keeps worktree paths with their workspace', () => {
    const owner = findOwningWorkspace(
      [workspace('aux-nexus', '/x/aux-nexus')],
      '/x/aux-nexus/.worktrees/869231f5/src/foo.ts',
    );
    expect(owner?.workspace.name).toBe('aux-nexus');
    expect(owner?.relPath).toBe('.worktrees/869231f5/src/foo.ts');
  });

  it('returns undefined for a path under no workspace', () => {
    expect(findOwningWorkspace([workspace('aux', '/x/aux')], '/y/other/foo.ts')).toBeUndefined();
  });
});

describe('resolveFileLinkTarget', () => {
  const repo = workspace('repo', '/x/repo');
  const docker = { ...workspace('box', '/host/box'), sandbox_provider: 'docker' as const };
  const other = workspace('other', '/x/other');
  const chat = (active: Workspace, workspacesLoaded = true) => ({
    sandboxId: active.sandbox_id,
    workspaces: [repo, docker, other],
    workspacesLoaded,
  });

  it('opens a path outside every workspace as outside, never a same-named workspace file', () => {
    expect(resolveFileLinkTarget('/tmp/x/README.md', chat(repo))).toEqual({
      kind: 'outside',
      path: '/tmp/x/README.md',
    });
  });

  it('maps an active-workspace path to its exact relative path', () => {
    expect(resolveFileLinkTarget('/x/repo/ignored/README.md', chat(repo))).toEqual({
      kind: 'local',
      path: 'ignored/README.md',
    });
  });

  it('maps a Docker container workspace path when the active workspace is Docker', () => {
    expect(resolveFileLinkTarget('/home/user/workspace/src/a.ts', chat(docker))).toEqual({
      kind: 'local',
      path: 'src/a.ts',
    });
  });

  it('opens another workspace read-only as foreign', () => {
    expect(resolveFileLinkTarget('/x/other/src/a.ts', chat(repo))).toEqual({
      kind: 'foreign',
      path: '/x/other/src/a.ts',
      relPath: 'src/a.ts',
      workspaceName: 'other',
      workspaceRoot: '/x/other',
      sandboxId: 'sbx-other',
    });
  });

  it('resolves nothing until the workspace list has loaded', () => {
    expect(resolveFileLinkTarget('/tmp/x/README.md', chat(repo, false))).toBeNull();
  });
});

describe('detectLanguage', () => {
  it('maps known extensions case-insensitively', () => {
    expect(detectLanguage('a.ts')).toBe('typescript');
    expect(detectLanguage('a.PY')).toBe('python');
  });

  it('falls back to plaintext for unknown extensions', () => {
    expect(detectLanguage('a.unknownext')).toBe('plaintext');
    expect(detectLanguage('Makefile')).toBe('plaintext');
  });

  it('returns javascript for an empty path', () => {
    expect(detectLanguage('')).toBe('javascript');
  });
});

describe('filterChatAttachmentFiles', () => {
  beforeEach(() => vi.mocked(toast.error).mockClear());

  it('keeps supported files within the size limit', () => {
    const ok = upload('a.png', 'image/png', 1000);
    expect(filterChatAttachmentFiles([ok], DEFAULT_UPLOAD_LIMITS)).toEqual([ok]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('drops unsupported files and toasts', () => {
    const result = filterChatAttachmentFiles(
      [upload('a.txt', 'text/plain', 10)],
      DEFAULT_UPLOAD_LIMITS,
    );
    expect(result).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('not a supported file type'));
  });

  it('drops oversized supported files and toasts the MB limit', () => {
    const big = upload('a.png', 'image/png', 6 * 1024 * 1024);
    expect(filterChatAttachmentFiles([big], DEFAULT_UPLOAD_LIMITS)).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('5.0 MB limit'));
  });

  it('drops an empty video and says so', () => {
    const empty = new File([], 'clip.mp4', { type: 'video/mp4' });
    const limits = { ...DEFAULT_UPLOAD_LIMITS, maxVideoSize: 1024 };
    expect(filterChatAttachmentFiles([empty], limits)).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith('File "clip.mp4" is empty');
  });

  it('suppresses toasts when toastOnError is false', () => {
    filterChatAttachmentFiles([upload('a.txt', 'text/plain', 10)], DEFAULT_UPLOAD_LIMITS, {
      toastOnError: false,
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ['doc.pdf', '', 'application/pdf'],
    ['doc.PDF', 'application/octet-stream', 'application/pdf'],
    ['sheet.xlsx', '', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    [
      'sheet.xlsx',
      'application/octet-stream',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ],
  ])('sends %s reported as "%s" under the type the server accepts', (name, type, sentType) => {
    const [sent] = filterChatAttachmentFiles(
      [new File(['document'], name, { type })],
      DEFAULT_UPLOAD_LIMITS,
    );
    expect(sent.name).toBe(name);
    expect(sent.size).toBe(8);
    expect(sent.type).toBe(sentType);
    expect(DEFAULT_UPLOAD_LIMITS.allowedFileTypes).toContain(sent.type);
  });

  it('drops a document whose reported type the server would reject', () => {
    const mistyped = new File(['document'], 'doc.pdf', { type: 'text/plain' });
    expect(filterChatAttachmentFiles([mistyped], DEFAULT_UPLOAD_LIMITS)).toEqual([]);
  });
});

describe('buildFileStructureFromSandboxFiles', () => {
  it('auto-creates parent folders, dedupes, and skips empty paths', () => {
    const meta: FileMetadata[] = [
      { path: 'zeta.md', type: 'file' },
      { path: 'src/b.ts', type: 'file' },
      { path: '/src/a.ts', type: 'file' },
      { path: 'src/a.ts', type: 'file' },
      { path: '', type: 'file' },
      { path: 'alpha.md', type: 'file' },
    ];
    const tree = buildFileStructureFromSandboxFiles(meta);
    expect(tree.map((n) => n.path)).toEqual(['src', 'alpha.md', 'zeta.md']);
    const src = tree.find((n) => n.path === 'src');
    expect(src?.children?.map((c) => c.path)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('carries the binary flag onto file nodes', () => {
    const tree = buildFileStructureFromSandboxFiles([
      { path: 'bin.dat', type: 'file', is_binary: true },
    ]);
    expect(tree[0].is_binary).toBe(true);
  });
});

describe('hasActualFiles', () => {
  it('is true when a file exists anywhere in the tree', () => {
    expect(hasActualFiles([folderNode('src', [fileNode('src/a.ts')])])).toBe(true);
  });

  it('is false for a tree of empty folders', () => {
    expect(hasActualFiles([folderNode('a', [folderNode('a/b', [])])])).toBe(false);
  });
});

describe('traverseFileStructure', () => {
  it('visits every node, dropping ones the processor maps to null', () => {
    const tree = [folderNode('src', [fileNode('src/a.ts')]), fileNode('root.ts')];
    const files = traverseFileStructure(tree, (item) => (item.type === 'file' ? item.path : null));
    expect(files).toEqual(['src/a.ts', 'root.ts']);
  });

  it('passes the parent path to the processor', () => {
    const tree = [folderNode('src', [fileNode('src/a.ts')])];
    const parents = traverseFileStructure(tree, (item, parentPath) => `${parentPath}>${item.path}`);
    expect(parents).toEqual(['>src', 'src>src/a.ts']);
  });
});

describe('fetchAttachmentBlob', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('routes API attachment URLs through the api client endpoint', async () => {
    const blob = new Blob(['x']);
    const getBlob = vi.fn().mockResolvedValue(blob);
    const result = await fetchAttachmentBlob('/api/v1/attachments/x?t=1', { getBlob });
    expect(getBlob).toHaveBeenCalledWith('/attachments/x?t=1', undefined);
    expect(result).toBe(blob);
  });

  it('fetches non-API URLs directly', async () => {
    const blob = new Blob(['y']);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(blob) });
    vi.stubGlobal('fetch', fetchMock);
    const result = await fetchAttachmentBlob('https://cdn/x.png', { getBlob: vi.fn() });
    expect(fetchMock).toHaveBeenCalledWith('https://cdn/x.png', { signal: undefined });
    expect(result).toBe(blob);
  });

  it('throws on a non-ok HTTP response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));
    await expect(fetchAttachmentBlob('https://cdn/x.png', { getBlob: vi.fn() })).rejects.toThrow(
      'HTTP error! status: 404',
    );
  });
});

describe('downloadAttachmentFile', () => {
  let clicked: { href: string; download: string }[];
  let createObjectURL: Mock<(obj: Blob | MediaSource) => string>;
  let revokeObjectURL: Mock<(url: string) => void>;

  beforeEach(() => {
    clicked = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ href: this.href, download: this.download });
    });
    createObjectURL = vi.fn<(obj: Blob | MediaSource) => string>(() => 'blob:generated');
    revokeObjectURL = vi.fn<(url: string) => void>();
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = createObjectURL;
        static revokeObjectURL = revokeObjectURL;
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('downloads a browser object URL via an anchor without hitting the network', async () => {
    const getBlob = vi.fn();
    await downloadAttachmentFile('blob:existing', 'file.png', { getBlob });
    expect(clicked).toEqual([{ href: 'blob:existing', download: 'file.png' }]);
    expect(getBlob).not.toHaveBeenCalled();
  });

  it('fetches the download variant of a preview URL and revokes the temporary blob URL', async () => {
    const blob = new Blob(['x']);
    const getBlob = vi.fn().mockResolvedValue(blob);
    await downloadAttachmentFile('/api/v1/attachments/x/preview', 'file.png', { getBlob });
    expect(getBlob).toHaveBeenCalledWith('/attachments/x/download', undefined);
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(clicked).toEqual([{ href: 'blob:generated', download: 'file.png' }]);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:generated');
  });

  it('says so when the download fails, without rejecting', async () => {
    const getBlob = vi.fn().mockRejectedValue(new Error('timed out'));
    await expect(
      downloadAttachmentFile('/api/v1/attachments/x/preview', 'file.png', { getBlob }),
    ).resolves.toBeUndefined();
    expect(toast.error).toHaveBeenCalledWith('Failed to download file');
    expect(clicked).toEqual([]);
  });
});

describe('convertDataUrlToUploadedFile', () => {
  it('wraps a data URL in a File, defaulting the name and type', async () => {
    const defaulted = await convertDataUrlToUploadedFile('data:image/png;base64,AAAA');
    const named = await convertDataUrlToUploadedFile('data:,hi', 'a.txt', 'text/plain');
    expect(defaulted).toBeInstanceOf(File);
    expect([defaulted.name, defaulted.type]).toEqual(['image.png', 'image/png']);
    expect([named.name, named.type]).toEqual(['a.txt', 'text/plain']);
  });
});
