import { detectFileType } from './fileTypes';
import type { Message } from '@/types/chat.types';

export type ChatStatusTone = 'blocked' | 'running' | 'completed' | 'unread';

export const CHAT_STATUS_LABEL: Record<ChatStatusTone, string> = {
  blocked: 'Needs you',
  running: 'Running',
  completed: 'Done',
  unread: 'Unread',
};

export function chatStatusTone(flags: {
  blocked: boolean;
  streaming: boolean;
  completed: boolean;
  unread?: boolean;
}): ChatStatusTone | null {
  if (flags.blocked) return 'blocked';
  if (flags.streaming) return 'running';
  if (flags.completed) return 'completed';
  if (flags.unread) return 'unread';
  return null;
}

export const isAssistantMessage = (msg: Pick<Message, 'role' | 'is_bot'>) =>
  msg.is_bot ?? msg.role === 'assistant';

export function mergeVideoAttachments<
  T extends { attachments?: object[] | null; video_attachments?: object[] | null },
>(value: T): T {
  if (!value.video_attachments?.length) return value;
  return {
    ...value,
    attachments: [...(value.attachments ?? []), ...value.video_attachments],
    video_attachments: undefined,
  };
}

export function createInitialMessage(
  prompt: string,
  attachedFiles: File[] | null,
  modelId: string,
  chatId: string,
  id: string = crypto.randomUUID(),
): Message {
  return {
    id,
    chat_id: chatId,
    content_text: prompt,
    content_render: {
      events: [{ type: 'user_text', text: prompt }],
    },
    last_seq: 0,
    active_stream_id: null,
    stream_status: 'completed',
    role: 'user',
    is_bot: false,
    attachments: createAttachmentsFromFiles(attachedFiles) ?? [],
    created_at: new Date().toISOString(),
    model_id: modelId,
    duration_ms: null,
    checkpoint_id: null,
    tool_results_omitted: false,
  };
}

export function createAttachmentsFromFiles(files: File[] | null) {
  if (!files || files.length === 0) return undefined;

  return files.map((file) => {
    const fileType = detectFileType(file.name, file.type);
    return {
      id: crypto.randomUUID(),
      message_id: Date.now().toString(),
      file_url: file,
      file_type: fileType,
      filename: file.name,
      created_at: new Date().toISOString(),
    };
  });
}
