import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useUploadLimitsQuery } from '@/hooks/queries/useMachineQueries';
import { useMountEffect } from '@/hooks/useMountEffect';
import { oversizedFileMessage } from '@/utils/file';
import { DEFAULT_UPLOAD_LIMITS, isUploadedVideoFile } from '@/utils/fileTypes';
import {
  discardVideoUpload,
  isVideoUploaded,
  rejectVideoUpload,
  startVideoUpload,
  subscribeToVideoUploads,
} from '@/utils/videoUpload';

export function useVideoUploads(files: File[] | null, machineId: string): boolean {
  const { data, isError } = useUploadLimitsQuery(machineId);
  const limits = data ?? (isError ? DEFAULT_UPLOAD_LIMITS : null);

  useEffect(() => {
    if (!limits) return;
    const { maxVideoSize } = limits;
    for (const file of files ?? []) {
      if (!isUploadedVideoFile(file)) continue;
      if (maxVideoSize === null) {
        rejectVideoUpload(file, machineId, "This machine doesn't support videos.");
      } else if (file.size > maxVideoSize) {
        rejectVideoUpload(file, machineId, oversizedFileMessage(file, maxVideoSize));
      } else {
        startVideoUpload(file, machineId);
      }
    }
  }, [files, machineId, limits]);

  return useSyncExternalStore(
    subscribeToVideoUploads,
    () =>
      files?.every((file) => !isUploadedVideoFile(file) || isVideoUploaded(file, machineId)) ??
      true,
  );
}

export function useDiscardVideosOnUnmount(files: File[]): void {
  const filesRef = useRef(files);
  filesRef.current = files;
  useMountEffect(() => () => filesRef.current.forEach(discardVideoUpload));
}
