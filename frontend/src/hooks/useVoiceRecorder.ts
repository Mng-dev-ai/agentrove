import { useCallback, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { useMountEffect } from '@/hooks/useMountEffect';
import { isDesktopApp, isMobileApp } from '@/utils/platform';
import { VoiceRecorder } from '@/utils/voiceRecorder';

type VoiceRecorderState =
  | { status: 'idle' }
  | { status: 'requesting' }
  | { status: 'recording'; seconds: number };

export interface VoiceRecorderControls {
  state: VoiceRecorderState;
  start: () => void;
  stop: () => void;
  cancel: () => void;
}

const IDLE: VoiceRecorderState = { status: 'idle' };

function startErrorMessage(error: unknown): string {
  const { name, message } = error instanceof Error ? error : new Error(String(error));
  if (name === 'NotAllowedError') {
    if (isMobileApp()) {
      return 'Microphone access is off. Turn it on for AgentRove in iPhone Settings.';
    }
    if (isDesktopApp()) {
      return 'Microphone access is off. Turn it on in System Settings → Privacy & Security → Microphone.';
    }
    return 'Microphone access is blocked. Allow it for this site in your browser settings.';
  }
  if (name === 'NotFoundError') return 'No microphone was found.';
  return `Couldn't start recording: ${message}`;
}

export function useVoiceRecorder(onRecorded: (file: File) => void): VoiceRecorderControls {
  const [state, setState] = useState<VoiceRecorderState>(IDLE);
  const recorderRef = useRef<VoiceRecorder | null>(null);
  const onRecordedRef = useRef(onRecorded);
  onRecordedRef.current = onRecorded;

  const reset = useCallback(() => {
    recorderRef.current = null;
    setState(IDLE);
  }, []);

  const start = useCallback(() => {
    if (recorderRef.current) return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      toast.error('Recording needs HTTPS or the AgentRove app.');
      return;
    }
    document
      .querySelectorAll<HTMLMediaElement>('audio, video')
      .forEach((element) => element.pause());
    const recorder = new VoiceRecorder({
      onProgress: (elapsed) => {
        const seconds = Math.floor(elapsed);
        setState((current) =>
          current.status === 'recording' && current.seconds === seconds
            ? current
            : { status: 'recording', seconds },
        );
      },
      onFinish: (file) => {
        reset();
        if (file) onRecordedRef.current(file);
      },
      onError: (error) => {
        reset();
        toast.error(startErrorMessage(error));
      },
    });
    recorderRef.current = recorder;
    setState({ status: 'requesting' });
    void recorder.start();
  }, [reset]);

  const stop = useCallback(() => recorderRef.current?.stop(), []);

  const cancel = useCallback(() => {
    recorderRef.current?.cancel();
    reset();
  }, [reset]);

  useMountEffect(() => () => recorderRef.current?.cancel());

  return useMemo(() => ({ state, start, stop, cancel }), [state, start, stop, cancel]);
}
