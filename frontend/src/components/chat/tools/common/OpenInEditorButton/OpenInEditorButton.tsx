import { ExternalLink } from 'lucide-react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/primitives/Button/Button';
import { FloatingTooltip } from '@/components/ui/FloatingTooltip/FloatingTooltip';
import { use, type ContextType } from 'react';
import { useUIStore } from '@/store/uiStore';
import { ChatContext } from '@/contexts/ChatContextDefinition';
import { WORKSPACES_LOADING_MESSAGE, resolveFileLinkTarget } from '@/utils/file';
import styles from './OpenInEditorButton.module.scss';

function openToolFile(filePath: string, chat: NonNullable<ContextType<typeof ChatContext>>) {
  const { openFileInEditor } = useUIStore.getState();
  if (filePath.startsWith('/')) {
    const target = resolveFileLinkTarget(filePath, chat);
    if (!target) {
      toast(WORKSPACES_LOADING_MESSAGE);
      return;
    }
    if (target.kind !== 'local') {
      openFileInEditor(target, chat.chatId);
      return;
    }
  }
  openFileInEditor(filePath, chat.chatId);
}

export function OpenInEditorButton({ filePath }: { filePath: string }) {
  // Open into the editor of the chat this tool belongs to, not always the primary.
  const chat = use(ChatContext);
  if (!chat) return null;
  return (
    <FloatingTooltip content="Open in editor" className={styles.tooltip}>
      <Button
        type="button"
        onClick={() => openToolFile(filePath, chat)}
        variant="unstyled"
        className={styles.button}
        aria-label="Open in editor"
      >
        <ExternalLink className={styles.icon} />
      </Button>
    </FloatingTooltip>
  );
}
