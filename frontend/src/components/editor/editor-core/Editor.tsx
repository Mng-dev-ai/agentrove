import { memo, useState, useCallback } from 'react';
import { logger } from '@/utils/logger';
import { CodeView } from '../code-view/CodeView';
import type { ListLoadState } from '@/hooks/queries/listLoad';
import type { FileStructure } from '@/types/file-system.types';
import { sandboxService } from '@/services/sandboxService';
import { saveBlob } from '@/utils/file';
import styles from './Editor.module.scss';

export interface EditorProps {
  files: FileStructure[];
  selectedFile: FileStructure | null;
  onFileSelect: (file: FileStructure | null) => void;
  openFiles: FileStructure[];
  onCloseFile: (path: string) => void;
  sandboxId?: string;
  worktreeCwd?: string;
  isSandboxSyncing?: boolean;
  failedLoad?: ListLoadState;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  // Required so every editor instance consciously declares which chat's pending
  // file opens/jumps it claims — `undefined` is the chat-less landing editor.
  chatId: string | undefined;
}

export const Editor = memo(function Editor({
  files,
  onFileSelect,
  selectedFile,
  openFiles,
  onCloseFile,
  sandboxId,
  worktreeCwd,
  isSandboxSyncing = false,
  failedLoad,
  onRefresh,
  isRefreshing = false,
  chatId,
}: EditorProps) {
  const [isDownloading, setIsDownloading] = useState(false);

  const handleDownload = useCallback(async () => {
    try {
      if (!sandboxId) {
        return;
      }

      setIsDownloading(true);

      const zipBlob = await sandboxService.downloadZip(sandboxId);
      saveBlob(zipBlob, `sandbox_${sandboxId}_${crypto.randomUUID()}.zip`);
    } catch (error) {
      logger.error('Sandbox download failed', 'Editor', error);
    } finally {
      setIsDownloading(false);
    }
  }, [sandboxId]);

  return (
    <div className={styles.editor}>
      <CodeView
        files={files}
        selectedFile={selectedFile}
        onFileSelect={onFileSelect}
        openFiles={openFiles}
        onCloseFile={onCloseFile}
        sandboxId={sandboxId}
        cwd={worktreeCwd}
        onDownload={handleDownload}
        isDownloading={isDownloading}
        isSandboxSyncing={isSandboxSyncing}
        failedLoad={failedLoad}
        onRefresh={onRefresh}
        isRefreshing={isRefreshing}
        chatId={chatId}
      />
    </div>
  );
});
