import { FileUploadDialog } from '@/components/ui/FileUploadDialog/FileUploadDialog';
import { DrawingModal } from '@/components/ui/drawing-modal/DrawingModal';
import { DropIndicator } from './DropIndicator';
import { InputAttachments } from './InputAttachments';

interface ComposerAttachmentSlotsProps {
  machineId: string;
  isDragging: boolean;
  files: File[];
  previewUrls: string[];
  onRemoveFile: (index: number) => void;
  onEditImage: (index: number) => void;
  showFileUpload: boolean;
  onCloseFileUpload: () => void;
  onFileSelect: (files: File[]) => void;
  editingImage: File | null;
  onCloseDrawing: () => void;
  onSaveDrawing: (dataUrl: string) => Promise<void>;
}

export function ComposerAttachmentSlots({
  machineId,
  isDragging,
  files,
  previewUrls,
  onRemoveFile,
  onEditImage,
  showFileUpload,
  onCloseFileUpload,
  onFileSelect,
  editingImage,
  onCloseDrawing,
  onSaveDrawing,
}: ComposerAttachmentSlotsProps) {
  return (
    <>
      <DropIndicator visible={isDragging} fileType="any" message="Drop your files here" />
      <InputAttachments
        machineId={machineId}
        files={files}
        previewUrls={previewUrls}
        onRemoveFile={onRemoveFile}
        onEditImage={onEditImage}
      />
      <FileUploadDialog
        machineId={machineId}
        isOpen={showFileUpload}
        onClose={onCloseFileUpload}
        onFileSelect={onFileSelect}
      />
      {editingImage && (
        <DrawingModal image={editingImage} onClose={onCloseDrawing} onSave={onSaveDrawing} />
      )}
    </>
  );
}
