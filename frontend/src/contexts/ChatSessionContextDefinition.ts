import { createContext, type Dispatch, type SetStateAction } from 'react';
import type {
  ElicitationContent,
  ElicitationRequest,
  Message,
  PermissionRequest,
} from '@/types/chat.types';
import type { ThreadRead } from '@/hooks/useChatData';
import type { ContextUsageInfo } from '@/utils/contextUsage';

export interface ChatSessionState {
  messages: Message[];
  // False while they are a saved copy; turns true in the commit that shows the server's page
  messagesConfirmed: boolean;
  isLoading: boolean;
  isStreaming: boolean;
  isInitialLoading: boolean;
  threadRead: ThreadRead;
  pendingUserMessageId: string | null;
  attachedFiles: File[] | null;
  selectedModelId: string;
  contextUsage?: ContextUsageInfo;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  pendingPermissionRequest: PermissionRequest | null;
  isPermissionLoading: boolean;
  permissionError: string | null;
  pendingElicitationRequest: ElicitationRequest | null;
  isElicitationLoading: boolean;
  elicitationError: string | null;
}

export interface ChatSessionActions {
  onSubmit: (e: React.FormEvent) => void;
  onStopStream: () => void;
  onAttach: Dispatch<SetStateAction<File[]>>;
  onModelChange: (modelId: string) => void;
  fetchNextPage: () => void;
  onPermissionApprove: (optionId: string) => void;
  onPermissionReject: (optionId: string) => void;
  onElicitationSubmit: (content: ElicitationContent) => void;
  onElicitationSkip: () => void;
  onElicitationCancel: () => void;
}

interface ChatSessionContextValue {
  state: ChatSessionState;
  actions: ChatSessionActions;
}

export const ChatSessionContext = createContext<ChatSessionContextValue | null>(null);
export const ChatSessionStateContext = createContext<ChatSessionState | null>(null);
export const ChatSessionActionsContext = createContext<ChatSessionActions | null>(null);
