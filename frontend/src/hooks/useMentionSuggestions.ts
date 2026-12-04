import { useCallback, useDeferredValue, useMemo, useRef } from 'react';
import type { FileStructure } from '@/types/file-system.types';
import type { Chat, Model } from '@/types/chat.types';
import type { MentionItem } from '@/types/ui.types';
import { useSuggestionBase } from './useSuggestionBase';
import { traverseFileStructure, getFileName } from '@/utils/file';
import { parseTokenQuery } from '@/utils/mentionParser';
import { fuzzySearch } from '@/utils/fuzzySearch';

const CHAT_SUGGESTION_LIMIT = 10;
const MODEL_SUGGESTION_LIMIT = 10;
const NO_MEMBERS: string[] = [];

interface UseMentionOptions {
  message: string;
  cursorPosition: number;
  fileStructure: FileStructure[];
  chats: Chat[];
  models: Model[];
  currentChatId?: string;
  members?: string[];
  onSelect: (item: MentionItem, mentionStartPos: number, mentionEndPos: number) => void;
}

const convertFilesToMentions = (files: FileStructure[]): MentionItem[] => {
  return traverseFileStructure(files, (item) => {
    if (item.type === 'file') {
      return {
        type: 'file' as const,
        name: getFileName(item.path),
        path: item.path,
      };
    }
    return null;
  });
};

// `path` doubles as the inserted token body — `@chat:<id>` is resolved by the
// agent via the agentrove MCP, so no chat content is inlined here.
const convertChatsToMentions = (chats: Chat[], currentChatId?: string): MentionItem[] =>
  chats
    .filter((chat) => chat.id !== currentChatId)
    .map((chat) => ({
      type: 'chat' as const,
      name: chat.title,
      path: `chat:${chat.id}`,
    }));

const convertModelsToMentions = (models: Model[]): MentionItem[] =>
  models.map((model) => ({
    type: 'model' as const,
    name: model.name,
    path: `model:${model.model_id}`,
    agentKind: model.agent_kind,
  }));

export const useMentionSuggestions = ({
  message,
  cursorPosition,
  fileStructure,
  chats,
  models,
  currentChatId,
  members = NO_MEMBERS,
  onSelect,
}: UseMentionOptions) => {
  const allMembers = useMemo(
    () => members.map((name) => ({ type: 'member' as const, name, path: name })),
    [members],
  );
  const allFiles = useMemo(() => convertFilesToMentions(fileStructure), [fileStructure]);
  const allModels = useMemo(() => convertModelsToMentions(models), [models]);
  const allChats = useMemo(
    () => convertChatsToMentions(chats, currentChatId),
    [chats, currentChatId],
  );

  const {
    isActive,
    query,
    tokenStartPos: mentionStartPos,
    tokenEndPos: mentionEndPos,
  } = parseTokenQuery(message, cursorPosition, '@');

  const deferredQuery = useDeferredValue(query);

  const filteredMembers = useMemo(() => {
    if (!isActive) {
      return [];
    }
    return fuzzySearch(deferredQuery, allMembers, { keys: ['name'], limit: CHAT_SUGGESTION_LIMIT });
  }, [isActive, deferredQuery, allMembers]);

  const filteredFiles = useMemo(() => {
    if (!isActive) {
      return [];
    }
    return fuzzySearch(deferredQuery, allFiles, { keys: ['name', 'path'], limit: 30 });
  }, [isActive, deferredQuery, allFiles]);

  const filteredModels = useMemo(() => {
    if (!isActive) {
      return [];
    }
    return fuzzySearch(deferredQuery, allModels, {
      keys: ['name', 'path'],
      limit: MODEL_SUGGESTION_LIMIT,
    });
  }, [isActive, deferredQuery, allModels]);

  const filteredChats = useMemo(() => {
    if (!isActive) {
      return [];
    }
    return fuzzySearch(deferredQuery, allChats, { keys: ['name'], limit: CHAT_SUGGESTION_LIMIT });
  }, [isActive, deferredQuery, allChats]);

  // Order must match the panel's sections — the keyboard index is global across them.
  const suggestions = useMemo(
    () => [...filteredMembers, ...filteredFiles, ...filteredModels, ...filteredChats],
    [filteredMembers, filteredFiles, filteredModels, filteredChats],
  );

  const hasSuggestions = suggestions.length > 0;

  const mentionStartPosRef = useRef(mentionStartPos);
  mentionStartPosRef.current = mentionStartPos;
  const mentionEndPosRef = useRef(mentionEndPos);
  mentionEndPosRef.current = mentionEndPos;

  const handleSelect = useCallback(
    (item: MentionItem) => {
      if (mentionStartPosRef.current === -1) return;
      onSelect(item, mentionStartPosRef.current, mentionEndPosRef.current);
    },
    [onSelect],
  );

  const { highlightedIndex, selectItem, handleKeyDown } = useSuggestionBase({
    suggestions,
    hasSuggestions,
    onSelect: handleSelect,
  });

  return {
    filteredMembers,
    filteredFiles,
    filteredModels,
    filteredChats,
    highlightedIndex,
    hasSuggestions,
    selectItem,
    handleKeyDown,
    isActive,
  } as const;
};
