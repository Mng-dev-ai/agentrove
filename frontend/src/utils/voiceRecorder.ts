import type { Mp3Encoder } from '@breezystack/lamejs';

const MAX_RECORDING_SECONDS = 600;
const BITRATE_KBPS = 64;

const pad = (value: number): string => String(value).padStart(2, '0');

function recordingName(date: Date): string {
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `voice-${day}-${time}.mp3`;
}

function toInt16(samples: Float32Array): Int16Array {
  return Int16Array.from(samples, (sample) => Math.max(-1, Math.min(1, sample)) * 0x7fff);
}

export class VoiceEncoder {
  private readonly encoder: Mp3Encoder;
  private readonly chunks: Uint8Array<ArrayBuffer>[] = [];
  private readonly maxSamples: number;
  private sampleCount = 0;

  constructor(
    Encoder: typeof Mp3Encoder,
    private readonly sampleRate: number,
    private readonly onLimit: () => void,
    maxSeconds = MAX_RECORDING_SECONDS,
  ) {
    this.encoder = new Encoder(1, sampleRate, BITRATE_KBPS);
    this.maxSamples = Math.round(maxSeconds * sampleRate);
  }

  get seconds(): number {
    return this.sampleCount / this.sampleRate;
  }

  push(samples: Float32Array): void {
    const accepted = samples.subarray(0, this.maxSamples - this.sampleCount);
    if (accepted.length === 0) return;
    this.chunks.push(new Uint8Array(this.encoder.encodeBuffer(toInt16(accepted))));
    this.sampleCount += accepted.length;
    if (this.sampleCount === this.maxSamples) this.onLimit();
  }

  finish(): File | null {
    if (this.sampleCount === 0) return null;
    this.chunks.push(new Uint8Array(this.encoder.flush()));
    return new File(this.chunks, recordingName(new Date()), { type: 'audio/mpeg' });
  }
}

interface VoiceRecorderCallbacks {
  onProgress: (seconds: number) => void;
  onFinish: (file: File | null) => void;
  onError: (error: unknown) => void;
}

export class VoiceRecorder {
  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private encoder: VoiceEncoder | null = null;
  private readonly wakeLocks: WakeLockSentinel[] = [];
  private released = false;

  constructor(private readonly callbacks: VoiceRecorderCallbacks) {}

  async start(): Promise<void> {
    try {
      const context = new AudioContext();
      this.context = context;
      this.keepScreenAwake();
      document.addEventListener('visibilitychange', this.keepScreenAwake);
      const [stream, { Mp3Encoder }] = await Promise.all([
        this.openMicrophone(),
        import('@breezystack/lamejs'),
        context.audioWorklet.addModule('/voice-recorder-worklet.js'),
      ]);
      if (this.released) return;
      await context.resume();
      if (this.released) return;
      this.capture(context, stream, new VoiceEncoder(Mp3Encoder, context.sampleRate, this.stop));
    } catch (error) {
      if (this.released) return;
      this.release();
      this.callbacks.onError(error);
    }
  }

  stop = (): void => {
    if (this.released) return;
    this.release();
    this.callbacks.onFinish(this.encoder?.finish() ?? null);
  };

  cancel(): void {
    this.release();
  }

  private keepScreenAwake = (): void => {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    navigator.wakeLock.request('screen').then(
      (wakeLock) => {
        if (this.released) void wakeLock.release();
        else this.wakeLocks.push(wakeLock);
      },
      () => {},
    );
  };

  private async openMicrophone(): Promise<MediaStream> {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.stream = stream;
    if (this.released) this.stopTracks();
    return stream;
  }

  private capture(context: AudioContext, stream: MediaStream, encoder: VoiceEncoder): void {
    this.encoder = encoder;
    const source = context.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(context, 'voice-recorder', {
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    worklet.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      if (this.released) return;
      encoder.push(data);
      if (!this.released) this.callbacks.onProgress(encoder.seconds);
    };
    source.connect(worklet);
    worklet.connect(context.destination);
    const tracks = stream.getAudioTracks();
    tracks.forEach((track) => track.addEventListener('ended', this.stop));
    context.addEventListener('statechange', () => {
      if (context.state !== 'running') this.stop();
    });
    if (tracks.some((track) => track.readyState === 'ended')) this.stop();
    else this.callbacks.onProgress(0);
  }

  private stopTracks(): void {
    this.stream?.getTracks().forEach((track) => track.stop());
  }

  private release(): void {
    if (this.released) return;
    this.released = true;
    document.removeEventListener('visibilitychange', this.keepScreenAwake);
    this.wakeLocks.forEach((wakeLock) => void wakeLock.release());
    this.stopTracks();
    void this.context?.close();
  }
}
