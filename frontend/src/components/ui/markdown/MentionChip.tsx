import { use } from 'react';
import clsx from 'clsx';
import { MessageSquare } from 'lucide-react';
import { ChatContext } from '@/contexts/ChatContextDefinition';
import { retryTransientOnce } from '@/hooks/queries/listLoad';
import { useChatQuery } from '@/hooks/queries/useChatQueries';
import { useModelMap } from '@/hooks/queries/useModelQueries';
import { useAuthStore } from '@/store/authStore';
import { useLaunchSettled } from '@/store/launchGateStore';
import { useChatMachineId } from '@/store/machineOrigin';
import { CHAT_TOKEN_PREFIX, MODEL_TOKEN_PREFIX } from '@/utils/mentionParser';
import { ProviderIcon } from '../icons/ProviderIcon';
import { ChatLink } from './ChatLink';
import { MENTION_TRAILING_PUNCTUATION } from './markdownParsing';
import styles from './markdownComponents.module.scss';

const MODEL_PREFIX = `@${MODEL_TOKEN_PREFIX}`;
const CHAT_PREFIX = `@${CHAT_TOKEN_PREFIX}`;
const CHAT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

interface MentionChipProps {
  token: string;
  className?: string;
}

function ModelChip({ token, className }: MentionChipProps) {
  const chat = use(ChatContext);
  const machineId = useChatMachineId(chat?.chatId);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const modelMap = useModelMap({ enabled: isAuthenticated, machineId });
  let modelId = token.slice(MODEL_PREFIX.length);
  while (
    modelId &&
    !modelMap.has(modelId) &&
    MENTION_TRAILING_PUNCTUATION.includes(modelId.slice(-1))
  ) {
    modelId = modelId.slice(0, -1);
  }
  const model = modelMap.get(modelId);
  if (!model) return <span className={className}>{token}</span>;
  return (
    <>
      <span className={styles['mention-chip']} title={model.model_id}>
        <ProviderIcon agentKind={model.agent_kind} className={styles['mention-chip-icon']} />
        {model.name}
      </span>
      {token.slice(MODEL_PREFIX.length + modelId.length)}
    </>
  );
}

function ChatChip({ token, className }: MentionChipProps) {
  const chatId = CHAT_ID_RE.exec(token.slice(CHAT_PREFIX.length))?.[0];
  const launchSettled = useLaunchSettled();
  const { data: chat } = useChatQuery(chatId, {
    enabled: !!chatId && launchSettled,
    retry: retryTransientOnce,
  });
  if (!chatId || !chat) return <span className={className}>{token}</span>;
  return (
    <>
      <ChatLink
        href={`/chat/${chatId}`}
        className={clsx(styles['mention-chip'], styles['mention-chip--link'])}
        title={`${CHAT_PREFIX}${chatId}`}
      >
        <MessageSquare className={styles['mention-chip-icon']} />
        <span className={styles['mention-chip-label']}>{chat.title}</span>
      </ChatLink>
      {token.slice(CHAT_PREFIX.length + chatId.length)}
    </>
  );
}

export function MentionChip(props: MentionChipProps) {
  return props.token.startsWith(MODEL_PREFIX) ? <ModelChip {...props} /> : <ChatChip {...props} />;
}
