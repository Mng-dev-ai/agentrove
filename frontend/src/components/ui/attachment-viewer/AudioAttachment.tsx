import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Download, Music, Play } from 'lucide-react';
import { resolveChatClient } from '@/lib/api';
import { isBrowserObjectUrl } from '@/utils/attachmentUrl';
import { downloadAttachmentFile, fetchAttachmentBlob } from '@/utils/file';
import { logger } from '@/utils/logger';
import { Button } from '../primitives/Button/Button';
import { Spinner } from '../primitives/Spinner/Spinner';
import styles from './AudioAttachment.module.scss';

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

  const handleDownload = async () => {
    try {
      await downloadAttachmentFile(source, filename, resolveChatClient(chatId));
    } catch (error) {
      logger.error('File download failed', 'AudioAttachment', error);
    }
  };

  return (
    <div className={styles.audio}>
      <div className={styles.header}>
        {audio.status === 'idle' && typeof source === 'string' ? (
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
        )}
        <span className={styles.name} title={filename}>
          {filename}
        </span>
        {trailing ?? (
          <Button
            type="button"
            variant="unstyled"
            onClick={() => void handleDownload()}
            className={styles.download}
            aria-label={`Download ${filename}`}
          >
            <Download className={styles['download-glyph']} />
          </Button>
        )}
      </div>
      {audio.status === 'error' && (
        <div className={styles.error} role="alert">
          <span>Couldn&apos;t load audio</span>
          <Button type="button" variant="unstyled" onClick={handleLoad} className={styles.retry}>
            Retry
          </Button>
        </div>
      )}
      {audio.status === 'ready' && (
        <audio
          controls
          autoPlay={typeof source === 'string'}
          src={audio.url}
          aria-label={filename}
          className={styles.player}
        />
      )}
    </div>
  );
}
