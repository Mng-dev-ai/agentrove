import { getMachineClient, type ApiResponseError } from '@/lib/api';
import { ensureResponse } from '@/services/base/BaseService';
import { NetworkError } from '@/types/errors.types';
import { isUploadedVideoFile } from '@/utils/fileTypes';

const CHUNK_ATTEMPTS = 3;
const CHUNK_RETRY_DELAY_MS = 1000;
const DISK_FULL_STATUS = 507;
const MISSING_UPLOAD_CODE = 'STORAGE_FILE_NOT_FOUND';

export type VideoUploadState =
  | { status: 'uploading'; progress: number }
  | { status: 'complete'; uploadId: string }
  | { status: 'failed'; error: string }
  | { status: 'rejected'; error: string };

interface VideoUpload {
  machineId: string;
  state: VideoUploadState;
  controller: AbortController;
  target: { uploadId: string; chunkSize: number } | null;
  offset: number;
}

const uploads = new WeakMap<File, VideoUpload>();
const listeners = new Set<() => void>();

function setState(upload: VideoUpload, state: VideoUploadState): void {
  upload.state = state;
  listeners.forEach((listener) => listener());
}

function errorStatus(error: unknown): number | undefined {
  return (error as Partial<ApiResponseError>).status;
}

function isRetryable(error: unknown): boolean {
  const status = errorStatus(error) ?? 0;
  return error instanceof NetworkError || (status >= 500 && status !== DISK_FULL_STATUS);
}

async function sendChunk(upload: VideoUpload, endpoint: string, chunk: Blob): Promise<void> {
  const { signal } = upload.controller;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await getMachineClient(upload.machineId).putBlob(endpoint, chunk, signal);
      return;
    } catch (error) {
      if (attempt === CHUNK_ATTEMPTS || !isRetryable(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, CHUNK_RETRY_DELAY_MS));
      signal.throwIfAborted();
    }
  }
}

async function runUpload(file: File, upload: VideoUpload): Promise<void> {
  const { signal } = upload.controller;
  setState(upload, { status: 'uploading', progress: upload.offset / file.size });
  try {
    if (!upload.target) {
      const created = ensureResponse(
        await getMachineClient(upload.machineId).post<{ upload_id: string; chunk_size: number }>(
          '/attachments/uploads',
          { filename: file.name, size: file.size },
          signal,
        ),
      );
      upload.target = { uploadId: created.upload_id, chunkSize: created.chunk_size };
    }
    const { uploadId, chunkSize } = upload.target;
    while (upload.offset < file.size) {
      const chunk = file.slice(upload.offset, upload.offset + chunkSize);
      await sendChunk(
        upload,
        `/attachments/uploads/${uploadId}?offset=${upload.offset}&size=${file.size}`,
        chunk,
      );
      if (signal.aborted) return;
      upload.offset += chunk.size;
      setState(upload, { status: 'uploading', progress: upload.offset / file.size });
    }
    setState(upload, { status: 'complete', uploadId });
  } catch (error) {
    if (signal.aborted) return;
    const status = errorStatus(error);
    if (status === 404 || status === 409) {
      upload.target = null;
      upload.offset = 0;
    }
    setState(upload, {
      status: 'failed',
      error: error instanceof Error ? error.message : 'Upload failed',
    });
  }
}

function replaceUpload(file: File, machineId: string, state: VideoUploadState): VideoUpload {
  discardVideoUpload(file);
  const upload = {
    machineId,
    state,
    controller: new AbortController(),
    target: null,
    offset: 0,
  };
  uploads.set(file, upload);
  return upload;
}

export function startVideoUpload(file: File, machineId: string): void {
  const current = uploads.get(file);
  if (current?.machineId === machineId && current.state.status !== 'rejected') return;
  void runUpload(file, replaceUpload(file, machineId, { status: 'uploading', progress: 0 }));
}

export function rejectVideoUpload(file: File, machineId: string, error: string): void {
  const current = uploads.get(file);
  if (current?.machineId === machineId && current.state.status !== 'rejected') return;
  const state = { status: 'rejected', error } as const;
  setState(replaceUpload(file, machineId, state), state);
}

export function retryVideoUpload(file: File): void {
  const upload = uploads.get(file);
  if (upload?.state.status === 'failed') void runUpload(file, upload);
}

export function discardVideoUpload(file: File): void {
  const upload = uploads.get(file);
  if (!upload) return;
  upload.controller.abort();
  uploads.delete(file);
  if (!upload.target) return;
  getMachineClient(upload.machineId)
    .delete(`/attachments/uploads/${upload.target.uploadId}`)
    .catch(() => undefined);
}

export function subscribeToVideoUploads(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function videoUploadState(file: File): VideoUploadState | undefined {
  return uploads.get(file)?.state;
}

// Undefined while the file's record still belongs to another machine
export function videoUploadStateOn(file: File, machineId: string): VideoUploadState | undefined {
  const upload = uploads.get(file);
  return upload?.machineId === machineId ? upload.state : undefined;
}

export function isVideoUploaded(file: File, machineId: string): boolean {
  return videoUploadStateOn(file, machineId)?.status === 'complete';
}

function expireVideoUpload(file: File): void {
  const upload = uploads.get(file);
  if (upload?.state.status !== 'complete') return;
  upload.target = null;
  upload.offset = 0;
  setState(upload, { status: 'failed', error: 'Video upload expired' });
}

export async function expireMissingVideos<T>(files: readonly File[], send: Promise<T>): Promise<T> {
  try {
    return await send;
  } catch (error) {
    const { status, code } = error as Partial<ApiResponseError>;
    if (status === 404 && code === MISSING_UPLOAD_CODE) files.forEach(expireVideoUpload);
    throw error;
  }
}

export function appendFiles(formData: FormData, files: readonly File[]): void {
  const videos: { upload_id: string; filename: string }[] = [];
  for (const file of files) {
    if (!isUploadedVideoFile(file)) {
      formData.append('attached_files', file);
      continue;
    }
    const state = videoUploadState(file);
    if (state?.status !== 'complete') {
      throw new Error('Wait for the video to finish uploading.');
    }
    videos.push({ upload_id: state.uploadId, filename: file.name });
  }
  if (videos.length > 0) formData.append('attached_uploads', JSON.stringify(videos));
}
