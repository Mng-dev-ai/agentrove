import { memo, useSyncExternalStore, type ReactNode } from 'react';
import { X, Edit } from 'lucide-react';
import { Button } from '@/components/ui/primitives/Button/Button';
import { FileChip, TileImage } from '@/components/ui/attachment-viewer/AttachmentThumbnails';
import { AudioAttachment } from '@/components/ui/attachment-viewer/AudioAttachment';
import { MediaChipError } from '@/components/ui/attachment-viewer/MediaChip';
import { VideoAttachment } from '@/components/ui/attachment-viewer/VideoAttachment';
import {
  isUploadedAudioFile,
  isUploadedImageFile,
  isUploadedPdfFile,
  isUploadedVideoFile,
  isUploadedXlsxFile,
} from '@/utils/fileTypes';
import { useUploadLimitsQuery } from '@/hooks/queries/useMachineQueries';
import { retryVideoUpload, subscribeToVideoUploads, videoUploadStateOn } from '@/utils/videoUpload';
import styles from './FilePreviewList.module.scss';

interface FilePreviewItemProps {
  machineId: string;
  file: File;
  previewUrl: string;
  onRemove: () => void;
  onEdit?: () => void;
}

interface VideoPreviewProps {
  file: File;
  machineId: string;
  removeButton: ReactNode;
}

function VideoPreview({ file, machineId, removeButton }: VideoPreviewProps) {
  const upload = useSyncExternalStore(subscribeToVideoUploads, () =>
    videoUploadStateOn(file, machineId),
  );
  // Disabled observer: the composer owns the read
  const { isLoadingError, refetch } = useUploadLimitsQuery(machineId, { enabled: false });
  return (
    <VideoAttachment
      source={file}
      filename={file.name}
      trailing={
        <>
          {upload?.status === 'uploading' && (
            <span className={styles.progress}>{Math.floor(upload.progress * 100)}%</span>
          )}
          {removeButton}
        </>
      }
    >
      {upload?.status === 'failed' && (
        <MediaChipError
          message={upload.error}
          action={{ label: 'Retry', onClick: () => retryVideoUpload(file) }}
        />
      )}
      {!upload && isLoadingError && (
        <MediaChipError
          message="Couldn't reach this machine"
          action={{ label: 'Retry', onClick: () => void refetch() }}
        />
      )}
      {upload?.status === 'rejected' && <MediaChipError message={upload.error} />}
    </VideoAttachment>
  );
}

const FilePreviewItem = memo(function FilePreviewItem({
  machineId,
  file,
  previewUrl,
  onRemove,
  onEdit,
}: FilePreviewItemProps) {
  if (isUploadedImageFile(file)) {
    return (
      <div className={styles.item}>
        <TileImage src={previewUrl} alt={`Preview of ${file.name}`} className={styles.thumb} />
        <div className={styles.actions}>
          {onEdit && (
            <Button
              type="button"
              onClick={onEdit}
              variant="unstyled"
              className={styles['action-btn']}
              aria-label={`Edit ${file.name}`}
            >
              <Edit className={styles['action-icon']} />
            </Button>
          )}
          <Button
            type="button"
            onClick={onRemove}
            variant="unstyled"
            className={styles['action-btn']}
            aria-label={`Remove ${file.name}`}
          >
            <X className={styles['action-icon']} />
          </Button>
        </div>
      </div>
    );
  }

  const removeButton = (
    <Button
      type="button"
      onClick={onRemove}
      variant="unstyled"
      className={styles['chip-remove']}
      aria-label={`Remove ${file.name}`}
    >
      <X className={styles['action-icon']} />
    </Button>
  );

  if (isUploadedVideoFile(file)) {
    return <VideoPreview file={file} machineId={machineId} removeButton={removeButton} />;
  }

  if (isUploadedAudioFile(file)) {
    return <AudioAttachment source={file} filename={file.name} trailing={removeButton} />;
  }

  const fileType = isUploadedPdfFile(file) ? 'pdf' : isUploadedXlsxFile(file) ? 'xlsx' : null;
  if (!fileType) return null;

  return <FileChip filename={file.name} fileType={fileType} trailing={removeButton} />;
});

interface FilePreviewListProps {
  machineId: string;
  files: File[];
  previewUrls: string[];
  onRemoveFile: (index: number) => void;
  onEditImage?: (index: number) => void;
}

export const FilePreviewList = memo(function FilePreviewList({
  machineId,
  files,
  previewUrls,
  onRemoveFile,
  onEditImage,
}: FilePreviewListProps) {
  if (files.length === 0 || previewUrls.length === 0) {
    return null;
  }

  return (
    <div className={styles.list}>
      {files.map((file, index) => (
        <FilePreviewItem
          key={`${file.name}-${index}`}
          machineId={machineId}
          file={file}
          previewUrl={previewUrls[index]}
          onRemove={() => onRemoveFile(index)}
          onEdit={onEditImage && isUploadedImageFile(file) ? () => onEditImage(index) : undefined}
        />
      ))}
    </div>
  );
});
