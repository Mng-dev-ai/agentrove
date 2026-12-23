import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Film } from 'lucide-react';
import { HEADER_TIMEOUT_MS, resolveChatClient } from '@/lib/api';
import { ensureResponse } from '@/services/base/BaseService';
import { useLaunchSettled } from '@/store/launchGateStore';
import type { MessageAttachment } from '@/types/chat.types';
import { toApiEndpoint } from '@/utils/attachmentUrl';
import { downloadAttachmentFile } from '@/utils/file';
import { logger } from '@/utils/logger';
import { Spinner } from '../primitives/Spinner/Spinner';
import { MediaChip, MediaChipError } from './MediaChip';
import styles from './MediaChip.module.scss';

const MEDIA_URL_LIFETIME_MS = 10 * 60 * 1000;

type VideoState =
  | { status: 'loading' }
  | { status: 'ready'; url: string }
  | { status: 'load-failed' }
  | { status: 'unplayable' };

interface VideoAttachmentProps {
  source: File | MessageAttachment;
  filename: string;
  chatId?: string;
  trailing?: ReactNode;
  children?: ReactNode;
}

export function VideoAttachment({
  source,
  filename,
  chatId,
  trailing,
  children,
}: VideoAttachmentProps) {
  const file = source instanceof File ? source : null;
  const attachmentId = source instanceof File ? null : source.id;
  const launchSettled = useLaunchSettled();
  const [video, setVideo] = useState<VideoState>({ status: 'loading' });
  const videoRef = useRef<HTMLVideoElement>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const refreshedAtRef = useRef<number | null>(null);
  const resumeRef = useRef<{ time: number; playing: boolean } | null>(null);

  const loadServerUrl = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const client = resolveChatClient(chatId);
    try {
      const { url } = ensureResponse(
        await client.post<{ url: string }>(
          `/attachments/${attachmentId}/media-url`,
          undefined,
          controller.signal,
          HEADER_TIMEOUT_MS,
        ),
      );
      if (controller.signal.aborted) return;
      setVideo({ status: 'ready', url: client.getBaseUrl() + toApiEndpoint(url) });
    } catch (error) {
      if (controller.signal.aborted) return;
      logger.error('Video URL request failed', 'VideoAttachment', error);
      setVideo({ status: 'load-failed' });
    }
  }, [attachmentId, chatId]);

  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setVideo({ status: 'ready', url });
    return () => URL.revokeObjectURL(url);
  }, [file]);

  useEffect(() => {
    if (file || !launchSettled) return;
    void loadServerUrl();
    return () => controllerRef.current?.abort();
  }, [file, launchSettled, loadServerUrl]);

  useEffect(() => {
    if (video.status === 'ready' && resumeRef.current) videoRef.current?.load();
  }, [video]);

  const refreshUrl = () => {
    refreshedAtRef.current = Date.now();
    void loadServerUrl();
  };

  const handleDownload = (url: string | File) => {
    downloadAttachmentFile(url, filename, resolveChatClient(chatId)).catch((error: unknown) =>
      logger.error('File download failed', 'VideoAttachment', error),
    );
  };

  const handleError = (event: React.SyntheticEvent<HTMLVideoElement>) => {
    const { currentTime, paused, error } = event.currentTarget;
    resumeRef.current ??= { time: currentTime, playing: !paused };
    const refreshedAt = refreshedAtRef.current;
    if (file) {
      setVideo({ status: 'unplayable' });
    } else if (refreshedAt === null || Date.now() - refreshedAt >= MEDIA_URL_LIFETIME_MS) {
      refreshUrl();
    } else {
      const isNetworkError = error !== null && error.code === error.MEDIA_ERR_NETWORK;
      setVideo({ status: isNetworkError ? 'load-failed' : 'unplayable' });
    }
  };

  const handleLoadedMetadata = (event: React.SyntheticEvent<HTMLVideoElement>) => {
    const element = event.currentTarget;
    if (element.videoWidth === 0) {
      setVideo({ status: 'unplayable' });
      return;
    }
    const resume = resumeRef.current;
    if (!resume) return;
    resumeRef.current = null;
    element.currentTime = resume.time;
    if (resume.playing) element.play().catch(() => undefined);
  };

  return (
    <MediaChip
      leading={
        <span className={styles.icon}>
          {video.status === 'loading' ? <Spinner size="xs" /> : <Film className={styles.glyph} />}
        </span>
      }
      source={source instanceof File ? source : source.file_url}
      filename={filename}
      chatId={chatId}
      trailing={trailing}
    >
      {children}
      {video.status === 'ready' && (
        <video
          ref={videoRef}
          controls
          playsInline
          preload="metadata"
          src={video.url}
          aria-label={filename}
          onError={handleError}
          onLoadedMetadata={handleLoadedMetadata}
          className={styles.video}
        />
      )}
      {video.status === 'load-failed' && (
        <MediaChipError
          message="Couldn't load the video"
          action={{ label: 'Retry', onClick: refreshUrl }}
        />
      )}
      {video.status === 'unplayable' && (
        <MediaChipError
          message="This browser can't play this video"
          action={
            source instanceof File
              ? undefined
              : {
                  label: 'Download',
                  onClick: () => handleDownload(source.file_url),
                }
          }
        />
      )}
    </MediaChip>
  );
}
