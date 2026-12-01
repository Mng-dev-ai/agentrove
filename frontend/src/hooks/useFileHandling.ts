import { useState, useEffect, useCallback, useLayoutEffect } from 'react';
import { logger } from '@/utils/logger';
import { isUploadedImageFile } from '@/utils/fileTypes';
import { filterChatAttachmentFiles } from '@/utils/file';
import { useUploadLimits } from '@/hooks/queries/useMachineQueries';

interface UseFileHandlingOptions {
  machineId: string;
  initialFiles?: File[] | null;
}

export function useFileHandling({ machineId, initialFiles = null }: UseFileHandlingOptions) {
  const uploadLimits = useUploadLimits(machineId);
  const [files, setFiles] = useState<File[]>(initialFiles ?? []);
  const [previewUrls, setPreviewUrls] = useState<string[]>([]);

  useEffect(() => {
    setFiles(initialFiles ?? []);
  }, [initialFiles]);

  useLayoutEffect(() => {
    const urls = files.map((file) => {
      if (isUploadedImageFile(file)) {
        try {
          const url = URL.createObjectURL(file);
          return url;
        } catch (error) {
          logger.error('Object URL creation failed', 'useFileHandling', error);
          return '';
        }
      }
      return '';
    });

    setPreviewUrls(urls);

    return () => {
      urls.forEach((url) => {
        if (url) {
          URL.revokeObjectURL(url);
        }
      });
    };
  }, [files]);

  const addFiles = useCallback(
    (newFiles: File[]) => {
      const validFiles = filterChatAttachmentFiles(newFiles, uploadLimits);

      if (validFiles.length > 0) {
        setFiles((current) => [...current, ...validFiles]);
      }
      return validFiles.length;
    },
    [uploadLimits],
  );

  const removeFile = useCallback((index: number) => {
    setFiles((current) => {
      if (index >= 0 && index < current.length) {
        return current.filter((_, i) => i !== index);
      }
      return current;
    });
  }, []);

  const clearFiles = useCallback(() => {
    setFiles([]);
  }, []);

  return {
    files,
    previewUrls,
    addFiles,
    removeFile,
    clearFiles,
  };
}
