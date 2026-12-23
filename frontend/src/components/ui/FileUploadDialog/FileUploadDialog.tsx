import { memo, useRef } from 'react';
import { Plus, Image, FileText, FileSpreadsheet, Camera } from 'lucide-react';
import clsx from 'clsx';
import { useUploadLimits } from '@/hooks/queries/useMachineQueries';
import { useDragAndDrop } from '@/hooks/useDragAndDrop';
import { useFileHandling } from '@/hooks/useFileHandling';
import { useIsMobile } from '@/hooks/useIsMobile';
import { FilePreviewList } from '@/components/ui/FilePreviewList/FilePreviewList';
import { BaseModal } from '@/components/ui/shared/BaseModal/BaseModal';
import { ModalHeader } from '@/components/ui/shared/ModalHeader/ModalHeader';
import { DialogFooter } from '@/components/ui/shared/DialogFooter/DialogFooter';
import { Input } from '@/components/ui/primitives/Input/Input';
import { Button } from '@/components/ui/primitives/Button/Button';
import styles from './FileUploadDialog.module.scss';

const ACCEPT = 'image/*,application/pdf,.xlsx,audio/mpeg,.mp3';
const VIDEO_ACCEPT = 'video/mp4,video/quicktime,video/webm,.mp4,.m4v,.mov,.webm';

interface FileUploadDialogProps {
  machineId: string;
  isOpen: boolean;
  onClose: () => void;
  onFileSelect: (files: File[]) => void;
}

export const FileUploadDialog = memo(function FileUploadDialog({
  machineId,
  isOpen,
  onClose,
  onFileSelect,
}: FileUploadDialogProps) {
  const isMobile = useIsMobile();
  const acceptsVideo = useUploadLimits(machineId).maxVideoSize !== null;
  const accept = acceptsVideo ? `${ACCEPT},${VIDEO_ACCEPT}` : ACCEPT;
  const addMoreInputRef = useRef<HTMLInputElement>(null);
  const { files, previewUrls, addFiles, removeFile, clearFiles } = useFileHandling({
    machineId,
  });

  const { isDragging, dragHandlers } = useDragAndDrop({
    onFilesDrop: (droppedFiles) => addFiles(droppedFiles),
  });

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      const fileList = Array.from(e.target.files);
      addFiles(fileList);
    }
    e.currentTarget.value = '';
  };

  const handleUpload = () => {
    if (files.length > 0) {
      onFileSelect(files);
      onClose();
      clearFiles();
    }
  };

  if (!isOpen) return null;

  return (
    <BaseModal isOpen={isOpen} onClose={onClose} size="md" className={styles.container}>
      <ModalHeader title="Upload Files" onClose={onClose} />
      <div className={styles.content}>
        <div
          {...dragHandlers}
          className={clsx(styles.dropzone, isDragging && styles['dropzone--dragging'])}
        >
          {files.length > 0 ? (
            <div className={styles.files}>
              <FilePreviewList
                machineId={machineId}
                files={files}
                previewUrls={previewUrls}
                onRemoveFile={removeFile}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => addMoreInputRef.current?.click()}
              >
                <Plus className={styles['add-more-icon']} />
                Add more
              </Button>
              <Input
                ref={addMoreInputRef}
                type="file"
                accept={accept}
                multiple
                onChange={handleFileInput}
                variant="unstyled"
                className={styles['hidden-input']}
              />
            </div>
          ) : (
            <div className={styles.stack}>
              <div className={styles['empty-icons']}>
                <div className={styles['empty-icon-circle']}>
                  <Image className={styles['empty-icon']} />
                </div>
                <div className={styles['empty-icon-circle']}>
                  <FileText className={styles['empty-icon']} />
                </div>
                <div className={styles['empty-icon-circle']}>
                  <FileSpreadsheet className={styles['empty-icon']} />
                </div>
              </div>
              <div>
                <p className={styles['empty-hint']}>
                  Drag and drop your files here, or{' '}
                  <label className={styles.browse}>
                    browse
                    <Input
                      type="file"
                      accept={accept}
                      multiple
                      onChange={handleFileInput}
                      variant="unstyled"
                      className={styles['hidden-input']}
                    />
                  </label>
                </p>
                {isMobile && (
                  <label className={clsx(styles.browse, styles['take-photo'])}>
                    <Camera className={styles['empty-icon']} />
                    Take photo
                    <Input
                      type="file"
                      accept="image/*"
                      capture="environment"
                      onChange={handleFileInput}
                      variant="unstyled"
                      className={styles['hidden-input']}
                    />
                  </label>
                )}
                <p className={styles['empty-formats']}>
                  Supported formats: PNG, JPEG, GIF, PDF, XLSX, MP3
                  {acceptsVideo && ', MP4, MOV, WEBM'}
                </p>
              </div>
            </div>
          )}
        </div>
      </div>

      <DialogFooter
        onCancel={onClose}
        onSave={handleUpload}
        saveLabel={files.length > 0 ? `Upload (${files.length})` : 'Upload'}
        disabled={files.length === 0}
      />
    </BaseModal>
  );
});
