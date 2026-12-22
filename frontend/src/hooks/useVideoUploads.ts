import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useMachineCapabilityQuery } from '@/hooks/queries/useMachineQueries';
import { useMountEffect } from '@/hooks/useMountEffect';
import { isUploadedVideoFile } from '@/utils/fileTypes';
import {
  discardVideoUpload,
  isVideoUploaded,
  rejectVideoUpload,
  startVideoUpload,
  subscribeToVideoUploads,
} from '@/utils/videoUpload';

export function useVideoUploads(files: File[] | null, machineId: string): boolean {
  const { data: supported, isSuccess } = useMachineCapabilityQuery(machineId, 'video_attachments');

  useEffect(() => {
    if (!isSuccess) return;
    for (const file of files ?? []) {
      if (!isUploadedVideoFile(file)) continue;
      if (supported) startVideoUpload(file, machineId);
      else rejectVideoUpload(file, machineId);
    }
  }, [files, machineId, supported, isSuccess]);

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
