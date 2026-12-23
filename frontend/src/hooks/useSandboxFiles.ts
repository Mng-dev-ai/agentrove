import { useMemo } from 'react';
import { useFilesMetadataQuery } from '@/hooks/queries/useSandboxQueries';
import { buildFileStructureFromSandboxFiles } from '@/utils/file';
import type { Chat as ChatSummary } from '@/types/chat.types';
import type { FileStructure } from '@/types/file-system.types';

interface UseSandboxFilesResult {
  fileStructure: FileStructure[];
  isFileMetadataLoading: boolean;
  refetchFilesMetadata: () => Promise<unknown>;
  retryFailedLoad: (() => Promise<unknown>) | undefined;
}

export function useSandboxFiles(
  currentChat: ChatSummary | undefined,
  chatId: string | undefined,
  enabled = true,
): UseSandboxFilesResult {
  const sandboxId = currentChat?.sandbox_id;

  const {
    data: filesMetadata = [],
    isLoading,
    isLoadingError,
    refetch,
  } = useFilesMetadataQuery(sandboxId, currentChat?.worktree_cwd ?? undefined, {
    enabled: enabled && !!sandboxId && !!chatId,
  });

  const fileStructure = useMemo(() => {
    if (filesMetadata.length > 0) {
      return buildFileStructureFromSandboxFiles(filesMetadata);
    }
    return [];
  }, [filesMetadata]);

  return {
    fileStructure,
    isFileMetadataLoading: isLoading,
    refetchFilesMetadata: refetch,
    retryFailedLoad: isLoadingError ? refetch : undefined,
  };
}
