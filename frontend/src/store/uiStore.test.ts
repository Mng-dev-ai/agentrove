// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  useUIStore,
  clampSidebarWidth,
  MIN_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  DEFAULT_SIDEBAR_WIDTH,
  migrateUIState,
  openSessionPanelTiles,
} from './uiStore';
import { THEME_CYCLE } from '@/utils/theme';

const state = () => useUIStore.getState();

beforeEach(() => {
  localStorage.clear();
  useUIStore.setState({
    theme: 'dark',
    themePreview: null,
    sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
    openTabs: ['agent:primary'],
    visibleLayout: [['agent:primary']],
    splitChatIds: [],
    sessionPanelOpen: false,
    splitSessionPanelChatIds: [],
    activeAgentTile: 'agent:primary',
    focusedTile: null,
    layoutsByChat: {},
    editorByChat: {},
    currentWorkspaceChatId: null,
    mountedSurfaceId: null,
    handledPaneRequests: [],
    chatTabs: [],
    pendingFileOpen: null,
    pendingBrowserUrl: null,
    fileOpenNonce: 0,
    composerSelectionsByChat: {},
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('clampSidebarWidth', () => {
  it('clamps below the minimum and above the maximum', () => {
    expect(clampSidebarWidth(0)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(9999)).toBe(MAX_SIDEBAR_WIDTH);
  });

  it('rounds fractional widths within range', () => {
    expect(clampSidebarWidth(300.6)).toBe(301);
  });
});

describe('setSidebarWidth', () => {
  it('is a no-op (stable reference) when the clamped width is unchanged', () => {
    state().setSidebarWidth(MAX_SIDEBAR_WIDTH);
    const before = state();
    state().setSidebarWidth(MAX_SIDEBAR_WIDTH + 50);
    expect(useUIStore.getState()).toBe(before);
  });
});

describe('toggleTheme', () => {
  it('cycles to the next theme and wraps around', () => {
    useUIStore.setState({ theme: THEME_CYCLE[THEME_CYCLE.length - 1] });
    state().toggleTheme();
    expect(state().theme).toBe(THEME_CYCLE[0]);
  });
});

describe('composer selections', () => {
  const chatSel = (text: string) => ({ kind: 'chat' as const, text });

  it('appends in order and removes a selection by index', () => {
    state().addComposerSelection('c1', chatSel('a'));
    state().addComposerSelection('c1', chatSel('b'));
    state().removeComposerSelection('c1', 0);
    expect(state().composerSelectionsByChat.c1).toEqual([chatSel('b')]);
  });
});

describe('chatTabs', () => {
  it('opens a tab once, ignoring duplicates', () => {
    state().openChatTab('c1');
    const before = state();
    state().openChatTab('c1');
    expect(useUIStore.getState()).toBe(before);
    expect(state().chatTabs).toEqual(['c1']);
  });

  it('closes an open tab and no-ops an unknown one', () => {
    state().openChatTab('c1');
    state().closeChatTab('c1');
    expect(state().chatTabs).toEqual([]);
    const before = state();
    state().closeChatTab('missing');
    expect(useUIStore.getState()).toBe(before);
  });
});

describe('openFileInEditor', () => {
  it('records the pending open, adds the editor tab, and bumps the nonce on re-open', () => {
    state().openFileInEditor('a.ts', 'c1', 12);
    expect(state().pendingFileOpen).toMatchObject({
      target: { kind: 'local', path: 'a.ts' },
      chatId: 'c1',
      line: 12,
      nonce: 1,
    });
    expect(state().openTabs).toContain('editor');

    state().openFileInEditor('a.ts', 'c1', 12);
    expect(state().pendingFileOpen?.nonce).toBe(2);
  });

  it('keeps incrementing the nonce after a consumer clears pendingFileOpen', () => {
    state().openFileInEditor('a.ts', 'c1', 12);
    useUIStore.setState({ pendingFileOpen: null });
    state().openFileInEditor('a.ts', 'c1', 12);
    expect(state().pendingFileOpen?.nonce).toBe(2);
  });

  it('omits the line field when none is given', () => {
    state().openFileInEditor('a.ts', 'c1');
    expect(state().pendingFileOpen).not.toHaveProperty('line');
  });

  it('opens the editor tile for the chat bound to a split slot', () => {
    state().openChatInSplit('c2');
    state().openChatInSplit('c3');

    state().openFileInEditor('a.ts', 'c3');

    expect(state().openTabs).toContain('editor:split-2');
    expect(state().visibleLayout).toEqual([['editor:split-2']]);
  });

  it('opens beside the current view when split is requested, instead of replacing it', () => {
    state().openFileInEditor('a.ts', undefined, undefined, true);
    expect(state().visibleLayout).toEqual([['agent:primary', 'editor']]);
    expect(state().focusedTile).toBe('editor');
  });
});

describe('toggleView', () => {
  it('closes a visible view on toggle but resurfaces it when it is in the background', () => {
    state().toggleView('editor', true);
    expect(state().visibleLayout).toEqual([['editor']]);

    state().toggleView('editor', true);
    expect(state().openTabs).not.toContain('editor');
    expect(state().visibleLayout).toEqual([['agent:primary']]);

    state().toggleView('editor', false);
    state().activateTab('agent:primary');
    state().toggleView('editor', true);
    expect(state().visibleLayout).toEqual([['editor']]);
  });

  it('closes the split when toggling the agent view with split chats open', () => {
    state().openChatInSplit('c2');
    state().toggleView('agent', true);
    expect(state().splitChatIds).toEqual([]);
    expect(state().visibleLayout).toEqual([['agent:primary']]);
  });

  it("places a split pane's view beside that pane and removes it on the next toggle", () => {
    state().openChatInSplit('c2');
    state().openChatInSplit('c3');

    state().toggleView('diff', true, 'agent:split-1');
    expect(state().visibleLayout).toEqual([
      ['agent:primary', 'agent:split-1', 'diff:split-1', 'agent:split-2'],
    ]);
    expect(state().splitChatIds).toEqual(['c2', 'c3']);
    expect(state().activeAgentTile).toBe('agent:split-1');

    state().toggleView('diff', true, 'agent:split-1');
    expect(state().visibleLayout).toEqual([['agent:primary', 'agent:split-1', 'agent:split-2']]);
    expect(state().splitChatIds).toEqual(['c2', 'c3']);
  });

  it('keeps focus on the owning pane when its focused view is toggled off', () => {
    state().openChatInSplit('c2');
    state().toggleView('diff', true, 'agent:primary');
    expect(state().focusedTile).toBe('diff');

    state().toggleView('diff', true, 'agent:primary');
    expect(state().visibleLayout).toEqual([['agent:primary', 'agent:split-1']]);
    expect(state().focusedTile).toBe('agent:primary');
    expect(state().activeAgentTile).toBe('agent:primary');
  });

  it('shows a single view on mobile and returns to the agent on re-tap', () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(400);
    state().toggleView('diff', true);
    expect(state().visibleLayout).toEqual([['diff']]);
    expect(state().openTabs).toEqual(['agent:primary', 'diff']);

    state().toggleView('diff', true);
    expect(state().visibleLayout).toEqual([['agent:primary']]);
    expect(state().openTabs).toEqual(['agent:primary']);
  });

  it("returns a split pane's view to that pane's conversation on mobile", () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(400);
    state().openSideQuestion('c2', 'c1');
    state().toggleView('diff', true, 'agent:split-1');
    expect(state().visibleLayout).toEqual([['diff:split-1']]);

    state().toggleView('diff', true, 'agent:split-1');
    expect(state().visibleLayout).toEqual([['agent:split-1']]);
    expect(state().activeAgentTile).toBe('agent:split-1');

    state().toggleView('editor', true, 'agent:split-1');
    state().activateTab('agent:split-1');
    expect(state().visibleLayout).toEqual([['agent:split-1']]);
  });

  it('turns off the view a mobile viewport paints from a wider layout', () => {
    useUIStore.setState({
      openTabs: ['agent:primary', 'diff'],
      visibleLayout: [['agent:primary', 'diff']],
      focusedTile: 'diff',
    });
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(400);

    state().toggleView('diff', true, 'agent:primary');

    expect(state().visibleLayout).toEqual([['agent:primary']]);
  });
});

describe('loadWorkspaceForChat', () => {
  it('adds the chat tab and defaults to a lone agent view on first visit', () => {
    state().loadWorkspaceForChat('c1');
    expect(state().currentWorkspaceChatId).toBe('c1');
    expect(state().chatTabs).toContain('c1');
    expect(state().visibleLayout).toEqual([['agent:primary']]);
  });

  it('stashes the outgoing chat layout and restores it on return', () => {
    state().loadWorkspaceForChat('c1');
    state().toggleView('editor', false);
    expect(state().visibleLayout.flat()).toContain('editor');

    state().loadWorkspaceForChat('c2');
    expect(state().visibleLayout).toEqual([['agent:primary']]);

    state().loadWorkspaceForChat('c1');
    expect(state().visibleLayout.flat()).toContain('editor');
  });
});

describe.each([390, 844])('showConversation at %ipx', (width) => {
  const agentOnly = {
    openTabs: ['agent:primary'],
    visibleLayout: [['agent:primary']],
    focusedTile: 'agent:primary',
    activeAgentTile: 'agent:primary',
    mobileSessionPanelOpen: false,
  };

  beforeEach(() => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
  });

  it('shows the conversation of the current thread', () => {
    state().loadWorkspace('c1');
    useUIStore.setState({
      openTabs: ['agent:primary', 'diff'],
      visibleLayout: [['diff']],
      focusedTile: 'diff',
      activeAgentTile: 'agent:primary',
      mobileSessionPanelOpen: true,
    });

    state().showConversation('c1');

    expect(state()).toMatchObject(agentOnly);
  });

  it('restores the conversation when another thread is loaded next', () => {
    state().loadWorkspace('c1');
    useUIStore.setState({
      layoutsByChat: { c2: { openTabs: ['agent:primary', 'diff'], visibleLayout: [['diff']] } },
    });

    state().showConversation('c2');
    state().loadWorkspace('c2');

    expect(state().openTabs).toEqual(['agent:primary']);
    expect(state().visibleLayout).toEqual([['agent:primary']]);
  });
});

describe('cleanupChats', () => {
  it('drops the chat tab, saved layout, and clears the live pointer when it is current', () => {
    state().loadWorkspaceForChat('c1');
    state().toggleView('editor', false);
    state().cleanupChats((id) => id === 'c1');

    expect(state().chatTabs).not.toContain('c1');
    expect('c1' in state().layoutsByChat).toBe(false);
    expect(state().currentWorkspaceChatId).toBeNull();
  });
});

describe('split chat', () => {
  it('opens up to four chats using the specified agent grids', () => {
    state().openChatInSplit('c2');
    expect(state().splitChatIds).toEqual(['c2']);
    expect(state().visibleLayout).toEqual([['agent:primary', 'agent:split-1']]);

    state().openChatInSplit('c3');
    expect(state().splitChatIds).toEqual(['c2', 'c3']);
    expect(state().visibleLayout).toEqual([['agent:primary', 'agent:split-1', 'agent:split-2']]);

    state().openChatInSplit('c4');
    expect(state().splitChatIds).toEqual(['c2', 'c3', 'c4']);
    expect(state().visibleLayout).toEqual([
      ['agent:primary', 'agent:split-1'],
      ['agent:split-2', 'agent:split-3'],
    ]);
  });

  it('promotes the first split into the primary pane, keeping the other panes, views and focus', () => {
    state().loadWorkspaceForChat('a');
    state().openChatInSplit('b');
    state().openChatInSplit('c');
    state().toggleView('diff', true, 'agent:primary');
    state().toggleView('diff', true, 'agent:split-1');
    state().toggleView('diff', true, 'agent:split-2');
    state().focusTile('agent:split-2');

    state().promoteFirstSplit();

    expect(state().currentWorkspaceChatId).toBe('b');
    expect(state().splitChatIds).toEqual(['c']);
    expect(state().visibleLayout).toEqual([
      ['agent:primary', 'diff', 'agent:split-1', 'diff:split-1'],
    ]);
    expect(state().focusedTile).toBe('agent:split-1');
    expect(state().activeAgentTile).toBe('agent:split-1');
    expect(state().layoutsByChat.a.visibleLayout).toEqual([['agent:primary', 'diff']]);
  });

  it("toggles each pane's session panel on its own and keeps it with the chat", () => {
    state().loadWorkspaceForChat('a');
    state().openChatInSplit('b');
    state().openChatInSplit('c');

    state().toggleSessionPanel('agent:split-1');
    state().toggleSessionPanel('agent:primary');
    state().toggleSessionPanel('agent:split-2');
    state().toggleSessionPanel('agent:split-2');
    expect(openSessionPanelTiles(state())).toEqual(['agent:primary', 'agent:split-1']);

    state().promoteFirstSplit();
    expect(state().currentWorkspaceChatId).toBe('b');
    expect(openSessionPanelTiles(state())).toEqual(['agent:primary']);

    state().openChatInSplit('d');
    state().toggleSessionPanel('agent:split-2');
    state().closeSplitChat('c');
    expect(state().splitChatIds).toEqual(['d']);
    expect(openSessionPanelTiles(state())).toEqual(['agent:primary', 'agent:split-1']);
  });

  it('does not open a fifth chat', () => {
    state().openChatInSplit('c2');
    state().openChatInSplit('c3');
    state().openChatInSplit('c4');
    const before = state();
    state().openChatInSplit('c5');
    expect(state()).toBe(before);
    expect(state().chatTabs).not.toContain('c5');
  });

  it('focuses an existing split chat without duplicating it', () => {
    state().openChatInSplit('c2');
    state().openChatInSplit('c3');
    useUIStore.setState({
      openTabs: ['agent:primary'],
      focusedTile: 'agent:primary',
      activeAgentTile: 'agent:primary',
    });

    state().openChatInSplit('c2');

    expect(state().splitChatIds).toEqual(['c2', 'c3']);
    expect(state().focusedTile).toBe('agent:split-1');
    expect(state().activeAgentTile).toBe('agent:split-1');
    expect(state().openTabs).toEqual(['agent:primary', 'agent:split-1', 'agent:split-2']);
    expect(state().visibleLayout).toEqual([['agent:primary', 'agent:split-1', 'agent:split-2']]);
  });

  it('closes a middle slot and compacts higher tile suffixes', () => {
    state().openChatInSplit('c2');
    state().openChatInSplit('c3');
    state().openChatInSplit('c4');
    useUIStore.setState({
      openTabs: [
        'agent:primary',
        'agent:split-1',
        'agent:split-2',
        'diff:split-2',
        'agent:split-3',
        'editor:split-3',
      ],
      visibleLayout: [
        ['agent:primary', 'agent:split-1'],
        ['diff:split-2', 'agent:split-3', 'editor:split-3'],
      ],
      focusedTile: 'editor:split-3',
      activeAgentTile: 'agent:split-3',
    });

    state().closeSplitChat('c3');

    expect(state().splitChatIds).toEqual(['c2', 'c4']);
    expect(state().openTabs).toEqual([
      'agent:primary',
      'agent:split-1',
      'agent:split-2',
      'editor:split-2',
    ]);
    expect(state().visibleLayout).toEqual([
      ['agent:primary', 'agent:split-1'],
      ['agent:split-2', 'editor:split-2'],
    ]);
    expect(state().focusedTile).toBe('editor:split-2');
    expect(state().activeAgentTile).toBe('agent:split-2');
  });

  it('keeps a visible non-agent tile when closing the first of two split chats', () => {
    state().openChatInSplit('c2');
    state().openChatInSplit('c3');
    useUIStore.setState({
      openTabs: ['agent:primary', 'agent:split-1', 'agent:split-2', 'editor:split-2'],
      visibleLayout: [['agent:primary', 'agent:split-1', 'editor:split-2']],
      focusedTile: 'editor:split-2',
      activeAgentTile: 'agent:split-2',
    });

    state().closeSplitChat('c2');

    expect(state().splitChatIds).toEqual(['c3']);
    expect(state().visibleLayout).toEqual([['agent:primary', 'editor:split-1']]);
    expect(state().focusedTile).toBe('editor:split-1');
    expect(state().activeAgentTile).toBe('agent:split-1');
  });

  it('rebuilds the agent grid without changing focus', () => {
    state().openChatInSplit('c2');
    state().openChatInSplit('c3');
    useUIStore.setState({
      openTabs: ['agent:primary', 'editor:split-2'],
      visibleLayout: [['editor:split-2']],
      focusedTile: 'editor:split-2',
      activeAgentTile: 'agent:split-2',
    });

    state().rebuildSplitLayout();

    expect(state().openTabs).toEqual([
      'agent:primary',
      'editor:split-2',
      'agent:split-1',
      'agent:split-2',
    ]);
    expect(state().visibleLayout).toEqual([['agent:primary', 'agent:split-1', 'agent:split-2']]);
    expect(state().focusedTile).toBe('editor:split-2');
    expect(state().activeAgentTile).toBe('agent:split-2');
  });

  it("keeps the restored chat's own visible tiles when rebuilding the split grid", () => {
    state().openChatInSplit('c2');
    state().openChatInSplit('c3');
    useUIStore.setState({
      openTabs: ['agent:primary', 'diff'],
      visibleLayout: [['agent:primary', 'diff']],
    });

    state().rebuildSplitLayout();

    expect(state().visibleLayout).toEqual([
      ['agent:primary', 'diff', 'agent:split-1', 'agent:split-2'],
    ]);
  });

  it('keeps the asking split pane when a side question needs a slot', () => {
    state().openChatInSplit('c2');
    state().openChatInSplit('c3');
    state().openChatInSplit('c4');

    state().openSideQuestion('side', 'c4');

    expect(state().splitChatIds).toEqual(['c2', 'c4', 'side']);
  });

  it('closes all split chats and clears their pending editor jump', () => {
    state().openChatInSplit('c2');
    state().openFileInEditor('a.ts', 'c2');
    state().closeSplitChat();

    expect(state().splitChatIds).toEqual([]);
    expect(state().openTabs.some((tile) => tile.includes(':split-'))).toBe(false);
    expect(state().visibleLayout).toEqual([['agent:primary']]);
    expect(state().activeAgentTile).toBe('agent:primary');
    expect(state().pendingFileOpen).toBeNull();
  });
});

describe('setThemePreview', () => {
  it('keeps the preview out of the persisted slice', () => {
    state().setTheme('nord');
    state().setThemePreview('dracula');
    const persisted = JSON.parse(localStorage.getItem('ui-storage') ?? '{}').state;
    expect(persisted.theme).toBe('nord');
    expect(persisted).not.toHaveProperty('themePreview');
  });
});

describe('persist migration', () => {
  it('migrates the legacy split chat and tile suffix to slot one', () => {
    const legacyChatKey = 'secondary' + 'ChatId';
    const legacySuffix = ':second' + 'ary';
    const migrated = migrateUIState(
      {
        [legacyChatKey]: 'c2',
        openTabs: ['agent:primary', `agent${legacySuffix}`, `editor${legacySuffix}`],
        visibleLayout: [['agent:primary', `agent${legacySuffix}`]],
      },
      0,
    );

    expect(migrated).toEqual({
      splitChatIds: ['c2'],
      openTabs: ['agent:primary', 'agent:split-1', 'editor:split-1'],
      visibleLayout: [['agent:primary', 'agent:split-1']],
    });
  });
});

describe('persisted sidebar state', () => {
  it('loads stored filters without a thread type as All and drops a retired section', async () => {
    localStorage.setItem(
      'ui-storage',
      JSON.stringify({
        version: 1,
        state: {
          sidebarFilters: {
            agentKind: 'codex',
            source: 'all',
            workspaceId: null,
            groupBy: 'workspace',
          },
          collapsedSidebarSections: ['channels', 'pinned'],
        },
      }),
    );
    await useUIStore.persist.rehydrate();

    expect(state().sidebarFilters).toEqual({
      statuses: [],
      agentKind: 'codex',
      source: 'all',
      workspaceId: null,
      groupBy: 'workspace',
      threadType: 'all',
      show: 'active',
    });
    expect(state().collapsedSidebarSections).toEqual(['pinned']);
  });
});

describe('removeTab', () => {
  it('never closes the base agent tab', () => {
    const before = state();
    state().removeTab('agent:primary');
    expect(useUIStore.getState()).toBe(before);
  });

  it('closes a focused view and lands focus back on the agent pane', () => {
    state().toggleView('editor', false);
    expect(state().focusedTile).toBe('editor');
    state().removeTab('editor');
    expect(state().openTabs).not.toContain('editor');
    expect(state().visibleLayout).toEqual([['agent:primary']]);
    expect(state().focusedTile).toBe('agent:primary');
  });

  it('closes only the chat owned by a split agent tile', () => {
    state().openChatInSplit('c2');
    state().openChatInSplit('c3');

    state().removeTab('agent:split-1');

    expect(state().splitChatIds).toEqual(['c3']);
    expect(state().openTabs).toEqual(['agent:primary', 'agent:split-1']);
  });
});

describe('revealBrowserForAgent', () => {
  it('puts the browser beside the primary agent once, keeping focus', () => {
    state().setMountedSurface('A');
    useUIStore.setState({
      openTabs: ['agent:primary', 'editor'],
      visibleLayout: [['agent:primary', 'editor']],
      focusedTile: 'editor',
    });

    state().revealBrowserForAgent('A', null);
    state().revealBrowserForAgent('A', null);

    expect(state().visibleLayout).toEqual([['agent:primary', 'browser', 'editor']]);
    expect(state().openTabs).toEqual(['agent:primary', 'editor', 'browser']);
    expect(state().focusedTile).toBe('editor');
    expect(state().activeAgentTile).toBe('agent:primary');
  });

  it('reveals in the primary row of a 2×2 grid', () => {
    state().setMountedSurface('A');
    ['B', 'C', 'D'].forEach((id) => state().openChatInSplit(id));

    state().revealBrowserForAgent('A', null);

    expect(state().visibleLayout).toEqual([
      ['agent:primary', 'browser', 'agent:split-1'],
      ['agent:split-2', 'agent:split-3'],
    ]);
  });

  it("puts a split chat's browser beside its own pane", () => {
    state().setMountedSurface('A');
    state().openChatInSplit('B');
    state().focusTile('agent:primary');
    useUIStore.setState({ visibleLayout: [['agent:primary', 'agent:split-1', 'editor']] });

    state().revealBrowserForAgent('B', null);

    expect(state().visibleLayout).toEqual([
      ['agent:primary', 'agent:split-1', 'browser:split-1', 'editor'],
    ]);
    expect(state().focusedTile).toBe('agent:primary');
    expect(state().activeAgentTile).toBe('agent:primary');
  });

  it('reveals for a member of the mounted channel', () => {
    state().setMountedSurface('C');

    state().revealBrowserForAgent('M', 'C');

    expect(state().visibleLayout).toEqual([['agent:primary', 'browser']]);
  });

  it('leaves a browser closed after it was found visible', () => {
    state().setMountedSurface('A');
    useUIStore.setState({
      openTabs: ['agent:primary', 'browser'],
      visibleLayout: [['agent:primary', 'browser']],
    });

    state().revealBrowserForAgent('A', null);
    state().removeTab('browser');
    state().revealBrowserForAgent('A', null);

    expect(state().visibleLayout).toEqual([['agent:primary']]);
  });

  it('leaves a revealed browser closed for every member of the channel', () => {
    state().setMountedSurface('C');

    state().revealBrowserForAgent('M', 'C');
    state().removeTab('browser');
    state().revealBrowserForAgent('M', 'C');
    state().revealBrowserForAgent('N', 'C');

    expect(state().visibleLayout).toEqual([['agent:primary']]);
  });

  it('reveals again after a remount or after the split chat is re-added', () => {
    state().setMountedSurface('A');
    state().revealBrowserForAgent('A', null);
    state().removeTab('browser');
    state().setMountedSurface(null);
    state().setMountedSurface('A');
    state().revealBrowserForAgent('A', null);

    expect(state().visibleLayout).toEqual([['agent:primary', 'browser']]);

    state().openChatInSplit('B');
    state().revealBrowserForAgent('B', null);
    state().removeTab('browser:split-1');
    state().closeSplitChat('B');
    state().openChatInSplit('B');
    state().revealBrowserForAgent('B', null);

    expect(state().visibleLayout.flat()).toContain('browser:split-1');
  });

  it('drops requests it cannot show and queues none', () => {
    useUIStore.setState({ currentWorkspaceChatId: 'A' });
    state().setMountedSurface(null);
    state().revealBrowserForAgent('A', null);
    state().setMountedSurface('X');
    state().revealBrowserForAgent('A', null);
    state().revealBrowserForAgent('M', 'C');
    state().setMountedSurface('A');

    expect(state().visibleLayout).toEqual([['agent:primary']]);

    useUIStore.setState({ openTabs: ['agent:primary', 'editor'] });
    state().activateTab('editor');
    state().revealBrowserForAgent('A', null);

    expect(state().visibleLayout).toEqual([['editor']]);
    expect(state().openTabs).toEqual(['agent:primary', 'editor']);

    state().activateTab('agent:primary');
    state().openChatInSplit('B');
    state().setMountedSurface(null);
    state().revealBrowserForAgent('B', null);

    expect(state().visibleLayout).toEqual([['agent:primary', 'agent:split-1']]);

    state().setMountedSurface('A');
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(400);
    state().revealBrowserForAgent('A', null);
    state().revealBrowserForAgent('B', null);

    expect(state().visibleLayout).toEqual([['agent:primary', 'agent:split-1']]);
  });

  it('shows a background browser tab without duplicating it', () => {
    state().setMountedSurface('A');
    useUIStore.setState({ openTabs: ['agent:primary', 'browser'] });

    state().revealBrowserForAgent('A', null);

    expect(state().visibleLayout).toEqual([['agent:primary', 'browser']]);
    expect(state().openTabs).toEqual(['agent:primary', 'browser']);
  });

  it('never persists the mounted surface or handled requests', () => {
    state().setMountedSurface('A');
    state().revealBrowserForAgent('A', null);

    const persisted = JSON.parse(localStorage.getItem('ui-storage') ?? '{}').state;
    expect(persisted.visibleLayout).toEqual([['agent:primary', 'browser']]);
    expect(persisted).not.toHaveProperty('mountedSurfaceId');
    expect(persisted).not.toHaveProperty('handledPaneRequests');
  });
});

describe('openUrlInBrowser', () => {
  it("puts a split chat's browser beside its pane and records the URL for that chat", () => {
    state().setMountedSurface('A');
    state().openChatInSplit('B');
    state().focusTile('agent:primary');

    state().openUrlInBrowser('B', 'https://example.com/');

    expect(state().visibleLayout).toEqual([['agent:primary', 'agent:split-1', 'browser:split-1']]);
    expect(state().focusedTile).toBe('browser:split-1');
    expect(state().activeAgentTile).toBe('agent:split-1');
    expect(state().pendingBrowserUrl).toEqual({ chatId: 'B', url: 'https://example.com/' });
  });

  it('keeps the request on mobile until the browser view is toggled back to the conversation', () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(400);
    state().setMountedSurface('A');

    state().openUrlInBrowser('A', 'https://example.com/');
    expect(state().visibleLayout).toEqual([['browser']]);
    expect(state().pendingBrowserUrl).toEqual({ chatId: 'A', url: 'https://example.com/' });

    state().toggleView('browser', true);
    expect(state().visibleLayout).toEqual([['agent:primary']]);
    expect(state().pendingBrowserUrl).toBeNull();
  });

  it('drops the request when its browser tile closes, not when another one does', () => {
    state().setMountedSurface('A');
    state().openChatInSplit('B');
    state().openUrlInBrowser('A', 'https://example.com/');
    state().openUrlInBrowser('B', 'https://example.org/');

    state().removeTab('browser');
    expect(state().pendingBrowserUrl).toEqual({ chatId: 'B', url: 'https://example.org/' });

    state().removeTab('browser:split-1');
    expect(state().pendingBrowserUrl).toBeNull();
  });
});

describe('pending jump reconciliation', () => {
  const url = 'https://example.com/';

  it('keeps the promoted split chat jumps when its tiles become primary', () => {
    state().loadWorkspaceForChat('a');
    state().openChatInSplit('b');
    state().openChatInSplit('c');
    state().openFileInEditor('a.ts', 'b', undefined, true);
    state().openUrlInBrowser('b', url);

    state().promoteFirstSplit();

    expect(state().openTabs).toEqual(expect.arrayContaining(['editor', 'browser']));
    expect(state().pendingFileOpen?.chatId).toBe('b');
    expect(state().pendingBrowserUrl).toEqual({ chatId: 'b', url });
  });

  it('drops jumps of a closed chat even when the primary tiles are open', () => {
    state().loadWorkspaceForChat('a');
    state().openChatInSplit('b');
    state().addViewToSplit('editor', 'row', 'agent:split-1');
    state().addViewToSplit('browser', 'row', 'agent:split-1');
    state().openFileInEditor('a.ts', 'a', undefined, true);
    state().openUrlInBrowser('a', url);
    state().promoteFirstSplit();
    expect(state().openTabs).toEqual(expect.arrayContaining(['editor', 'browser']));
    expect(state().pendingBrowserUrl).toBeNull();
    expect(state().pendingFileOpen).toBeNull();

    state().openChatInSplit('c');
    state().openFileInEditor('c.ts', 'c', undefined, true);
    state().openUrlInBrowser('c', url);
    state().closeSplitChat('c');

    expect(state().openTabs).toEqual(expect.arrayContaining(['editor', 'browser']));
    expect(state().pendingFileOpen).toBeNull();
    expect(state().pendingBrowserUrl).toBeNull();
  });

  it('keeps the second split chat jumps through slot compaction', () => {
    state().loadWorkspaceForChat('a');
    state().openChatInSplit('b');
    state().openChatInSplit('c');
    state().openFileInEditor('c.ts', 'c', undefined, true);
    state().openUrlInBrowser('c', url);

    state().closeSplitChat('b');

    expect(state().openTabs).toEqual(expect.arrayContaining(['editor:split-1', 'browser:split-1']));
    expect(state().pendingFileOpen?.chatId).toBe('c');
    expect(state().pendingBrowserUrl).toEqual({ chatId: 'c', url });
  });

  it('keeps a jump while its tile is hidden and drops it once the tile closes', () => {
    state().loadWorkspaceForChat('a');
    state().openFileInEditor('a.ts', 'a');
    state().activateTab('agent:primary');
    expect(state().visibleLayout).toEqual([['agent:primary']]);
    expect(state().pendingFileOpen?.chatId).toBe('a');

    state().showConversation('a');
    expect(state().pendingFileOpen).toBeNull();

    state().openFileInEditor('a.ts', 'a');
    state().resetWorkspace();
    expect(state().pendingFileOpen).toBeNull();
  });

  it('keeps channel jumps for a member chat across layout writes', () => {
    state().loadWorkspace('channel');
    state().openUrlInBrowser('member', url);
    state().openFileInEditor('a.ts', 'member');

    state().toggleView('diff', false);

    expect(state().pendingBrowserUrl).toEqual({ chatId: 'member', url });
    expect(state().pendingFileOpen?.chatId).toBe('member');
  });

  it.each([1400, 400])('opens the browser and records the URL in one update at %ipx', (width) => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
    state().loadWorkspaceForChat('a');
    const emitted: ReturnType<typeof state>[] = [];
    const unsubscribe = useUIStore.subscribe((s) => emitted.push(s));

    state().openUrlInBrowser('a', url);
    unsubscribe();

    expect(emitted.at(-1)?.pendingBrowserUrl).toEqual({ chatId: 'a', url });
    for (const s of emitted) {
      if (s.pendingBrowserUrl) expect(s.openTabs).toContain('browser');
    }
  });
});

describe('persistence', () => {
  it('writes version 1 with exactly the partialized keys in order', () => {
    state().setDiffStyle('split');

    const stored = JSON.parse(localStorage.getItem('ui-storage') ?? 'null');
    expect(stored.version).toBe(1);
    expect(Object.keys(stored.state)).toEqual([
      'theme',
      'lightTheme',
      'darkTheme',
      'sidebarOpen',
      'sidebarWidth',
      'sessionPanelOpen',
      'diffStyle',
      'codeFontSize',
      'transcriptWidth',
      'sidebarFilters',
      'collapsedSidebarSections',
      'lastThread',
      'splitChatIds',
      'splitSessionPanelChatIds',
      'openTabs',
      'visibleLayout',
      'currentWorkspaceChatId',
      'editorByChat',
      'chatTabs',
    ]);
  });
});
