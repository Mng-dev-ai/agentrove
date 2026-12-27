import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Music, Play } from 'lucide-react';
import { resolveChatClient } from '@/lib/api';
import { isBrowserObjectUrl } from '@/utils/attachmentUrl';
import { fetchAttachmentBlob } from '@/utils/file';
import { logger } from '@/utils/logger';
import { Button } from '../primitives/Button/Button';
import { Spinner } from '../primitives/Spinner/Spinner';
import { MediaChip, MediaChipError } from './MediaChip';
import styles from './MediaChip.module.scss';

const AUDIO_MIME_TYPE = 'audio/mpeg';

type AudioState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; url: string };

interface AudioAttachmentProps {
  source: string | File;
  filename: string;
  chatId?: string;
  isUploading?: boolean;
  trailing?: ReactNode;
}

export function AudioAttachment({
  source,
  filename,
  chatId,
  isUploading = false,
  trailing,
}: AudioAttachmentProps) {
  const [request, setRequest] = useState<{ source: string } | null>(null);
  const [audio, setAudio] = useState<AudioState>({ status: 'idle' });

  useEffect(() => {
    if (typeof source === 'string' && request?.source !== source) return;

    const controller = new AbortController();
    let objectUrl: string | null = null;

    const showBlob = (blob: Blob) => {
      objectUrl = URL.createObjectURL(
        blob.type === AUDIO_MIME_TYPE ? blob : new Blob([blob], { type: AUDIO_MIME_TYPE }),
      );
      setAudio({ status: 'ready', url: objectUrl });
    };

    const fetchAudio = async (url: string) => {
      setAudio({ status: 'loading' });
      try {
        const blob = await fetchAttachmentBlob(url, resolveChatClient(chatId), controller.signal);
        if (!controller.signal.aborted) showBlob(blob);
      } catch (error) {
        if (controller.signal.aborted) return;
        logger.error('Audio load failed', 'AudioAttachment', error);
        setAudio({ status: 'error' });
      }
    };

    if (source instanceof File) showBlob(source);
    else if (isBrowserObjectUrl(source)) setAudio({ status: 'ready', url: source });
    else void fetchAudio(source);

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setAudio({ status: 'idle' });
    };
  }, [source, request, chatId]);

  const handleLoad = () => {
    if (typeof source === 'string') setRequest({ source });
  };

  return (
    <MediaChip
      leading={
        audio.status === 'idle' && typeof source === 'string' ? (
          <Button
            type="button"
            variant="unstyled"
            onClick={handleLoad}
            className={styles.play}
            aria-label={`Play ${filename}`}
          >
            <Play className={styles.glyph} />
          </Button>
        ) : (
          <span className={styles.icon}>
            {isUploading || audio.status === 'loading' ? (
              <Spinner size="xs" />
            ) : (
              <Music className={styles.glyph} />
            )}
          </span>
        )
      }
      source={source}
      filename={filename}
      chatId={chatId}
      trailing={trailing}
    >
      {audio.status === 'error' && (
        <MediaChipError
          message="Couldn't load audio"
          action={{ label: 'Retry', onClick: handleLoad }}
        />
      )}
      {audio.status === 'ready' && (
        <audio
          controls
          autoPlay={typeof source === 'string'}
          onPlay={({ currentTarget }) => {
            currentTarget.autoplay = false;
          }}
          src={audio.url}
          aria-label={filename}
          className={styles.player}
        />
      )}
    </MediaChip>
  );
}
