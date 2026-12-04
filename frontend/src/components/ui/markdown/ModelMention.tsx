import { use } from 'react';
import { ChatContext } from '@/contexts/ChatContextDefinition';
import { useModelMap } from '@/hooks/queries/useModelQueries';
import { useAuthStore } from '@/store/authStore';
import { useChatMachineId } from '@/store/machineOrigin';
import { MODEL_TOKEN_PREFIX } from '@/utils/mentionParser';
import { ProviderIcon } from '../icons/ProviderIcon';
import { MENTION_TRAILING_PUNCTUATION } from './markdownParsing';
import styles from './markdownComponents.module.scss';

const TOKEN_PREFIX = `@${MODEL_TOKEN_PREFIX}`;

export function ModelMention({ token, className }: { token: string; className?: string }) {
  const chat = use(ChatContext);
  const machineId = useChatMachineId(chat?.chatId);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const modelMap = useModelMap({ enabled: isAuthenticated, machineId });
  let modelId = token.slice(TOKEN_PREFIX.length);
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
      <span className={styles['model-mention']} title={model.model_id}>
        <ProviderIcon agentKind={model.agent_kind} className={styles['model-mention-icon']} />
        {model.name}
      </span>
      {token.slice(TOKEN_PREFIX.length + modelId.length)}
    </>
  );
}
