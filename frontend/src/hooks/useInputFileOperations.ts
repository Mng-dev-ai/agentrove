import { useState, useCallback, type Dispatch, type SetStateAction } from 'react';
import { logger } from '@/utils/logger';
import { convertDataUrlToUploadedFile, filterChatAttachmentFiles } from '@/utils/file';
import { discardVideoUpload } from '@/utils/videoUpload';
import { useUploadLimits } from '@/hooks/queries/useMachineQueries';

interface UseInputFileOperationsProps {
  machineId: string;
  attachedFiles?: File[] | null;
  onAttach?: Dispatch<SetStateAction<File[]>>;
}

export const useInputFileOperations = ({
  machineId,
  attachedFiles,
  onAttach,
}: UseInputFileOperationsProps) => {
  const [showFileUpload, setShowFileUpload] = useState(false);
  const [showDrawingModal, setShowDrawingModal] = useState(false);
  const [editingImage, setEditingImage] = useState<File | null>(null);
  const editingImagePosition = editingImage ? (attachedFiles?.indexOf(editingImage) ?? -1) : -1;
  const editingImageIndex = editingImagePosition === -1 ? null : editingImagePosition;

  const uploadLimits = useUploadLimits(machineId);
  const filterValidFiles = useCallback(
    (files: File[]) => filterChatAttachmentFiles(files, uploadLimits),
    [uploadLimits],
  );

  const handleFileSelect = useCallback(
    (files: File[]) => {
      if (onAttach) {
        const validFiles = filterValidFiles(files);
        if (validFiles.length > 0) {
          onAttach((current) => [...current, ...validFiles]);
        }
      }
      setShowFileUpload(false);
    },
    [filterValidFiles, onAttach],
  );

  const handleRemoveFile = useCallback(
    (index: number) => {
      const file = attachedFiles?.[index];
      if (file) discardVideoUpload(file);
      onAttach?.((current) => current.filter((_, fileIndex) => fileIndex !== index));
    },
    [attachedFiles, onAttach],
  );

  const handleDrawClick = useCallback(
    (index: number) => {
      setEditingImage(attachedFiles?.[index] ?? null);
      setShowDrawingModal(true);
    },
    [attachedFiles],
  );

  const handleDrawingSave = useCallback(
    async (dataUrl: string) => {
      if (!editingImage) return;

      try {
        const file = await convertDataUrlToUploadedFile(
          dataUrl,
          editingImage.name || 'edited-image.png',
        );

        const [validFile] = filterValidFiles([file]);
        if (onAttach && validFile) {
          onAttach((current) => current.map((f) => (f === editingImage ? validFile : f)));
        }
      } catch (error) {
        logger.error('Drawing save failed', 'useInputFileOperations', error);
      } finally {
        setShowDrawingModal(false);
        setEditingImage(null);
      }
    },
    [editingImage, onAttach, filterValidFiles],
  );

  const handleDroppedFiles = useCallback(
    (droppedFiles: File[]) => {
      if (!onAttach) return;

      const validFiles = filterValidFiles(droppedFiles);

      if (validFiles.length > 0) {
        onAttach((current) => [...current, ...validFiles]);
      }
    },
    [filterValidFiles, onAttach],
  );

  const closeDrawingModal = useCallback(() => {
    setShowDrawingModal(false);
    setEditingImage(null);
  }, []);

  return {
    showFileUpload,
    setShowFileUpload,
    showDrawingModal,
    editingImageIndex,
    handleFileSelect,
    handleRemoveFile,
    handleDrawClick,
    handleDrawingSave,
    handleDroppedFiles,
    closeDrawingModal,
  };
};
