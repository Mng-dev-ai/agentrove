// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeMachine } from '@/services/machineActions';
import { DEFAULT_CHAT_SETTINGS_KEY, useChatSettingsStore } from '@/store/chatSettingsStore';
import { useDiffCommentsStore, type DiffComment } from '@/store/diffCommentsStore';
import { useDiffReviewStore } from '@/store/diffReviewStore';
import { useDraftStore } from '@/store/draftStore';
import { useElicitationStore } from '@/store/elicitationStore';
import { forgetChat, forgetChatsForMachine, forgetWorkspace } from '@/store/forgetChat';
import {
  assignChannelsToMachine,
  assignChatsToMachine,
  assignSandboxesToMachine,
  channelMachineId,
  chatMachineId,
  claimRemovedMachineOrigins,
  forgetChatOrigins,
  recordRemovedMachine,
  sandboxMachineId,
} from '@/store/machineOrigin';
import { useMachineStore } from '@/store/machineStore';
import { useChannelQueueStore, useMessageQueueStore } from '@/store/messageQueueStore';
import { DEFAULT_MODEL_KEY, useModelStore } from '@/store/modelStore';
import { usePermissionStore } from '@/store/permissionStore';
import { useStreamStore } from '@/store/streamStore';
import { useUIStore } from '@/store/uiStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { terminalStorageKey } from '@/utils/terminal';
import { startVideoUpload, videoUploadState } from '@/utils/videoUpload';

const REMOTE_ID = 'machine-remote';
const SETTINGS_MAPS = [
  'permissionModeByChat',
  'thinkingModeByChat',
  'worktreeByChat',
  'worktreeBaseBranchByChat',
  'fastModeByChat',
  'personaByChat',
] as const;

const machine = (id: string) => ({ id, name: id, url: `https://${id}.test`, pairing: null });

const persisted = (key: string): string => localStorage.getItem(key) ?? '';

function seedChat(chatId: string): void {
  const settings = useChatSettingsStore.getState();
  settings.setPermissionMode(chatId, 'plan');
  settings.setThinkingMode(chatId, 'low');
  settings.setWorktree(chatId, true);
  settings.setWorktreeBaseBranch(chatId, 'develop');
  settings.setFastMode(chatId, true);
  settings.setPersona(chatId, 'Reviewer');
  useModelStore.getState().selectModel(chatId, 'gpt-5');
  useUIStore.setState((state) => ({
    editorByChat: { ...state.editorByChat, [chatId]: { open: ['a.ts'], selected: 'a.ts' } },
    chatTabs: [...state.chatTabs, chatId],
    splitSessionPanelChatIds: [...state.splitSessionPanelChatIds, chatId],
  }));
  localStorage.setItem(terminalStorageKey(chatId, 'main'), '1');
}

function persistFromOtherTab(name: string, field: string, scopes: Record<string, unknown>): void {
  const stored = JSON.parse(persisted(name));
  stored.state[field] = { ...stored.state[field], ...scopes };
  const newValue = JSON.stringify(stored);
  localStorage.setItem(name, newValue);
  window.dispatchEvent(
    new StorageEvent('storage', { key: name, newValue, storageArea: localStorage }),
  );
}

function persistedScopes(name: string, field: string): string[] {
  return Object.keys(JSON.parse(persisted(name)).state[field]);
}

function expectChatState(chatId: string, present: boolean): void {
  const settings = useChatSettingsStore.getState();
  for (const map of SETTINGS_MAPS) expect(chatId in settings[map], map).toBe(present);
  expect(chatId in useModelStore.getState().modelByChat).toBe(present);
  const ui = useUIStore.getState();
  expect(chatId in ui.editorByChat).toBe(present);
  expect(ui.chatTabs.includes(chatId)).toBe(present);
  expect(ui.splitSessionPanelChatIds.includes(chatId)).toBe(present);
  expect(localStorage.getItem(terminalStorageKey(chatId, 'main')) !== null).toBe(present);
  for (const key of ['chat-settings-storage', 'model-storage', 'ui-storage']) {
    expect(persisted(key).includes(`"${chatId}"`), key).toBe(present);
  }
}

beforeEach(() => {
  forgetChatOrigins(() => true);
  localStorage.clear();
  useMachineStore.setState({ machines: [machine(REMOTE_ID)], connections: {} });
  useChatSettingsStore.setState({
    permissionModeByChat: {},
    thinkingModeByChat: {},
    worktreeByChat: {},
    worktreeBaseBranchByChat: {},
    fastModeByChat: {},
    personaByChat: {},
    targetMachineId: null,
  });
  useModelStore.setState({ modelByChat: {}, favoriteModelIds: [] });
  useUIStore.setState({
    editorByChat: {},
    layoutsByChat: {},
    chatTabs: [],
    splitSessionPanelChatIds: [],
    splitChatIds: [],
    currentWorkspaceChatId: null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('forgetChat', () => {
  it('removes every persisted entry of the chat and leaves other chats alone', () => {
    seedChat('chat-gone');
    seedChat('chat-kept');
    assignChatsToMachine(REMOTE_ID, ['chat-gone', 'chat-kept']);

    forgetChat('chat-gone');

    expectChatState('chat-gone', false);
    expectChatState('chat-kept', true);
    expect(chatMachineId('chat-gone')).toBe(LOCAL_MACHINE_ID);
    expect(chatMachineId('chat-kept')).toBe(REMOTE_ID);

    assignChatsToMachine(REMOTE_ID, ['chat-later']);
    expect(persisted('machine-chat-origins')).not.toContain('chat-gone');
    expect(persisted('machine-chat-origins')).toContain('chat-kept');
  });

  it('keeps defaults, global choices and removed-machine claims through both forgets', () => {
    seedChat(DEFAULT_CHAT_SETTINGS_KEY);
    useModelStore.getState().selectModel(DEFAULT_MODEL_KEY, 'gpt-5');
    seedChat('chat-local');
    useChatSettingsStore.getState().setTargetMachine(REMOTE_ID);
    useChatSettingsStore.getState().setWorktreeBaseBranch(DEFAULT_CHAT_SETTINGS_KEY, 'develop');
    useModelStore.getState().toggleFavoriteModel('gpt-5');
    assignChatsToMachine(REMOTE_ID, ['chat-orphan', 'chat-orphan-gone']);
    useMachineStore.setState({ machines: [] });
    recordRemovedMachine(REMOTE_ID, { instanceId: 'instance-1' });

    forgetChat('chat-orphan-gone');
    forgetChatsForMachine(LOCAL_MACHINE_ID, []);

    expectChatState('chat-local', false);
    const settings = useChatSettingsStore.getState();
    for (const map of SETTINGS_MAPS) expect(DEFAULT_CHAT_SETTINGS_KEY in settings[map]).toBe(true);
    expect(settings.targetMachineId).toBe(REMOTE_ID);
    expect(useModelStore.getState().favoriteModelIds).toEqual(['gpt-5']);
    expect(useModelStore.getState().modelByChat[DEFAULT_MODEL_KEY]).toBe('gpt-5');
    expect(chatMachineId('chat-orphan')).toBe(REMOTE_ID);

    useMachineStore.setState({ machines: [machine('machine-repaired')] });
    claimRemovedMachineOrigins('machine-repaired', [{ instanceId: 'instance-1' }]);
    expect(chatMachineId('chat-orphan')).toBe('machine-repaired');
    expect(chatMachineId('chat-orphan-gone')).toBe(LOCAL_MACHINE_ID);
  });
  it("drops the chat's composer selections and keeps another chat's", () => {
    const ui = useUIStore.getState();
    ui.addComposerSelection('chat-gone', { kind: 'chat', text: 'gone' });
    ui.addComposerSelection('chat-kept', { kind: 'chat', text: 'kept' });

    forgetChat('chat-gone');

    expect(useUIStore.getState().composerSelectionsByChat).toEqual({
      'chat-kept': [{ kind: 'chat', text: 'kept' }],
    });
  });

  it("drops the chat's unsent draft and keeps another chat's", () => {
    const { updateDraft } = useDraftStore.getState();
    updateDraft('chat-gone', () => ({ text: 'gone', files: [new File([], 'gone.png')] }));
    updateDraft('chat-kept', () => ({ text: 'kept', files: [] }));

    forgetChat('chat-gone');

    expect(useDraftStore.getState().drafts).toEqual({ 'chat-kept': { text: 'kept', files: [] } });
  });
});

describe('forgetChat with videos uploading', () => {
  it("stops the forgotten draft's upload and keeps another chat's", () => {
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    const [gone, kept] = ['gone', 'kept'].map((name) => {
      const video = new File(['v'], `${name}.mp4`, { type: 'video/mp4' });
      useDraftStore.getState().updateDraft(`chat-${name}`, () => ({ text: '', files: [video] }));
      startVideoUpload(video, LOCAL_MACHINE_ID);
      return video;
    });

    forgetChat('chat-gone');

    expect(videoUploadState(gone)).toBeUndefined();
    expect(videoUploadState(kept)).toEqual({ status: 'uploading', progress: 0 });
  });
});

describe('forgetChatsForMachine', () => {
  it('forgets only the chats of machines whose wipe succeeded', () => {
    for (const chatId of ['chat-unmapped', 'chat-local', 'chat-member', 'chat-remote']) {
      seedChat(chatId);
    }
    assignChatsToMachine(LOCAL_MACHINE_ID, ['chat-local', 'chat-member']);
    assignChatsToMachine(REMOTE_ID, ['chat-remote']);
    const remoteLayout = { openTabs: ['agent:primary' as const], visibleLayout: [] };
    useUIStore.setState({
      currentWorkspaceChatId: 'chat-remote',
      layoutsByChat: { 'chat-remote': remoteLayout, 'chat-local': remoteLayout },
    });
    useUIStore.getState().openChatInSplit('chat-local');
    useUIStore.getState().openChatInSplit('chat-member');

    forgetChatsForMachine(LOCAL_MACHINE_ID, [
      { id: 'channel-1', anchor_chat_id: 'chat-member', members: [{ chat_id: 'chat-member' }] },
    ]);

    expectChatState('chat-unmapped', false);
    expectChatState('chat-local', false);
    expectChatState('chat-member', true);
    expectChatState('chat-remote', true);
    expect(useUIStore.getState().currentWorkspaceChatId).toBe('chat-remote');
    expect(useUIStore.getState().splitChatIds).toEqual(['chat-member']);
    expect(Object.keys(useUIStore.getState().layoutsByChat)).toEqual(['chat-remote']);
    expect(chatMachineId('chat-remote')).toBe(REMOTE_ID);
    expect(persisted('machine-chat-origins')).not.toContain('chat-local');
    expect(persisted('machine-chat-origins')).toContain('chat-member');
  });
});

describe('removeMachine', () => {
  it("drops the machine's running entries and pending requests and keeps another chat's", async () => {
    assignChatsToMachine(REMOTE_ID, ['chat-remote']);
    const chatIds = ['chat-remote', 'chat-local'];
    const permission = { request_id: 'p', tool_name: 'Bash', tool_input: {}, options: [], seq: 1 };
    const elicitation = {
      request_id: 'e',
      message: 'Which?',
      tool_call_id: null,
      requested_schema: {},
    };
    useStreamStore.setState({
      activeStreamMetadata: chatIds.map((chatId) => ({ chatId, messageId: 'm', startTime: 0 })),
    });
    usePermissionStore.setState({
      pendingRequests: new Map(chatIds.map((chatId) => [chatId, [permission]])),
    });
    useElicitationStore.setState({
      pendingRequests: new Map(chatIds.map((chatId) => [chatId, [elicitation]])),
    });

    await removeMachine(REMOTE_ID);

    const tracked = useStreamStore.getState().activeStreamMetadata.map((meta) => meta.chatId);
    expect(tracked).toEqual(['chat-local']);
    expect([...usePermissionStore.getState().pendingRequests.keys()]).toEqual(['chat-local']);
    expect([...useElicitationStore.getState().pendingRequests.keys()]).toEqual(['chat-local']);
  });
});

describe('forgetWorkspace', () => {
  it("removes the workspace's chat, channel and sandbox state and keeps another workspace's", () => {
    const workspaces = ['gone', 'kept'].map((name) => ({
      sandboxId: `sandbox-${name}`,
      chatId: `chat-${name}`,
      channel: {
        id: `channel-${name}`,
        anchor_chat_id: `anchor-${name}`,
        members: [{ chat_id: `member-${name}` }],
        former_members: [{ chat_id: `former-${name}` }],
      },
      perChatIds: [
        `chat-${name}`,
        `channel-${name}`,
        `anchor-${name}`,
        `member-${name}`,
        `former-${name}`,
      ],
      scopeKey: `sandbox-${name}\0/repo\0working`,
      otherTabScopeKey: `sandbox-${name}\0/other\0working`,
      commentId: `comment-${name}`,
      landingKey: terminalStorageKey(`landing-sandbox-${name}`, 'main'),
    }));
    const queued = [
      { id: 'q', key: 'q', content: 'x', queuedAt: 0, synced: true, sendingNow: false },
    ];
    const comment = (id: string): DiffComment => ({
      id,
      start: 1,
      end: 1,
      path: 'a.ts',
      contentKey: 'a.ts\0h',
      snippet: 'x',
      body: 'fix',
    });
    for (const ws of workspaces) {
      for (const id of ws.perChatIds) seedChat(id);
      assignChatsToMachine(REMOTE_ID, [ws.chatId]);
      assignChannelsToMachine(REMOTE_ID, [ws.channel]);
      assignSandboxesToMachine(REMOTE_ID, [ws.sandboxId]);
      localStorage.setItem(ws.landingKey, '1');
    }
    useMessageQueueStore.setState({ queues: new Map(workspaces.map((ws) => [ws.chatId, queued])) });
    useChannelQueueStore.setState({
      queues: new Map(workspaces.map((ws) => [ws.channel.id, queued])),
    });
    useDiffReviewStore.setState({
      reviewedByScope: Object.fromEntries(workspaces.map((ws) => [ws.scopeKey, ['a.ts\0h']])),
    });
    useDiffCommentsStore.setState({
      commentsByScope: Object.fromEntries(
        workspaces.map((ws) => [ws.scopeKey, [comment(ws.commentId)]]),
      ),
      editingCommentId: 'comment-kept',
    });
    persistFromOtherTab(
      'diff-review-storage',
      'reviewedByScope',
      Object.fromEntries(workspaces.map((ws) => [ws.otherTabScopeKey, ['b.ts\0h']])),
    );
    persistFromOtherTab(
      'diff-comments-storage',
      'commentsByScope',
      Object.fromEntries(workspaces.map((ws) => [ws.otherTabScopeKey, [comment('other-tab')]])),
    );
    expect(useDiffCommentsStore.getState().editingCommentId).toBe('comment-kept');

    const [gone, kept] = workspaces;
    forgetWorkspace(gone.sandboxId, [gone.chatId], [gone.channel]);

    for (const ws of workspaces) {
      const present = ws === kept;
      for (const id of ws.perChatIds) expectChatState(id, present);
      expect(useMessageQueueStore.getState().queues.has(ws.chatId)).toBe(present);
      expect(useChannelQueueStore.getState().queues.has(ws.channel.id)).toBe(present);
      expect(chatMachineId(ws.chatId) === REMOTE_ID).toBe(present);
      expect(channelMachineId(ws.channel.id) === REMOTE_ID).toBe(present);
      expect(sandboxMachineId(ws.sandboxId) === REMOTE_ID).toBe(present);
      expect(persisted('machine-channel-origins').includes(ws.channel.id)).toBe(present);
      expect(persisted('machine-sandbox-origins').includes(ws.sandboxId)).toBe(present);
      expect(localStorage.getItem(ws.landingKey) !== null).toBe(present);
      expect(ws.scopeKey in useDiffReviewStore.getState().reviewedByScope).toBe(present);
      expect(ws.scopeKey in useDiffCommentsStore.getState().commentsByScope).toBe(present);
      expect(
        persistedScopes('diff-review-storage', 'reviewedByScope').includes(ws.otherTabScopeKey),
      ).toBe(present);
      expect(
        persistedScopes('diff-comments-storage', 'commentsByScope').includes(ws.otherTabScopeKey),
      ).toBe(present);
    }
    expect(useDiffCommentsStore.getState().editingCommentId).toBe('comment-kept');
  });
});
